import fc from 'fast-check'
import { ZodzillaError } from './internal.js'

export type Pass =
  | 'valid'
  | 'invalid'
  | 'auth'
  | 'sequence'
  | 'attacker'
  | 'isolation'
  | 'attacker-sequence'
  | 'isolation-sequence'
  | 'flow'

/** Thrown when a check finds an input the code mishandles. The message is the report; the fields are for tooling */
export class CheckFailure extends Error {
  override name = 'CheckFailure'

  constructor(
    message: string,
    /** Which pass failed: valid or invalid input, or (for checkRoute) auth */
    readonly pass: Pass,
    /** The simplest input zodzilla found that still fails */
    readonly input: unknown,
    /** Pass as the `replay` option to rerun just this case. Empty when no one input failed, as under minSuccesses */
    readonly replay: string,
    /** What the code threw (or logged), if anything. Not `cause`, which test runners print again in full */
    readonly thrown?: unknown,
    failures?: readonly CheckFailure[],
  ) {
    super(message)
    this.failures = failures ?? [this]
  }

  /** One failure for each different way the check failed, under maxFailures. Otherwise just this one */
  readonly failures: readonly CheckFailure[]
}

export type Note = [label: string, text: string]

/** Why a single run failed, before it's turned into a report */
export class Verdict extends Error {
  readonly thrown: unknown
  readonly thrownBy: string | undefined
  readonly notes: Note[]
  /** What went wrong, for telling failures apart, when the headline says more than that */
  readonly kind: string
  /** Who the call was made as, in a suite */
  readonly actor: string | undefined
  /** Which endpoint failed, in a suite's sequences */
  readonly where: string | undefined
  /** Where to point the report when nothing was thrown, like the line that defined a flow's step */
  readonly at: string[] | undefined

  constructor(
    headline: string,
    {
      thrown,
      thrownBy,
      notes = [],
      kind,
      actor,
      where,
      at,
    }: {
      thrown?: unknown
      thrownBy?: string
      notes?: Note[]
      kind?: string
      actor?: string
      where?: string
      at?: string[]
    },
  ) {
    super(headline)
    this.thrown = thrown
    this.thrownBy = thrownBy
    this.notes = notes
    this.kind = kind ?? headline
    this.actor = actor
    this.where = where
    this.at = at
  }
}

/** What happened to the inputs a check sent, counted by outcome */
export interface CheckStats {
  valid: {
    /** Valid inputs sent, including examples */
    runs: number
    /** How many were handled: fn didn't throw, or the endpoint answered with a 2xx or 3xx */
    succeeded: number
    /** The rest, which allowErrors or allowStatus let through, by error (like "NotFound") or status (like "404") */
    refused: Record<string, number>
  }
  invalid: Rejections
  /** checkRoute with `auth` only: requests with missing or broken credentials */
  auth?: Rejections
}

export interface Rejections {
  runs: number
  /** By how they were turned away: the error (like "ZodError") or the status (like "400") */
  rejected: Record<string, number>
}

export const newStats = (): CheckStats => ({
  valid: { runs: 0, succeeded: 0, refused: {} },
  invalid: { runs: 0, rejected: {} },
})

export const tally = (counts: Record<string, number>, key: string) => void (counts[key] = (counts[key] ?? 0) + 1)

/**
 * An error's class for reports and counts: its name, or the class it was made from when it doesn't set one,
 * and any string code, like a Postgres SQLSTATE or tRPC's NOT_FOUND, which says what kind of error it is. A
 * report leaves out a code its message already gives
 */
export function errorName(error: unknown, forReport = false): string {
  if (!(error instanceof Error)) return typeof error
  const name = error.name === 'Error' ? error.constructor.name || error.name : error.name
  const { code } = error as { code?: unknown }
  return typeof code === 'string' && !(forReport && error.message.includes(code)) ? `${name} [${code}]` : name
}

/**
 * After a valid pass that passed: warns when no valid input succeeded, since then the check only tested the
 * errors or statuses it was told to allow, and fails when fewer than `minSuccesses` did
 */
export function requireSuccesses(
  { runs, succeeded, refused }: CheckStats['valid'],
  minSuccesses: number | undefined,
  { subject, replay, callSite }: Settings,
  how: { inputs: string; verb: string; option: string },
  found: Failures,
) {
  // A replay sends one input, which may well be refused, and a pass that failed has said enough
  if (replay || !runs || succeeded >= (minSuccesses ?? 1) || found.has('valid')) return
  const counts = Object.entries(refused).sort(([, a], [, b]) => b - a)
  const listed =
    counts.length === 1 && succeeded === 0
      ? `all ${runs} ${how.verb} ${counts[0]![0]}`
      : counts.map(([key, n]) => `${n} ${how.verb} ${key}`).join(', ')
  const refusals = `${listed}, which ${how.option} lets through`
  const which = `of the ${runs} ${how.inputs} ${subject}`
  if (minSuccesses === undefined) {
    console.warn(
      `zodzilla: None ${which} succeeded: ${refusals}. So the check passed without testing what ${subject} does ` +
        'with input it accepts. Overrides can make inputs that get further (see "Custom values" in the README), ' +
        'and minSuccesses makes this a failure.',
    )
    return
  }
  const headline = `${succeeded ? `Only ${succeeded}` : 'None'} ${which} succeeded, fewer than minSuccesses (${minSuccesses})`
  const failure = new CheckFailure([headline, '', row(['refused', refusals])].join('\n'), 'valid', undefined, '')
  found.add({
    pass: 'valid',
    signature: 'minSuccesses',
    kind: 'minSuccesses',
    failure,
    location: callSite,
    runs: runs - succeeded,
  })
}

export interface Group {
  pass: Pass
  /** What makes another failure the same as this one */
  signature: string
  /** What went wrong, like 'crash' or 'let-in: viewer' */
  kind: string
  /** What the error was, if one was thrown or logged */
  error?: ErrorIdentity | undefined
  /** Who the call was made as, in a suite */
  actor?: string | undefined
  /** Which endpoint failed, in a suite's sequences */
  where?: string | undefined
  failure: CheckFailure
  /** The stack for the report: where the code threw, or the check call */
  location: string[]
  /** How many runs failed this way */
  runs: number
}

/** The failures a check has found so far, one for each different way it failed, across its passes */
export class Failures {
  private readonly groups: Group[] = []

  constructor(private readonly settings: Settings) {}

  /** Whether to keep going after a failure, to find failures of other kinds */
  get collecting() {
    return this.settings.maxFailures > 1 && !this.settings.replay
  }

  get full() {
    return this.groups.length >= this.settings.maxFailures
  }

  has(pass: Pass) {
    return this.groups.some((group) => group.pass === pass)
  }

  /** What's been found, one group for each different way of failing */
  get all(): readonly Group[] {
    return this.groups
  }

  /** The signatures of failures found in `pass`, each with a way to count another run that failed like it */
  known(pass: Pass): Map<string, () => void> {
    return new Map(
      this.groups.filter((group) => group.pass === pass).map((group) => [group.signature, () => void group.runs++]),
    )
  }

  add(group: Group) {
    this.groups.push(group)
  }

  /**
   * When collecting, whether `verdict` fails the way something found in `pass` already did, counting it if so.
   * A run of calls can then carry on past a failure that's already been reported
   */
  counts(pass: Pass, verdict: Verdict): boolean {
    if (!this.collecting) return false
    const count = this.known(pass).get(signatureOf(pass, verdict))
    count?.()
    return count !== undefined
  }

  /** Throws a CheckFailure for whatever has been found: the failure itself, or a report with a section for each */
  report() {
    const { groups } = this
    if (!groups.length) return
    const [first] = groups as [Group, ...Group[]]
    let failure = first.failure
    if (groups.length > 1) {
      const sections = groups.map(
        (group, i) => `${i + 1} of ${groups.length}, on ${plural(group.runs, 'run')}: ${group.failure.message}`,
      )
      failure = new CheckFailure(
        [`${this.settings.subject} failed in ${groups.length} different ways`, ...sections].join('\n\n'),
        first.failure.pass,
        first.failure.input,
        first.failure.replay,
        first.failure.thrown,
        groups.map((group) => group.failure),
      )
    }
    failure.stack = [`${failure.name}: ${failure.message}`, ...first.location].join('\n')
    throw failure
  }
}

export interface Settings {
  /** What's under test, for reports: a function name, or a method and path */
  subject: string
  callSite: string[]
  replay: Replay | undefined
  numRuns: number | undefined
  seed: number | undefined
  /** How many times to try a simpler input once one fails, before reporting the simplest so far */
  maxShrinks: number | undefined
  /** How many different ways of failing to find before stopping */
  maxFailures: number
  /** When to stop starting new runs, as a Date.now() time */
  deadline?: number | undefined
  /** The `rerun just this` line for a replay token. Default: the replay option */
  rerun?: ((token: string) => string) | undefined
  /**
   * Simplifying only takes inputs that fail the way the first one did, even when not collecting. For runs of
   * calls, where taking a call out can make a later one fail some other way
   */
  sameFailure?: boolean
  /** Told before each call of the property, and whether it's a try at simplifying a failure */
  onTry?: ((shrinking: boolean) => void) | undefined
}

/** maxFailures from the options, checked */
export function maxFailuresFrom(value: number | undefined): number {
  if (value === undefined) return 1
  if (!Number.isInteger(value) || value < 1) {
    throw new ZodzillaError(`maxFailures should be a whole number of at least 1, not ${String(value)}`)
  }
  return value
}

// Plenty for code that answers in microseconds, and a few seconds for an endpoint that queries a database
const MAX_SHRINKS = 1000

/** How a generated value appears in a report */
export interface Presentation {
  input: unknown
  rows: Note[]
  /** Source for the `examples` line that keeps this input as a regression test, where examples can */
  pin?: string
}

/**
 * Runs one pass of a check, adding what fails to `found`. Under maxFailures, it then runs the pass again from
 * the same seed, with failures like ones already found counted rather than failing, until a run fails in a new
 * way or the runs are used up. Simplifying a failure then only accepts simpler inputs that fail the same way,
 * so one bug doesn't turn into another as it shrinks
 */
export async function runPass<T>(
  pass: Pass,
  arb: fc.Arbitrary<T>,
  examples: T[],
  property: (value: T) => Promise<void>,
  present: (value: T) => Presentation,
  settings: Settings,
  found: Failures,
): Promise<Ran> {
  const { replay, numRuns, maxShrinks = MAX_SHRINKS, deadline } = settings
  if ((replay && replay.pass !== pass) || found.full) return { runs: 0, interrupted: false }
  const { collecting } = found
  const keepKind = collecting || settings.sameFailure === true
  let seed = settings.seed
  // Runs up to this one have been seen in an earlier round, and either passed or failed in a known way
  let seen = 0
  for (;;) {
    const known = found.known(pass)
    let run = 0
    // Once a run fails, each call is a try at a simpler input. Past maxShrinks, every try passes without
    // calling the code, so shrinking ends with the simplest input found so far
    let tries: number | undefined
    let stopped = false
    let signature: string | undefined
    const capped = async (value: T) => {
      if (tries === undefined && ++run <= seen) return
      if (tries !== undefined && tries++ >= maxShrinks) return void (stopped = true)
      settings.onTry?.(tries !== undefined)
      try {
        await property(value)
      } catch (error) {
        if (keepKind && error instanceof Verdict) {
          const its = signatureOf(pass, error)
          if (tries === undefined) {
            const count = known.get(its)
            if (count) return count()
          } else if (its !== signature) {
            return
          }
          signature = its
        }
        tries ??= 0
        throw error
      }
    }
    const left = deadline === undefined ? undefined : deadline - Date.now()
    if (left !== undefined && left <= 0) return { runs: seen, interrupted: true }
    const details = await fc.check(fc.asyncProperty(arb, capped), {
      // Examples stay in when replaying: they're part of what the path counts
      examples: examples.map((example): [T] => [example]),
      ...(replay
        ? { seed: replay.seed, path: replay.path, endOnFailure: true }
        : { ...(numRuns === undefined ? {} : { numRuns }), ...(seed === undefined ? {} : { seed }) }),
      ...(left === undefined ? {} : { interruptAfterTimeLimit: left }),
    })
    if (!details.failed) return { runs: details.numRuns, interrupted: details.interrupted }
    const verdict = details.errorInstance
    // Anything else escaped from zodzilla or fast-check itself, so surface it untouched
    if (!(verdict instanceof Verdict) || !details.counterexample) throw verdict
    const { input, rows, pin } = present(details.counterexample[0])
    const token = `${pass}:${details.seed}:${compactPath(details.counterexamplePath ?? '')}`
    const simplified =
      (details.numShrinks ? `, then simplified ${plural(details.numShrinks, 'time')}` : '') +
      (stopped ? `, stopping at maxShrinks (${plural(maxShrinks, 'try', 'tries')})` : '')
    const lines = [
      verdict.message,
      '',
      ...[...rows, ...verdict.notes].map(row),
      row(['found', `on run ${details.numRuns}${simplified}`]),
      row(['rerun just this', settings.rerun ? settings.rerun(token) : `replay: '${token}'`]),
      ...(pin === undefined ? [] : [row(['always test it', `examples: [${pin}]`])]),
    ]
    const { thrown } = verdict
    if (thrown !== undefined) {
      lines.push('', `${verdict.thrownBy ?? `Thrown by ${settings.subject}`}: ${describeThrown(thrown)}`)
    }
    const failure = new CheckFailure(lines.join('\n'), pass, input, token, thrown)
    // Point the stack (and test runners' code frames) at where the code threw, or else at the check call
    const location = whereThrown(thrown)
    found.add({
      pass,
      signature: signature ?? signatureOf(pass, verdict),
      kind: verdict.kind,
      error: identify(thrown),
      actor: verdict.actor,
      where: verdict.where,
      failure,
      location: location.length ? location : verdict.at?.length ? verdict.at : settings.callSite,
      runs: 1,
    })
    if (!collecting || found.full) return { runs: details.numRuns, interrupted: details.interrupted }
    seen = details.numRuns
    seed = details.seed
  }
}

/** How a pass went: how many runs it made, and whether it ran out of time first */
export interface Ran {
  runs: number
  interrupted: boolean
}

/** What an error was, for telling failures apart */
export interface ErrorIdentity {
  /** Its classes and codes, down the cause chain, like 'TRPCError [INTERNAL_SERVER_ERROR] <- TypeError' */
  name: string
  /** The deepest message, with numbers, quoted text and ids taken out */
  message: string
  /** The first line of the stack outside node_modules */
  frame?: string
}

export function identify(thrown: unknown): ErrorIdentity | undefined {
  if (thrown === undefined) return undefined
  const chain = causes(thrown).slice(0, MAX_CAUSES)
  const deepest = chain.at(-1)
  const message = deepest instanceof Error ? deepest.message : typeof deepest === 'string' ? deepest : ''
  const frame = whereThrown(thrown)[0]?.trim()
  return {
    name: chain.map((error) => errorName(error)).join(' <- '),
    message: message
      .replace(/"[^"]*"|'[^']*'|`[^`]*`/g, '"…"')
      .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27}\b/gi, '#')
      .replace(/\d+/g, '#'),
    ...(frame ? { frame } : {}),
  }
}

/** What makes two failures the same: the pass and what went wrong, and for an error, what it was */
function signatureOf(pass: Pass, verdict: Verdict): string {
  const error = identify(verdict.thrown)
  return [pass, verdict.kind, ...(error ? [error.name, error.message, error.frame ?? ''] : [])].join('\n')
}

// Wrappers like "Something went wrong" hide the error that matters a few causes down, so reports follow the
// chain this far
const MAX_CAUSES = 6

/** An error and its causes, outermost first, stopping at a cycle and one past MAX_CAUSES */
function causes(thrown: unknown): unknown[] {
  const chain = [thrown]
  for (let at = thrown; at instanceof Error && at.cause !== undefined && chain.length <= MAX_CAUSES;) {
    at = at.cause
    if (chain.includes(at)) break
    chain.push(at)
  }
  return chain
}

/** What was thrown and why, like `Error: Query failed <- DatabaseError [22008]: date/time field value out of range` */
function describeThrown(thrown: unknown): string {
  const chain = causes(thrown)
  const links = chain.slice(0, MAX_CAUSES).map((error, i) => {
    if (!(error instanceof Error)) return typeof error === 'string' ? error : fc.stringify(error)
    const name = errorName(error, true)
    // A wrapper that copies its cause's message only needs naming
    const next = chain[i + 1]
    return !error.message || (next instanceof Error && next.message === error.message)
      ? name
      : `${name}: ${error.message}`
  })
  return [...links, ...(chain.length > MAX_CAUSES ? ['…'] : [])].join(' <- ')
}

/** Where the code threw: the stack of the deepest cause with a frame outside node_modules, or else the outermost */
function whereThrown(thrown: unknown): string[] {
  const own = causes(thrown)
    .slice(0, MAX_CAUSES)
    .map(frames)
    .reverse()
    .find((stack) => stack.some((line) => !line.includes('/node_modules/')))
  return own ?? frames(thrown)
}

export const row = ([label, text]: Note) => `  ${label.padEnd(16)} ${text}`
const plural = (n: number, noun: string, nouns = `${noun}s`) => `${n} ${n === 1 ? noun : nouns}`

/**
 * replay, numRuns and seed for a check: from its options, or else from ZODZILLA_NUM_RUNS and ZODZILLA_SEED.
 * ZODZILLA_REPLAY, like 'POST /orders=valid:1234:0;createOrder=invalid:7:2', wins for the checks it names
 */
export function fromEnvironment(
  subject: string,
  options: { replay?: string; numRuns?: number; seed?: number },
): Pick<Settings, 'replay' | 'numRuns' | 'seed'> {
  const env = typeof process === 'undefined' ? {} : process.env
  return {
    replay: parseReplay(replayNamed(subject, env.ZODZILLA_REPLAY) ?? options.replay),
    numRuns: options.numRuns ?? wholeNumber('ZODZILLA_NUM_RUNS', env.ZODZILLA_NUM_RUNS),
    seed: options.seed ?? wholeNumber('ZODZILLA_SEED', env.ZODZILLA_SEED),
  }
}

function wholeNumber(name: string, text: string | undefined): number | undefined {
  if (!text?.trim()) return undefined
  if (!/^\s*-?\d+\s*$/.test(text)) throw new ZodzillaError(`${name} should be a whole number, not '${text}'`)
  return Number(text)
}

/** The token ZODZILLA_REPLAY gives the check called `subject`, if any */
function replayNamed(subject: string, value: string | undefined): string | undefined {
  let token: string | undefined
  for (const entry of value?.split(';') ?? []) {
    if (!entry.trim()) continue
    // Tokens have no '=', but names might
    const at = entry.lastIndexOf('=')
    if (at <= 0) {
      throw new ZodzillaError(
        "ZODZILLA_REPLAY should look like 'name=token;name=token', with each name as reports give it, like " +
          `'POST /orders=valid:1234:0'; got '${value}'`,
      )
    }
    if (entry.slice(0, at).trim() === subject) token = entry.slice(at + 1).trim()
  }
  return token
}

const PASSES: readonly Pass[] = [
  'valid',
  'invalid',
  'auth',
  'sequence',
  'attacker',
  'isolation',
  'attacker-sequence',
  'isolation-sequence',
  'flow',
]

export interface Replay {
  pass: Pass
  seed: number
  path: string
}

export function parseReplay(token: string | undefined): Replay | undefined {
  if (token === undefined) return undefined
  const [pass, seed, ...path] = token.split(':')
  const steps = path.every((step) => /^\d+(\*\d+)?$/.test(step))
  if (!PASSES.includes(pass as Pass) || !seed || !/^-?\d+$/.test(seed) || !path.length || !steps) {
    throw new ZodzillaError(`replay should be copied from a failure report, like 'valid:1234:0:0'; got '${token}'`)
  }
  return { pass: pass as Pass, seed: Number(seed), path: expandPath(path) }
}

// A fast-check path is one step per run and shrink. After many shrinks it's mostly runs of the same step,
// so those are written as step*count: 0:0:0:0 is 0*4. Tokens without a * (from v0.1.0) read as before
function compactPath(path: string): string {
  const steps = path.split(':')
  const out: string[] = []
  for (let i = 0; i < steps.length;) {
    let end = i
    while (end < steps.length && steps[end] === steps[i]) end++
    out.push(end - i >= 3 ? `${steps[i]}*${end - i}` : steps.slice(i, end).join(':'))
    i = end
  }
  return out.join(':')
}

const expandPath = (steps: string[]) =>
  steps
    .flatMap((step) => {
      const [value, times] = step.split('*')
      return times === undefined ? [value] : Array<string | undefined>(Number(times)).fill(value)
    })
    .join(':')

// zodzilla's own frames, fast-check's and Node's internals are noise in a report about the caller's code
const ownDir = new URL('.', import.meta.url).pathname
export const frames = (error: unknown): string[] =>
  error instanceof Error && error.stack
    ? error.stack
        .split('\n')
        .filter(
          (line) =>
            /^\s+at /.test(line) && !line.includes(ownDir) && !line.includes('/fast-check/') && !/[( ]node:/.test(line),
        )
    : []
