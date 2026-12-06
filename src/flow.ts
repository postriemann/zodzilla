import fc from 'fast-check'
import type * as core from 'zod/v4/core'
import { safeParse } from 'zod/v4/core'
import type { Outcome } from './check.js'
import { type Schema, accepts, budgetedFilter, issueList, ZodzillaError } from './internal.js'
import { kindOfKey, resourceOf } from './links.js'
import { Offline } from './offline.js'
import type { Options } from './options.js'
import type { FlowSpec } from './flow-spec.js'
import { type IdPoolOptions, type Pool, type PoolEntry, draw, idsIn, isId, poolFrom } from './pool.js'
import { clip, parseJson } from './requests.js'
import {
  type Settings,
  errorName,
  Failures,
  frames,
  fromEnvironment,
  maxFailuresFrom,
  runPass,
  Verdict,
} from './runner.js'
import {
  type ActorRef,
  type Called,
  type Classification,
  type Endpoint,
  type OutcomeCounts,
  callAs,
  classify as byDefault,
  describeClass,
  isResponse,
  newCounts,
  outputOf,
  tallyOutcome,
} from './suite.js'
import { locate, setAt } from './sequence.js'
import { type InvalidInput, invalid } from './invalid.js'
import { valid } from './valid.js'

/** How a step's call must classify. 'any', the default, checks only that it doesn't crash */
export type Expectation = 'success' | 'denied' | 'not-found' | 'invalid' | 'any'

const EXPECTATIONS: readonly Expectation[] = ['success', 'denied', 'not-found', 'invalid', 'any']

export interface FlowStepOptions {
  /** Which of the actors the call is made as. Default: the first */
  as?: string
  /** How the call must classify. Default 'any': anything but a crash */
  expect?: Expectation
}

declare const OUTPUT: unique symbol
declare const REF_TYPE: unique symbol

/** An endpoint that knows the types of its input and what it returns, as zz.endpoint makes */
export type TypedEndpoint<S extends Schema = Schema, O = unknown> = Endpoint & {
  input: S
  /** For types only: what call returns */
  readonly [OUTPUT]?: O
}

/** Makes an endpoint, for flows and suites: a name for reports, a schema for its input, and how to call it */
export function endpoint<S extends Schema, O>(
  name: string,
  input: S,
  call: (input: core.input<S>, actor: ActorRef) => O,
  more: Omit<Partial<Endpoint>, 'name' | 'input' | 'call'> = {},
): TypedEndpoint<S, O> {
  if (typeof name !== 'string' || !name) throw new ZodzillaError('zz.endpoint needs a name, like "projects.create"')
  if (typeof (input as { _zod?: unknown } | undefined)?._zod !== 'object') {
    throw new ZodzillaError(`zz.endpoint('${name}') needs a Zod schema for its input`)
  }
  if (typeof call !== 'function') throw new ZodzillaError(`zz.endpoint('${name}') needs a function to call`)
  return { ...more, name, input, call: call as Endpoint['call'] }
}

/** A field of what a step returns, as a reference: the field's type, marked as one */
interface RefTo<T> {
  readonly [REF_TYPE]: T
}

// Every key of every member of a union, and what each member has there
type KeysOf<T> = T extends unknown ? keyof T : never
type At<T, K extends PropertyKey> = T extends unknown ? (K extends keyof T ? T[K] : never) : never

/**
 * A reference to what an earlier step returned, or a field of it, filled in when the flow runs. Typed from what
 * zz.endpoint's call returns, as far as objects go: inside an array, or for an endpoint that doesn't say, it's
 * untyped
 */
export type Ref<T = unknown> = unknown extends T
  ? // oxlint-disable-next-line no-explicit-any
    any
  : [T] extends [Response | readonly unknown[]]
    ? // oxlint-disable-next-line no-explicit-any
      any
    : [T] extends [object]
      ? { readonly [K in KeysOf<T>]-?: Ref<NonNullable<At<T, K>>> } & RefTo<T>
      : RefTo<T>

/** What step() returns: a reference typed from what the endpoint returns, or untyped when it doesn't say */
export type StepRef<O> = unknown extends O
  ? // oxlint-disable-next-line no-explicit-any
    any
  : Ref<NonNullable<Awaited<O>>>

/** Part of a step's input: any field can be left out, given as it is, a reference, or zz.gen(arbitrary) */
export type Given<T> = unknown extends T
  ? // oxlint-disable-next-line no-explicit-any
    any
  : GivenValue<T>

type GivenValue<T> =
  | T
  | RefTo<T>
  | Gen<T>
  | ([T] extends [readonly unknown[]]
      ? never
      : [T] extends [object]
        ? { readonly [K in KeysOf<T>]?: GivenValue<At<T, K>> }
        : never)

/** A field made by a fast-check arbitrary, from zz.gen */
export class Gen<T> {
  constructor(readonly arbitrary: fc.Arbitrary<T>) {}
}

/** Makes a field of a step's input with `arbitrary`, rather than from the endpoint's schema */
export function gen<T>(arbitrary: fc.Arbitrary<T>): Gen<T> {
  if (typeof (arbitrary as { generate?: unknown } | undefined)?.generate !== 'function') {
    throw new ZodzillaError('zz.gen needs a fast-check arbitrary, like zz.gen(fc.constantFrom("a4", "letter"))')
  }
  return new Gen(arbitrary)
}

/** Defines steps, inside zz.flow */
export interface FlowBuilder {
  /**
   * Adds a call to `endpoint` with input made from its schema, except where `given` fixes it, and returns a
   * reference to what it returns, for later steps' input
   */
  step<S extends Schema, O>(
    endpoint: TypedEndpoint<S, O>,
    given?: Given<core.input<S>>,
    options?: FlowStepOptions,
  ): StepRef<O>
}

/** A journey through an app: steps, each a call to an endpoint, where later ones can use what earlier ones gave */
export interface Flow {
  readonly name: string
  readonly steps: readonly FlowStep[]
}

/** A step, as a flow keeps it */
export interface FlowStep {
  readonly endpoint: Endpoint
  /** Its input as the flow gives it, with references and generated fields picked out */
  readonly template: Template
  readonly gens: readonly Gen<unknown>[]
  readonly as: string | undefined
  readonly expect: Expectation
  /** Where the flow defined it, for reports */
  readonly at: string[]
}

/** What a reference stands for: a step, by its index in the flow, and a path in what it returns */
class RefTarget {
  constructor(
    readonly flow: object,
    readonly step: number,
    readonly path: readonly (string | number)[],
  ) {}
}

const REF = Symbol('zodzilla.ref')

function makeRef(target: RefTarget): unknown {
  return new Proxy(target, {
    get(at, key) {
      if (key === REF) return at
      if (key === Symbol.toPrimitive) {
        return () => {
          throw new ZodzillaError(
            "A step's output isn't known until the flow runs, so a reference to it can't be made into text or a " +
              'number. Pass it as a field of its own, like { projectId: project.id }',
          )
        }
      }
      // Not a promise, so `await` leaves it alone
      if (typeof key === 'symbol' || key === 'then') return undefined
      return makeRef(new RefTarget(at.flow, at.step, [...at.path, /^(0|[1-9]\d*)$/.test(key) ? Number(key) : key]))
    },
    set() {
      throw new ZodzillaError("A reference can't be changed: it stands for what a step will return")
    },
  })
}

function refOf(value: unknown): RefTarget | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const target = (value as { [REF]?: unknown })[REF]
  return target instanceof RefTarget ? target : undefined
}

/**
 * A step's input as the flow gives it: plain objects merge into what's generated, field by field, and anything
 * else replaces it
 */
type Template =
  | { kind: 'none' }
  | { kind: 'object'; fields: [string, Template][] }
  | { kind: 'array'; items: Template[] }
  | { kind: 'value'; value: unknown }
  | { kind: 'ref'; ref: RefTarget }
  | { kind: 'gen'; index: number }

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Defines a flow. `define` runs once, now, and calls `step` for each call in the journey, in order. A step's
 * reference can only point back, to one defined before it, so steps run in the order they're defined
 */
export function flow(name: string, define: (builder: FlowBuilder) => void): Flow {
  if (typeof name !== 'string' || !name) throw new ZodzillaError('zz.flow needs a name, like "share a document"')
  if (typeof define !== 'function')
    throw new ZodzillaError(`zz.flow('${name}') needs a function that defines its steps`)
  const token = {}
  const steps: FlowStep[] = []
  let open = true
  const step = (endpoint: Endpoint, given?: unknown, options: FlowStepOptions = {}): unknown => {
    const n = steps.length + 1
    if (!open) {
      throw new ZodzillaError(
        `step() was called after zz.flow('${name}')'s function returned. Define every step inside it`,
      )
    }
    if (typeof endpoint?.call !== 'function' || typeof endpoint.input !== 'object') {
      throw new ZodzillaError(
        `${name}: step ${n} needs an endpoint, { name, input, call }, as zz.endpoint makes, as its first argument`,
      )
    }
    const label = `step ${n} (${endpoint.name})`
    const expect = options.expect ?? 'any'
    if (!EXPECTATIONS.includes(expect)) {
      throw new ZodzillaError(
        `${name}: ${label} expects '${String(expect)}', which should be one of ${EXPECTATIONS.map((e) => `'${e}'`).join(', ')}`,
      )
    }
    if (options.as !== undefined && typeof options.as !== 'string') {
      throw new ZodzillaError(`${name}: ${label} should name an actor with as, like as: 'admin'`)
    }
    const gens: Gen<unknown>[] = []
    const template =
      given === undefined ? { kind: 'none' as const } : templateOf(given, token, `${name}: ${label}`, gens)
    steps.push({ endpoint, template, gens, as: options.as, expect, at: frames(new Error()) })
    return makeRef(new RefTarget(token, steps.length - 1, []))
  }
  const returned: unknown = define({ step } as FlowBuilder)
  open = false
  if (typeof (returned as { then?: unknown } | undefined)?.then === 'function') {
    throw new ZodzillaError(
      `zz.flow('${name}')'s function should only define steps, so it can't be async: steps run when the flow is checked`,
    )
  }
  if (!steps.length) throw new ZodzillaError(`zz.flow('${name}') has no steps: call step() inside its function`)
  return { name, steps }
}

function templateOf(value: unknown, flowToken: object, where: string, gens: Gen<unknown>[]): Template {
  const ref = refOf(value)
  if (ref) {
    if (ref.flow !== flowToken) throw new ZodzillaError(`${where} refers to a step of another flow`)
    return { kind: 'ref', ref }
  }
  if (value instanceof Gen) {
    gens.push(value)
    return { kind: 'gen', index: gens.length - 1 }
  }
  if (Array.isArray(value))
    return { kind: 'array', items: value.map((item) => templateOf(item, flowToken, where, gens)) }
  if (isPlainObject(value)) {
    return {
      kind: 'object',
      fields: Object.entries(value).map(([key, field]) => [key, templateOf(field, flowToken, where, gens)]),
    }
  }
  return { kind: 'value', value }
}

/** Stands for a field that isn't there, in a merged input */
const ABSENT = Symbol('absent')

/**
 * A step's input: `base`, made from the schema, with the template's fields over it, the generated ones from
 * `made`, and each reference as `ref` gives it, from the reference and what `base` has there
 */
function fill(
  template: Template,
  base: unknown,
  made: readonly unknown[],
  ref: (target: RefTarget, there: unknown) => unknown,
): unknown {
  switch (template.kind) {
    case 'none':
      return base
    case 'value':
      return template.value
    case 'gen':
      return made[template.index]
    case 'ref':
      return ref(template.ref, base)
    case 'array':
      return template.items.map((item, i) => {
        const value = fill(item, Array.isArray(base) && i in base ? base[i] : ABSENT, made, ref)
        return value === ABSENT ? undefined : value
      })
    case 'object': {
      const object = typeof base === 'object' && base !== null && !Array.isArray(base)
      const out: Record<string, unknown> = object ? { ...(base as Record<string, unknown>) } : {}
      for (const [key, field] of template.fields) {
        const there = object && Object.hasOwn(base as object, key) ? (base as Record<string, unknown>)[key] : ABSENT
        const value = fill(field, there, made, ref)
        if (value === ABSENT) delete out[key]
        else Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true })
      }
      return out
    }
  }
}

/** Why `value` doesn't fit what `endpoint` takes, or undefined if it does */
function misfit(endpoint: Endpoint, value: unknown): string | undefined {
  const parsed = safeParse(endpoint.input, value)
  if (!parsed.success) return issueList(parsed.error.issues)
  if (!endpoint.received) return undefined
  try {
    const arrived = safeParse(endpoint.input, endpoint.received(value))
    return arrived.success ? undefined : `once received, ${issueList(arrived.error.issues)}`
  } catch (error) {
    return `it can't be sent: ${error instanceof Error ? error.message : String(error)}`
  }
}

const fits = (endpoint: Endpoint, value: unknown) =>
  accepts(endpoint.input, value) && (!endpoint.received || misfit(endpoint, value) === undefined)

/** A plan's way of writing a reference, so the plan stays plain data */
export interface PlanRef {
  $ref: { step: number; path: (string | number)[] }
}

const asPlanRef = (target: RefTarget): PlanRef => ({ $ref: { step: target.step + 1, path: [...target.path] } })

function planRefOf(value: unknown): PlanRef['$ref'] | undefined {
  if (!isPlainObject(value) || !Object.hasOwn(value, '$ref') || Object.keys(value).length !== 1) return undefined
  const ref = value.$ref as Partial<PlanRef['$ref']> | undefined
  return typeof ref?.step === 'number' && Array.isArray(ref.path) ? (ref as PlanRef['$ref']) : undefined
}

/**
 * Inputs for a step: made from its endpoint's schema, with the flow's fields over them, kept to those that fit
 * the schema with each reference standing in as what the schema made there
 */
function inputsFor(
  flowName: string,
  step: FlowStep,
  label: string,
  options: Options,
  pool: Pool | undefined,
  withBad: boolean,
): fc.Arbitrary<StepInput> {
  const { endpoint, template, gens } = step
  const merged = { ...options, ...endpoint.options }
  let base: fc.Arbitrary<unknown>
  try {
    base = valid(endpoint.input, merged)
  } catch (error) {
    if (error instanceof ZodzillaError) throw new ZodzillaError(`${flowName}: ${label}: ${error.message}`)
    throw error
  }
  const budget = merged.maxRejections ?? 1000
  const standIn = (_: RefTarget, there: unknown) => there
  let last: unknown
  const resource = resourceOf(endpoint.name)
  const bad = withBad ? badFor(endpoint, merged) : undefined
  return budgetedFilter(
    fc.tuple(
      base,
      fc.tuple(...gens.map((g) => g.arbitrary)),
      pool ? PICKS : fc.constant([]),
      bad ?? fc.constant(undefined),
    ),
    ([made, generated]) => fits(endpoint, (last = fill(template, made, generated, standIn))),
    budget,
    () =>
      `${flowName}: Couldn't make input for ${label} that fits its schema with the fields the flow fixes: ${budget} in a row ` +
      `didn't, like ${clip(fc.stringify(last))} (${misfit(endpoint, last)}). Change the fields it gives, or ` +
      'generate them with zz.gen',
  ).map(([made, generated, picks, broken]): StepInput => {
    const filled = fill(template, made, generated, asPlanRef)
    const input = pool ? markPooled(endpoint.input, template, made, filled, picks, resource, pool) : filled
    return broken ? { input, bad: withRefs(template, broken) } : { input }
  })
}

/** A step's input, and with invalidAt, the bad input it gets too */
interface StepInput {
  input: unknown
  bad?: BadInput
}

/** Bad input for a step: input that breaks one of its schema's rules, at `path` */
export interface BadInput {
  input: unknown
  path: (string | number)[]
}

/** Bad input for an endpoint, if its schema turns anything away */
function badFor(endpoint: Endpoint, options: Options): fc.Arbitrary<InvalidInput> | undefined {
  try {
    return invalid(endpoint.input, options)
  } catch (error) {
    if (error instanceof ZodzillaError) return undefined
    throw error
  }
}

/**
 * Bad input with the flow's references in it, wherever they don't touch the broken rule, so the call has real
 * state behind it, like a document that exists, and gets past the lookup to the code that should check the rest
 */
function withRefs(template: Template, broken: InvalidInput): BadInput {
  const path = broken.path.filter((key): key is string | number => typeof key !== 'symbol')
  let input = broken.value
  for (const [at, ref] of refPaths(template)) {
    const overlaps = at.every((key, i) => i >= path.length || path[i] === key) || path.every((key, i) => at[i] === key)
    if (!overlaps && isPlainObject(input)) input = setAt(input, at, asPlanRef(ref))
  }
  return { input, path }
}

/** Where a template puts each of its references */
function refPaths(template: Template, at: (string | number)[] = []): [(string | number)[], RefTarget][] {
  switch (template.kind) {
    case 'ref':
      return [[at, template.ref]]
    case 'object':
      return template.fields.flatMap(([key, field]) => refPaths(field, [...at, key]))
    default:
      return []
  }
}

// Choices for the fields that may take an id from the pool, one each, in turn
const PICKS = fc.array(fc.nat({ max: 999 }), { minLength: 4, maxLength: 4 })

/** A plan's way of writing a field that may take an id from the pool when it runs, or else keeps `otherwise` */
export interface PoolDraw {
  $pool: { pick: number; kind?: string; otherwise: unknown }
}

/** The input with each id-like field the flow left to the schema marked to draw from the pool when it runs */
function markPooled(
  schema: Schema,
  template: Template,
  made: unknown,
  input: unknown,
  picks: readonly number[],
  resource: string,
  pool: Pool,
): unknown {
  const fields: PropertyKey[][] = []
  locate(schema, made, [], [], pool.idLike, fields)
  let out = input
  let turn = 0
  for (const field of fields) {
    const path = field as (string | number)[]
    if (fixedAt(template, path)) continue
    const key = [...path].reverse().find((part): part is string => typeof part === 'string')
    const kind = key === undefined ? undefined : kindOfKey(key, resource)
    const marker: PoolDraw = {
      $pool: { pick: picks[turn++ % picks.length] ?? 0, ...(kind ? { kind } : {}), otherwise: valueAt(out, path) },
    }
    out = setAt(out, path, marker)
  }
  return out
}

/** Whether the flow gives the field at `path` itself, rather than leaving it to the schema */
function fixedAt(template: Template, path: readonly (string | number)[]): boolean {
  let at = template
  for (const key of path) {
    if (at.kind === 'none') return false
    if (at.kind !== 'object') return true
    const field = at.fields.find(([name]) => name === key)
    if (!field) return false
    at = field[1]
  }
  return at.kind !== 'none' && at.kind !== 'object'
}

const valueAt = (value: unknown, path: readonly (string | number)[]) =>
  path.reduce<unknown>((at, key) => (at as Record<string | number, unknown> | undefined)?.[key], value)

function poolDrawOf(value: unknown): PoolDraw['$pool'] | undefined {
  if (!isPlainObject(value) || !Object.hasOwn(value, '$pool') || Object.keys(value).length !== 1) return undefined
  const draw = value.$pool as Partial<PoolDraw['$pool']> | undefined
  return typeof draw?.pick === 'number' && Object.hasOwn(draw, 'otherwise') ? (draw as PoolDraw['$pool']) : undefined
}

/** One run of a flow, decided before it starts: each step's input, with generated values and references in it */
export interface FlowPlan {
  format: 'zodzilla-flow-plan'
  version: 1
  flow: string
  /** With the id pool on, how often a field with no ids of its kind takes a guess from it */
  idPool?: { share: number }
  steps: PlannedStep[]
}

export interface PlannedStep {
  /** Its number in the flow, counting from 1 */
  step: number
  endpoint: string
  as: string
  expect: Expectation
  /** What to send, with references to earlier steps' output written as { $ref: { step, path } } */
  input: unknown
  /** With invalidAt, bad input to send first, which must be turned away */
  bad?: BadInput
}

/** What happened at one step of a plan */
export interface StepRecord {
  step: number
  endpoint: string
  as: string
  expect: Expectation
  /** What was sent, with references filled in. Missing when a reference couldn't be */
  input?: unknown
  /** Why the step didn't run, if it didn't */
  skipped?: string
  outcome?: Outcome
  classification?: Classification
  /** What it returned: a response's body as JSON, or the value itself */
  output?: unknown
  /** How long the call took, in milliseconds */
  ms?: number
  /** Fields that took an id from the pool, and the step it came from */
  pooled?: { path: (string | number)[]; step: number }[]
  /** With invalidAt, what the bad input sent before the step's own did, or why it wasn't sent */
  bad?: BadRecord
}

export interface BadRecord {
  input?: unknown
  /** Where the input breaks its schema's rules */
  path: (string | number)[]
  skipped?: string
  outcome?: Outcome
  classification?: Classification
  output?: unknown
  ms?: number
}

/** What an executor made of a step: a call, or a reason not to make one */
type Execution =
  | { outcome: Outcome; classification: Classification; output: unknown; ms: number; called?: Called }
  | string

/** Runs a plan's steps in order, filling in references from earlier records, with `after` told of each */
async function play(
  plan: FlowPlan,
  execute: (step: PlannedStep, input: unknown, which: 'good' | 'bad') => Promise<Execution>,
  after?: (
    record: StepRecord,
    records: readonly StepRecord[],
    called: { good?: Called | undefined; bad?: Called | undefined },
    plan: FlowPlan,
  ) => void | Promise<void>,
  {
    isIdValue = isId,
    fits: fitsStep,
  }: { isIdValue?: Pool['isId']; fits?: (step: PlannedStep, input: unknown) => boolean } = {},
): Promise<StepRecord[]> {
  const records: StepRecord[] = []
  const byStep = new Map<number, StepRecord>()
  // Every id the run's steps have returned so far
  const pool: PoolEntry[] = []
  const share = plan.idPool?.share ?? 0
  for (const planned of plan.steps) {
    const { step, endpoint, as, expect } = planned
    let resolved = resolve(planned.input, byStep, pool, share)
    // An id from the pool that doesn't fit the field's schema goes back to the made-up one
    if (resolved.ok && resolved.pooled.length && fitsStep && !fitsStep(planned, resolved.value)) {
      resolved = resolve(planned.input, byStep, [], share)
    }
    let record: StepRecord
    const called: { good?: Called | undefined; bad?: Called | undefined } = {}
    if (!resolved.ok) {
      record = { step, endpoint, as, expect, skipped: resolved.reason }
    } else {
      // Bad input goes first, with the state the step's ancestors left, and none of its own
      let bad: BadRecord | undefined
      if (planned.bad) {
        const { path } = planned.bad
        const broken = resolve(planned.bad.input, byStep, [], share)
        if (!broken.ok) {
          bad = { path, skipped: broken.reason }
        } else if (fitsStep?.(planned, broken.value)) {
          bad = { path, input: broken.value, skipped: 'it fits the schema once references were filled in' }
        } else {
          const sent = await execute(planned, broken.value, 'bad')
          if (typeof sent === 'string') bad = { path, input: broken.value, skipped: sent }
          else {
            called.bad = sent.called
            const { outcome, classification, output, ms } = sent
            bad = { path, input: broken.value, outcome, classification, output, ms }
          }
        }
      }
      const done = await execute(planned, resolved.value, 'good')
      if (typeof done === 'string') {
        record = { step, endpoint, as, expect, input: resolved.value, skipped: done }
      } else {
        called.good = done.called
        const { outcome, classification, output, ms } = done
        record = { step, endpoint, as, expect, input: resolved.value, outcome, classification, output, ms }
        if (resolved.pooled.length) record.pooled = resolved.pooled
        if (classification.kind === 'success') {
          for (const id of idsIn(output, resourceOf(endpoint), isIdValue, kindOfKey)) pool.push({ ...id, step })
        }
      }
      if (bad) record.bad = bad
    }
    records.push(record)
    byStep.set(step, record)
    await after?.(record, records, called, plan)
  }
  return records
}

type Resolved = { ok: true; value: unknown; pooled: NonNullable<StepRecord['pooled']> } | { ok: false; reason: string }

/** A planned input with its references filled in from earlier steps' records, and its draws from the pool */
function resolve(
  input: unknown,
  byStep: ReadonlyMap<number, StepRecord>,
  pool: readonly PoolEntry[],
  share: number,
): Resolved {
  let missing: string | undefined
  const pooled: NonNullable<StepRecord['pooled']> = []
  const walk = (value: unknown, path: (string | number)[]): unknown => {
    if (missing !== undefined) return value
    const ref = planRefOf(value)
    if (ref) {
      const found = lookUp(ref, byStep)
      if (!found.ok) missing = found.reason
      return found.ok ? found.value : undefined
    }
    const pending = poolDrawOf(value)
    if (pending) {
      const entry = draw(pool, pending.kind, pending.otherwise, pending.pick, share)
      if (!entry) return pending.otherwise
      pooled.push({ path, step: entry.step })
      return entry.value
    }
    if (Array.isArray(value)) return value.map((item, i) => walk(item, [...path, i]))
    if (isPlainObject(value)) {
      const out: Record<string, unknown> = {}
      for (const [key, field] of Object.entries(value)) {
        const inner = walk(field, [...path, key])
        Object.defineProperty(out, key, { value: inner, enumerable: true, writable: true, configurable: true })
      }
      return out
    }
    return value
  }
  const value = walk(input, [])
  return missing === undefined ? { ok: true, value, pooled } : { ok: false, reason: missing }
}

type Found = { ok: true; value: unknown } | { ok: false; reason: string }

function lookUp({ step, path }: PlanRef['$ref'], byStep: ReadonlyMap<number, StepRecord>): Found {
  const record = byStep.get(step)
  const what = `step ${step}${record ? ` (${record.endpoint})` : ''}`
  const gave = path.length ? `didn't produce ${pathText(path)}` : "didn't succeed"
  if (record?.classification?.kind !== 'success') return { ok: false, reason: `${what} ${gave}` }
  let at: unknown = record.output
  for (const key of path) {
    if (typeof at !== 'object' || at === null || !Object.hasOwn(at, key))
      return { ok: false, reason: `${what} ${gave}` }
    at = (at as Record<string | number, unknown>)[key]
  }
  return at === undefined ? { ok: false, reason: `${what} ${gave}` } : { ok: true, value: at }
}

const pathText = (path: readonly (string | number)[]) =>
  path
    .map((key, i) =>
      typeof key === 'number'
        ? `[${key}]`
        : /^[A-Za-z_$][\w$]*$/.test(key)
          ? `${i ? '.' : ''}${key}`
          : `[${JSON.stringify(key)}]`,
    )
    .join('')

/**
 * Runs a plan's steps in order with `execute`, filling in each reference from what an earlier step returned (a
 * response's body, read as JSON), and resolves to a record of each step. A step whose reference an earlier step
 * didn't produce is skipped, with the reason. `classify` reads each outcome, by default with zz.classify
 */
export async function runPlan(
  plan: FlowPlan,
  execute: (step: PlannedStep, input: unknown, which: 'good' | 'bad') => Outcome | Promise<Outcome>,
  {
    classify = byDefault,
    isId: isIdValue = isId,
  }: {
    classify?: (outcome: Outcome, step: PlannedStep) => Classification
    /** Which values in what a step returns join the id pool. Default: zz.isId */
    isId?: (key: string, value: unknown) => boolean
  } = {},
): Promise<StepRecord[]> {
  checkPlan(plan, 'runPlan')
  return play(
    plan,
    async (step, input, which) => {
      const started = performance.now()
      const outcome = await execute(step, input, which)
      const ms = performance.now() - started
      return { outcome, classification: classify(outcome, step), output: await readOutput(outcome), ms }
    },
    undefined,
    { isIdValue },
  )
}

function checkPlan(plan: FlowPlan, by: string) {
  if (plan?.format !== 'zodzilla-flow-plan' || !Array.isArray(plan.steps)) {
    throw new ZodzillaError(`${by} needs a plan, as planFlow makes or planFromJson reads`)
  }
}

/** What a call returned: a response's body as JSON, if it is, or the value itself */
async function readOutput(outcome: Outcome): Promise<unknown> {
  if (outcome.threw) return undefined
  if (!isResponse(outcome.value)) return outcome.value
  const response = outcome.value
  const text = await (typeof response.clone === 'function' ? response.clone() : response).text().catch(() => '')
  const json = parseJson(text)
  return json.ok ? json.value : undefined
}

// Values JSON can't carry on its own are written as an object with one of these keys
const TAGS = ['$undefined', '$bigint', '$number', '$date', '$map', '$set', '$object']

/**
 * Writes plans as JSON, keeping what JSON can't carry on its own: undefined, BigInts, numbers like NaN, dates,
 * maps and sets
 */
export function planToJson(plans: FlowPlan | readonly FlowPlan[], { indent = 2 }: { indent?: number } = {}): string {
  return JSON.stringify(tag(plans, 'plan'), null, indent || undefined)
}

/** Reads plans that planToJson wrote: one plan, or a list of them */
export function planFromJson(text: string): FlowPlan | FlowPlan[] {
  const plans = untag(JSON.parse(text)) as FlowPlan | FlowPlan[]
  for (const plan of Array.isArray(plans) ? plans : [plans]) {
    if ((plan as Partial<FlowPlan> | undefined)?.format !== 'zodzilla-flow-plan' || !Array.isArray(plan.steps)) {
      throw new ZodzillaError("planFromJson needs a plan, as planToJson writes it, with format 'zodzilla-flow-plan'")
    }
  }
  return plans
}

function tag(value: unknown, at: string): unknown {
  switch (typeof value) {
    case 'undefined':
      return { $undefined: true }
    case 'bigint':
      return { $bigint: String(value) }
    case 'number':
      return Number.isFinite(value) && !Object.is(value, -0)
        ? value
        : { $number: Object.is(value, -0) ? '-0' : String(value) }
    case 'string':
    case 'boolean':
      return value
  }
  if (value === null) return null
  if (value instanceof Date) return { $date: Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString() }
  if (Array.isArray(value)) return Array.from(value, (item, i) => tag(item, `${at}[${i}]`))
  if (value instanceof Map)
    return { $map: [...value].map(([k, v], i) => [tag(k, `${at} key ${i}`), tag(v, `${at} value ${i}`)]) }
  if (value instanceof Set) return { $set: [...value].map((item, i) => tag(item, `${at} item ${i}`)) }
  if (isPlainObject(value)) {
    const out = Object.fromEntries(Object.entries(value).map(([key, field]) => [key, tag(field, `${at}.${key}`)]))
    const keys = Object.keys(out)
    return keys.length === 1 && TAGS.includes(keys[0]!) ? { $object: out } : out
  }
  const kind = typeof value === 'object' ? (value.constructor?.name ?? 'object') : typeof value
  throw new ZodzillaError(`planToJson can't write the ${kind} at ${at}`)
}

function untag(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(untag)
  if (!isPlainObject(value)) return value
  const entries = Object.entries(value)
  const [key, inner] = entries[0] ?? []
  if (entries.length === 1) {
    switch (key) {
      case '$undefined':
        return undefined
      case '$bigint':
        return BigInt(inner as string)
      case '$number':
        return Number(inner)
      case '$date':
        return new Date(inner as string)
      case '$map':
        return new Map((inner as [unknown, unknown][]).map(([k, v]) => [untag(k), untag(v)]))
      case '$set':
        return new Set((inner as unknown[]).map(untag))
      case '$object':
        return Object.fromEntries(Object.entries(inner as object).map(([k, v]) => [k, untag(v)]))
    }
  }
  return Object.fromEntries(entries.map(([k, v]) => [k, untag(v)]))
}

export interface FlowOptions extends Options {
  /** Who steps are made as, by name. Each context goes to call() untouched. Default: one actor, 'anyone' */
  actors?: Record<string, unknown>
  /**
   * Stops requests to any host but loopback and allowHosts, and fails the step that made one. Default true. It
   * can't see raw sockets or child processes
   */
  offline?: boolean
  /** Hosts the code under test may reach, with offline on */
  allowHosts?: readonly string[]
  /** Stops starting new runs after this long */
  budgetMs?: number
  /** Rerun just one earlier failure, using the `rerun just this` line from its report */
  replay?: string
  /**
   * Plans to always run first, like the `always test it` line from an earlier failure, or plans planFromJson
   * read. A pinned plan that fails can still lose steps, but its fields stay as they are
   */
  examples?: readonly unknown[]
  numRuns?: number
  seed?: number
  /** How many simpler plans to try once one fails, before reporting the simplest so far. Default 1000 */
  maxShrinks?: number
  /** How many different ways of failing to look for before stopping. Default 1 */
  maxFailures?: number
  /**
   * Ids earlier steps returned go into id-like fields the flow leaves to the schema: one of the field's own kind
   * 4 times in 5, when there is one, or else a guess `share` of the time. Default on; false turns it off
   */
  idPool?: boolean | IdPoolOptions
  /**
   * Also send bad input to the last step, or to each step, once its ancestors have run, before its own input.
   * It must be turned away, as invalid or denied, even with real state behind it
   */
  invalidAt?: 'last' | 'each'
  /**
   * Told what happens as the check goes, as plain data: the flow, each run, each step, each failure, and the
   * end. zodzilla/view shows it live. What it throws is ignored
   */
  onEvent?: (event: FlowEvent) => void
}

/** What a check tells onEvent */
export type FlowEvent =
  | {
      type: 'flow'
      flow: string
      /** Each step, with the steps it refers to in `after` */
      steps: { step: number; endpoint: string; as: string; expect: Expectation; after: number[] }[]
    }
  | { type: 'run'; flow: string; run: number; shrinking: boolean }
  | {
      type: 'step'
      flow: string
      run: number
      step: number
      /** How the call was sorted, or that it didn't run */
      kind: Classification['kind'] | 'skipped'
      ms?: number
      /** Why it was skipped */
      reason?: string
      /** The start of what it sent, and of what it got back */
      sent?: string
      got?: string
      /** How the bad input it got first was sorted, with invalidAt */
      bad?: Classification['kind']
    }
  | {
      type: 'failure'
      flow: string
      step: number
      headline: string
      /** The whole report, as the CheckFailure's message has it */
      report: string
      /** How to rerun just this failure, as the replay option or ZODZILLA_REPLAY */
      replay: string
      /** What failed, simplified, as plain JSON: a flow's plan, which examples takes, or a chain's calls */
      plan?: unknown
      /** What was thrown, as zodzilla tells errors apart: its classes down the cause chain, message and line */
      error?: { name: string; message: string; frame?: string }
      /** The simplified run that fails, step by step: what each sent and got back */
      trace?: TraceStep[]
    }
  | { type: 'done'; flow: string; passed: boolean; runs: number }

/** A step of a failing run, as a page draws it */
export interface TraceStep {
  step: number
  endpoint: string
  as: string
  expect: Expectation
  /** How its call was sorted, or that it was skipped or never ran */
  kind: Classification['kind'] | 'skipped' | 'not-run'
  /** What it sent and got back, as JSON. An error comes back as { error } */
  sent?: unknown
  got?: unknown
  ms?: number
  /** Why it was skipped */
  reason?: string
  /** Fields of what it sent that were made up, and ones that took an id from an earlier step */
  madeUp: string[]
  pooled?: { field: string; step: number }[]
  /** The bad input it was sent first, with invalidAt */
  bad?: { sent: unknown; kind?: Classification['kind']; path: string }
  /** Whether this is the step that failed */
  failed: boolean
}

// Big enough for any input or response worth reading in a trace
const MAX_TRACE_JSON = 20_000

/** A value as JSON a page can show: what JSON can't carry becomes text, and a huge value its start */
function asJson(value: unknown): unknown {
  if (value === undefined) return undefined
  let text: string | undefined
  try {
    text = JSON.stringify(value, (_, inner: unknown) =>
      typeof inner === 'bigint'
        ? `${inner}n`
        : inner instanceof Map
          ? Object.fromEntries(inner)
          : inner instanceof Set
            ? [...inner]
            : inner,
    )
  } catch {
    return short(fc.stringify(value))
  }
  if (text === undefined) return short(fc.stringify(value))
  return text.length > MAX_TRACE_JSON ? `${text.slice(0, MAX_TRACE_JSON)}…` : JSON.parse(text)
}

const thrownText = (error: unknown) =>
  error instanceof Error ? `${errorName(error, true)}: ${error.message}` : fc.stringify(error)

/** The run that failed, step by step, for a page to draw */
function traceSteps(flow: Flow, plan: FlowPlan, records: readonly StepRecord[], failing: StepRecord): TraceStep[] {
  const byStep = new Map(records.map((record) => [record.step, record]))
  return plan.steps.map((planned): TraceStep => {
    const record = byStep.get(planned.step)
    const base = { step: planned.step, endpoint: planned.endpoint, as: planned.as, expect: planned.expect }
    if (!record) return { ...base, kind: 'not-run', madeUp: [], failed: false }
    const { outcome, bad } = record
    const pooled = (record.pooled ?? []).map(({ path, step }) => ({ field: pathText(path), step }))
    return {
      ...base,
      kind: record.skipped !== undefined ? 'skipped' : record.classification!.kind,
      ...(record.input === undefined ? {} : { sent: asJson(record.input) }),
      ...(outcome ? { got: outcome.threw ? { error: thrownText(outcome.error) } : asJson(record.output) } : {}),
      ...(record.ms === undefined ? {} : { ms: Math.round(record.ms * 100) / 100 }),
      ...(record.skipped === undefined ? {} : { reason: record.skipped }),
      madeUp: record.input === undefined ? [] : madeUp(flow.steps[planned.step - 1]!.template, record.input),
      ...(pooled.length ? { pooled } : {}),
      ...(bad
        ? {
            bad: {
              sent: asJson(bad.input),
              ...(bad.classification ? { kind: bad.classification.kind } : {}),
              path: pathText(bad.path),
            },
          }
        : {}),
      failed: record === failing,
    }
  })
}

/** Calls `listener` with each event, ignoring what it throws, so a broken view can't fail a check */
export function emitter(listener: ((event: FlowEvent) => void) | undefined): (event: FlowEvent) => void {
  if (!listener) return () => {}
  let warned = false
  return (event) => {
    try {
      listener(event)
    } catch (error) {
      if (!warned) console.warn(`zodzilla: onEvent threw, and will be ignored: ${String(error)}`)
      warned = true
    }
  }
}

/** What a flow's steps did, across its runs */
export interface FlowStats {
  runs: number
  /** Why it made fewer runs than planned, if it did */
  partial?: string
  steps: StepStats[]
}

export interface StepStats {
  step: number
  endpoint: string
  as: string
  expect: Expectation
  /** How its calls classified */
  outcomes: OutcomeCounts
  /** Runs it didn't get to run in */
  skipped: number
  /** Why, each reason once */
  skippedBecause: string[]
  /** With invalidAt, how the bad input it got classified */
  badInput?: OutcomeCounts
}

// Enough reasons to see what's going on, without listing one for every run
const MAX_REASONS = 5

function actorsOf(options: FlowOptions): ActorRef[] {
  const actors = Object.entries(options.actors ?? { anyone: undefined }).map(([name, context]) => ({ name, context }))
  if (!actors.length) throw new ZodzillaError('actors needs at least one actor')
  return actors
}

/** Each step's actor, checked against the actors */
function actorNames(flow: Flow, actors: readonly ActorRef[]): string[] {
  const names = actors.map((actor) => actor.name)
  return flow.steps.map((step, i) => {
    const name = step.as ?? names[0]!
    if (!names.includes(name)) {
      throw new ZodzillaError(
        `${flow.name}: step ${i + 1} (${step.endpoint.name}) is as '${name}', which isn't one of the actors: ` +
          `${names.join(', ')}${nameOthers(actors)}`,
      )
    }
    return name
  })
}

const nameOthers = (actors: readonly ActorRef[]) =>
  actors.length === 1 && actors[0]!.name === 'anyone' ? '. Pass actors in the options to name others' : ''

/**
 * Plans for runs of a flow, as plain data: each step's input, made afresh for each plan, with references to
 * earlier steps written as { $ref: { step, path } }. The same seed gives the same plans, so a plan can run
 * against two builds and give records to compare
 */
export function planFlow(flow: Flow, options: FlowOptions = {}): fc.Arbitrary<FlowPlan> {
  if (!Array.isArray(flow?.steps)) throw new ZodzillaError('planFlow needs a flow, as zz.flow makes')
  return plansFor(flow, options, actorsOf(options))
}

/** Plans for a flow: every step's input, made afresh for each run */
function plansFor(flow: Flow, options: FlowOptions, actors: readonly ActorRef[]): fc.Arbitrary<FlowPlan> {
  const as = actorNames(flow, actors)
  const pool = poolFrom(options.idPool)
  const { invalidAt } = options
  if (invalidAt !== undefined && invalidAt !== 'last' && invalidAt !== 'each') {
    throw new ZodzillaError(`invalidAt should be 'last' or 'each', not ${JSON.stringify(invalidAt)}`)
  }
  const last = flow.steps.length - 1
  const inputs = flow.steps.map((step, i) =>
    inputsFor(
      flow.name,
      step,
      `step ${i + 1} (${step.endpoint.name})`,
      options,
      pool,
      invalidAt === 'each' || (invalidAt === 'last' && i === last),
    ),
  )
  return new Plans(flow, as, inputs, pool)
}

/** The steps whose references point to each step, directly or through other steps, by index */
function dependentsOf(flow: Flow): Set<number>[] {
  const dependents = flow.steps.map(() => new Set<number>())
  flow.steps.forEach((step, j) => {
    // A step's references only point back, so whatever i depends on is known by now
    for (const i of refsIn(step.template)) {
      for (const [k, theirs] of dependents.entries()) if (k === i || theirs.has(i)) theirs.add(j)
    }
  })
  return dependents
}

/**
 * A flow from code as a spec: its steps, their actors and expectations, and the fields they fix, with references
 * as { $ref } and fields made by zz.gen left out, as made up. For showing a flow, and copying it into an editor
 */
export function specOf(flow: Flow): FlowSpec {
  return {
    name: flow.name,
    steps: flow.steps.map((step) => {
      const input = specInput(step.template)
      return {
        endpoint: step.endpoint.name,
        ...(step.as === undefined ? {} : { as: step.as }),
        ...(step.expect === 'any' ? {} : { expect: step.expect }),
        ...(input === undefined ? {} : { input: input as Record<string, unknown> }),
      }
    }),
  }
}

const MADE_UP = Symbol('made up')

function specInput(template: Template): unknown {
  switch (template.kind) {
    case 'none':
      return undefined
    case 'gen':
      return MADE_UP
    case 'ref':
      return { $ref: { step: template.ref.step + 1, path: [...template.ref.path] } }
    case 'value':
      return asJson(template.value)
    case 'array':
      return template.items.map((item) => {
        const value = specInput(item)
        return value === MADE_UP ? null : value
      })
    case 'object':
      return Object.fromEntries(
        template.fields.flatMap(([key, field]) => {
          const value = specInput(field)
          return value === MADE_UP ? [] : [[key, value]]
        }),
      )
  }
}

/** Each step's shape, as a page draws a flow: who it runs as, what it expects, and the steps it refers to */
export function shapeOf(flow: Flow, defaultActor: string) {
  return flow.steps.map((step, i) => ({
    step: i + 1,
    endpoint: step.endpoint.name,
    as: step.as ?? defaultActor,
    expect: step.expect,
    after: [...new Set(refsIn(step.template))].sort((a, b) => a - b).map((n) => n + 1),
  }))
}

function refsIn(template: Template): number[] {
  switch (template.kind) {
    case 'ref':
      return [template.ref.step]
    case 'array':
      return template.items.flatMap(refsIn)
    case 'object':
      return template.fields.flatMap(([, field]) => refsIn(field))
    default:
      return []
  }
}

/**
 * How far simplifying a plan has got: which of the flow's steps it still has, each one's generated input, and
 * the stage: taking steps out, then simplifying their fields one step at a time, from `start`
 */
class Shrinking {
  constructor(
    readonly kept: readonly number[],
    readonly inputs: readonly fc.Value<unknown>[],
    readonly stage: 'remove' | 'fields' = 'remove',
    readonly start = 0,
  ) {}
}

/**
 * Plans for a flow. A failing plan simplifies by taking out steps, latest first, each with the steps that refer
 * to it, and keeps each that still fails. That leaves the failing step and what it needs, whether it needs a step
 * for its references or for what that step did. Then each step's generated fields simplify
 */
class Plans extends fc.Arbitrary<FlowPlan> {
  private readonly dependents: Set<number>[]

  constructor(
    private readonly flow: Flow,
    private readonly as: readonly string[],
    private readonly inputs: readonly fc.Arbitrary<StepInput>[],
    private readonly pool: Pool | undefined,
  ) {
    super()
    this.dependents = dependentsOf(flow)
  }

  generate(mrng: fc.Random, biasFactor: number | undefined): fc.Value<FlowPlan> {
    const inputs = this.inputs.map((arb) => arb.generate(mrng, biasFactor))
    return this.made(
      new Shrinking(
        this.flow.steps.map((_, i) => i),
        inputs,
      ),
    )
  }

  private made(at: Shrinking): fc.Value<FlowPlan> {
    const plan: FlowPlan = {
      format: 'zodzilla-flow-plan',
      version: 1,
      flow: this.flow.name,
      ...(this.pool ? { idPool: { share: this.pool.share } } : {}),
      steps: at.kept.map((i, n) => ({
        step: i + 1,
        endpoint: this.flow.steps[i]!.endpoint.name,
        as: this.as[i]!,
        expect: this.flow.steps[i]!.expect,
        ...(at.inputs[n]!.value_ as StepInput),
      })),
    }
    return new fc.Value(plan, at)
  }

  /** A pinned plan can lose steps, if it's a plan for this flow */
  canShrinkWithoutContext(value: unknown): value is FlowPlan {
    return misfitPlan(this.flow, value) === undefined
  }

  shrink(plan: FlowPlan, context: unknown): fc.Stream<fc.Value<FlowPlan>> {
    // A pinned plan's inputs have no context, so only its steps can go
    const at =
      context instanceof Shrinking
        ? context
        : new Shrinking(
            plan.steps.map((s) => s.step - 1),
            plan.steps.map(
              (s) => new fc.Value<StepInput>(s.bad ? { input: s.input, bad: s.bad } : { input: s.input }, undefined),
            ),
          )
    // Once fields stop simplifying, a step may come out that couldn't before, like one that made an id a later
    // step drew from the pool, now that the draw has simplified to another step's
    const fields = this.fields(at)
    return at.stage === 'remove' ? this.removals(at).join(fields) : fields.join(this.removals(at))
  }

  /** The plan without each step and the steps that depend on it, latest first */
  private removals({ kept, inputs }: Shrinking): fc.Stream<fc.Value<FlowPlan>> {
    return fc.Stream.of(...[...kept.keys()].reverse()).flatMap((n) => {
      const gone = this.dependents[kept[n]!]!
      const keep = [...kept.keys()].filter((m) => m !== n && !gone.has(kept[m]!))
      if (!keep.length) return fc.Stream.nil()
      return fc.Stream.of(
        this.made(
          new Shrinking(
            keep.map((m) => kept[m]!),
            keep.map((m) => inputs[m]!),
          ),
        ),
      )
    })
  }

  /** The plan with one step's input simplified, in turn from `start` */
  private fields({ kept, inputs, start }: Shrinking): fc.Stream<fc.Value<FlowPlan>> {
    return fc.Stream.of(...[...kept.keys()].slice(start)).flatMap((n) => {
      const arb = this.inputs[kept[n]!]!
      const input = inputs[n]!
      if (input.context === undefined && !arb.canShrinkWithoutContext(input.value_)) return fc.Stream.nil()
      return arb
        .shrink(input.value_ as StepInput, input.context)
        .map((simpler) =>
          this.made(new Shrinking(kept, [...inputs.slice(0, n), simpler, ...inputs.slice(n + 1)], 'fields', n)),
        )
    })
  }
}

/** Why `value` isn't a plan for `flow`, or undefined if it is one */
function misfitPlan(flow: Flow, value: unknown): string | undefined {
  const plan = value as Partial<FlowPlan> | undefined
  if (plan?.format !== 'zodzilla-flow-plan' || !Array.isArray(plan.steps)) {
    return "isn't a plan, as planFlow makes or a report's always test it line gives"
  }
  if (plan.flow !== flow.name) return `is a plan for '${String(plan.flow)}', not '${flow.name}'`
  let last = 0
  for (const step of plan.steps) {
    const n = (step as Partial<PlannedStep> | undefined)?.step
    const ours = typeof n === 'number' ? flow.steps[n - 1] : undefined
    if (!ours || n! <= last) return `has a step ${String(n)}, which isn't the next step of the flow`
    if (step.endpoint !== ours.endpoint.name) {
      return `: step ${n} is ${step.endpoint} in the plan, but ${ours.endpoint.name} in the flow`
    }
    last = n!
  }
  return undefined
}

// How a classification reads in a headline, and how an expectation does
const DID: Record<Classification['kind'], string> = {
  success: 'succeeded',
  denied: 'was denied',
  'not-found': 'came back not found',
  invalid: 'was turned away as invalid',
  refused: 'was refused',
  crash: 'crashed',
}
const WANTED: Record<Exclude<Expectation, 'any'>, string> = {
  success: 'succeed',
  denied: 'be denied',
  'not-found': 'come back not found',
  invalid: 'be turned away as invalid',
}

/**
 * Checks a flow: runs it with inputs made afresh each time, and fails when a step crashes on valid input,
 * tries to reach the network, or doesn't classify as it expects. Resolves to what each step did
 */
export async function checkFlow(flow: Flow, options: FlowOptions = {}): Promise<FlowStats> {
  const callSite = frames(new Error())
  if (!Array.isArray(flow?.steps)) throw new ZodzillaError('checkFlow needs a flow, as zz.flow makes')
  const actors = actorsOf(options)
  const plans = plansFor(flow, options, actors)
  const examples = (options.examples ?? []).map((example, i) => pinned(flow, untag(example), i, actors))
  const guard = options.offline === false ? undefined : await Offline.start(options.allowHosts)
  try {
    return await checkWith(flow, plans, examples, options, { actors, callSite, guard })
  } finally {
    await guard?.stop()
  }
}

/** An example, checked as a plan for `flow` */
function pinned(flow: Flow, example: unknown, i: number, actors: readonly ActorRef[]): FlowPlan {
  const wrong = misfitPlan(flow, example)
  if (wrong !== undefined)
    throw new ZodzillaError(`${flow.name}: examples[${i}]${wrong.startsWith(':') ? '' : ' '}${wrong}`)
  const plan = example as FlowPlan
  const names = actors.map((actor) => actor.name)
  const stranger = plan.steps.find((step) => !names.includes(step.as))
  if (stranger) {
    throw new ZodzillaError(
      `${flow.name}: examples[${i}]: step ${stranger.step} is as '${stranger.as}', which isn't one of the actors: ` +
        names.join(', '),
    )
  }
  return plan
}

async function checkWith(
  flow: Flow,
  plans: fc.Arbitrary<FlowPlan>,
  examples: FlowPlan[],
  options: FlowOptions,
  { actors, callSite, guard }: { actors: readonly ActorRef[]; callSite: string[]; guard: Offline | undefined },
): Promise<FlowStats> {
  const settings: Settings = {
    subject: flow.name,
    callSite,
    ...fromEnvironment(flow.name, options),
    maxShrinks: options.maxShrinks,
    maxFailures: maxFailuresFrom(options.maxFailures),
    deadline: options.budgetMs === undefined ? undefined : Date.now() + options.budgetMs,
    // Taking a step out can make a later one fail some other way, like a step that needed it coming back not found
    sameFailure: true,
  }
  const emit = emitter(options.onEvent)
  let run = 0
  settings.onTry = (shrinking) => emit({ type: 'run', flow: flow.name, run: ++run, shrinking })
  emit({
    type: 'flow',
    flow: flow.name,
    steps: flow.steps.map((step, i) => ({
      step: i + 1,
      endpoint: step.endpoint.name,
      as: step.as ?? actors[0]!.name,
      expect: step.expect,
      after: [...new Set(refsIn(step.template))].sort((a, b) => a - b).map((n) => n + 1),
    })),
  })
  const found = new Failures(settings)
  const stats: StepStats[] = flow.steps.map((step, i) => ({
    step: i + 1,
    endpoint: step.endpoint.name,
    as: step.as ?? actors[0]!.name,
    expect: step.expect,
    outcomes: newCounts(),
    skipped: 0,
    skippedBecause: [],
    ...(options.invalidAt === 'each' || (options.invalidAt === 'last' && i === flow.steps.length - 1)
      ? { badInput: newCounts() }
      : {}),
  }))
  const byName = new Map(actors.map((actor) => [actor.name, actor]))
  const pool = poolFrom(options.idPool)
  const fits = (planned: PlannedStep, input: unknown) =>
    misfit(flow.steps[planned.step - 1]!.endpoint, input) === undefined
  const label = (record: StepRecord) =>
    `step ${record.step} (${record.endpoint}${actors.length > 1 ? ` as ${record.as}` : ''})`

  const execute = async (planned: PlannedStep, input: unknown, which: 'good' | 'bad'): Promise<Execution> => {
    const { endpoint } = flow.steps[planned.step - 1]!
    const wrong = which === 'good' ? misfit(endpoint, input) : undefined
    if (wrong !== undefined) return `its input didn't fit its schema once references were filled in: ${wrong}`
    const started = performance.now()
    const called = await callAs(endpoint, input, byName.get(planned.as)!, guard)
    const ms = performance.now() - started
    return { outcome: called.outcome, classification: called.classification, output: outputOf(called), ms, called }
  }

  /** Counts what a step did, and throws if it failed */
  /** Throws a failure at `record`'s step, with the trace up to it, unless it's like one already found */
  // The trace of the latest run to fail each way, which is the simplest by the time it's reported
  const traces = new Map<string, TraceStep[]>()
  const fail = (verdict: Verdict, record: StepRecord, records: readonly StepRecord[], plan: FlowPlan, at: Failed) => {
    const full = new Verdict(
      [verdict.message, '', ...trace(flow, plan, records, record, at, actors.length > 1)].join('\n'),
      {
        thrown: verdict.thrown,
        thrownBy: `Thrown by ${record.endpoint}`,
        kind: verdict.kind,
        actor: record.as,
        where: record.endpoint,
        at: flow.steps[record.step - 1]!.at,
      },
    )
    // A failure already reported doesn't end the run, so the steps after it still get checked
    if (found.counts('flow', full)) return
    traces.set(full.kind, traceSteps(flow, plan, records, record))
    throw full
  }

  const judge = (
    record: StepRecord,
    records: readonly StepRecord[],
    called: { good?: Called | undefined; bad?: Called | undefined },
    plan: FlowPlan,
  ) => {
    const counts = stats[record.step - 1]!
    emit({
      type: 'step',
      flow: flow.name,
      run,
      step: record.step,
      kind: record.skipped === undefined && record.classification ? record.classification.kind : 'skipped',
      ...(record.ms === undefined ? {} : { ms: record.ms }),
      ...(record.skipped === undefined ? {} : { reason: record.skipped }),
      ...(record.input === undefined ? {} : { sent: short(fc.stringify(record.input)) }),
      ...(record.outcome ? { got: gotBack(record) } : {}),
      ...(record.bad?.classification ? { bad: record.bad.classification.kind } : {}),
    })
    const { bad } = record
    if (bad?.classification && called.bad) {
      if (counts.badInput) tallyOutcome(counts.badInput, bad.classification)
      const verdict = turnedAway(record, bad.classification, called.bad)
      if (verdict) fail(verdict, record, records, plan, 'bad')
    }
    if (record.skipped !== undefined || !called.good) {
      counts.skipped++
      if (counts.skippedBecause.length < MAX_REASONS && !counts.skippedBecause.includes(record.skipped!)) {
        counts.skippedBecause.push(record.skipped!)
      }
      return
    }
    const classification = record.classification!
    tallyOutcome(counts.outcomes, classification)
    const verdict = failed(record, classification, called.good)
    if (verdict)
      fail(verdict, record, records, plan, verdict.kind.endsWith(`expected ${record.expect}`) ? 'expect' : 'good')
  }

  /** A failure if bad input wasn't turned away, as invalid or denied */
  const turnedAway = (record: StepRecord, classification: Classification, called: Called): Verdict | undefined => {
    const headline = `${flow.name} ${label(record)}`
    const [host] = called.reached
    if (host !== undefined) {
      return new Verdict(`${headline} tried to reach ${host}, on bad input`, { kind: `step ${record.step}: offline` })
    }
    const thrown = called.outcome.threw ? { thrown: called.outcome.error } : {}
    const { kind } = classification
    if (kind === 'invalid' || kind === 'denied') return undefined
    if (kind === 'crash') {
      return new Verdict(`${headline} crashed on bad input`, {
        ...thrown,
        kind: `step ${record.step}: bad input crash`,
      })
    }
    const did = kind === 'refused' ? `was refused (${classification.code})` : DID[kind]
    return new Verdict(`${headline} took bad input, and ${did}`, {
      ...thrown,
      kind: `step ${record.step}: bad input ${kind}`,
    })
  }

  const failed = (record: StepRecord, classification: Classification, called: Called): Verdict | undefined => {
    const headline = `${flow.name} ${label(record)}`
    const [host] = called.reached
    if (host !== undefined)
      return new Verdict(`${headline} tried to reach ${host}`, { kind: `step ${record.step}: offline` })
    const thrown = called.outcome.threw ? { thrown: called.outcome.error } : {}
    if (classification.kind === 'crash') {
      return new Verdict(`${headline} crashed on valid input`, { ...thrown, kind: `step ${record.step}: crash` })
    }
    const { expect } = record
    if (expect === 'any' || classification.kind === expect) return undefined
    const did = classification.kind === 'refused' ? `was refused (${classification.code})` : DID[classification.kind]
    return new Verdict(`${headline} ${did}, but was expected to ${WANTED[expect]}`, {
      ...thrown,
      kind: `step ${record.step}: ${classification.kind}, expected ${expect}`,
    })
  }

  const ran = await runPass(
    'flow',
    plans,
    examples,
    async (plan) => void (await play(plan, execute, judge, { isIdValue: pool?.isId, fits })),
    (plan) => ({ input: plan, rows: [], pin: planToJson(plan, { indent: 0 }) }),
    settings,
    found,
  )
  if (!found.all.length && !settings.replay) warnUnchecked(flow, stats, ran.runs)
  for (const group of found.all) {
    const step = Number(/^step (\d+):/.exec(group.kind)?.[1] ?? 0)
    const { message, replay, input } = group.failure
    emit({
      type: 'failure',
      flow: flow.name,
      step,
      headline: message.split('\n')[0]!,
      report: message,
      replay,
      plan: JSON.parse(planToJson(input as FlowPlan, { indent: 0 })),
      ...(group.error ? { error: group.error } : {}),
      ...(traces.has(group.kind) ? { trace: traces.get(group.kind) } : {}),
    })
  }
  emit({ type: 'done', flow: flow.name, passed: !found.all.length, runs: ran.runs })
  found.report()
  return {
    runs: ran.runs,
    ...(ran.interrupted ? { partial: `ran ${ran.runs} runs before running out of time` } : {}),
    steps: stats,
  }
}

/**
 * The plan's steps as a numbered trace: each one's actor, what it sent and which fields of that were made up,
 * then how it classified and what it gave back. The failing step is marked, and skipped steps say why
 */
/** What failed at a step: its call, its call's expectation, or the bad input it got */
type Failed = 'good' | 'expect' | 'bad'

function trace(
  flow: Flow,
  plan: FlowPlan,
  records: readonly StepRecord[],
  failing: StepRecord,
  failed: Failed,
  withActors: boolean,
): string[] {
  const labels = plan.steps.map((step) => `${step.step}. ${step.endpoint}`)
  const actors = plan.steps.map((step) => (withActors ? `as ${step.as}` : ''))
  const widest = (texts: string[]) => Math.max(...texts.map((text) => text.length))
  const [labelWidth, actorWidth] = [widest(labels), widest(actors)]
  const indent = ' '.repeat(2 + labelWidth + 2 + (withActors ? actorWidth + 2 : 0))
  const byStep = new Map(records.map((record) => [record.step, record]))
  return plan.steps.flatMap((step, i) => {
    const record = byStep.get(step.step)
    const head =
      `${record === failing ? '✗' : ' '} ${labels[i]!.padEnd(labelWidth)}  ` +
      (withActors ? `${actors[i]!.padEnd(actorWidth)}  ` : '')
    if (!record) return [`${head}not run`]
    const pooled = (record.pooled ?? []).map(({ path, step: from }) => [pathText(path), from] as const)
    const made = madeUp(flow.steps[step.step - 1]!.template, record.input).filter(
      (path) => !pooled.some(([taken]) => taken === path),
    )
    const listed = made.length > MAX_MADE_UP ? [...made.slice(0, MAX_MADE_UP), '…'] : made
    const notes = [
      ...(listed.length ? [`made up: ${listed.join(', ')}`] : []),
      ...pooled.map(([path, from]) => `${path} from step ${from}`),
    ]
    const { bad } = record
    // Bad input went first, so it comes first
    const before = bad
      ? [
          `${head}bad input: ${short(fc.stringify(bad.input))}   breaks ${pathText(bad.path) || 'the input'}`,
          bad.skipped !== undefined
            ? `${indent}not sent: ${bad.skipped}`
            : `${indent}${describeClass(bad.classification!)}  ${gotBack(bad)}` +
              (record === failing && failed === 'bad' ? ', expected invalid or denied' : ''),
        ]
      : []
    const own = (
      record.skipped !== undefined
        ? [`skipped: ${record.skipped}`]
        : [
            `${short(fc.stringify(record.input))}${notes.map((note) => `   ${note}`).join('')}`,
            `${describeClass(record.classification!)}  ${gotBack(record)}` +
              (record === failing && failed === 'expect' ? `, expected ${record.expect}` : ''),
          ]
    ).map((line, n) => `${n === 0 && !bad ? head : indent}${line}`)
    return [...before, ...own]
  })
}

// Enough of each value to see what it was, while keeping a trace's lines readable
const MAX_TRACE_TEXT = 160
const MAX_MADE_UP = 6

export const short = (text: string) => (text.length > MAX_TRACE_TEXT ? `${text.slice(0, MAX_TRACE_TEXT)}…` : text)

/** What a step gave back, for a trace: what it returned, a response's body or status, or what it threw */
export function gotBack({ outcome, output }: { outcome?: Outcome | undefined; output?: unknown }): string {
  if (!outcome) return ''
  if (outcome.threw) {
    const { error } = outcome
    return short(error instanceof Error ? `${errorName(error, true)}: ${error.message}` : fc.stringify(error))
  }
  if (output === undefined && isResponse(outcome.value)) return `status ${outcome.value.status}`
  return short(fc.stringify(output))
}

/** The fields of an input that the flow didn't give, so were made up, by path */
function madeUp(template: Template, input: unknown, at = ''): string[] {
  const join = (key: string) => (at ? `${at}.${key}` : key)
  switch (template.kind) {
    case 'none':
      return isPlainObject(input) ? Object.keys(input).map(join) : [at || 'all of it']
    case 'gen':
      return [at || 'all of it']
    case 'object': {
      if (!isPlainObject(input)) return []
      const fields = new Map(template.fields)
      return Object.keys(input).flatMap((key) => {
        const field = fields.get(key)
        return field ? madeUp(field, input[key], join(key)) : [join(key)]
      })
    }
    case 'array':
      return template.items.flatMap((item, i) =>
        madeUp(item, Array.isArray(input) ? input[i] : undefined, `${at}[${i}]`),
      )
    default:
      return []
  }
}

/** Warns about each step with an expectation that never got to run, since then nothing checked it */
function warnUnchecked(flow: Flow, stats: readonly StepStats[], runs: number) {
  for (const step of stats) {
    if (step.expect === 'any' || !runs || step.skipped < runs) continue
    console.warn(
      `zodzilla: ${flow.name}: step ${step.step} (${step.endpoint}) never ran, so what it expects went unchecked: ` +
        step.skippedBecause.join('; '),
    )
  }
}
