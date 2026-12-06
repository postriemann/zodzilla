import fc from 'fast-check'
import { type CheckOptions, type Outcome, causedByZod, isCrash, isTrpcError } from './check.js'
import { type Schema, accepts, budgetedFilter, issueList, ZodzillaError } from './internal.js'
import { type InvalidInput, describeInvalid, invalid } from './invalid.js'
import { type Isolation, changes, idLike, mask, Redactor, translate } from './isolation.js'
import { type Links, drawIds, kindOfKey, linksOf, placeIds, resourceOf } from './links.js'
import { type IdPoolOptions, type PoolEntry, idsIn, poolFrom } from './pool.js'
import { leaked } from './leaks.js'
import { Offline } from './offline.js'
import { mixIn, type Options } from './options.js'
import { clip, parseJson } from './requests.js'
import {
  type ErrorIdentity,
  type Group,
  type Note,
  type Pass,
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
import { ArrayOf, MadeArray } from './arrays.js'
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
  /**
   * The input as the endpoint gets it, when it travels through something the schema doesn't model, like JSON or
   * a query string. Good inputs are only sent if what arrives still fits the schema, and bad ones only if it
   * still doesn't. Throwing means it can't be sent at all
   */
  received?: (input: unknown) => unknown
  /**
   * Ids a successful call gives later calls in a sequence, by kind, like { order: (out) => [out.id] }. Default:
   * the id in what it returns, of the kind its name is about, so orders.create gives an order
   */
  produces?: Links['produces']
  /**
   * Input paths that take an id from an earlier call in a sequence, and of which kind, like { orderId: 'order' }.
   * Default: a field called id takes the kind the name is about, and one ending in Id or _id the kind it names
   */
  consumes?: Links['consumes']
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
  /** One tenant attacking another's data. See Isolation */
  isolation?: Isolation
  /**
   * Stops requests to any host but loopback and allowHosts, and reports each as a failure. Default true. It
   * can't see raw sockets or child processes
   */
  offline?: boolean
  /** Hosts the code under test may reach, with offline on */
  allowHosts?: readonly string[]
  /** Caps the whole suite. Each endpoint gets an even share of what's left */
  budgetMs?: number
  /** Where the JSON report goes, whether the suite passes or fails: a file path, or a function */
  report?: { json?: string | ((report: SuiteReport) => unknown) }
  /** Keep going after a failure, up to 10 different ones per endpoint. Default true */
  collect?: boolean
  /**
   * Random runs of calls, each feeding the ids earlier calls gave into later ones, to get past "not found". On
   * when some endpoint consumes a kind of id another produces. false turns them off, and maxSteps caps a run's
   * length, default 10
   */
  sequences?: boolean | { maxSteps?: number }
  /**
   * In runs of calls, ids earlier calls returned go into later calls' id-like fields: one of the field's own kind
   * 4 times in 5, when there is one, or else a guess `share` of the time. Default on; false turns it off, and
   * with it every way ids pass from one call to the next
   */
  idPool?: boolean | IdPoolOptions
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
  /** Runs made, and planned, in each pass. `attacker` is the attacker's own pass, with isolation */
  runs: { valid: Count; invalid: Count; attacker?: Count }
  /** What each actor's calls classified as */
  outcomes: Record<string, OutcomeCounts>
  /** Why it made fewer runs than planned, if it did */
  partial?: string
  /** Why it didn't run at all, if it didn't */
  skipped?: string
  /** No actor ever got success, which usually means every call stopped at "not found" */
  neverSucceeded: boolean
  /**
   * The share of good calls that didn't stop at "not found", from 0 to 1: as single calls, and in sequences. The
   * attacker's calls aren't counted, since it means to miss
   */
  pastNotFound: Reach
}

export interface Reach {
  singleCalls?: number
  sequences?: number
}

export interface SequencesReport {
  /** Runs made, and planned: by the actors, and by the attacker in a pass of its own, with isolation */
  runs: Count
  attacker?: Count
  partial?: string
  skipped?: string
}

export interface Count {
  ran: number
  planned: number
}

/**
 * What a suite found, as zz.suite resolves to and report.json writes. `version` changes only when a field's
 * meaning changes or one goes
 */
export interface SuiteReport {
  format: 'zodzilla-suite-report'
  version: 1
  passed: boolean
  durationMs: number
  /** Each different problem once, with every endpoint it turned up in */
  groups: GroupReport[]
  endpoints: EndpointReport[]
  /** Runs of calls, when there were any */
  sequences?: SequencesReport
  /** The share of good calls across every endpoint that didn't stop at "not found" */
  pastNotFound: Reach
}

export interface GroupReport {
  /** crash, let-in, turned-away, leak, changed-victim, invalid-accepted or offline */
  class: string
  /** The first line of the report on it */
  title: string
  endpoints: string[]
  /** How many runs failed this way */
  runs: number
  /** What the error was, if one was thrown or logged, with numbers, ids and quoted text in its message taken out */
  error?: ErrorIdentity
  /** The simplest input that shows it, and how to rerun it: ZODZILLA_REPLAY='<endpoint>=<replay>' */
  repro: { endpoint: string; actor?: string; input: unknown; replay: string }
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
  const guard = options.offline === false ? undefined : await Offline.start(options.allowHosts)
  try {
    return await suiteWith(endpoints, options, { started, callSite, actors, guard })
  } finally {
    await guard?.stop()
  }
}

async function suiteWith(
  endpoints: readonly Endpoint[],
  options: SuiteOptions,
  {
    started,
    callSite,
    actors,
    guard,
  }: { started: number; callSite: string[]; actors: ActorRef[]; guard: Offline | undefined },
): Promise<SuiteReport> {
  const redactor = new Redactor()
  // The suite's own setup, like seeding, isn't what the guard is for
  const outside = <T>(fn: () => T | Promise<T>) => (guard ? guard.outside(fn) : Promise.resolve(fn()))
  const isolation = options.isolation && (await isolate(options.isolation, actors, redactor, outside))
  // A replay that names some of the endpoints runs just those, single calls and runs of calls alike
  const named = endpoints.filter((endpoint) => fromEnvironment(endpoint.name, {}).replay)
  const selected = named.length ? named : endpoints
  const flows = new Map(endpoints.map((endpoint) => [endpoint, linksOf(endpoint)]))
  const withSequences = options.sequences !== false && linked(flows)
  // Runs of calls get as much time as the endpoints do on their own
  const shares = selected.length * (withSequences ? 2 : 1)
  const share = (done: number) =>
    options.budgetMs === undefined
      ? undefined
      : Date.now() + (started + options.budgetMs - Date.now()) / (shares - done)
  const reports: EndpointReport[] = []
  const found: { endpoint: { name: string }; groups: readonly Group[] }[] = []
  const reach = new Map<string, Tally>()
  for (const [i, endpoint] of selected.entries()) {
    const run = { actors, callSite, deadline: share(i), isolation, guard }
    const { report, groups, good } = await checkEndpoint(endpoint, options, run)
    reports.push(report)
    reach.set(endpoint.name, good)
    if (groups.length) found.push({ endpoint, groups })
  }
  let sequences: SequencesReport | undefined
  let sequenceReach = new Map<string, Tally>()
  if (withSequences) {
    const run = {
      actors,
      callSite,
      deadline: options.budgetMs === undefined ? undefined : started + options.budgetMs,
      isolation,
      guard,
    }
    const only = named.length ? new Set(named.map((endpoint) => endpoint.name)) : undefined
    const checked = await checkSequences(endpoints, flows, options, run, only)
    sequences = checked.report
    if (checked.groups.length) found.push({ endpoint: { name: SEQUENCES }, groups: checked.groups })
    sequenceReach = checked.reach
    for (const report of reports)
      Object.assign(report.pastNotFound, defined('sequences', ratio(sequenceReach.get(report.name))))
  }
  const totals = (pick: (name: string) => Tally | undefined) =>
    ratio(
      [...reach.keys()]
        .map(pick)
        .reduce<Tally>(
          (all, t) => ({ calls: all.calls + (t?.calls ?? 0), notFound: all.notFound + (t?.notFound ?? 0) }),
          {
            calls: 0,
            notFound: 0,
          },
        ),
    )
  const merged = mergeGroups(found, redactor)
  const report: SuiteReport = {
    format: 'zodzilla-suite-report',
    version: 1,
    passed: !merged.length,
    durationMs: Date.now() - started,
    groups: merged.map(groupReport),
    endpoints: reports,
    ...(sequences ? { sequences } : {}),
    pastNotFound: {
      ...defined(
        'singleCalls',
        totals((name) => reach.get(name)),
      ),
      ...(sequences
        ? defined(
            'sequences',
            totals((name) => sequenceReach.get(name)),
          )
        : {}),
    },
  }
  const { json } = options.report ?? {}
  if (typeof json === 'function') await json(report)
  else if (json !== undefined)
    await (await import('node:fs/promises')).writeFile(json, `${JSON.stringify(report, null, 2)}\n`)
  if (merged.length) throw suiteFailure(merged, selected.length, reports, sequences)
  return report
}

/**
 * Whether runs of calls are worth making: something makes a kind of id without needing one, like orders.create
 * or a list, and something else takes that kind
 */
export function linked(flows: ReadonlyMap<Endpoint, Links>): boolean {
  return [...flows].some(([maker, made]) =>
    Object.keys(made.produces).some(
      (kind) =>
        !Object.values(made.consumes).includes(kind) &&
        [...flows].some(([taker, takes]) => taker !== maker && Object.values(takes.consumes).includes(kind)),
    ),
  )
}

/** What reports call a suite's runs of calls */
const SEQUENCES = 'sequences'

/** Good calls, and how many stopped at "not found" */
export interface Tally {
  calls: number
  notFound: number
}

/** The share of good calls past "not found", to three places, if there were any */
export const ratio = (tally: Tally | undefined) =>
  tally?.calls ? Math.round((1 - tally.notFound / tally.calls) * 1000) / 1000 : undefined

const defined = <K extends string>(key: K, value: number | undefined) =>
  (value === undefined ? {} : { [key]: value }) as Partial<Record<K, number>>

/** A problem found in one or more endpoints: the same kind of failure, and for an error, the same error */
export interface Merged {
  kind: string
  error: ErrorIdentity | undefined
  actor: string | undefined
  endpoints: string[]
  runs: number
  /** The first endpoint's failure, with secrets masked, to show */
  failure: CheckFailure
  location: string[]
}

/** Each endpoint's groups, merged across endpoints, with secrets masked everywhere a test runner might print */
export function mergeGroups(
  found: { endpoint: { name: string }; groups: readonly Group[] }[],
  redactor: Redactor,
): Merged[] {
  const clean = (failure: CheckFailure) => {
    const copy = new CheckFailure(
      redactor.text(failure.message),
      failure.pass,
      redactor.value(failure.input),
      failure.replay,
      redactor.value(failure.thrown),
    )
    copy.stack = redactor.text(failure.stack ?? '')
    return copy
  }
  const merged = new Map<string, Merged>()
  for (const { endpoint, groups } of found) {
    for (const group of groups) {
      const { kind, error } = group
      const where = group.where ?? endpoint.name
      const key = [kind, error?.name, error?.message, error?.frame].join('\n')
      const known = merged.get(key)
      if (known) {
        if (!known.endpoints.includes(where)) known.endpoints.push(where)
        known.runs += group.runs
        continue
      }
      merged.set(key, {
        kind,
        error,
        actor: group.actor,
        endpoints: [where],
        runs: group.runs,
        failure: clean(group.failure),
        location: group.location,
      })
    }
  }
  return [...merged.values()]
}

const groupReport = (merged: Merged): GroupReport => ({
  class: merged.kind.split(':')[0]!,
  title: merged.failure.message.split('\n')[0]!,
  endpoints: merged.endpoints,
  runs: merged.runs,
  ...(merged.error ? { error: merged.error } : {}),
  repro: {
    endpoint: merged.endpoints[0]!,
    ...(merged.actor === undefined ? {} : { actor: merged.actor }),
    input: jsonable(merged.failure.input),
    replay: merged.failure.replay,
  },
})

/** A value as JSON can carry it: BigInts as text, maps and sets as lists */
function jsonable(value: unknown): unknown {
  const text = JSON.stringify(value, (_, item: unknown) =>
    typeof item === 'bigint'
      ? `${item}n`
      : item instanceof Map
        ? [...item]
        : item instanceof Set
          ? [...item]
          : typeof item === 'symbol' || typeof item === 'function'
            ? String(item)
            : item,
  )
  return text === undefined ? null : JSON.parse(text)
}

const listed = (names: string[]) =>
  names.length === 1 ? names[0]! : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`

export interface Run {
  actors: ActorRef[]
  callSite: string[]
  deadline: number | undefined
  isolation: Isolated | undefined
  guard: Offline | undefined
  /** Told of each try at a run, and each call in one, for a live view */
  observe?: {
    onTry?: (shrinking: boolean) => void
    onCall?: (endpoint: Endpoint, called: Called, input: unknown, ms: number) => void
  }
}

/** Isolation settings checked, with the victim's ids and secrets as of the last seed */
interface Isolated extends Isolation {
  attackerRef: ActorRef
  victimRef: ActorRef
  /** The victim's ids and secrets, as of the last seed */
  victimNow: { ids: unknown[]; secrets: string[] }
  /** Runs seed, then reads the victim's ids and secrets again */
  reseed: () => Promise<{ ids: unknown[]; secrets: string[] }>
}

// The victim's ids go into id-like fields this much of the time: with a handful of ids of different kinds, the
// right one turns up in about one run in 20, and made-up ids still make up most of the rest
const FOREIGN_SHARE = 0.25

/** Checks isolation's actors, seeds, and reads the victim's ids and secrets */
async function isolate(
  isolation: Isolation,
  actors: ActorRef[],
  redactor: Redactor,
  outside: <T>(fn: () => T | Promise<T>) => Promise<T>,
): Promise<Isolated> {
  const names = actors.map((actor) => actor.name)
  for (const role of ['attacker', 'victim'] as const) {
    if (!names.includes(isolation[role])) {
      throw new ZodzillaError(
        `isolation.${role} is '${isolation[role]}', which isn't one of the actors: ${names.join(', ')}`,
      )
    }
  }
  if (isolation.attacker === isolation.victim)
    throw new ZodzillaError('isolation needs an attacker and a victim who differ')
  const { seed, foreignIds, secrets, snapshot } = isolation
  const isolated: Isolated = {
    ...isolation,
    ...(seed ? { seed: () => outside(seed) } : {}),
    snapshot: () => outside(snapshot),
    attackerRef: actors.find((actor) => actor.name === isolation.attacker)!,
    victimRef: actors.find((actor) => actor.name === isolation.victim)!,
    victimNow: { ids: [], secrets: [] },
    reseed: async () => {
      if (seed) await outside(seed)
      isolated.victimNow = {
        ids: [...((foreignIds && (await outside(foreignIds))) ?? [])],
        secrets: [...((secrets && (await outside(secrets))) ?? [])],
      }
      redactor.add(isolated.victimNow.secrets)
      return isolated.victimNow
    },
  }
  await isolated.reseed()
  return isolated
}

/** What a call did, with a response's body read, for reports */
export interface Called {
  outcome: Outcome
  classification: Classification
  /** The body of a response the call returned */
  text?: string
  /** The headers of a response the call returned */
  headers?: Record<string, string>
  /** Hosts the call tried to reach, with offline on */
  reached: string[]
}

export async function callAs(endpoint: Endpoint, input: unknown, actor: ActorRef, guard?: Offline): Promise<Called> {
  let outcome: Outcome
  guard?.take()
  try {
    outcome = { threw: false, value: await endpoint.call(input, actor) }
  } catch (error) {
    outcome = { threw: true, error }
  }
  const reached = guard?.take() ?? []
  const classification = (endpoint.classify ?? classify)(outcome)
  if (outcome.threw || !isResponse(outcome.value)) return { outcome, classification, reached }
  // Read from a copy, so a classifier or the caller can still read the response itself
  const response = outcome.value
  const text = await (typeof response.clone === 'function' ? response.clone() : response).text().catch(() => '')
  const headers = response.headers ? Object.fromEntries(response.headers) : {}
  return { outcome, classification, text, headers, reached }
}

/** What a call returned: a response's body as JSON, if it is, or the value itself */
export function outputOf({ outcome, text }: Called): unknown {
  if (outcome.threw) return undefined
  if (text === undefined) return outcome.value
  const json = parseJson(text)
  return json.ok ? json.value : undefined
}

/** What came back from a call, to look in for secrets */
const cameBack = ({ outcome, text, headers }: Called) =>
  outcome.threw ? outcome.error : text !== undefined ? { text, headers } : outcome.value

/** What a call gave back, as notes for a report */
export function gaveBack({ outcome, text }: Called): Note[] {
  if (outcome.threw) return []
  if (text !== undefined) {
    return [
      ['status', String((outcome.value as Response).status)],
      ['response', clip(text) || '(empty)'],
    ]
  }
  return [['returned', clip(fc.stringify(outcome.value))]]
}

export const describeClass = (c: Classification) => (c.kind === 'refused' ? `refused (${c.code})` : c.kind)

export function tallyOutcome(counts: OutcomeCounts, c: Classification) {
  if (c.kind === 'refused') counts.refused[c.code] = (counts.refused[c.code] ?? 0) + 1
  else if (c.kind === 'not-found') counts.notFound++
  else counts[c.kind]++
}

export const newCounts = (): OutcomeCounts => ({
  success: 0,
  denied: 0,
  notFound: 0,
  invalid: 0,
  refused: {},
  crash: 0,
})

/**
 * Good inputs for an endpoint, kept to those that still fit its schema once they reach it, if it says how
 * they travel
 */
export function goodFor(endpoint: Endpoint, arb: fc.Arbitrary<unknown>, budget: number): fc.Arbitrary<unknown> {
  const { received } = endpoint
  if (!received) return arb
  return budgetedFilter(
    arb,
    (value) => {
      try {
        return accepts(endpoint.input, received(value))
      } catch {
        return false
      }
    },
    budget,
    () =>
      `Couldn't make good input for ${endpoint.name} that stays good on its way there: ${budget} in a row ` +
      "stopped fitting the schema once received. That usually means it uses something the way in can't carry",
  )
}

/** Bad inputs for an endpoint, kept to those that are still bad once they reach it */
function badFor(endpoint: Endpoint, arb: fc.Arbitrary<InvalidInput>, budget: number): fc.Arbitrary<InvalidInput> {
  const { received } = endpoint
  if (!received) return arb
  return budgetedFilter(
    arb,
    (bad) => {
      try {
        return !accepts(endpoint.input, received(bad.value))
      } catch {
        // Can't be sent at all, which is bad enough
        return true
      }
    },
    budget,
    () => `Couldn't make bad input for ${endpoint.name} that stays bad on its way there`,
  )
}

/** The checks every call on good input gets, for one endpoint: the network, crashes, access, and leaks */
function checksFor(endpoint: Endpoint, options: SuiteOptions, actors: ActorRef[], isolation: Isolated | undefined) {
  const { name } = endpoint
  const as = actors.length > 1 ? (actor: ActorRef) => `, as ${actor.name}` : () => ''
  const access = (actor: ActorRef) => options.access?.(endpoint, actor.name) ?? 'any'
  const attacker = isolation?.attackerRef

  /** Throws if the attacker got back one of the victim's secrets that it didn't send itself */
  const noLeaks = (called: Called, actor: ActorRef, input: unknown) => {
    if (!isolation || actor !== attacker) return
    const secret = leaked(isolation.victimNow.secrets, cameBack(called), input)
    if (secret === undefined) return
    throw new Verdict(`${name} returned the victim's secret "${mask(secret as string)}" to ${actor.name}`, {
      notes: gaveBack(called),
      ...(called.outcome.threw ? { thrown: called.outcome.error } : {}),
      kind: `leak: ${actor.name}`,
      actor: actor.name,
    })
  }

  /** Throws if a call tried to reach the network */
  const stayedOffline = (called: Called, actor: ActorRef) => {
    const [host] = called.reached
    if (host !== undefined) {
      throw new Verdict(`${name} tried to reach ${host}${as(actor)}`, { kind: `offline: ${host}`, actor: actor.name })
    }
  }

  /** Throws if a call on good input reached the network, crashed, broke what access expects, or leaked */
  const judge = (called: Called, actor: ActorRef, input: unknown) => {
    stayedOffline(called, actor)
    const { kind } = called.classification
    const thrown = called.outcome.threw ? { thrown: called.outcome.error } : {}
    if (kind === 'crash') {
      throw new Verdict(`${name} crashed on valid input${as(actor)}`, {
        notes: gaveBack(called),
        ...thrown,
        kind: 'crash',
        actor: actor.name,
      })
    }
    const expected = access(actor)
    if (expected === 'denied' && kind === 'success') {
      throw new Verdict(`${actor.name} was let in to ${name}`, {
        notes: gaveBack(called),
        kind: `let-in: ${actor.name}`,
        actor: actor.name,
      })
    }
    if (expected === 'allowed' && kind === 'denied') {
      throw new Verdict(`${actor.name} was turned away from ${name}`, {
        notes: gaveBack(called),
        ...thrown,
        kind: `turned-away: ${actor.name}`,
        actor: actor.name,
      })
    }
    noLeaks(called, actor, input)
  }

  return { noLeaks, stayedOffline, judge }
}

async function checkEndpoint(
  endpoint: Endpoint,
  options: SuiteOptions,
  { actors, callSite, deadline, isolation, guard }: Run,
): Promise<{ report: EndpointReport; groups: readonly Group[]; good: Tally }> {
  const { name } = endpoint
  const merged = { ...options, ...endpoint.options }
  // Good calls, for how many got past "not found"
  const good: Tally = { calls: 0, notFound: 0 }
  const countGood = (called: Called) => {
    good.calls++
    if (called.classification.kind === 'not-found') good.notFound++
  }
  // Generation options with the victim's ids mixed into id-like fields
  const making = (ids: unknown[]) =>
    isolation && ids.length
      ? {
          ...merged,
          overrides: [...(merged.overrides ?? []), mixIn(isolation.idLike ?? idLike, ids, { share: FOREIGN_SHARE })],
        }
      : merged
  const attacker = isolation?.attackerRef
  // The attacker gets a pass of its own, with the victim's ids in its inputs, and where calls can change data,
  // between two snapshots of the victim's data. The other actors get the same inputs without them
  const ownPass = attacker !== undefined
  const watchesData = ownPass && (endpoint.kind ?? 'write') === 'write'
  const shared = ownPass ? actors.filter((actor) => actor !== attacker) : actors
  const planned = merged.numRuns ?? fc.readConfigureGlobal().numRuns ?? 100
  const budget = merged.maxRejections ?? 1000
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
    pastNotFound: {},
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
  const passes = ownPass ? 3 : 2
  const goodExamples = examples.filter((e) => accepts(endpoint.input, e))

  const { noLeaks, stayedOffline, judge } = checksFor(endpoint, options, actors, isolation)

  try {
    let ran: Ran = { runs: 0, interrupted: false }
    if (shared.length) {
      ran = await runPass(
        'valid',
        goodFor(endpoint, valid(endpoint.input, merged), budget),
        goodExamples,
        async (value) => {
          for (const actor of shared) {
            const called = await callAs(endpoint, value, actor, guard)
            tallyOutcome(outcomes[actor.name]!, called.classification)
            countGood(called)
            judge(called, actor, value)
          }
        },
        shown,
        { ...settings, deadline: passDeadline(passes) },
        found,
      )
    } else {
      report.runs.valid.planned = 0
    }
    report.runs.valid.ran = ran.runs

    let badRan: Ran = { runs: 0, interrupted: false }
    let badInputs: fc.Arbitrary<InvalidInput> | undefined
    try {
      badInputs = badFor(endpoint, invalid(endpoint.input, merged), budget)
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
          const called = await callAs(endpoint, bad.value, actor, guard)
          tallyOutcome(outcomes[actor.name]!, called.classification)
          stayedOffline(called, actor)
          noLeaks(called, actor, bad.value)
          const c = called.classification
          if (c.kind === 'invalid' || c.kind === 'denied') return
          const notes: Note[] = [['why bad', issueList(bad.issues)], ...gaveBack(called)]
          const thrown = called.outcome.threw ? { thrown: called.outcome.error } : {}
          if (c.kind === 'crash') {
            throw new Verdict(`${name} crashed on invalid input${as(actor)}`, {
              notes,
              ...thrown,
              kind: 'crash',
              actor: actor.name,
            })
          }
          throw new Verdict(`${name} took invalid input${as(actor)}: it classified as ${describeClass(c)}`, {
            notes,
            ...thrown,
            kind: `invalid-accepted: ${c.kind}`,
            actor: actor.name,
          })
        },
        (bad) => shown(bad.value),
        { ...settings, deadline: passDeadline(passes - 1) },
        found,
      )
      report.runs.invalid.ran = badRan.runs
    }

    let attackerRan: Ran = { runs: 0, interrupted: false }
    if (ownPass) {
      attackerRan = await attack(
        endpoint,
        isolation!,
        {
          making,
          goodExamples,
          shown,
          settings: { ...settings, deadline: passDeadline(1) },
          found,
          outcomes,
          judge,
          guard,
          watchesData,
          budget,
        },
        deadline,
      )
      report.runs.attacker = { ran: attackerRan.runs, planned }
    }
    if (ran.interrupted || badRan.interrupted || attackerRan.interrupted) {
      const attackerPart = ownPass ? `, ${attackerRan.runs} of ${planned} as the attacker,` : ''
      report.partial =
        `ran ${ran.runs} of ${report.runs.valid.planned} good inputs${attackerPart} and ${badRan.runs} of ` +
        `${report.runs.invalid.planned} bad ones before running out of time`
    }
  } catch (error) {
    // Input zodzilla can't make skips this endpoint, not the suite
    if (!(error instanceof ZodzillaError)) throw error
    report.skipped = error.message
  }
  report.neverSucceeded = report.runs.valid.ran > 0 && Object.values(outcomes).every((counts) => !counts.success)
  Object.assign(report.pastNotFound, defined('singleCalls', ratio(good)))
  return { report, groups: found.all, good }
}

/**
 * The attacker's own pass on an endpoint: on freshly seeded data, the same inputs as the other actors got,
 * with the victim's ids mixed in. On an endpoint that can write, if the victim's snapshot changed by the end,
 * it replays the pass call by call, seeding before each, to find and simplify the first call that changes it
 */
async function attack(
  endpoint: Endpoint,
  isolation: Isolated,
  pass: {
    making: (ids: unknown[]) => Options
    goodExamples: unknown[]
    shown: (value: unknown) => { input: unknown; rows: Note[]; pin: string }
    settings: Settings
    found: Failures
    outcomes: Record<string, OutcomeCounts>
    judge: (called: Called, actor: ActorRef, input: unknown) => void
    guard: Offline | undefined
    /** Whether to compare the victim's data before and after: not on reads */
    watchesData: boolean
    budget: number
  },
  deadline: number | undefined,
): Promise<Ran> {
  const { name } = endpoint
  const { attackerRef: attacker, victim } = isolation
  const { settings, found } = pass
  const fresh = await isolation.reseed()
  const inputs = goodFor(endpoint, valid(endpoint.input, pass.making(fresh.ids)), pass.budget)
  const before = pass.watchesData ? await isolation.snapshot() : undefined
  const ran = await runPass(
    'attacker',
    inputs,
    pass.goodExamples,
    async (value) => {
      const called = await callAs(endpoint, value, attacker, pass.guard)
      tallyOutcome(pass.outcomes[attacker.name]!, called.classification)
      pass.judge(called, attacker, value)
    },
    pass.shown,
    settings,
    found,
  )
  if (!pass.watchesData) return ran
  const changed = changes(before, await isolation.snapshot())
  if (!changed.length && settings.replay?.pass !== 'isolation') return ran

  // Inputs were made with the ids of the seed before the pass. A reseed may make new ones, so each input gets
  // the new ids, in the same places
  const now = (value: unknown) => translate(value, fresh.ids, isolation.victimNow.ids)
  let previous: unknown
  const culprit = await runPass(
    'isolation',
    inputs,
    [],
    async (value) => {
      if (isolation.seed) await isolation.reseed()
      const start = isolation.seed || previous === undefined ? await isolation.snapshot() : previous
      await callAs(endpoint, now(value), attacker, pass.guard)
      const end = (previous = await isolation.snapshot())
      const lines = changes(start, end)
      if (lines.length) {
        throw new Verdict(`${attacker.name}'s call to ${name} changed ${victim}'s data`, {
          notes: lines.map((line, i): Note => [i ? '' : 'changed', line]),
          kind: 'changed-victim',
          actor: attacker.name,
        })
      }
    },
    (value) => pass.shown(now(value)),
    { ...settings, deadline },
    found,
  )
  if (changed.length && !found.has('isolation') && !found.full) {
    // No one call changed it again on its own: without a seed to start from, a call that makes the same change
    // twice changes nothing the second time. Report the pass as a whole
    const why = isolation.seed
      ? culprit.interrupted
        ? 'and time ran out before finding which call did it'
        : 'but no one call did it again on its own'
      : "and without isolation.seed, zodzilla can't put the data back to find which call did it"
    const failure = new CheckFailure(
      [
        `${attacker.name}'s calls to ${name} changed ${victim}'s data, ${why}`,
        '',
        ...changed.map((line, i) => `  ${(i ? '' : 'changed').padEnd(16)} ${line}`),
      ].join('\n'),
      'isolation',
      undefined,
      '',
    )
    found.add({
      pass: 'isolation',
      signature: 'changed-victim',
      kind: 'changed-victim',
      actor: attacker.name,
      failure,
      location: settings.callSite,
      runs: 1,
    })
  }
  return ran
}

/** One CheckFailure for everything a suite found, a section for each problem, with what ran short or was skipped */
export function suiteFailure(
  merged: Merged[],
  total: number,
  reports: EndpointReport[],
  sequences: SequencesReport | undefined,
): CheckFailure {
  const first = merged[0]!
  const failed = new Set(merged.flatMap((m) => m.endpoints)).size
  const sections = [
    `${failed} of ${total} endpoint${total === 1 ? '' : 's'} failed`,
    ...merged.map(
      (m, i) =>
        `${i + 1} of ${merged.length}, in ${listed(m.endpoints)} (${m.runs} run${m.runs === 1 ? '' : 's'}):\n` +
        m.failure.message,
    ),
  ]
  const short = reports.filter((r) => r.partial).map((r) => `  ${r.name} ${r.partial}`)
  if (sequences?.partial) short.push(`  ${SEQUENCES} ${sequences.partial}`)
  if (short.length) sections.push(['Ran short:', ...short].join('\n'))
  const skipped = reports.filter((r) => r.skipped).map((r) => `  ${r.name}: ${r.skipped}`)
  if (sequences?.skipped) skipped.push(`  ${SEQUENCES}: ${sequences.skipped}`)
  if (skipped.length) sections.push(['Skipped:', ...skipped].join('\n'))
  const failure = new CheckFailure(
    sections.join('\n\n'),
    first.failure.pass,
    first.failure.input,
    first.failure.replay,
    first.failure.thrown,
    merged.map((m) => m.failure),
  )
  failure.stack = [`${failure.name}: ${failure.message}`, ...first.location].join('\n')
  return failure
}

/** Two lists taken in turns: a's first, then b's first, and so on, with what's left of the longer at the end */
function alternate<T>(a: readonly T[], b: readonly T[]): T[] {
  const out: T[] = []
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (i < a.length) out.push(a[i]!)
    if (i < b.length) out.push(b[i]!)
  }
  return out
}

/** A step in a run of calls: which endpoint, its input, and how to choose the ids it takes */
interface Step {
  step: number
  input: unknown
  picks: number[]
}

/** A run of calls, made as one actor */
interface FlowRun {
  actor: number
  /** Steps in groups: a single step, or a chain that makes the ids its last step takes, then takes them */
  groups: Step[][]
}

/** A run's steps, in order, up to the most a run may have */
const stepsOf = (run: FlowRun, maxSteps: number) => run.groups.flat().slice(0, maxSteps)

/**
 * Runs of calls for each endpoint that takes ids: as each endpoint gets single calls of its own, each gets runs
 * of its own, each ending in a chain that makes what it takes, so its calls get past "not found". Every call gets
 * the checks a good input does. With isolation, the victim first makes things of its own, whose ids join the
 * attacker's, and the attacker's runs get a pass of their own between snapshots of the victim's data, as its
 * single calls do
 */
export async function checkSequences(
  endpoints: readonly Endpoint[],
  flows: Map<Endpoint, Links>,
  options: SuiteOptions,
  { actors, callSite, deadline, isolation, guard, observe }: Run,
  only: ReadonlySet<string> | undefined,
): Promise<{ report: SequencesReport; groups: Group[]; reach: Map<string, Tally> }> {
  const planned = options.numRuns ?? fc.readConfigureGlobal().numRuns ?? 100
  const maxSteps = (typeof options.sequences === 'object' && options.sequences.maxSteps) || 10
  const report: SequencesReport = { runs: { ran: 0, planned: 0 } }
  const reach = new Map<string, Tally>()
  const groups: Group[] = []

  // Endpoints zodzilla can make input for, each with its flow and checks
  const steps: SequenceStep[] = []
  for (const endpoint of endpoints) {
    try {
      const merged = { ...options, ...endpoint.options }
      const inputs = goodFor(endpoint, valid(endpoint.input, merged), merged.maxRejections ?? 1000)
      steps.push({
        endpoint,
        flow: flows.get(endpoint)!,
        inputs,
        checks: checksFor(endpoint, options, actors, isolation),
      })
    } catch (error) {
      if (!(error instanceof ZodzillaError)) throw error
    }
  }
  const single = steps.map((s, i) =>
    fc.record({
      step: fc.constant(i),
      input: s.inputs,
      picks: fc.array(fc.nat({ max: 999 }), { minLength: 4, maxLength: 4 }),
    }),
  )
  // Endpoints that make a kind of id without taking one, like orders.create
  const makers = (kind: string) =>
    steps.flatMap((s, i) => (kind in s.flow.produces && !Object.values(s.flow.consumes).includes(kind) ? [i] : []))
  // Shrinks a step with the arbitrary that made it, whichever endpoint it's for
  const anyStep = new ByStep(single)
  /** A step, after steps that make each kind of id it takes, and the ids those take in turn, makers picked at random */
  const chainOf = (
    index: number,
    made: ReadonlySet<string>,
    mrng: fc.Random,
    bias: number | undefined,
  ): fc.Value<Step>[] => [
    ...[...new Set(Object.values(steps[index]!.flow.consumes))]
      .filter((kind) => !made.has(kind) && makers(kind).length)
      .flatMap((kind) => {
        const choices = makers(kind)
        return chainOf(choices[mrng.nextInt(0, choices.length - 1)]!, new Set([...made, kind]), mrng, bias)
      }),
    single[index]!.generate(mrng, bias),
  ]
  // A chain shrinks like any list of steps, so one that a failure doesn't need all of can lose steps
  const chain = (index: number): fc.Arbitrary<Step[]> =>
    new MadeArray(anyStep, 1, (mrng, bias) => chainOf(index, new Set(), mrng, bias))
  const takers = steps.flatMap((s, i) =>
    Object.values(s.flow.consumes).some((kind) => makers(kind).length) && (!only || only.has(s.endpoint.name))
      ? [i]
      : [],
  )
  // Before each run's last chain, a few groups of other calls: single steps, or chains of their own
  const group = fc.oneof(
    { weight: 1, arbitrary: fc.oneof(...single).map((s) => [s]) },
    { weight: 3, arbitrary: fc.oneof(...takers.map((i) => chain(i))) },
  )
  const maxGroups = Math.max(1, Math.ceil(maxSteps / 2))

  const attacker = isolation?.attackerRef
  // Runs go to the actors other than the attacker, three times in four to ones allowed to make things, since
  // runs by an actor who can't make anything don't get past "not found"
  const makes = (actor: ActorRef) =>
    steps.some(
      ({ endpoint, flow }) =>
        Object.keys(flow.produces).length && (options.access?.(endpoint, actor.name) ?? 'any') !== 'denied',
    )
  const players = actors
    .filter((actor) => actor !== attacker)
    .flatMap((actor) => (makes(actor) ? [actor, actor, actor] : [actor]))
  const present = (who: ActorRef[]) => (run: FlowRun) => ({
    input: {
      actor: who[run.actor % who.length]!.name,
      steps: stepsOf(run, maxSteps).map((s) => ({ endpoint: steps[s.step]!.endpoint.name, input: s.input })),
    },
    rows: [] as Note[],
  })

  /** Makes a run's calls as `actor`, and says what each did, for reports */
  const idPool = poolFrom(options.idPool)
  const play: Play = async (run, actor, pass, found, theirs = new Map()) => {
    const transcript: Note[] = []
    const order = stepsOf(run, maxSteps)
    // Every id the run's calls returned, for fields no kind of id goes in
    const entries: PoolEntry[] = []
    // Ids this run made, by kind, taken in turns with any of the victim's, so an attacker's runs reach its own
    // records about as often as they try the victim's
    const pools = new Map<string, unknown[]>()
    const pooled = () =>
      new Map(
        [...new Set([...pools.keys(), ...theirs.keys()])].map((kind) => [
          kind,
          alternate(pools.get(kind) ?? [], theirs.get(kind) ?? []),
        ]),
      )
    for (const [k, { step: index, input: made, picks }] of order.entries()) {
      const { endpoint, flow, checks } = steps[index]!
      let input = made
      if (idPool) {
        const typed = pooled()
        input = placeIds(endpoint.input, made, flow.consumes, typed, picks)
        const resource = resourceOf(endpoint.name)
        input = drawIds(endpoint.input, input, resource, flow.consumes, typed, entries, picks, idPool)
      }
      if (input !== made && endpoint.received) {
        try {
          if (!accepts(endpoint.input, endpoint.received(input))) input = made
        } catch {
          input = made
        }
      }
      const started = performance.now()
      const called = await callAs(endpoint, input, actor, guard)
      observe?.onCall?.(endpoint, called, input, performance.now() - started)
      // The attacker means to miss, with the victim's ids, so only the other actors' calls say how far runs reach
      if (actor !== attacker) {
        const tally = reach.get(endpoint.name) ?? { calls: 0, notFound: 0 }
        tally.calls++
        if (called.classification.kind === 'not-found') tally.notFound++
        reach.set(endpoint.name, tally)
      }
      const label = `${k + 1}. ${endpoint.name}`
      try {
        checks.judge(called, actor, input)
      } catch (error) {
        if (!(error instanceof Verdict)) throw error
        // Steps after this one never ran, so the step number is all there is to say
        const verdict = new Verdict(`${error.message}, at step ${k + 1}`, {
          thrown: error.thrown,
          thrownBy: error.thrownBy ?? `Thrown by ${endpoint.name}`,
          notes: [...transcript, [label, fc.stringify(input)], ...error.notes],
          kind: error.kind,
          ...(error.actor === undefined ? {} : { actor: error.actor }),
          where: endpoint.name,
        })
        // A failure already reported doesn't end the run, so what comes after it still gets checked
        if (!found.counts(pass, verdict)) throw verdict
        transcript.push([label, fc.stringify(input)])
        continue
      }
      const gave: string[] = []
      if (idPool && called.classification.kind === 'success') {
        const ids = idsIn(outputOf(called), resourceOf(endpoint.name), idPool.isId, kindOfKey)
        entries.push(...ids.map((id) => ({ ...id, step: k + 1 })))
      }
      if (called.classification.kind === 'success') {
        for (const [kind, given] of produced(flow, outputOf(called))) {
          pools.set(kind, [...(pools.get(kind) ?? []), ...given])
          gave.push(...given.map((id) => fc.stringify(id)))
        }
      }
      transcript.push([label, `${fc.stringify(input)}${gave.length ? `   gave ${gave.join(', ')}` : ''}`])
    }
    return transcript
  }

  let short = false
  for (const [n, index] of takers.entries()) {
    const { name } = steps[index]!.endpoint
    const environment = fromEnvironment(name, options)
    const settings: Settings = {
      subject: name,
      callSite,
      ...environment,
      seed: environment.seed ?? Date.now() ^ (Math.random() * 0x100000000),
      maxShrinks: options.maxShrinks,
      maxFailures: options.collect === false ? 1 : 10,
      rerun: (token) => `ZODZILLA_REPLAY='${name}=${token}'`,
      onTry: observe?.onTry,
    }
    const found = new Failures(settings)
    // This endpoint's share of the time, split between the actors' runs and the attacker's
    const ends = deadline === undefined ? undefined : Date.now() + (deadline - Date.now()) / (takers.length - n)
    const passDeadline = (passesLeft: number) =>
      ends === undefined ? undefined : Date.now() + (ends - Date.now()) / passesLeft
    // A few groups of calls, then a chain that ends in this endpoint
    const runs: fc.Arbitrary<FlowRun> = fc.record({
      actor: fc.nat(),
      groups: fc
        .tuple(new ArrayOf(group, 0, maxGroups - 1, true), chain(index))
        .map(([before, last]) => [...before, last]),
    })
    try {
      if (players.length) {
        const ran = await runPass(
          'sequence',
          runs,
          [],
          async (run) => void (await play(run, players[run.actor % players.length]!, 'sequence', found)),
          present(players),
          { ...settings, deadline: passDeadline(attacker ? 2 : 1) },
          found,
        )
        report.runs = { ran: report.runs.ran + ran.runs, planned: report.runs.planned + planned }
        short ||= ran.interrupted
      }
      if (isolation && attacker) {
        const ran = await attackInSequence(isolation, steps, runs, play, present([attacker]), {
          settings: { ...settings, deadline: passDeadline(1) },
          found,
          deadline: ends,
          seed: settings.seed!,
          maxSteps,
        })
        report.attacker = {
          ran: (report.attacker?.ran ?? 0) + ran.runs,
          planned: (report.attacker?.planned ?? 0) + planned,
        }
        short ||= ran.interrupted
      }
    } catch (error) {
      if (!(error instanceof ZodzillaError)) throw error
      report.skipped = [report.skipped, `${name}: ${error.message}`].filter(Boolean).join('; ')
    }
    groups.push(...found.all)
  }
  if (short) report.partial = `ran ${report.runs.ran} of ${report.runs.planned} runs before running out of time`
  return { report, groups, reach }
}

/** Steps for any endpoint: made by one endpoint's arbitrary, and shrunk by the one for the endpoint a step is for */
class ByStep extends fc.Arbitrary<Step> {
  constructor(private readonly single: fc.Arbitrary<Step>[]) {
    super()
  }

  generate(mrng: fc.Random, biasFactor: number | undefined): fc.Value<Step> {
    return this.single[mrng.nextInt(0, this.single.length - 1)]!.generate(mrng, biasFactor)
  }

  canShrinkWithoutContext(value: unknown): value is Step {
    const step = (value as Partial<Step> | undefined)?.step
    return typeof step === 'number' && this.single[step]?.canShrinkWithoutContext(value) === true
  }

  shrink(value: Step, context: unknown): fc.Stream<fc.Value<Step>> {
    return this.single[value.step]!.shrink(value, context)
  }
}

/** An endpoint as a step in runs of calls: how to make its input, what ids it makes and takes, and its checks */
interface SequenceStep {
  endpoint: Endpoint
  flow: Links
  inputs: fc.Arbitrary<unknown>
  checks: ReturnType<typeof checksFor>
}

/** Makes a run's calls as an actor, in a pass, with any of the victim's ids to take in turns with its own */
type Play = (
  run: FlowRun,
  actor: ActorRef,
  pass: Pass,
  found: Failures,
  theirs?: ReadonlyMap<string, readonly unknown[]>,
) => Promise<Note[]>

/** The ids a successful call made, by kind, from what it returned */
function produced(flow: Links, output: unknown): [string, unknown[]][] {
  return Object.entries(flow.produces).flatMap(([kind, ids]): [string, unknown[]][] => {
    try {
      const given = [...ids(output)].filter((id) => id !== undefined && id !== null)
      return given.length ? [[kind, given]] : []
    } catch {
      // An extractor that doesn't fit this output gives nothing
      return []
    }
  })
}

/**
 * The attacker's runs of calls: on freshly seeded data, after the victim has made things of its own, whose ids
 * join the attacker's, along with foreignIds. If the victim's data changed by the end, it replays the runs one
 * at a time, seeding before each, to find and simplify the first that changes it
 */
async function attackInSequence(
  isolation: Isolated,
  steps: SequenceStep[],
  runs: fc.Arbitrary<FlowRun>,
  play: Play,
  present: (run: FlowRun) => { input: unknown; rows: Note[] },
  {
    settings,
    found,
    deadline,
    seed,
    maxSteps,
  }: { settings: Settings; found: Failures; deadline: number | undefined; seed: number; maxSteps: number },
): Promise<Ran> {
  const { attackerRef: attacker, victimRef, victim } = isolation
  const kinds = [...new Set(steps.flatMap((s) => Object.values(s.flow.consumes)))]

  /** The victim makes a couple of each thing it can, feeding each its own ids, and gives the ids by kind */
  const victimMakes = async () => {
    const pools = new Map<string, unknown[]>()
    for (let round = 0; round < 2; round++) {
      for (const [i, { endpoint, flow, inputs }] of steps.entries()) {
        if ((endpoint.kind ?? 'write') !== 'write') continue
        let made: unknown
        try {
          ;[made] = fc.sample(inputs, { seed: seed + round * 7919 + i, numRuns: 1 })
        } catch (error) {
          if (error instanceof ZodzillaError) continue
          throw error
        }
        const input = placeIds(endpoint.input, made, flow.consumes, pools, [0, 0, 0, 0])
        const called = await callAs(endpoint, input, victimRef)
        if (called.classification.kind !== 'success') continue
        for (const [kind, given] of produced(flow, outputOf(called)))
          pools.set(kind, [...(pools.get(kind) ?? []), ...given])
      }
    }
    // foreignIds have no kind, so they go with every kind
    for (const kind of kinds) pools.set(kind, [...(pools.get(kind) ?? []), ...isolation.victimNow.ids])
    return pools
  }

  await isolation.reseed()
  const theirs = await victimMakes()
  const before = await isolation.snapshot()
  const ran = await runPass(
    'attacker-sequence',
    runs,
    [],
    async (run) => void (await play(run, attacker, 'attacker-sequence', found, theirs)),
    present,
    settings,
    found,
  )
  const changed = changes(before, await isolation.snapshot())
  if (!changed.length && settings.replay?.pass !== 'isolation-sequence') return ran

  let previous: unknown
  await runPass(
    'isolation-sequence',
    runs,
    [],
    async (run) => {
      let pools = theirs
      if (isolation.seed) {
        await isolation.reseed()
        pools = await victimMakes()
      }
      const start = isolation.seed || previous === undefined ? await isolation.snapshot() : previous
      const transcript = await play(run, attacker, 'isolation-sequence', found, pools)
      const end = (previous = await isolation.snapshot())
      const lines = changes(start, end)
      if (lines.length) {
        throw new Verdict(`${attacker.name}'s calls changed ${victim}'s data`, {
          notes: [...transcript, ...lines.map((line, i): Note => [i ? '' : 'changed', line])],
          kind: 'changed-victim',
          actor: attacker.name,
          where: steps[stepsOf(run, maxSteps).at(-1)!.step]!.endpoint.name,
        })
      }
    },
    present,
    { ...settings, deadline },
    found,
  )
  return ran
}
