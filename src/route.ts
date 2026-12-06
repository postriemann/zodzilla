import fc from 'fast-check'
import { safeParse } from 'zod/v4/core'
import { type Schema, accepts, budgetedFilter, issueList, warnOnce, ZodzillaError } from './internal.js'
import { acceptsAnything, invalid } from './invalid.js'
import type { Options } from './options.js'
import {
  type CheckStats,
  type Note,
  type Presentation,
  type Settings,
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
import { valid } from './valid.js'

// Written as a method so handlers typed with a Request subclass (like Next.js's NextRequest) still fit
type FetchHandler = { handle(request: Request): Response | Promise<Response> }['handle']

export interface RouteOptions<S extends Schema> extends Options {
  /** The HTTP method. checkRoute sends a JSON body, so GET and HEAD aren't supported yet */
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  /** The path the requests go to, like '/orders' */
  path: string
  /** Schema for the JSON body the endpoint takes */
  body: S
  /** If given, the JSON a valid body gets back (with a 2xx status) must match it */
  response?: Schema
  /** Statuses a valid body may get besides 2xx and 3xx, like [404, 409]. Anything else is a failure */
  allowStatus?: readonly number[]
  /**
   * How many valid bodies must succeed (a 2xx or 3xx), rather than get a status from allowStatus. Without it,
   * zodzilla warns when none do, since then the check only tested the endpoint turning bodies away
   */
  minSuccesses?: number
  /** Statuses an invalid body must get. Default [400, 422] */
  rejectStatus?: readonly number[]
  /**
   * Headers to send with every request. content-type is already application/json. A function is called for each
   * request, with its method, path and body, for headers that change, like a token that expires or a signature
   */
  headers?: HeaderSource
  /**
   * The credentials the endpoint needs, sent with every request. With these, zodzilla also sends good bodies
   * with the credentials missing or broken (cut short, changed by one character, under the wrong scheme),
   * and those mustn't be let in (a 2xx or 3xx) or crash the endpoint
   */
  auth?: {
    /** Credential headers, like { authorization: `Bearer ${token}` }, or a function that works them out for each request */
    headers: HeaderSource
    /**
     * Statuses a request with missing or broken credentials must get. Default: any 4xx, except that a 4xx other
     * than 401 or 403 that good credentials get too, for the same body, counts as letting the request in
     */
    rejectStatus?: readonly number[]
  }
  /**
   * Wraps every request, to time it, count it, or run it inside a transaction, without wrapping the handler.
   * `call` sends `request` to the handler, and around must resolve to the Response it gives
   */
  around?: (call: () => Promise<Response>, request: Request) => Promise<Response>
  /**
   * Hooks up a logger that console capture can't see, like pino writing straight to stdout. zodzilla calls it
   * before each request with `record`, to hand log entries to, and calls the function it returns afterwards to
   * unhook. An Error, or an entry with one in an `err` or `error` field (as an object or a JSON line), goes in
   * the report
   */
  captureLogs?: (record: (entry: unknown) => void) => () => void
  /** Bodies to always try first, like the `always test it` line from an earlier failure */
  examples?: unknown[]
  /** Rerun just one earlier failure, using the `rerun just this` line from its report */
  replay?: string
  numRuns?: number
  seed?: number
  /** How many simpler requests to try once one fails, before reporting the simplest so far. Default 1000 */
  maxShrinks?: number
  /**
   * How many different ways of failing to look for before stopping. Default 1: the check stops at its first
   * failure. Above that it keeps going, and reports each different failure with its own replay
   */
  maxFailures?: number
}

/** Headers, or a function that works them out for each request */
export type HeaderSource =
  | Record<string, string>
  | ((request: OutgoingRequest) => Record<string, string> | Promise<Record<string, string>>)

/** The request a header function is working out headers for */
export interface OutgoingRequest {
  method: string
  path: string
  /** The body exactly as it's sent, for signing */
  body: string
}

const headersFrom = async (source: HeaderSource | undefined, request: OutgoingRequest) =>
  typeof source === 'function' ? await source(request) : (source ?? {})

/** A request body sent exactly as written, for pinning bodies that aren't valid JSON */
export class RawBody {
  constructor(readonly text: string) {}
}

export const rawBody = (text: string) => new RawBody(text)

interface BadBody {
  text: string
  /** The body parsed, when it's valid JSON */
  value?: unknown
}

type Reply = { status: number; text: string; logged: unknown } | { error: unknown }

/**
 * Fuzzes an HTTP endpoint through a fetch-style handler (Request in, Response out). Valid bodies must
 * not get a 4xx or 5xx (beyond `allowStatus`); invalid bodies, including broken JSON, must get a 400 or
 * 422 (or `rejectStatus`). Resolves to counts of what happened to the requests.
 */
export async function checkRoute<S extends Schema>(
  handler: FetchHandler,
  options: RouteOptions<S>,
): Promise<CheckStats> {
  const { method, path, body: schema } = options
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    throw new ZodzillaError(`checkRoute sends a JSON body, so it needs POST, PUT, PATCH or DELETE, not ${method}`)
  }
  const subject = `${method} ${path}`
  const settings: Settings = {
    subject,
    callSite: frames(new Error()),
    ...fromEnvironment(subject, options),
    maxShrinks: options.maxShrinks,
    maxFailures: maxFailuresFrom(options.maxFailures),
  }
  const found = new Failures(settings)
  if (acceptsAnything(schema)) {
    warnOnce(
      schema,
      `The body schema for ${subject} accepts any value (through a .catch() or z.unknown(), say), so the only ` +
        'bad bodies zodzilla can send are broken JSON, and good ones may look nothing like real ones. If the ' +
        'schema wraps a stricter one, point zodzilla at that instead.',
    )
  }
  const allowStatus = options.allowStatus ?? []
  const rejectStatus = options.rejectStatus ?? [400, 422]
  const budget = options.maxRejections ?? 1000
  const stats = newStats()

  // Credentials go with every request, unless the auth pass hands in broken ones
  const send = async (text: string, credentials?: Record<string, string>): Promise<Reply> => {
    const outgoing = { method, path, body: text }
    const headers = {
      'content-type': 'application/json',
      ...(await headersFrom(options.headers, outgoing)),
      ...(credentials ?? (await headersFrom(options.auth?.headers, outgoing))),
    }
    const request = new Request(new URL(path, 'http://localhost'), { method, headers, body: text })
    // Frameworks turn a crash into a 500 and log it. Catch the log, both to keep test output quiet and
    // so the report can show what crashed and where
    const logged: unknown[] = []
    const { error: consoleError, warn: consoleWarn } = console
    console.error = console.warn = (...args: unknown[]) => void logged.push(...args)
    const unhook = options.captureLogs?.((entry) => void logged.push(entry))
    const { around } = options
    try {
      const response = await (around ? around(async () => handler(request), request) : handler(request))
      // Checked by shape, not instanceof, since a handler may use another fetch implementation's Response
      if (typeof response?.status === 'number' && typeof response.text === 'function') {
        return {
          status: response.status,
          text: await response.text(),
          logged: logged.map(errorIn).find((error) => error !== undefined) ?? logged[0],
        }
      }
    } catch (error) {
      return { error }
    } finally {
      console.error = consoleError
      console.warn = consoleWarn
      unhook?.()
    }
    throw new ZodzillaError(
      'around should resolve to the Response from call(), like around: async (call) => { ...; return call() }',
    )
  }

  const replyNotes = (reply: { status: number; text: string }): Note[] => [
    ['status', String(reply.status)],
    ['response', clip(reply.text) || '(empty)'],
  ]
  const examples = (options.examples ?? []).map((example) => exampleBody(example, schema))
  const goodBodies = jsonBodies(schema, options, subject, budget)

  await runPass(
    'valid',
    goodBodies,
    examples.filter((e) => e.valid).map((e) => e.text),
    async (text) => {
      stats.valid.runs++
      const reply = await send(text)
      if ('error' in reply) throw new Verdict(`${subject} threw on a valid body`, { thrown: reply.error })
      const logged = { thrown: reply.logged, thrownBy: 'Logged while handling it' }
      // Fastify, for one, turns away JSON with a __proto__ key, which prototype poisoning relies on. That's a
      // fair answer, even though the schema accepts the rest of the body
      const poisonous = rejectStatus.includes(reply.status) && /"__proto__":/.test(text)
      if (reply.status >= 400 && !allowStatus.includes(reply.status) && !poisonous) {
        throw new Verdict(`${subject} returned ${reply.status} for a valid body`, {
          notes: replyNotes(reply),
          ...logged,
        })
      }
      if (options.response && reply.status < 300) {
        const json = parseJson(reply.text)
        const result = json.ok ? safeParse(options.response, json.value) : undefined
        if (!result?.success) {
          const mismatch = result ? issueList(result.error.issues, 'response') : "the response isn't JSON"
          throw new Verdict(`${subject} returned a response that doesn't match the response schema`, {
            notes: [...replyNotes(reply), ['mismatch', mismatch]],
          })
        }
      }
      if (reply.status >= 400) tally(stats.valid.refused, String(reply.status))
      else stats.valid.succeeded++
    },
    (text) => presentBody({ text, value: JSON.parse(text) }),
    settings,
    found,
  )
  requireSuccesses(
    stats.valid,
    options.minSuccesses,
    settings,
    {
      inputs: 'valid bodies sent to',
      verb: 'got',
      option: 'allowStatus',
    },
    found,
  )

  await runPass(
    'invalid',
    badBodies(schema, options, goodBodies, budget),
    examples.filter((e) => !e.valid),
    async (bad) => {
      stats.invalid.runs++
      const reply = await send(bad.text)
      const why: Note = [
        'why bad',
        'value' in bad ? issueList(safeParse(schema, bad.value).error?.issues ?? [], 'body') : "it isn't valid JSON",
      ]
      if ('error' in reply)
        throw new Verdict(`${subject} threw on an invalid body`, { thrown: reply.error, notes: [why] })
      if (rejectStatus.includes(reply.status)) return tally(stats.invalid.rejected, String(reply.status))
      const expected = rejectStatus.join(' or ')
      const headline =
        reply.status >= 500
          ? `${subject} returned ${reply.status} for an invalid body, instead of rejecting it with ${expected}`
          : reply.status < 400
            ? `${subject} accepted an invalid body`
            : `${subject} rejected an invalid body with ${reply.status}, not ${expected}. If that's on purpose, set rejectStatus`
      throw new Verdict(headline, {
        notes: [why, ...replyNotes(reply)],
        thrown: reply.logged,
        thrownBy: 'Logged while handling it',
      })
    },
    presentBody,
    settings,
    found,
  )

  if (!options.auth) {
    found.report()
    return stats
  }
  const auth = options.auth
  const turnedAway = (stats.auth = { runs: 0, rejected: {} })
  await runPass(
    'auth',
    fc.tuple(goodBodies, breaks),
    [],
    async ([text, broken]) => {
      turnedAway.runs++
      const good = await headersFrom(auth.headers, { method, path, body: text })
      const { credentials, phrase } = breakCredentials(good, broken)
      const reply = await send(text, credentials)
      const what = `a request with ${phrase}`
      const notes: Note[] = [['credentials', phrase === 'no credentials' ? 'none' : phrase.replace(/^its /, '')]]
      // Kinds leave out how the credentials were broken, which is often not what matters
      if ('error' in reply) {
        throw new Verdict(`${subject} threw on ${what}`, { thrown: reply.error, notes, kind: 'threw' })
      }
      const rejected = auth.rejectStatus
        ? auth.rejectStatus.includes(reply.status)
        : reply.status >= 400 && reply.status < 500
      // A 4xx that isn't about credentials, like a 404, may come from the handler after it let the request in.
      // If good credentials get the same status for the same body, the broken ones made no difference
      if (rejected && !auth.rejectStatus && reply.status !== 401 && reply.status !== 403) {
        const control = await send(text)
        if (!('error' in control) && control.status === reply.status) {
          throw new Verdict(
            `${subject} let in ${what}, which got ${reply.status} just as good credentials do. ` +
              `If ${reply.status} is also how it turns bad credentials away, set auth.rejectStatus`,
            {
              notes: [...notes, ...replyNotes(reply)],
              thrown: reply.logged,
              thrownBy: 'Logged while handling it',
              kind: 'let in',
            },
          )
        }
      }
      if (rejected) return tally(turnedAway.rejected, String(reply.status))
      const headline =
        reply.status < 400
          ? `${subject} let in ${what}`
          : reply.status >= 500
            ? `${subject} returned ${reply.status} for ${what}, instead of turning it away`
            : `${subject} turned away ${what} with ${reply.status}, not ${auth.rejectStatus?.join(' or ')}. ` +
              "If that's on purpose, set auth.rejectStatus"
      throw new Verdict(headline, {
        notes: [...notes, ...replyNotes(reply)],
        thrown: reply.logged,
        thrownBy: 'Logged while handling it',
        kind: reply.status < 400 ? 'let in' : `got ${reply.status}`,
      })
    },
    // A pinned body can't bring back broken credentials, so there's no `always test it` line
    ([text]) => ({ ...presentBody({ text, value: JSON.parse(text) }), pin: undefined }),
    settings,
    found,
  )
  found.report()
  return stats
}

// Ways to break credentials, first the one shrinking settles on: sending none at all
const KINDS = [
  'missing',
  'empty',
  'scheme only',
  'wrong scheme',
  'cut short',
  'one changed',
  'too long',
  'random',
] as const

/** How to break credentials: which way, which header, where in it, and random text where needed */
const breaks = fc.record({
  kind: fc.constantFrom(...KINDS),
  header: fc.nat(),
  at: fc.nat(),
  text: fc.string({ minLength: 1, maxLength: 40 }),
})

/**
 * Credentials broken the way `broken` says, and a phrase for reports that says how without giving the
 * credentials away
 */
function breakCredentials(
  credentials: Record<string, string>,
  broken: { kind: (typeof KINDS)[number]; header: number; at: number; text: string },
): { credentials: Record<string, string>; phrase: string } {
  const names = Object.keys(credentials)
  if (broken.kind === 'missing' || !names.length) return { credentials: {}, phrase: 'no credentials' }
  const name = names[broken.header % names.length]!
  const value = credentials[name]!
  // "Bearer abc" has a scheme; a cookie like "session=abc" doesn't
  const [, scheme, schemed] = /^([A-Za-z][\w-]*) (\S+)$/.exec(value) ?? []
  const token = schemed ?? value
  const withToken = (t: string) => (scheme ? `${scheme} ${t}` : t)
  const set = (to: string, how: string) => ({
    credentials: { ...credentials, [name]: to },
    phrase: `its ${name} header ${how}`,
  })
  const at = broken.at % Math.max(token.length, 1)
  switch (broken.kind) {
    case 'empty':
      return set('', 'empty')
    case 'scheme only':
      if (scheme) return set(scheme, `set to just "${scheme}"`)
      break
    case 'wrong scheme':
      if (scheme) {
        const other = scheme.toLowerCase() === 'bearer' ? 'Basic' : 'Bearer'
        return set(`${other} ${token}`, `using "${other}" instead of "${scheme}"`)
      }
      break
    case 'one changed':
      return set(
        withToken(token.slice(0, at) + (token[at] === 'A' ? 'B' : 'A') + token.slice(at + 1)),
        'changed by one character',
      )
    case 'too long':
      return set(withToken(token + 'a'.repeat(10_000)), '10,000 characters too long')
    case 'random':
      return set(broken.text, 'replaced with random text')
  }
  return set(withToken(token.slice(0, at)), 'cut short')
}

/** Bodies the schema accepts, as JSON text. Each one is checked after a JSON round trip, since that's what the endpoint gets */
function jsonBodies(schema: Schema, options: Options, subject: string, budget: number): fc.Arbitrary<string> {
  return budgetedFilter(
    valid(schema, options).map(toJson),
    (text) => text !== undefined && accepts(schema, JSON.parse(text)),
    budget,
    () =>
      `Couldn't build a valid JSON body for ${subject}: ${budget} bodies in a row stopped matching the schema ` +
      "after going through JSON. That usually means it uses something JSON can't carry, like z.date(), " +
      'z.bigint() or z.map(). For a JSON body use z.coerce.date() or z.iso.datetime() instead',
  ) as fc.Arbitrary<string>
}

/** Bodies the schema rejects (after a JSON round trip), plus some that aren't JSON at all */
function badBodies(
  schema: Schema,
  options: Options,
  goodBodies: fc.Arbitrary<string>,
  budget: number,
): fc.Arbitrary<BadBody> {
  const broken = fc.oneof(
    fc.constantFrom('', '{', '[', 'undefined', 'NaN', "{'single': 'quotes'}", '{"trailing": "comma",}'),
    // A real body cut off part way, like a dropped connection
    fc.tuple(goodBodies, fc.nat()).map(([text, at]) => text.slice(0, at % Math.max(text.length, 1))),
  )
  const notJson = budgetedFilter(
    broken,
    (text) => !parseJson(text).ok,
    budget,
    () => "Couldn't generate broken JSON",
  ).map((text): BadBody => ({ text }))
  let rejected: fc.Arbitrary<BadBody>
  try {
    rejected = budgetedFilter(
      invalid(schema, options).map((bad) => toJson(bad.value)),
      (text) => text !== undefined && !accepts(schema, JSON.parse(text)),
      budget,
      () => `Couldn't generate an invalid JSON body: ${budget} in a row became valid after going through JSON`,
    ).map((text): BadBody => ({ text: text!, value: JSON.parse(text!) }))
  } catch (error) {
    // A schema that accepts any value only has broken JSON to reject
    if (error instanceof ZodzillaError) return notJson
    throw error
  }
  return fc.oneof({ weight: 9, arbitrary: rejected }, { weight: 1, arbitrary: notJson })
}

/** The error in a log entry: the entry itself, or the `err` or `error` field of an object or JSON line, like pino's */
function errorIn(entry: unknown): Error | undefined {
  if (entry instanceof Error) return entry
  const json = typeof entry === 'string' && entry.trimStart().startsWith('{') ? parseJson(entry) : undefined
  const object = json ? (json.ok ? json.value : undefined) : entry
  if (typeof object !== 'object' || object === null) return undefined
  const { err, error } = object as { err?: unknown; error?: unknown }
  for (const value of [err, error]) {
    if (value instanceof Error) return value
    // Serialised, as a JSON logger writes it: { type, message, stack }
    const { type, name, message, stack } = (value ?? {}) as Record<string, unknown>
    if (typeof message === 'string') {
      const revived = new Error(message)
      revived.name = typeof type === 'string' ? type : typeof name === 'string' ? name : 'Error'
      revived.stack = typeof stack === 'string' ? stack : `${revived.name}: ${message}`
      return revived
    }
  }
  return undefined
}

function exampleBody(example: unknown, schema: Schema): BadBody & { valid: boolean } {
  if (example instanceof RawBody) {
    const json = parseJson(example.text)
    return json.ok
      ? { text: example.text, value: json.value, valid: accepts(schema, json.value) }
      : { text: example.text, valid: false }
  }
  const text = toJson(example)
  if (text === undefined) throw new ZodzillaError(`Can't send this example as a JSON body: ${fc.stringify(example)}`)
  const value: unknown = JSON.parse(text)
  return { text, value, valid: accepts(schema, value) }
}

function presentBody(body: BadBody): Presentation {
  const isJson = 'value' in body
  return {
    input: isJson ? body.value : body.text,
    rows: [['body', clip(body.text) || '(empty)']],
    pin: isJson ? fc.stringify(body.value) : `zz.rawBody(${JSON.stringify(body.text)})`,
  }
}

function toJson(value: unknown): string | undefined {
  try {
    return JSON.stringify(value)
  } catch {
    // BigInts and circular structures can't be sent as JSON
    return undefined
  }
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

const clip = (text: string) => (text.length > 200 ? `${text.slice(0, 200)}…` : text)
