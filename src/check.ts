import fc from 'fast-check'
import type * as core from 'zod/v4/core'
import { $ZodError, safeParse } from 'zod/v4/core'
import { type Schema, accepts, issueList, warnOnce } from './internal.js'
import { type InvalidInput, acceptsAnything, describeInvalid, invalid } from './invalid.js'
import type { Options } from './options.js'
import { type Note, type Settings, frames, parseReplay, runPass, Verdict } from './runner.js'
import { parsed, valid } from './valid.js'

export type Outcome = { threw: true; error: unknown } | { threw: false; value: unknown }

type ErrorClass = abstract new (...args: never[]) => unknown

interface SharedOptions<S extends Schema> extends Options {
  /** Schema for the argument fn takes */
  input: S
  /** What reports call fn. Defaults to its name: set this when fn wraps the function you're testing */
  name?: string
  /** If given, whatever fn returns for valid input must match it */
  output?: Schema
  /**
   * Errors fn may throw on valid input because they're part of how it works (not found, insufficient
   * funds): a list of error classes, or a predicate. Anything else thrown on valid input is a failure
   */
  allowErrors?: ErrorClass[] | ((error: unknown) => boolean)
  /** Inputs to always try first, like the `always test it` line from an earlier failure. Each goes to the pass it fits */
  examples?: unknown[]
  /** Rerun just one earlier failure, using the `rerun just this` line from its report */
  replay?: string
  numRuns?: number
  seed?: number
}

export interface CheckOptions<S extends Schema> extends SharedOptions<S> {
  /** fn takes raw, unparsed input (the default), so it gets both valid and invalid values */
  given?: 'raw'
  /**
   * What fn must do with invalid input:
   * - 'zod-error' (default): throw a ZodError, or an error whose cause chain contains one
   * - 'throws': throw anything except a TypeError, RangeError, ReferenceError or SyntaxError,
   *   which mean the code crashed on the input rather than rejecting it
   * - a predicate, for code that reports bad input some other way (an error result, a 400 response)
   * - false: don't test invalid input
   */
  rejects?: 'zod-error' | 'throws' | ((outcome: Outcome, input: InvalidInput) => boolean) | false
}

export interface CheckParsedOptions<S extends Schema> extends SharedOptions<S> {
  /** fn takes what schema.parse() returns, so it only gets valid values, with defaults and transforms applied */
  given: 'parsed'
}

/**
 * Fuzzes fn with inputs generated from a Zod schema. Valid inputs must not make it throw (beyond
 * `allowErrors`) and must produce `output`, if given; invalid inputs must be rejected as `rejects` says.
 */
export function check<S extends Schema>(
  fn: (input: core.output<S>) => unknown,
  options: CheckParsedOptions<S>,
): Promise<void>
export function check<S extends Schema>(fn: (input: core.input<S>) => unknown, options: CheckOptions<S>): Promise<void>
export async function check(
  fn: (input: never) => unknown,
  options: CheckOptions<Schema> | CheckParsedOptions<Schema>,
): Promise<void> {
  const settings: Settings = {
    subject: options.name ?? nameOf(fn),
    callSite: frames(new Error()),
    replay: parseReplay(options.replay),
    numRuns: options.numRuns,
    seed: options.seed,
  }
  const { subject } = settings
  const schema = options.input
  // A .catch() or z.unknown() makes every value valid, so there's no bad input, and good input is anything
  const anything = acceptsAnything(schema)
  if (anything) {
    warnOnce(
      schema,
      `The input schema for ${subject} accepts any value (through a .catch() or z.unknown(), say), so zodzilla ` +
        "can't tell good input from bad: it skips the bad-input pass, and good inputs may look nothing like " +
        'real ones. If the schema wraps a stricter one, point zodzilla at that instead.',
    )
  }
  const raw = options.given !== 'parsed'
  const examples = options.examples ?? []
  const shown = (value: unknown) => ({
    input: value,
    rows: [['input', fc.stringify(value)]] as Note[],
    pin: fc.stringify(value),
  })

  await runPass(
    'valid',
    raw ? valid(schema, options) : parsed(schema, options),
    raw ? examples.filter((e) => accepts(schema, e)) : examples,
    async (value) => {
      const outcome = await run(fn, value)
      if (outcome.threw) {
        if (allowed(options.allowErrors, outcome.error)) return
        throw new Verdict(`${subject} threw on valid input`, { thrown: outcome.error })
      }
      if (options.output) {
        const result = safeParse(options.output, outcome.value)
        if (!result.success) {
          throw new Verdict(`${subject} returned a value that doesn't match the output schema`, {
            notes: [
              ['returned', fc.stringify(outcome.value)],
              ['mismatch', issueList(result.error.issues)],
            ],
          })
        }
      }
    },
    shown,
    settings,
  )

  const rejects = options.given === 'parsed' || anything ? false : (options.rejects ?? 'zod-error')
  if (rejects === false) return
  const rejected = typeof rejects === 'function' ? rejects : REJECTIONS[rejects]
  await runPass(
    'invalid',
    invalid(schema, options),
    examples.filter((e) => !accepts(schema, e)).map((e) => describeInvalid(schema, e, [])),
    async (bad) => {
      const outcome = await run(fn, bad.value)
      if (rejected(outcome, bad)) return
      const notes: Note[] = [['why bad', issueList(bad.issues)]]
      if (!outcome.threw) notes.push(['returned', fc.stringify(outcome.value)])
      throw new Verdict(invalidHeadline(subject, outcome, rejects), {
        notes,
        ...(outcome.threw ? { thrown: outcome.error } : {}),
      })
    },
    (bad) => shown(bad.value),
    settings,
  )
}

/** What reports call the function under test. Inline lambdas have no name, so they're "fn" */
function nameOf(fn: (input: never) => unknown): string {
  // tRPC callers are proxies that answer `.name` with "tRPC.proxy(<procedure path>.name)"
  const trpc = /^tRPC\.proxy\((.+)\.name\)$/.exec(fn.name)
  return trpc ? trpc[1]! : fn.name || 'fn'
}

const crashes = [TypeError, RangeError, ReferenceError, SyntaxError]
const isCrash = (error: unknown) => crashes.some((kind) => error instanceof kind)

function invalidHeadline(
  subject: string,
  outcome: Outcome,
  rejects: NonNullable<CheckOptions<Schema>['rejects']>,
): string {
  if (typeof rejects === 'function') return `${subject}'s response to invalid input didn't satisfy rejects`
  if (!outcome.threw) return `${subject} accepted invalid input`
  if (rejects === 'zod-error' && !isCrash(outcome.error)) {
    return `${subject} threw on invalid input, but not a ZodError. If that's how it rejects input, set rejects: 'throws' or pass a predicate`
  }
  return `${subject} crashed on invalid input instead of rejecting it`
}

const REJECTIONS: Record<'zod-error' | 'throws', (outcome: Outcome) => boolean> = {
  'zod-error': (outcome) => outcome.threw && causedByZod(outcome.error),
  throws: (outcome) => outcome.threw && !isCrash(outcome.error),
}

function allowed(allowErrors: SharedOptions<Schema>['allowErrors'], error: unknown): boolean {
  if (typeof allowErrors === 'function') return allowErrors(error)
  return (allowErrors ?? []).some((kind) => error instanceof kind)
}

function causedByZod(error: unknown): boolean {
  // Bounded, in case of a cyclic cause chain
  for (let depth = 0; depth < 10 && error instanceof Error; depth++) {
    if (error instanceof $ZodError) return true
    error = error.cause
  }
  return error instanceof $ZodError
}

async function run(fn: (input: never) => unknown, value: unknown): Promise<Outcome> {
  try {
    return { threw: false, value: await fn(value as never) }
  } catch (error) {
    return { threw: true, error }
  }
}
