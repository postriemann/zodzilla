import fc from 'fast-check'
import { safeParse } from 'zod/v4/core'
import { type Schema, accepts, budgetedFilter, defOf, issueList, ZodzillaError } from './internal.js'
import { invalid } from './invalid.js'
import type { Options } from './options.js'
import type { Presentation } from './runner.js'
import { valid } from './valid.js'

/** What a route takes: its path, which may have :parameters in it, and schemas for each part of a request */
export interface Route {
  method: string
  path: string
  body?: Schema | undefined
  params?: Schema | undefined
  query?: Schema | undefined
  encodeQuery?: ((query: unknown) => string) | undefined
  decodeQuery?: ((text: string) => unknown) | undefined
}

/** A request as checkRoute sends it */
export interface Sent {
  /** The path with its parameters filled in, and any query string */
  url: string
  /** The body, exactly as sent */
  text?: string | undefined
  /** The path parameters as the endpoint gets them */
  params?: Record<string, string> | undefined
  /** The query as the endpoint gets it, or as it was before encodeQuery */
  query?: unknown
}

/** A request with one part that breaks a rule */
export interface Bad extends Sent {
  part: 'params' | 'query' | 'body'
  /** The body parsed, when it's JSON */
  value?: unknown
  /** Broken percent-encoding, which a lenient decoder may make sense of, so it only has to not crash the endpoint */
  malformed?: true
}

/** A request body sent exactly as written, for pinning bodies that aren't valid JSON */
export class RawBody {
  constructor(readonly text: string) {}
}

export const rawBody = (text: string) => new RawBody(text)

// Bad percent-encoding: a lone %, a % without two hex digits, and a byte that doesn't start a UTF-8 character
const MALFORMED = ['%', '%zz', '%80']

/**
 * Good and bad requests for a route, from its schemas, and how to show them in reports. A route that only
 * takes a body deals in bodies, as checkRoute always has
 */
export function requestsFor(route: Route, options: Options, subject: string, budget: number) {
  const { body, params, query } = route
  const bodyOnly = !params && !query
  const encode = route.encodeQuery ? safely(route.encodeQuery) : encodeQuery
  // A custom encoding with no way to read it back gets the query checked as it was before encoding
  const decode = route.decodeQuery ? safely(route.decodeQuery) : route.encodeQuery ? undefined : decodeQuery
  const fill = (values: Record<string, string> | undefined, raw?: string) =>
    route.path.replace(/:(\w+)/g, (_, name: string) =>
      name === raw ? values![name]! : encodeURIComponent(values?.[name] ?? ''),
    )
  const sent = (values: Record<string, string> | undefined, q: Encoded | undefined, text: string | undefined) => ({
    url: q?.text ? `${fill(values)}?${q.text}` : fill(values),
    text,
    params: values,
    query: q?.value,
  })

  const goodBodies = body ? jsonBodies(body, options, subject, budget) : undefined
  const goodParams = params ? paramsOf(params, options, subject, budget) : undefined
  const goodQueries = query ? queriesOf(query, options, subject, budget, encode, decode) : undefined
  const none = fc.constant(undefined)
  const good: fc.Arbitrary<Sent> = bodyOnly
    ? goodBodies!.map((text) => ({ url: route.path, text }))
    : fc
        .tuple(goodParams ?? none, goodQueries ?? none, goodBodies ?? none)
        .map(([values, q, text]) => sent(values, q, text))

  const ways: fc.Arbitrary<Bad>[] = []
  if (body) {
    const bodies = badBodies(body, options, goodBodies!, budget)
    ways.push(
      bodyOnly
        ? bodies.map((bad): Bad => ({ url: route.path, part: 'body', ...bad }))
        : fc
            .tuple(goodParams ?? none, goodQueries ?? none, bodies)
            .map(([values, q, bad]): Bad => ({ ...sent(values, q, bad.text), part: 'body', ...bad })),
    )
  }
  if (query) {
    const queries = badQueries(query, options, goodQueries!, budget, encode, decode)
    ways.push(
      fc.tuple(goodParams ?? none, queries, goodBodies ?? none).map(([values, q, text]): Bad => ({
        ...sent(values, q, text),
        part: 'query',
        ...(q.malformed ? { malformed: true } : {}),
      })),
    )
  }
  if (params) {
    const broken = badParams(params, options, budget)
    const keys = route.path.match(/:\w+/g)?.map((key) => key.slice(1)) ?? []
    // A parameter sent as written, without encoding, so its percent-encoding is broken
    const malformed = fc
      .tuple(goodParams!, fc.constantFrom(...keys), fc.constantFrom(...MALFORMED))
      .map(([values, key, junk]) => ({ values: { ...values, [key]: junk }, raw: key }))
    ways.push(
      fc
        .tuple(
          fc.oneof(
            { weight: 9, arbitrary: broken.map((values) => ({ values, raw: undefined })) },
            { weight: 1, arbitrary: malformed },
          ),
          goodQueries ?? none,
          goodBodies ?? none,
        )
        .map(([{ values, raw }, q, text]): Bad => ({
          ...sent(values, q, text),
          url: q?.text ? `${fill(values, raw)}?${q.text}` : fill(values, raw),
          part: 'params',
          ...(raw ? { malformed: true } : {}),
        })),
    )
  }
  const bad = ways.length === 1 ? ways[0]! : fc.oneof(...ways)

  /** What's wrong with a bad request, for reports */
  const why = (request: Bad): string => {
    if (request.malformed) return `its ${request.part === 'params' ? 'path' : 'query'} has broken percent-encoding`
    if (request.part === 'body') {
      return 'value' in request
        ? issueList(safeParse(body!, request.value).error?.issues ?? [], 'body')
        : "it isn't valid JSON"
    }
    const schema = request.part === 'params' ? params! : query!
    const issues = safeParse(schema, request[request.part]).error?.issues ?? []
    return issueList(issues.map((issue) => ({ ...issue, path: [request.part, ...issue.path] })))
  }

  /** An example from the options, as a request, and whether it's a good one */
  const example = (from: unknown): { good: true; request: Sent } | { good: false; request: Bad } => {
    if (bodyOnly) {
      const b = exampleBody(from, body!)
      return b.valid
        ? { good: true, request: { url: route.path, text: b.text } }
        : {
            good: false,
            request: { url: route.path, text: b.text, part: 'body', ...('value' in b ? { value: b.value } : {}) },
          }
    }
    const parts = (typeof from === 'object' && from !== null ? from : {}) as Record<string, unknown>
    let values: Record<string, string> | undefined
    if (params) {
      values = asParams(parts.params)
      if (!values) {
        throw new ZodzillaError(
          `An example for ${subject} needs params: an object with a non-empty value for each :parameter in its path`,
        )
      }
    }
    let q: Encoded | undefined
    if (query) {
      const text = encode(parts.query)
      if (text === undefined)
        throw new ZodzillaError(`Can't put this example's query in a URL: ${fc.stringify(parts.query)}`)
      q = { text, value: decode ? decode(text) : parts.query }
    }
    let b: { text: string; value?: unknown; valid: boolean } | undefined
    if (body) {
      if (parts.body === undefined) throw new ZodzillaError(`An example for ${subject} needs a body`)
      b = exampleBody(parts.body, body)
    }
    const request = sent(values, q, b?.text)
    if (params && !accepts(params, values)) return { good: false, request: { ...request, part: 'params' } }
    if (query && !accepts(query, q!.value)) return { good: false, request: { ...request, part: 'query' } }
    if (b && !b.valid)
      return { good: false, request: { ...request, part: 'body', ...('value' in b ? { value: b.value } : {}) } }
    return { good: true, request }
  }

  /** How a request appears in a report */
  const present = (request: Sent | Bad): Presentation => {
    const json = request.text === undefined ? undefined : parseJson(request.text)
    const bodyPin =
      request.text === undefined
        ? undefined
        : json?.ok
          ? fc.stringify(json.value)
          : `zz.rawBody(${JSON.stringify(request.text)})`
    const bodyRow: [string, string][] = request.text === undefined ? [] : [['body', clip(request.text) || '(empty)']]
    if (bodyOnly) {
      return { input: json?.ok ? json.value : request.text, rows: bodyRow, pin: bodyPin! }
    }
    const input = {
      ...(params ? { params: request.params } : {}),
      ...(query ? { query: request.query } : {}),
      ...(body ? { body: json?.ok ? json.value : request.text } : {}),
    }
    const pinned = [
      ...(params ? [`params: ${fc.stringify(request.params)}`] : []),
      ...(query ? [`query: ${fc.stringify(request.query)}`] : []),
      ...(body ? [`body: ${bodyPin}`] : []),
    ]
    return {
      input,
      rows: [['request', clip(`${route.method} ${request.url}`)], ...bodyRow],
      // A request with broken encoding can't be written as an example
      ...('malformed' in request && request.malformed ? {} : { pin: `{ ${pinned.join(', ')} }` }),
    }
  }

  /** A good request again, with its parts changed, or undefined if they no longer fit in a request */
  const rebuild = (values: unknown, queryValue: unknown, bodyValue: unknown): Sent | undefined => {
    const asText = params ? asParams(values) : undefined
    if (params && !asText) return undefined
    let q: Encoded | undefined
    if (query) {
      const text = encode(queryValue)
      if (text === undefined) return undefined
      q = { text, value: decode ? decode(text) : queryValue }
    }
    const text = body ? toJson(bodyValue) : undefined
    if (body && text === undefined) return undefined
    return sent(asText, q, text)
  }

  return { bodyOnly, good, bad, why, example, present, rebuild }
}

/** A query as sent: the text after the ?, and the value the endpoint gets from it */
interface Encoded {
  text: string
  value: unknown
  malformed?: true
}

/**
 * The query string for a value: each field as name=value, a list as the name repeated, and fields that are
 * undefined left out. Undefined when the value can't be written that way, like a nested object
 */
export function encodeQuery(value: unknown): string | undefined {
  if (value === undefined) return ''
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const out = new URLSearchParams()
  for (const [key, field] of Object.entries(value)) {
    if (field === undefined) continue
    for (const item of Array.isArray(field) ? field : [field]) {
      const text = asText(item)
      if (text === undefined) return undefined
      out.append(key, text)
    }
  }
  return out.toString()
}

/** A query string as most frameworks read it: a name given once is a string, and one given more is a list */
export function decodeQuery(text: string): Record<string, string | string[]> {
  const params = new URLSearchParams(text)
  return Object.fromEntries([...new Set(params.keys())].map((key) => [key, unlist(params.getAll(key))]))
}

const unlist = (values: string[]) => (values.length === 1 ? values[0]! : values)

/** A field's value as text in a URL, if it's something a URL can carry */
function asText(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString()
  return undefined
}

/** encodeQuery or decodeQuery from the options, with what it throws on (BigInts in JSON, say) left out */
const safely =
  <A, B>(convert: (from: A) => B) =>
  (from: A): B | undefined => {
    try {
      return convert(from)
    } catch {
      return undefined
    }
  }

/**
 * encodeQuery and decodeQuery for a query that's JSON in one field, like tRPC's ?input=, so values that don't
 * survive JSON (a Date turning into a string, say) are judged as the endpoint sees them
 */
export const jsonQuery = (name: string) => ({
  encodeQuery: (value: unknown) => {
    const json = JSON.stringify(value)
    return json === undefined ? '' : `${encodeURIComponent(name)}=${encodeURIComponent(json)}`
  },
  decodeQuery: (text: string): unknown => {
    const json = new URLSearchParams(text).get(name)
    return json === null ? undefined : JSON.parse(json)
  },
})

/**
 * Path parameters as text, each one something a path segment can carry: not empty, not . or .., and without
 * a lone surrogate, which encodeURIComponent throws on
 */
function asParams(value: unknown): Record<string, string> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const out: Record<string, string> = {}
  for (const [key, field] of Object.entries(value)) {
    const text = asText(field)
    if (!text || text === '.' || text === '..' || !/^[^\ud800-\udfff]*$/u.test(text)) return undefined
    out[key] = text
  }
  return out
}

function paramsOf(schema: Schema, options: Options, subject: string, budget: number) {
  if (defOf(schema).type !== 'object') throw new ZodzillaError(`params for ${subject} should be a z.object()`)
  return budgetedFilter(
    valid(schema, options).map(asParams),
    (values) => values !== undefined && accepts(schema, values),
    budget,
    () =>
      `Couldn't build valid path parameters for ${subject}: ${budget} in a row stopped matching the schema once ` +
      'turned into text, since a path carries only text. Use z.coerce.number() for numbers, and check that ' +
      'each parameter can be a non-empty string',
  ) as fc.Arbitrary<Record<string, string>>
}

function badParams(schema: Schema, options: Options, budget: number) {
  return budgetedFilter(
    invalid(schema, options).map((bad) => asParams(bad.value)),
    (values) => values !== undefined && !accepts(schema, values),
    budget,
    () => `Couldn't generate invalid path parameters: ${budget} in a row were valid once turned into text`,
  ) as fc.Arbitrary<Record<string, string>>
}

function queriesOf(
  schema: Schema,
  options: Options,
  subject: string,
  budget: number,
  encode: (value: unknown) => string | undefined,
  decode: ((text: string) => unknown) | undefined,
): fc.Arbitrary<Encoded> {
  return budgetedFilter(
    valid(schema, options).map((value) => {
      const text = encode(value)
      return text === undefined ? undefined : { text, value: decode ? decode(text) : value }
    }),
    (q) => q !== undefined && accepts(schema, q.value),
    budget,
    () =>
      `Couldn't build a valid query for ${subject}: ${budget} in a row stopped matching the schema once turned ` +
      'into text, since query strings carry only text. Use z.coerce.number() for numbers, z.stringbool() for ' +
      'booleans and z.coerce.date() for dates. For anything else, like nested objects, pass encodeQuery',
  ) as fc.Arbitrary<Encoded>
}

function badQueries(
  schema: Schema,
  options: Options,
  goodQueries: fc.Arbitrary<Encoded>,
  budget: number,
  encode: (value: unknown) => string | undefined,
  decode: ((text: string) => unknown) | undefined,
): fc.Arbitrary<Encoded> {
  const ways: fc.Arbitrary<Encoded | undefined>[] = []
  try {
    ways.push(
      invalid(schema, options).map((bad) => {
        const text = encode(bad.value)
        return text === undefined ? undefined : { text, value: decode ? decode(text) : bad.value }
      }),
    )
  } catch (error) {
    // A schema that accepts any value only has broken queries to reject
    if (!(error instanceof ZodzillaError)) throw error
  }
  const def = defOf(schema) as { type: string; shape?: object }
  const names = def.type === 'object' ? Object.keys(def.shape!) : []
  if (decode === decodeQuery && names.length) {
    // A field given twice, which a framework hands over as a list, and code expecting one value may crash on
    ways.push(
      fc.tuple(goodQueries, fc.constantFrom(...names), fc.string({ maxLength: 4 })).map(([q, name, value]) => {
        const text = `${q.text}${q.text ? '&' : ''}${new URLSearchParams([[name, value]])}`
        return { text, value: decodeQuery(text) }
      }),
    )
  }
  if (decode !== decodeQuery) {
    if (!ways.length) throw new ZodzillaError("The query schema accepts any value, so there's no bad query to send")
    return budgetedFilter(
      ways[0]!,
      (q) => q !== undefined && !accepts(schema, q.value),
      budget,
      () => `Couldn't generate an invalid query: ${budget} in a row were valid once encoded and decoded`,
    ) as fc.Arbitrary<Encoded>
  }
  // A field with broken percent-encoding, which only has to be handled, so it's always fit to send. That keeps
  // the filter from running out on a query that's hard to break
  const malformed = fc
    .tuple(goodQueries, fc.constantFrom(...(names.length ? names : ['q'])), fc.constantFrom(...MALFORMED))
    .map(([q, name, junk]): Encoded => {
      const text = `${q.text}${q.text ? '&' : ''}${encodeURIComponent(name)}=${junk}`
      return { text, value: decodeQuery(text), malformed: true }
    })
  const broken = ways.length ? [{ weight: 9, arbitrary: ways.length === 1 ? ways[0]! : fc.oneof(...ways) }] : []
  return budgetedFilter(
    fc.oneof(...broken, { weight: 1, arbitrary: malformed }),
    (q) => q !== undefined && (q.malformed === true || !accepts(schema, q.value)),
    budget,
    () => `Couldn't generate an invalid query: ${budget} in a row were valid once turned into text`,
  ) as fc.Arbitrary<Encoded>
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

interface BadBody {
  text: string
  /** The body parsed, when it's valid JSON */
  value?: unknown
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

function toJson(value: unknown): string | undefined {
  try {
    return JSON.stringify(value)
  } catch {
    // BigInts and circular structures can't be sent as JSON
    return undefined
  }
}

export function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

export const clip = (text: string) => (text.length > 200 ? `${text.slice(0, 200)}…` : text)
