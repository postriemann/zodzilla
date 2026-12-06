import fc from 'fast-check'
import { type CheckOptions, type Outcome, causedByZod, isCrash, isTrpcError } from './check.js'
import { type Schema, accepts, issueList, ZodzillaError } from './internal.js'
import { type InvalidInput, describeInvalid, invalid } from './invalid.js'
import type { Options } from './options.js'
import { clip } from './requests.js'
import {
  type Group,
  type Note,
  type Ran,
  type Settings,
  CheckFailure,
  errorName,
  Failures,
  frames,
  fromEnvironment,
  runPass,
  Verdict,
} from './runner.js'
import { valid } from './valid.js'

/** How a call went, in terms every endpoint shares */
export type Classification =
  | { kind: 'success' }
  | { kind: 'denied' }
  | { kind: 'not-found' }
  | { kind: 'invalid' }
  | { kind: 'refused'; code: string }
  | { kind: 'crash' }

/** Who a call is made as: the actor's name, and its context from the suite's `actors`, untouched */
export interface ActorRef {
  name: string
  context: unknown
}

/** The options of zz.check that apply to one endpoint in a suite */
export type EndpointOptions = Pick<
  CheckOptions<Schema>,
  | 'numRuns'
  | 'seed'
  | 'overrides'
  | 'extraKeys'
  | 'maxRejections'
  | 'maxDepth'
  | 'maxShrinks'
  | 'maxFailures'
  | 'examples'
>

/** Something a suite checks: a name, a schema for its input, and how to call it as an actor */
export interface Endpoint {
  /** For reports, like 'orders.create' or 'POST /orders' */
  name: string
  input: Schema
  call: (input: unknown, actor: ActorRef) => unknown
  /** How to read what a call did. Default: zz.classify */
  classify?: (outcome: Outcome) => Classification
  /** Whether a call can change data. Default 'write', which is always safe to assume */
  kind?: 'read' | 'write'
  options?: EndpointOptions
}

const SUCCESS = { kind: 'success' } as const
const DENIED = { kind: 'denied' } as const
const NOT_FOUND = { kind: 'not-found' } as const
const INVALID = { kind: 'invalid' } as const
const CRASH = { kind: 'crash' } as const

/** A classification from an HTTP status: 2xx and 3xx success, 401 and 403 denied, 404 not found, and so on */
function byStatus(status: number): Classification {
  if (status < 400) return SUCCESS
  if (status === 401 || status === 403) return DENIED
  if (status === 404) return NOT_FOUND
  if (status === 400 || status === 422) return INVALID
  return status >= 500 ? CRASH : { kind: 'refused', code: String(status) }
}

// tRPC's error codes, as classifications. BAD_REQUEST is invalid input only when a ZodError caused it
const TRPC_CODES: Partial<Record<string, Classification>> = {
  UNAUTHORIZED: DENIED,
  FORBIDDEN: DENIED,
  NOT_FOUND: NOT_FOUND,
  INTERNAL_SERVER_ERROR: CRASH,
}

/** Whether a value is a fetch Response, or something shaped like one */
export const isResponse = (value: unknown): value is Response =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as Response).status === 'number' &&
  typeof (value as Response).text === 'function'

/**
 * The default classifier. A ZodError, or an error caused by one, is invalid input; a TypeError, RangeError,
 * ReferenceError or SyntaxError is a crash. An error with an HTTP status, or a tRPC error, is read by its
 * status or code, and anything else thrown is refused. A response is read by its status, and any other
 * return is a success
 */
export function classify(outcome: Outcome): Classification {
  if (!outcome.threw) return isResponse(outcome.value) ? byStatus(outcome.value.status) : SUCCESS
  const { error } = outcome
  if (isTrpcError(error)) {
    if (error.code === 'BAD_REQUEST' && causedByZod(error)) return INVALID
    return TRPC_CODES[error.code] ?? { kind: 'refused', code: error.code }
  }
  if (causedByZod(error)) return INVALID
  if (isCrash(error)) return CRASH
  const { status, statusCode } = (error ?? {}) as { status?: unknown; statusCode?: unknown }
  const code = typeof status === 'number' ? status : typeof statusCode === 'number' ? statusCode : undefined
  if (code !== undefined && code >= 400) return byStatus(code)
  return { kind: 'refused', code: errorName(error) }
}

/** What an actor may do with an endpoint: never be turned away, never get in, or either */
export type Access = 'allowed' | 'denied' | 'any'

export interface SuiteOptions extends Options {
  /** Who calls are made as, by name. Each context goes to call() untouched. Default: one actor, 'anyone' */
  actors?: Record<string, unknown>
  /**
   * What each actor may do with each endpoint. 'denied' must never get success, and 'allowed' must never get
   * denied. Default 'any'
   */
  access?: (endpoint: Endpoint, actor: string) => Access
  /** Caps the whole suite. Each endpoint gets an even share of what's left */
  budgetMs?: number
  /** Keep going after a failure, up to 10 different ones per endpoint. Default true */
  collect?: boolean
  numRuns?: number
  seed?: number
  maxShrinks?: number
}

/** Calls of each kind, for one actor */
export interface OutcomeCounts {
  success: number
  denied: number
  notFound: number
  invalid: number
  refused: Record<string, number>
  crash: number
}

export interface EndpointReport {
  name: string
  kind: 'read' | 'write'
  /** Runs made, and planned, in each pass */
  runs: { valid: Count; invalid: Count }
  /** What each actor's calls classified as */
  outcomes: Record<string, OutcomeCounts>
  /** Why it made fewer runs than planned, if it did */
  partial?: string
  /** Why it didn't run at all, if it didn't */
  skipped?: string
  /** No actor ever got success, which usually means every call stopped at "not found" */
  neverSucceeded: boolean
}

export interface Count {
  ran: number
  planned: number
}

export interface SuiteReport {
  passed: boolean
  durationMs: number
  endpoints: EndpointReport[]
}

/**
 * Checks every endpoint: good input, made as zz.check makes it, must not crash, and bad input must classify
 * as invalid or denied. Keeps going after a failure, and resolves to a report of what happened, or throws one
 * CheckFailure with every endpoint's failures
 */
export async function suite(endpoints: readonly Endpoint[], options: SuiteOptions = {}): Promise<SuiteReport> {
  const started = Date.now()
  const callSite = frames(new Error())
  const actors: ActorRef[] = Object.entries(options.actors ?? { anyone: undefined }).map(([name, context]) => ({
    name,
    context,
  }))
  if (!actors.length) throw new ZodzillaError('actors needs at least one actor')
  // A replay that names some of the endpoints runs just those
  const named = endpoints.filter((endpoint) => fromEnvironment(endpoint.name, {}).replay)
  const selected = named.length ? named : endpoints
  const reports: EndpointReport[] = []
  const found: { endpoint: Endpoint; groups: readonly Group[] }[] = []
  for (const [i, endpoint] of selected.entries()) {
    const deadline =
      options.budgetMs === undefined
        ? undefined
        : Date.now() + (started + options.budgetMs - Date.now()) / (selected.length - i)
    const { report, groups } = await checkEndpoint(endpoint, options, { actors, callSite, deadline })
    reports.push(report)
    if (groups.length) found.push({ endpoint, groups })
  }
  const report: SuiteReport = { passed: !found.length, durationMs: Date.now() - started, endpoints: reports }
  if (found.length) throw suiteFailure(found, selected.length, reports)
  return report
}

interface Run {
  actors: ActorRef[]
  callSite: string[]
  deadline: number | undefined
}

/** What a call did, with a response's body read, for reports */
interface Called {
  outcome: Outcome
  classification: Classification
  /** The body of a response the call returned */
  text?: string
}

async function callAs(endpoint: Endpoint, input: unknown, actor: ActorRef): Promise<Called> {
  let outcome: Outcome
  try {
    outcome = { threw: false, value: await endpoint.call(input, actor) }
  } catch (error) {
    outcome = { threw: true, error }
  }
  const classification = (endpoint.classify ?? classify)(outcome)
  if (outcome.threw || !isResponse(outcome.value)) return { outcome, classification }
  // Read from a copy, so a classifier or the caller can still read the response itself
  const response = outcome.value
  const text = await (typeof response.clone === 'function' ? response.clone() : response).text().catch(() => '')
  return { outcome, classification, text }
}

/** What a call gave back, as notes for a report */
function gaveBack({ outcome, text }: Called): Note[] {
  if (outcome.threw) return []
  if (text !== undefined) {
    return [
      ['status', String((outcome.value as Response).status)],
      ['response', clip(text) || '(empty)'],
    ]
  }
  return [['returned', clip(fc.stringify(outcome.value))]]
}

const describeClass = (c: Classification) => (c.kind === 'refused' ? `refused (${c.code})` : c.kind)

function tallyOutcome(counts: OutcomeCounts, c: Classification) {
  if (c.kind === 'refused') counts.refused[c.code] = (counts.refused[c.code] ?? 0) + 1
  else if (c.kind === 'not-found') counts.notFound++
  else counts[c.kind]++
}

const newCounts = (): OutcomeCounts => ({ success: 0, denied: 0, notFound: 0, invalid: 0, refused: {}, crash: 0 })

async function checkEndpoint(
  endpoint: Endpoint,
  options: SuiteOptions,
  { actors, callSite, deadline }: Run,
): Promise<{ report: EndpointReport; groups: readonly Group[] }> {
  const { name } = endpoint
  const merged = { ...options, ...endpoint.options }
  const planned = merged.numRuns ?? fc.readConfigureGlobal().numRuns ?? 100
  const environment = fromEnvironment(name, merged)
  const settings: Settings = {
    subject: name,
    callSite,
    ...environment,
    // Fixed, so each pass makes the same inputs
    seed: environment.seed ?? Date.now() ^ (Math.random() * 0x100000000),
    maxShrinks: merged.maxShrinks,
    maxFailures: merged.maxFailures ?? (options.collect === false ? 1 : 10),
    rerun: (token) => `ZODZILLA_REPLAY='${name}=${token}'`,
  }
  const found = new Failures(settings)
  const outcomes = Object.fromEntries(actors.map((actor) => [actor.name, newCounts()]))
  const report: EndpointReport = {
    name,
    kind: endpoint.kind ?? 'write',
    runs: { valid: { ran: 0, planned }, invalid: { ran: 0, planned } },
    outcomes,
    neverSucceeded: false,
  }
  const as = actors.length > 1 ? (actor: ActorRef) => `, as ${actor.name}` : () => ''
  const access = (actor: ActorRef) => options.access?.(endpoint, actor.name) ?? 'any'
  const examples = merged.examples ?? []
  const shown = (value: unknown) => ({
    input: value,
    rows: [['input', fc.stringify(value)]] as Note[],
    pin: fc.stringify(value),
  })
  // The passes still to run share what's left of the endpoint's time
  const passDeadline = (passesLeft: number) =>
    deadline === undefined ? undefined : Date.now() + (deadline - Date.now()) / passesLeft

  try {
    const goodInputs = valid(endpoint.input, merged)
    const ran = await runPass(
      'valid',
      goodInputs,
      examples.filter((e) => accepts(endpoint.input, e)),
      async (value) => {
        for (const actor of actors) {
          const called = await callAs(endpoint, value, actor)
          tallyOutcome(outcomes[actor.name]!, called.classification)
          const { kind } = called.classification
          const thrown = called.outcome.threw ? { thrown: called.outcome.error } : {}
          if (kind === 'crash') {
            throw new Verdict(`${name} crashed on valid input${as(actor)}`, {
              notes: gaveBack(called),
              ...thrown,
              kind: 'crash',
            })
          }
          const expected = access(actor)
          if (expected === 'denied' && kind === 'success') {
            throw new Verdict(`${actor.name} was let in to ${name}`, {
              notes: gaveBack(called),
              kind: `let-in: ${actor.name}`,
            })
          }
          if (expected === 'allowed' && kind === 'denied') {
            throw new Verdict(`${actor.name} was turned away from ${name}`, {
              notes: gaveBack(called),
              ...thrown,
              kind: `turned-away: ${actor.name}`,
            })
          }
        }
      },
      shown,
      { ...settings, deadline: passDeadline(2) },
      found,
    )
    report.runs.valid.ran = ran.runs

    let badRan: Ran = { runs: 0, interrupted: false }
    let badInputs: fc.Arbitrary<InvalidInput> | undefined
    try {
      badInputs = invalid(endpoint.input, merged)
    } catch (error) {
      // A schema that accepts any value has no bad input to send
      if (!(error instanceof ZodzillaError)) throw error
      report.runs.invalid.planned = 0
    }
    if (badInputs) {
      // Turning bad input away rarely depends on who's asking, so it goes to one actor: one that's allowed in
      const actor = actors.find((a) => access(a) === 'allowed') ?? actors.find((a) => access(a) === 'any') ?? actors[0]!
      badRan = await runPass(
        'invalid',
        badInputs,
        examples.filter((e) => !accepts(endpoint.input, e)).map((e) => describeInvalid(endpoint.input, e, [])),
        async (bad) => {
          const called = await callAs(endpoint, bad.value, actor)
          tallyOutcome(outcomes[actor.name]!, called.classification)
          const c = called.classification
          if (c.kind === 'invalid' || c.kind === 'denied') return
          const notes: Note[] = [['why bad', issueList(bad.issues)], ...gaveBack(called)]
          const thrown = called.outcome.threw ? { thrown: called.outcome.error } : {}
          if (c.kind === 'crash') {
            throw new Verdict(`${name} crashed on invalid input${as(actor)}`, { notes, ...thrown, kind: 'crash' })
          }
          throw new Verdict(`${name} took invalid input${as(actor)}: it classified as ${describeClass(c)}`, {
            notes,
            ...thrown,
            kind: `invalid-accepted: ${c.kind}`,
          })
        },
        (bad) => shown(bad.value),
        { ...settings, deadline: passDeadline(1) },
        found,
      )
      report.runs.invalid.ran = badRan.runs
    }
    if (ran.interrupted || badRan.interrupted) {
      report.partial =
        `ran ${ran.runs} of ${planned} good inputs and ${badRan.runs} of ${report.runs.invalid.planned} bad ` +
        'ones before running out of time'
    }
  } catch (error) {
    // Input zodzilla can't make skips this endpoint, not the suite
    if (!(error instanceof ZodzillaError)) throw error
    report.skipped = error.message
  }
  report.neverSucceeded = report.runs.valid.ran > 0 && Object.values(outcomes).every((counts) => !counts.success)
  return { report, groups: found.all }
}

/** One CheckFailure for everything a suite found, endpoint by endpoint, with what ran short or was skipped */
function suiteFailure(
  found: { endpoint: Endpoint; groups: readonly Group[] }[],
  total: number,
  reports: EndpointReport[],
): CheckFailure {
  const groups = found.flatMap((f) => f.groups)
  const first = groups[0]!
  const sections = [
    `${found.length} of ${total} endpoint${total === 1 ? '' : 's'} failed`,
    ...groups.map((group) => group.failure.message),
  ]
  const short = reports.filter((r) => r.partial).map((r) => `  ${r.name} ${r.partial}`)
  if (short.length) sections.push(['Ran short:', ...short].join('\n'))
  const skipped = reports.filter((r) => r.skipped).map((r) => `  ${r.name}: ${r.skipped}`)
  if (skipped.length) sections.push(['Skipped:', ...skipped].join('\n'))
  const failure = new CheckFailure(
    sections.join('\n\n'),
    first.failure.pass,
    first.failure.input,
    first.failure.replay,
    first.failure.thrown,
    groups.map((group) => group.failure),
  )
  failure.stack = [`${failure.name}: ${failure.message}`, ...first.location].join('\n')
  return failure
}
