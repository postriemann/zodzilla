import fc from 'fast-check'
import { ZodzillaError } from './internal.js'

export type Pass = 'valid' | 'invalid' | 'auth'

/** Thrown when a check finds an input the code mishandles. The message is the report; the fields are for tooling */
export class CheckFailure extends Error {
  override name = 'CheckFailure'

  constructor(
    message: string,
    /** Which pass failed: valid or invalid input */
    readonly pass: Pass,
    /** The simplest input zodzilla found that still fails */
    readonly input: unknown,
    /** Pass as the `replay` option to rerun just this case */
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

export interface Settings {
  /** What's under test, for reports: a function name, or a method and path */
  subject: string
  callSite: string[]
  replay: Replay | undefined
  numRuns: number | undefined
  seed: number | undefined
}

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
  { subject, callSite, replay, numRuns, seed }: Settings,
): Promise<void> {
  if (replay && replay.pass !== pass) return
  const details = await fc.check(fc.asyncProperty(arb, property), {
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
  const simplified = details.numShrinks ? `, then simplified ${plural(details.numShrinks, 'time')}` : ''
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
    // A string code, like a Postgres SQLSTATE or tRPC's INTERNAL_SERVER_ERROR, says what kind of error it is
    const { code } = error as { code?: unknown }
    const name = typeof code === 'string' && !error.message.includes(code) ? `${error.name} [${code}]` : error.name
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
const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`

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
