import fc from 'fast-check'
import type * as core from 'zod/v4/core'
import { safeParse } from 'zod/v4/core'
import { ArrayOf } from './arrays.js'
import { type ErrorClass, allowed, isProcedure, procedureErrors, subjectOf } from './check.js'
import { type Path, type Schema, accepts, defOf, describeSchema, formatPath, issueList, warnOnce } from './internal.js'
import { type Sentinel, leaked, showSentinel } from './leaks.js'
import type { MatchedSchema, Matcher, Options } from './options.js'
import { type Sent, clip, parseJson, requestsFor } from './requests.js'
import { type FetchHandler, type RouteOptions, sender } from './route.js'
import {
  type Note,
  type Settings,
  errorName,
  Failures,
  frames,
  fromEnvironment,
  maxFailuresFrom,
  runPass,
  tally,
  Verdict,
} from './runner.js'
import { valid } from './valid.js'

/** One kind of call a sequence can make, built from zz.step or zz.request */
export class Step {
  constructor(
    /** What reports call it */
    readonly name: string,
    /** @internal */
    readonly build: (options: Options) => Built,
  ) {}
}

/** A step ready to run: how to make its inputs, put ids in them, call it, and show it in a report */
interface Built {
  inputs: fc.Arbitrary<unknown>
  /** The input with ids from earlier steps put in the fields `takes` picks */
  withIds: (input: unknown, place: Placer) => unknown
  call: (input: unknown) => Promise<Result>
  show: (input: unknown) => string
  /** The ids a successful result gives, for later steps */
  gives: (output: unknown) => unknown
}

/** What a call gave back, and what came back with it, to look in for leaks */
type Result = ({ output: unknown } | { refused: string } | { failed: Verdict }) & { seen?: unknown }

/** Puts ids in an input: walks it along its schema, and decides for each field that takes one */
type Placer = (schema: Schema, value: unknown) => unknown

export interface StepOptions<S extends Schema> extends Pick<Options, 'overrides'> {
  /** Schema for the argument fn takes */
  input: S
  /** What reports call it. Defaults to fn's name, or a tRPC procedure's path */
  name?: string
  /** If given, what fn returns must match it */
  output?: Schema
  /** Errors fn may throw on valid input. Default: none, or for a tRPC procedure, any TRPCError but INTERNAL_SERVER_ERROR */
  allowErrors?: ErrorClass[] | ((error: unknown) => boolean)
  /** The ids a result gives later steps: an id or a list of them. Default: the result's `id` field, if it has one */
  gives?: (output: unknown) => unknown
}

/** A step that calls fn, a function or a tRPC procedure on a caller, with input from a schema */
export function step<S extends Schema>(fn: (input: core.input<S>) => unknown, options: StepOptions<S>): Step {
  const call = fn as (input: never) => unknown
  const name = subjectOf(call, options.name)
  const refusable = options.allowErrors
    ? (error: unknown) => allowed(options.allowErrors, error)
    : isProcedure(call)
      ? procedureErrors
      : () => false
  return new Step(name, (sequenceOptions) => ({
    inputs: valid(options.input, { ...sequenceOptions, ...options }),
    withIds: (input, place) => {
      const placed = place(options.input, input)
      return accepts(options.input, placed) ? placed : input
    },
    call: async (input) => {
      let output: unknown
      try {
        output = await call(input as never)
      } catch (error) {
        if (refusable(error)) return { refused: errorName(error), seen: error }
        return {
          failed: new Verdict(`${name} threw on valid input`, { thrown: error, thrownBy: `Thrown by ${name}` }),
        }
      }
      if (options.output) {
        const result = safeParse(options.output, output)
        if (!result.success) {
          return {
            failed: new Verdict(`${name} returned a value that doesn't match the output schema`, {
              notes: [
                ['returned', fc.stringify(output)],
                ['mismatch', issueList(result.error.issues)],
              ],
            }),
          }
        }
      }
      return { output }
    },
    show: (input) => fc.stringify(input),
    gives: options.gives ?? idOf,
  }))
}

export interface RequestStepOptions<S extends Schema = Schema> extends Pick<
  RouteOptions<S>,
  | 'method'
  | 'path'
  | 'body'
  | 'params'
  | 'query'
  | 'encodeQuery'
  | 'decodeQuery'
  | 'headers'
  | 'auth'
  | 'allowStatus'
  | 'response'
  | 'captureLogs'
  | 'around'
  | 'overrides'
> {
  /** What reports call it. Defaults to its method and path */
  name?: string
  /** The ids a successful response's JSON gives later steps: an id or a list of them. Default: its `id` field */
  gives?: (json: unknown) => unknown
}

/** A step that sends a request to a fetch-style handler, made from schemas as checkRoute makes good ones */
export function request<S extends Schema>(handler: FetchHandler, options: RequestStepOptions<S>): Step {
  const name = options.name ?? `${options.method} ${options.path}`
  const send = sender(handler, options)
  const allowStatus = options.allowStatus ?? []
  return new Step(name, (sequenceOptions) => {
    const merged = { ...sequenceOptions, ...options }
    const requests = requestsFor(options, merged, name, merged.maxRejections ?? 1000)
    const bodyOf = (sent: Sent) => (sent.text === undefined ? undefined : parseJson(sent.text))
    return {
      inputs: requests.good,
      withIds: (input, place) => {
        const sent = input as Sent
        const body = bodyOf(sent)
        const parts = {
          params: options.params ? place(options.params, sent.params) : undefined,
          query: options.query ? place(options.query, sent.query) : undefined,
          body: options.body && body?.ok ? place(options.body, body.value) : undefined,
        }
        const fits =
          (!options.params || accepts(options.params, parts.params)) &&
          (!options.query || accepts(options.query, parts.query)) &&
          (!options.body || accepts(options.body, parts.body))
        return (fits && requests.rebuild(parts.params, parts.query, parts.body)) || sent
      },
      call: async (input) => {
        const reply = await send(input as Sent)
        if ('error' in reply) {
          return {
            failed: new Verdict(`${name} threw on a valid request`, {
              thrown: reply.error,
              thrownBy: `Thrown by ${name}`,
            }),
          }
        }
        const notes: Note[] = [
          ['status', String(reply.status)],
          ['response', clip(reply.text) || '(empty)'],
        ]
        const logged = { thrown: reply.logged, thrownBy: 'Logged while handling it' }
        const seen = { text: reply.text, headers: reply.headers }
        if (reply.status >= 400) {
          if (allowStatus.includes(reply.status)) return { refused: String(reply.status), seen }
          return { failed: new Verdict(`${name} returned ${reply.status} for a valid request`, { notes, ...logged }) }
        }
        const json = parseJson(reply.text)
        if (options.response && options.method !== 'HEAD') {
          const result = json.ok ? safeParse(options.response, json.value) : undefined
          if (!result?.success) {
            const mismatch = result ? issueList(result.error.issues, 'response') : "the response isn't JSON"
            return {
              failed: new Verdict(`${name} returned a response that doesn't match the response schema`, {
                notes: [...notes, ['mismatch', mismatch]],
              }),
            }
          }
        }
        return { output: json.ok ? json.value : undefined, seen }
      },
      show: (input) => {
        const { url, text } = input as Sent
        return clip(`${options.method} ${url}${text === undefined ? '' : ` ${text}`}`)
      },
      gives: options.gives ?? idOf,
    }
  })
}

/** By default, a result gives the id in its `id` field */
const idOf = (output: unknown) =>
  typeof output === 'object' && output !== null ? (output as { id?: unknown }).id : undefined

export interface SequenceOptions extends Options {
  /** The calls a run can make, from zz.step and zz.request */
  steps: Step[]
  /**
   * Which fields of an input take ids that earlier steps gave, most of the time. Default: fields called `id`,
   * or ending in `Id` or `_id`
   */
  takes?: Matcher
  /** Runs before each run, to put things back as they were, like emptying the tables the steps write to */
  beforeEach?: () => unknown
  /** The most steps in one run. Default 10 */
  maxSteps?: number
  /** What reports call the sequence. Default 'sequence' */
  name?: string
  /**
   * Text that must never come back from a step, like another tenant's names and ids. A string is matched
   * exactly, and a regex as it says. Text that was in the step's input too doesn't count
   */
  mustNotContain?: readonly Sentinel[]
  /** Rerun just one earlier failure, using the `rerun just this` line from its report */
  replay?: string
  numRuns?: number
  seed?: number
  /** How many simpler runs to try once one fails, before reporting the simplest so far. Default 1000 */
  maxShrinks?: number
  /** How many different ways of failing to look for before stopping. Default 1 */
  maxFailures?: number
}

/** What happened in a sequence's runs, step by step */
export interface SequenceStats {
  runs: number
  steps: Record<string, { calls: number; succeeded: number; refused: Record<string, number> }>
}

// Fields named id, or ending in Id or _id, take ids by default
const ID_FIELD = /(^|\.)(id|\w+Id|\w+_id)$/

// Ids from earlier steps go in about four times in five
const MADE_UP_EVERY = 5

/**
 * Runs random sequences of steps, feeding ids that earlier steps gave into later steps' inputs, so calls about
 * one thing (get it, update it, delete it) get past "not found". Each step must not throw beyond its allowErrors,
 * or get a status beyond its allowStatus. Simplifying a failure takes steps out first
 */
export async function sequence(options: SequenceOptions): Promise<SequenceStats> {
  const { steps, beforeEach, maxSteps = 10 } = options
  const takes: Matcher = options.takes ?? ((_, path) => ID_FIELD.test(path))
  const subject = options.name ?? 'sequence'
  const settings: Settings = {
    subject,
    callSite: frames(new Error()),
    ...fromEnvironment(subject, options),
    maxShrinks: options.maxShrinks,
    maxFailures: maxFailuresFrom(options.maxFailures),
  }
  const found = new Failures(settings)
  const built = steps.map((s) => s.build(options))
  const names = uniqueNames(steps.map((s) => s.name))
  const stats: SequenceStats = {
    runs: 0,
    steps: Object.fromEntries(names.map((name) => [name, { calls: 0, succeeded: 0, refused: {} }])),
  }
  // Which step, its input, and for each field that takes an id, which one, or a made-up one
  const calls = fc.oneof(
    ...built.map((b, i) =>
      fc.record({
        step: fc.constant(i),
        input: b.inputs,
        picks: fc.array(fc.nat({ max: 999 }), { minLength: 4, maxLength: 4 }),
      }),
    ),
  )

  await runPass(
    'sequence',
    new ArrayOf(calls, 1, maxSteps),
    [],
    async (run) => {
      await beforeEach?.()
      stats.runs++
      const pool: unknown[] = []
      const transcript: Note[] = []
      for (const [k, { step: index, input, picks }] of run.entries()) {
        const b = built[index]!
        const name = names[index]!
        const counts = stats.steps[name]!
        counts.calls++
        const placed = b.withIds(input, placer(takes, pool, picks))
        const label = `${k + 1}. ${name}`
        const result = await b.call(placed)
        const leak =
          'failed' in result
            ? undefined
            : leaked(
                options.mustNotContain ?? [],
                result.seen ?? ('output' in result ? result.output : undefined),
                placed,
              )
        if (leak !== undefined) {
          throw new Verdict(
            `${name} handed back text from mustNotContain: ${showSentinel(leak)}, at step ${k + 1} of ${run.length}`,
            {
              notes: [...transcript, [label, b.show(placed)]],
              kind: `${name}: leak`,
            },
          )
        }
        if ('failed' in result) {
          const { message, thrown, thrownBy, notes, kind } = result.failed
          throw new Verdict(`${message}, at step ${k + 1} of ${run.length}`, {
            thrown,
            ...(thrownBy === undefined ? {} : { thrownBy }),
            notes: [...transcript, [label, b.show(placed)], ...notes],
            kind: `${name}: ${kind}`,
          })
        }
        if ('refused' in result) {
          tally(counts.refused, result.refused)
          transcript.push([label, `${b.show(placed)}   refused: ${result.refused}`])
          continue
        }
        counts.succeeded++
        const given = [b.gives(result.output)].flat().filter((id) => id !== undefined && id !== null)
        pool.push(...given)
        const gave = given.length ? `   gave ${given.map((id) => fc.stringify(id)).join(', ')}` : ''
        transcript.push([label, `${b.show(placed)}${gave}`])
      }
    },
    (run) => ({ input: run.map(({ step: index, input }) => ({ step: names[index], input })), rows: [] }),
    settings,
    found,
  )
  found.report()
  if (!settings.replay) {
    for (const [name, counts] of Object.entries(stats.steps)) {
      if (!counts.calls || counts.succeeded) continue
      const refusals = Object.entries(counts.refused)
        .map(([why, n]) => `${n} ${why}`)
        .join(', ')
      warnOnce(
        steps[names.indexOf(name)]!,
        `${name} never succeeded in ${subject}, in ${counts.calls} calls (${refusals}), so nothing after it was ` +
          'tested. Check that `takes` picks its id fields, and that `gives` finds the ids earlier steps return.',
      )
    }
  }
  return stats
}

/** Names made unique, for counts, by numbering repeats */
function uniqueNames(names: string[]): string[] {
  const seen = new Map<string, number>()
  return names.map((name) => {
    const n = (seen.get(name) ?? 0) + 1
    seen.set(name, n)
    return n === 1 ? name : `${name} #${n}`
  })
}

/**
 * Puts ids from `pool` into the fields of an input that `takes` picks, one of `picks` deciding each in turn:
 * most of the time an id, and which, else the made-up value. Shrinking takes picks to 0, the first id
 */
function placer(takes: Matcher, pool: unknown[], picks: number[]): Placer {
  return (schema, value) => {
    if (!pool.length) return value
    const fields: PropertyKey[][] = []
    locate(schema, value, [], [], takes, fields)
    return fields.reduce((input, at, i) => {
      const pick = picks[i % picks.length]!
      if (pick % MADE_UP_EVERY === MADE_UP_EVERY - 1) return input
      return setAt(input, at, pool[Math.floor(pick / MADE_UP_EVERY) % pool.length])
    }, value)
  }
}

/** Where in `value` the fields `takes` picks are, walking it along its schema */
export function locate(
  schema: Schema,
  value: unknown,
  path: Path,
  at: PropertyKey[],
  takes: Matcher,
  out: PropertyKey[][],
): void {
  if (value === undefined) return
  if (takes(schema as MatchedSchema, formatPath(path, ''), { description: describeSchema(schema) })) {
    out.push(at)
    return
  }
  const def = defOf(schema)
  const object = typeof value === 'object' && value !== null ? (value as Record<PropertyKey, unknown>) : undefined
  switch (def.type) {
    case 'object':
      for (const [key, field] of Object.entries(def.shape)) {
        if (object && Object.hasOwn(object, key)) locate(field, object[key], [...path, key], [...at, key], takes, out)
      }
      return
    case 'record':
      for (const [key, item] of Object.entries(object ?? {})) {
        locate(def.valueType, item, [...path, key], [...at, key], takes, out)
      }
      return
    case 'array':
      if (Array.isArray(value))
        value.forEach((item, i) => locate(def.element, item, [...path, '[]'], [...at, i], takes, out))
      return
    case 'tuple':
      if (Array.isArray(value))
        def.items.forEach((item, i) => locate(item, value[i], [...path, i], [...at, i], takes, out))
      return
    case 'union': {
      const option = def.options.find((o) => accepts(o, value))
      if (option) locate(option, value, path, at, takes, out)
      return
    }
    case 'intersection':
      locate(def.left, value, path, at, takes, out)
      locate(def.right, value, path, at, takes, out)
      return
    case 'optional':
    case 'nullable':
    case 'default':
    case 'prefault':
    case 'readonly':
    case 'nonoptional':
    case 'catch':
      locate(def.innerType, value, path, at, takes, out)
      return
    case 'pipe':
      locate(def.in, value, path, at, takes, out)
      return
    case 'lazy':
      locate(def.getter(), value, path, at, takes, out)
      return
  }
}

/** `value` with `replacement` at `at`, copying only what's on the way there */
export function setAt(value: unknown, at: PropertyKey[], replacement: unknown): unknown {
  if (!at.length) return replacement
  const [key, ...rest] = at as [PropertyKey, ...PropertyKey[]]
  const container = value as Record<PropertyKey, unknown>
  const copy = Array.isArray(value) ? [...(value as unknown[])] : { ...container }
  ;(copy as Record<PropertyKey, unknown>)[key] = setAt(container[key], rest, replacement)
  return copy
}
