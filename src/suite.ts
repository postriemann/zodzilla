import fc from 'fast-check'
import { type CheckOptions, type Outcome, causedByZod, isCrash, isTrpcError } from './check.js'
import { type Schema, accepts, budgetedFilter, issueList, ZodzillaError } from './internal.js'
import { type InvalidInput, describeInvalid, invalid } from './invalid.js'
import { type Isolation, changes, idLike, mask, Redactor, translate } from './isolation.js'
import { leaked } from './leaks.js'
import { Offline } from './offline.js'
import { mixIn, type Options } from './options.js'
import { clip } from './requests.js'
import {
  type ErrorIdentity,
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
  /**
   * The input as the endpoint gets it, when it travels through something the schema doesn't model, like JSON or
   * a query string. Good inputs are only sent if what arrives still fits the schema, and bad ones only if it
   * still doesn't. Throwing means it can't be sent at all
   */
  received?: (input: unknown) => unknown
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
    const { report, groups } = await checkEndpoint(endpoint, options, { actors, callSite, deadline, isolation, guard })
    reports.push(report)
    if (groups.length) found.push({ endpoint, groups })
  }
  const merged = mergeGroups(found, redactor)
  const report: SuiteReport = {
    format: 'zodzilla-suite-report',
    version: 1,
    passed: !merged.length,
    durationMs: Date.now() - started,
    groups: merged.map(groupReport),
    endpoints: reports,
  }
  const { json } = options.report ?? {}
  if (typeof json === 'function') await json(report)
  else if (json !== undefined)
    await (await import('node:fs/promises')).writeFile(json, `${JSON.stringify(report, null, 2)}\n`)
  if (merged.length) throw suiteFailure(merged, found.length, selected.length, reports)
  return report
}

/** A problem found in one or more endpoints: the same kind of failure, and for an error, the same error */
interface Merged {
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
function mergeGroups(found: { endpoint: Endpoint; groups: readonly Group[] }[], redactor: Redactor): Merged[] {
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
      const key = [kind, error?.name, error?.message, error?.frame].join('\n')
      const known = merged.get(key)
      if (known) {
        if (!known.endpoints.includes(endpoint.name)) known.endpoints.push(endpoint.name)
        known.runs += group.runs
        continue
      }
      merged.set(key, {
        kind,
        error,
        actor: group.actor,
        endpoints: [endpoint.name],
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

interface Run {
  actors: ActorRef[]
  callSite: string[]
  deadline: number | undefined
  isolation: Isolated | undefined
  guard: Offline | undefined
}

/** Isolation settings checked, with the victim's ids and secrets as of the last seed */
interface Isolated extends Isolation {
  attackerRef: ActorRef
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
interface Called {
  outcome: Outcome
  classification: Classification
  /** The body of a response the call returned */
  text?: string
  /** The headers of a response the call returned */
  headers?: Record<string, string>
  /** Hosts the call tried to reach, with offline on */
  reached: string[]
}

async function callAs(endpoint: Endpoint, input: unknown, actor: ActorRef, guard?: Offline): Promise<Called> {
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

/** What came back from a call, to look in for secrets */
const cameBack = ({ outcome, text, headers }: Called) =>
  outcome.threw ? outcome.error : text !== undefined ? { text, headers } : outcome.value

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

/**
 * Good inputs for an endpoint, kept to those that still fit its schema once they reach it, if it says how
 * they travel
 */
function goodFor(endpoint: Endpoint, arb: fc.Arbitrary<unknown>, budget: number): fc.Arbitrary<unknown> {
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

async function checkEndpoint(
  endpoint: Endpoint,
  options: SuiteOptions,
  { actors, callSite, deadline, isolation, guard }: Run,
): Promise<{ report: EndpointReport; groups: readonly Group[] }> {
  const { name } = endpoint
  const merged = { ...options, ...endpoint.options }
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
    if (host !== undefined)
      throw new Verdict(`${name} tried to reach ${host}${as(actor)}`, {
        kind: `offline: ${host}`,
        actor: actor.name,
      })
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
  return { report, groups: found.all }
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
function suiteFailure(merged: Merged[], failed: number, total: number, reports: EndpointReport[]): CheckFailure {
  const first = merged[0]!
  const sections = [
    `${failed} of ${total} endpoint${total === 1 ? '' : 's'} failed`,
    ...merged.map(
      (m, i) =>
        `${i + 1} of ${merged.length}, in ${listed(m.endpoints)} (${m.runs} run${m.runs === 1 ? '' : 's'}):\n` +
        m.failure.message,
    ),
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
    merged.map((m) => m.failure),
  )
  failure.stack = [`${failure.name}: ${failure.message}`, ...first.location].join('\n')
  return failure
}
