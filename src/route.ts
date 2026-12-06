import fc from 'fast-check'
import { safeParse } from 'zod/v4/core'
import { type Schema, issueList, warnOnce, ZodzillaError } from './internal.js'
import { acceptsAnything } from './invalid.js'
import { type Sentinel, leakedFrom, showSentinel } from './leaks.js'
import { Offline } from './offline.js'
import type { Options } from './options.js'
import { type Bad, type Sent, clip, parseJson, requestsFor } from './requests.js'
import {
  type CheckStats,
  type Note,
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

export { jsonQuery, RawBody, rawBody } from './requests.js'

// Written as a method so handlers typed with a Request subclass (like Next.js's NextRequest) still fit
export type FetchHandler = { handle(request: Request): Response | Promise<Response> }['handle']

export interface RouteOptions<S extends Schema = Schema> extends Options {
  method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  /** The path the requests go to, like '/orders', or with parameters filled in from `params`, like '/orders/:id' */
  path: string
  /** Schema for the JSON body the endpoint takes */
  body?: S
  /** Schema for the path parameters, a z.object() with a field for each :name in the path */
  params?: Schema
  /** Schema for the query string. By default each field is sent as name=value, and a list as the name repeated */
  query?: Schema
  /** Writes the query string (the part after the ?) for a value, when it isn't sent field by field */
  encodeQuery?: (query: unknown) => string
  /**
   * Reads a query string back, as the endpoint does, with encodeQuery, so zodzilla can judge queries as the
   * endpoint sees them. zz.jsonQuery(name) gives both, for a query that's JSON in one field
   */
  decodeQuery?: (text: string) => unknown
  /** If given, the JSON a valid request gets back (with a 2xx status) must match it */
  response?: Schema
  /**
   * Text that must never come back, in any response's body or headers, like another tenant's names and ids. A
   * string is matched exactly, and a regex as it says. Text that was in the request too doesn't count
   */
  mustNotContain?: readonly Sentinel[]
  /** Statuses a valid body may get besides 2xx and 3xx, like [404, 409]. Anything else is a failure */
  allowStatus?: readonly number[]
  /**
   * How many valid bodies must succeed (a 2xx or 3xx), rather than get a status from allowStatus. Without it,
   * zodzilla warns when none do, since then the check only tested the endpoint turning bodies away
   */
  minSuccesses?: number
  /** Statuses an invalid request must get. Default [400, 422], and a bad path parameter may also get a 404 */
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
  /**
   * Stops requests to any host but loopback and allowHosts while the check runs, and fails on each. It can't
   * see raw sockets or child processes. zz.serve's own requests are to loopback, so they go through
   */
  offline?: boolean
  /** Hosts the handler may reach, with offline on */
  allowHosts?: readonly string[]
  /**
   * Requests to always try first, like the `always test it` line from an earlier failure: bodies, or once the
   * route has params or a query, objects like { params, query, body }
   */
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

/**
 * Fuzzes an HTTP endpoint through a fetch-style handler (Request in, Response out). Valid requests must
 * not get a 4xx or 5xx (beyond `allowStatus`); invalid ones, including broken JSON, must get a 400 or 422
 * (or `rejectStatus`). Resolves to counts of what happened to the requests.
 */
export async function checkRoute<S extends Schema>(
  handler: FetchHandler,
  options: RouteOptions<S>,
): Promise<CheckStats> {
  const guard = options.offline ? await Offline.start(options.allowHosts) : undefined
  try {
    return await checkRouteWith(handler, options, guard)
  } finally {
    await guard?.stop()
  }
}

async function checkRouteWith<S extends Schema>(
  handler: FetchHandler,
  options: RouteOptions<S>,
  guard: Offline | undefined,
): Promise<CheckStats> {
  const { method, path, body: schema } = options
  if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    throw new ZodzillaError(`checkRoute needs GET, HEAD, POST, PUT, PATCH or DELETE, not ${method}`)
  }
  const subject = `${method} ${path}`
  checkRouteShape(options, subject)
  const settings: Settings = {
    subject,
    callSite: frames(new Error()),
    ...fromEnvironment(subject, options),
    maxShrinks: options.maxShrinks,
    maxFailures: maxFailuresFrom(options.maxFailures),
  }
  const found = new Failures(settings)
  if (schema && acceptsAnything(schema)) {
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
  const requests = requestsFor(options, options, subject, budget)
  // A route that takes only a body talks about bodies, as it always has
  const noun = requests.bodyOnly ? 'body' : 'request'

  const sendAny = sender(handler, options)
  // With offline on, a request that made the handler reach for the network fails, whatever else happened
  const send = async (sent: Sent, credentials?: Record<string, string>) => {
    guard?.take()
    const reply = await sendAny(sent, credentials)
    const [host] = guard?.take() ?? []
    if (host !== undefined) throw new Verdict(`${subject} tried to reach ${host}`, { kind: `offline: ${host}` })
    return reply
  }

  const replyNotes = (reply: { status: number; text: string }): Note[] => [
    ['status', String(reply.status)],
    ['response', clip(reply.text) || '(empty)'],
  ]
  // Throws if a response carries text from mustNotContain that its request didn't
  const noLeaks = (
    reply: { status: number; text: string; headers: Record<string, string> },
    sent: Sent,
    notes: Note[] = [],
  ) => {
    const leak = leakedFrom(options.mustNotContain ?? [], reply, sent)
    if (!leak) return
    throw new Verdict(`${subject} sent back text from mustNotContain: ${showSentinel(leak.sentinel)}`, {
      notes: [...notes, ['found in', leak.place], ...replyNotes(reply)],
      kind: 'leak',
    })
  }
  const examples = (options.examples ?? []).map(requests.example)

  await runPass(
    'valid',
    requests.good,
    examples.flatMap((e) => (e.good ? [e.request] : [])),
    async (sent) => {
      stats.valid.runs++
      const reply = await send(sent)
      if ('error' in reply) throw new Verdict(`${subject} threw on a valid ${noun}`, { thrown: reply.error })
      const logged = { thrown: reply.logged, thrownBy: 'Logged while handling it' }
      // Fastify, for one, turns away JSON with a __proto__ key, which prototype poisoning relies on. That's a
      // fair answer, even though the schema accepts the rest of the body
      const poisonous = rejectStatus.includes(reply.status) && /"__proto__":/.test(sent.text ?? '')
      if (reply.status >= 400 && !allowStatus.includes(reply.status) && !poisonous) {
        throw new Verdict(`${subject} returned ${reply.status} for a valid ${noun}`, {
          notes: replyNotes(reply),
          ...logged,
        })
      }
      if (options.response && reply.status < 300 && method !== 'HEAD') {
        const json = parseJson(reply.text)
        const result = json.ok ? safeParse(options.response, json.value) : undefined
        if (!result?.success) {
          const mismatch = result ? issueList(result.error.issues, 'response') : "the response isn't JSON"
          throw new Verdict(`${subject} returned a response that doesn't match the response schema`, {
            notes: [...replyNotes(reply), ['mismatch', mismatch]],
          })
        }
      }
      noLeaks(reply, sent)
      if (reply.status >= 400) tally(stats.valid.refused, String(reply.status))
      else stats.valid.succeeded++
    },
    requests.present,
    settings,
    found,
  )
  requireSuccesses(
    stats.valid,
    options.minSuccesses,
    settings,
    { inputs: `valid ${requests.bodyOnly ? 'bodies' : 'requests'} sent to`, verb: 'got', option: 'allowStatus' },
    found,
  )

  await runPass(
    'invalid',
    requests.bad,
    examples.flatMap((e) => (e.good ? [] : [e.request])),
    async (bad: Bad) => {
      stats.invalid.runs++
      const reply = await send(bad)
      const why: Note = ['why bad', requests.why(bad)]
      const what = bad.malformed
        ? `a request with broken percent-encoding in its ${bad.part === 'params' ? 'path' : 'query'}`
        : `an invalid ${noun}`
      if ('error' in reply) throw new Verdict(`${subject} threw on ${what}`, { thrown: reply.error, notes: [why] })
      // Broken encoding only has to be handled: a lenient decoder may well make sense of it
      const expected = bad.part === 'params' && !rejectStatus.includes(404) ? [...rejectStatus, 404] : rejectStatus
      if (bad.malformed ? reply.status < 500 : expected.includes(reply.status)) {
        noLeaks(reply, bad, [why])
        return tally(stats.invalid.rejected, String(reply.status))
      }
      const instead = bad.malformed ? 'instead of handling it' : `instead of rejecting it with ${expected.join(' or ')}`
      const headline =
        reply.status >= 500
          ? `${subject} returned ${reply.status} for ${what}, ${instead}`
          : reply.status < 400
            ? `${subject} accepted ${what}`
            : `${subject} rejected ${what} with ${reply.status}, not ${expected.join(' or ')}. If that's on purpose, set rejectStatus`
      throw new Verdict(headline, {
        notes: [why, ...replyNotes(reply)],
        thrown: reply.logged,
        thrownBy: 'Logged while handling it',
      })
    },
    requests.present,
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
    fc.tuple(requests.good, breaks),
    [],
    async ([sent, broken]) => {
      turnedAway.runs++
      const good = await headersFrom(auth.headers, { method, path: sent.url, body: sent.text ?? '' })
      const { credentials, phrase } = breakCredentials(good, broken)
      const reply = await send(sent, credentials)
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
      // If good credentials get the same status for the same request, the broken ones made no difference
      if (rejected && !auth.rejectStatus && reply.status !== 401 && reply.status !== 403) {
        const control = await send(sent)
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
      if (rejected) {
        noLeaks(reply, sent, notes)
        return tally(turnedAway.rejected, String(reply.status))
      }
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
    // A pinned request can't bring back broken credentials, so there's no `always test it` line
    ([sent]) => ({ ...requests.present(sent), pin: undefined }),
    settings,
    found,
  )
  found.report()
  return stats
}

export type Reply =
  | { status: number; text: string; headers: Record<string, string>; logged: unknown }
  | { error: unknown }

/**
 * Sends requests to a handler, with the route's headers and its good credentials, unless it's handed broken
 * ones. It catches what the handler logs while it works, both to keep test output quiet and so a report can
 * show what crashed and where
 */
export function sender(
  handler: FetchHandler,
  {
    method,
    headers,
    auth,
    captureLogs,
    around,
  }: Pick<RouteOptions, 'method' | 'headers' | 'auth' | 'captureLogs' | 'around'>,
) {
  return async ({ url, text }: Sent, credentials?: Record<string, string>): Promise<Reply> => {
    const outgoing = { method, path: url, body: text ?? '' }
    const request = new Request(new URL(url, 'http://localhost'), {
      method,
      headers: {
        ...(text === undefined ? {} : { 'content-type': 'application/json' }),
        ...(await headersFrom(headers, outgoing)),
        ...(credentials ?? (await headersFrom(auth?.headers, outgoing))),
      },
      ...(text === undefined ? {} : { body: text }),
    })
    const logged: unknown[] = []
    const { error: consoleError, warn: consoleWarn } = console
    console.error = console.warn = (...args: unknown[]) => void logged.push(...args)
    const unhook = captureLogs?.((entry) => void logged.push(entry))
    try {
      const response = await (around ? around(async () => handler(request), request) : handler(request))
      // Checked by shape, not instanceof, since a handler may use another fetch implementation's Response
      if (typeof response?.status === 'number' && typeof response.text === 'function') {
        return {
          status: response.status,
          text: await response.text(),
          headers: response.headers ? Object.fromEntries(response.headers) : {},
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
}

/** Checks that the route's options fit together, before anything is generated */
function checkRouteShape({ method, path, body, params, query }: RouteOptions<Schema>, subject: string) {
  if (body && (method === 'GET' || method === 'HEAD')) {
    throw new ZodzillaError(
      `${method} requests have no body, so ${subject} can't take one. Use query or params instead`,
    )
  }
  if (!body && !params && !query) {
    throw new ZodzillaError(`${subject} has nothing to vary: give it a body, query or params schema`)
  }
  const names = path.match(/:\w+/g) ?? []
  if (names.length && !params) {
    throw new ZodzillaError(`${subject}'s path has ${names.join(' and ')} in it, so give params a schema for them`)
  }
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
