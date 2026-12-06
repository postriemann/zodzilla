import fc from 'fast-check'
import { ZodzillaError } from './internal.js'

export type Pass = 'valid' | 'invalid' | 'auth'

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
  ) {
    super(message)
  }
}

export type Note = [label: string, text: string]

/** Why a single run failed, before it's turned into a report */
export class Verdict extends Error {
  readonly thrown: unknown
  readonly thrownBy: string | undefined
  readonly notes: Note[]

  constructor(
    headline: string,
    { thrown, thrownBy, notes = [] }: { thrown?: unknown; thrownBy?: string; notes?: Note[] },
  ) {
    super(headline)
    this.thrown = thrown
    this.thrownBy = thrownBy
    this.notes = notes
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

/** An error's class for reports and counts: its name, or the class it was made from when it doesn't set one */
export function errorName(error: unknown): string {
  if (!(error instanceof Error)) return typeof error
  const name = error.name === 'Error' ? error.constructor.name || error.name : error.name
  // A string code, like a Postgres SQLSTATE or tRPC's NOT_FOUND, says what kind of error it is
  const { code } = error as { code?: unknown }
  return typeof code === 'string' && !error.message.includes(code) ? `${name} [${code}]` : name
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
) {
  // A replay sends one input, which may well be refused
  if (replay || !runs || succeeded >= (minSuccesses ?? 1)) return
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
  failure.stack = [`${failure.name}: ${failure.message}`, ...callSite].join('\n')
  throw failure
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

export async function runPass<T>(
  pass: Pass,
  arb: fc.Arbitrary<T>,
  examples: T[],
  property: (value: T) => Promise<void>,
  present: (value: T) => Presentation,
  { subject, callSite, replay, numRuns, seed, maxShrinks = MAX_SHRINKS }: Settings,
): Promise<void> {
  if (replay && replay.pass !== pass) return
  // Once a run fails, each call is a try at a simpler input. Past maxShrinks, every try passes without
  // calling the code, so shrinking ends with the simplest input found so far
  let tries: number | undefined
  let stopped = false
  const capped = async (value: T) => {
    if (tries !== undefined && tries++ >= maxShrinks) return void (stopped = true)
    try {
      await property(value)
    } catch (error) {
      tries ??= 0
      throw error
    }
  }
  const details = await fc.check(fc.asyncProperty(arb, capped), {
    // Examples stay in when replaying: they're part of what the path counts
    examples: examples.map((example): [T] => [example]),
    ...(replay
      ? { seed: replay.seed, path: replay.path, endOnFailure: true }
      : { ...(numRuns === undefined ? {} : { numRuns }), ...(seed === undefined ? {} : { seed }) }),
  })
  if (!details.failed) return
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
    row(['rerun just this', `replay: '${token}'`]),
    ...(pin === undefined ? [] : [row(['always test it', `examples: [${pin}]`])]),
  ]
  const { thrown } = verdict
  if (thrown !== undefined) lines.push('', `${verdict.thrownBy ?? `Thrown by ${subject}`}: ${describeThrown(thrown)}`)
  const failure = new CheckFailure(lines.join('\n'), pass, input, token, thrown)
  // Point the stack (and test runners' code frames) at where the code threw, or else at the check call
  const location = whereThrown(thrown)
  failure.stack = [`${failure.name}: ${failure.message}`, ...(location.length ? location : callSite)].join('\n')
  throw failure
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
    const name = errorName(error)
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

const row = ([label, text]: Note) => `  ${label.padEnd(16)} ${text}`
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

export interface Replay {
  pass: Pass
  seed: number
  path: string
}

export function parseReplay(token: string | undefined): Replay | undefined {
  if (token === undefined) return undefined
  const [pass, seed, ...path] = token.split(':')
  const steps = path.every((step) => /^\d+(\*\d+)?$/.test(step))
  if (
    (pass !== 'valid' && pass !== 'invalid' && pass !== 'auth') ||
    !seed ||
    !/^-?\d+$/.test(seed) ||
    !path.length ||
    !steps
  ) {
    throw new ZodzillaError(`replay should be copied from a failure report, like 'valid:1234:0:0'; got '${token}'`)
  }
  return { pass, seed: Number(seed), path: expandPath(path) }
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
