import fc from 'fast-check'
import type * as core from 'zod/v4/core'
import { $ZodError, safeParse } from 'zod/v4/core'
import { type Schema, accepts, issueList, warnOnce, ZodzillaError } from './internal.js'
import { type InvalidInput, acceptsAnything, describeInvalid, invalid } from './invalid.js'
import { type Sentinel, leaked, showSentinel } from './leaks.js'
import { Offline } from './offline.js'
import type { Options } from './options.js'
import {
  type CheckStats,
  type Note,
  type Settings,
  errorName,
  Failures,
  frames,
  fromEnvironment,
  maxFailuresFrom,
  newStats,
  requireSuccesses,
  runPass,
  tally,
  Verdict,
} from './runner.js'
import { parsed, valid } from './valid.js'

export type Outcome = { threw: true; error: unknown } | { threw: false; value: unknown }

export type ErrorClass = abstract new (...args: never[]) => unknown

interface SharedOptions<S extends Schema> extends Options {
  /** Schema for the argument fn takes */
  input: S
  /** What reports call fn. Defaults to its name: set this when fn wraps the function you're testing */
  name?: string
  /**
   * Wraps every call to fn, to time it, count it, or run it inside a transaction, without wrapping fn itself.
   * `call` runs fn on `input`, and what around resolves to (or throws) counts as fn's result
   */
  around?: (call: () => Promise<unknown>, input: unknown) => Promise<unknown>
  /** If given, whatever fn returns for valid input must match it */
  output?: Schema
  /**
   * Text that must never come back, in what fn returns or the message of an error it throws, like another
   * tenant's names and ids. A string is matched exactly, and a regex as it says. Text that was in the input
   * too doesn't count
   */
  mustNotContain?: readonly Sentinel[]
  /**
   * Errors fn may throw on valid input because they're part of how it works (not found, insufficient
   * funds): a list of error classes, or a predicate. Anything else thrown on valid input is a failure
   */
  allowErrors?: ErrorClass[] | ((error: unknown) => boolean)
  /**
   * How many valid inputs must succeed, rather than end in an allowed error. Without it, zodzilla warns when
   * none do, since then the check only tested fn turning input away
   */
  minSuccesses?: number
  /**
   * Stops requests to any host but loopback and allowHosts while the check runs, and fails on each. It can't
   * see raw sockets or child processes
   */
  offline?: boolean
  /** Hosts fn may reach, with offline on */
  allowHosts?: readonly string[]
  /** Inputs to always try first, like the `always test it` line from an earlier failure. Each goes to the pass it fits */
  examples?: unknown[]
  /** Rerun just one earlier failure, using the `rerun just this` line from its report */
  replay?: string
  numRuns?: number
  seed?: number
  /** How many simpler inputs to try once one fails, before reporting the simplest so far. Default 1000 */
  maxShrinks?: number
  /**
   * How many different ways of failing to look for before stopping. Default 1: the check stops at its first
   * failure. Above that it keeps going, and reports each different failure with its own replay
   */
  maxFailures?: number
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
 * Resolves to counts of what happened to the inputs.
 */
export function check<S extends Schema>(
  fn: (input: core.output<S>) => unknown,
  options: CheckParsedOptions<S>,
): Promise<CheckStats>
export function check<S extends Schema>(
  fn: (input: core.input<S>) => unknown,
  options: CheckOptions<S>,
): Promise<CheckStats>
export function check(
  fn: (input: never) => unknown,
  options: CheckOptions<Schema> | CheckParsedOptions<Schema>,
): Promise<CheckStats> {
  return checkAs(PLAIN, fn, options)
}

/**
 * check() for a tRPC procedure, through a caller (`createCaller(ctx).orders.create`), with tRPC's errors
 * understood: the procedure may throw any TRPCError on valid input except INTERNAL_SERVER_ERROR, which is
 * how tRPC hands back a crash, and bad input must get tRPC's BAD_REQUEST caused by the ZodError. Reports
 * name the procedure by its path.
 */
export function trpc<S extends Schema>(
  procedure: (input: core.input<S>) => unknown,
  options: CheckOptions<S>,
): Promise<CheckStats> {
  return checkAs(TRPC, procedure as (input: never) => unknown, {
    ...options,
    allowErrors: options.allowErrors ?? procedureErrors,
  })
}

/** The errors a tRPC procedure may throw on valid input: any TRPCError but INTERNAL_SERVER_ERROR, which is a crash */
export const procedureErrors = (error: unknown) => isTrpcError(error) && error.code !== 'INTERNAL_SERVER_ERROR'

/** Whether fn is a procedure on a tRPC caller, which is a proxy whose .name isn't a string */
export const isProcedure = (fn: (input: never) => unknown) => typeof fn.name !== 'string'

async function checkAs(
  kind: Kind,
  fn: (input: never) => unknown,
  options: CheckOptions<Schema> | CheckParsedOptions<Schema>,
): Promise<CheckStats> {
  const guard = options.offline ? await Offline.start(options.allowHosts) : undefined
  try {
    return await checkWith(kind, fn, options, guard)
  } finally {
    await guard?.stop()
  }
}

async function checkWith(
  kind: Kind,
  fn: (input: never) => unknown,
  options: CheckOptions<Schema> | CheckParsedOptions<Schema>,
  guard: Offline | undefined,
): Promise<CheckStats> {
  const subject = subjectOf(fn, options.name)
  const settings: Settings = {
    subject,
    callSite: frames(new Error()),
    ...fromEnvironment(subject, options),
    maxShrinks: options.maxShrinks,
    maxFailures: maxFailuresFrom(options.maxFailures),
  }
  const found = new Failures(settings)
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
  // With offline on, a call that tried to reach the network fails, whatever else it did
  const call = async (value: unknown) => {
    guard?.take()
    const outcome = await run(fn, value, options.around)
    const [host] = guard?.take() ?? []
    if (host !== undefined) throw new Verdict(`${subject} tried to reach ${host}`, { kind: `offline: ${host}` })
    return outcome
  }
  const raw = options.given !== 'parsed'
  const examples = options.examples ?? []
  const stats = newStats()
  // Throws if fn handed back text from mustNotContain that it wasn't given
  const noLeaks = (outcome: Outcome, input: unknown) => {
    const sentinel = leaked(options.mustNotContain ?? [], outcome.threw ? outcome.error : outcome.value, input)
    if (sentinel === undefined) return
    const text = showSentinel(sentinel)
    throw outcome.threw
      ? new Verdict(`${subject} threw an error whose message has text from mustNotContain: ${text}`, {
          thrown: outcome.error,
          kind: 'leak',
        })
      : new Verdict(`${subject} returned text from mustNotContain: ${text}`, {
          notes: [['returned', fc.stringify(outcome.value)]],
          kind: 'leak',
        })
  }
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
      stats.valid.runs++
      const outcome = await call(value)
      if (outcome.threw) {
        if (!allowed(options.allowErrors, outcome.error)) {
          throw new Verdict(`${subject} threw on valid input`, { thrown: outcome.error })
        }
        noLeaks(outcome, value)
        return tally(stats.valid.refused, errorName(outcome.error))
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
      noLeaks(outcome, value)
      stats.valid.succeeded++
    },
    shown,
    settings,
    found,
  )
  requireSuccesses(
    stats.valid,
    options.minSuccesses,
    settings,
    {
      inputs: 'valid inputs to',
      verb: 'threw',
      option: 'allowErrors',
    },
    found,
  )

  const rejects = options.given === 'parsed' || anything ? false : (options.rejects ?? 'zod-error')
  if (rejects === false) {
    found.report()
    return stats
  }
  const rejected =
    typeof rejects === 'function'
      ? rejects
      : rejects === 'zod-error'
        ? (outcome: Outcome) => outcome.threw && kind.zodError(outcome.error)
        : (outcome: Outcome) => outcome.threw && !kind.crashed(outcome.error)
  await runPass(
    'invalid',
    invalid(schema, options),
    examples.filter((e) => !accepts(schema, e)).map((e) => describeInvalid(schema, e, [])),
    async (bad) => {
      stats.invalid.runs++
      const outcome = await call(bad.value)
      if (rejected(outcome, bad)) {
        noLeaks(outcome, bad.value)
        return tally(stats.invalid.rejected, outcome.threw ? errorName(outcome.error) : 'returned a value')
      }
      const notes: Note[] = [['why bad', issueList(bad.issues)]]
      if (!outcome.threw) notes.push(['returned', fc.stringify(outcome.value)])
      throw new Verdict(invalidHeadline(subject, outcome, rejects, kind), {
        notes,
        ...(outcome.threw ? { thrown: outcome.error } : {}),
      })
    },
    (bad) => shown(bad.value),
    settings,
    found,
  )
  found.report()
  return stats
}

/** What reports call fn: the `name` option, checked, or else fn's own name */
export function subjectOf(fn: (input: never) => unknown, name: unknown): string {
  if (name === undefined) return nameOf(fn)
  if (typeof name === 'string') return name
  // Reading .name off some versions of tRPC's caller calls a procedure that isn't there, and the promise it
  // returns rejects. Nobody else will handle that
  if (isThenable(name)) Promise.resolve(name).catch(() => {})
  const what = isThenable(name) ? 'a Promise' : name === null ? 'null' : `a ${typeof name}`
  throw new ZodzillaError(
    `name should be a string, like 'orders.create', not ${what}. Reading .name off a tRPC procedure doesn't give ` +
      'its name: check it with zz.trpc, which names it by its path, or write the name out',
  )
}

/** What reports call the function under test. Inline lambdas have no name, so they're "fn" */
function nameOf(fn: (input: never) => unknown): string {
  if (typeof fn.name === 'string') return fn.name || 'fn'
  // A tRPC caller is a proxy whose every property, .name included, is another proxy. Recent versions answer
  // toString() with "tRPC.proxy(<procedure path>)"; older ones call a procedure called toString, which fails
  try {
    const text: unknown = fn.toString()
    if (isThenable(text)) Promise.resolve(text).catch(() => {})
    return (typeof text === 'string' && /^tRPC\.proxy\((.+)\)$/.exec(text)?.[1]) || 'fn'
  } catch {
    return 'fn'
  }
}

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  (typeof value === 'object' || typeof value === 'function') &&
  value !== null &&
  typeof (value as { then?: unknown }).then === 'function'

/** What counts as a crash, and as turning input away with a ZodError, for the kind of code under test */
interface Kind {
  crashed: (error: unknown) => boolean
  zodError: (error: unknown) => boolean
}

const crashes = [TypeError, RangeError, ReferenceError, SyntaxError]
export const isCrash = (error: unknown) => crashes.some((kind) => error instanceof kind)

const PLAIN: Kind = { crashed: isCrash, zodError: causedByZod }

// tRPC hands back a crash as an INTERNAL_SERVER_ERROR, and bad input as a BAD_REQUEST caused by the ZodError
const TRPC: Kind = {
  crashed: (error) => isCrash(error) || (isTrpcError(error) && error.code === 'INTERNAL_SERVER_ERROR'),
  zodError: (error) => isTrpcError(error) && error.code === 'BAD_REQUEST' && causedByZod(error),
}

/** A TRPCError, known by its shape so zodzilla doesn't depend on @trpc/server */
export const isTrpcError = (error: unknown): error is Error & { code: string } =>
  error instanceof Error && error.name === 'TRPCError' && typeof (error as { code?: unknown }).code === 'string'

function invalidHeadline(
  subject: string,
  outcome: Outcome,
  rejects: NonNullable<CheckOptions<Schema>['rejects']>,
  kind: Kind,
): string {
  if (typeof rejects === 'function') return `${subject}'s response to invalid input didn't satisfy rejects`
  if (!outcome.threw) return `${subject} accepted invalid input`
  if (rejects === 'zod-error' && !kind.crashed(outcome.error)) {
    return `${subject} threw on invalid input, but not a ZodError. If that's how it rejects input, set rejects: 'throws' or pass a predicate`
  }
  return `${subject} crashed on invalid input instead of rejecting it`
}

export function allowed(allowErrors: SharedOptions<Schema>['allowErrors'], error: unknown): boolean {
  if (typeof allowErrors === 'function') return allowErrors(error)
  return (allowErrors ?? []).some((kind) => error instanceof kind)
}

export function causedByZod(error: unknown): boolean {
  // Bounded, in case of a cyclic cause chain
  for (let depth = 0; depth < 10 && error instanceof Error; depth++) {
    if (error instanceof $ZodError) return true
    error = error.cause
  }
  return error instanceof $ZodError
}

async function run(
  fn: (input: never) => unknown,
  value: unknown,
  around: SharedOptions<Schema>['around'],
): Promise<Outcome> {
  try {
    return {
      threw: false,
      value: await (around ? around(async () => fn(value as never), value) : fn(value as never)),
    }
  } catch (error) {
    return { threw: true, error }
  }
}
