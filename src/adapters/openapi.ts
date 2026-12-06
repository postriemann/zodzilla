import * as z from 'zod'
import { accepts, ZodzillaError } from '../internal.js'
import { encodeQuery } from '../requests.js'
import { type ActorRef, type Classification, classify, type Endpoint } from '../suite.js'

/** The parts of an OpenAPI 3.0 or 3.1 document fromOpenApi reads */
export interface OpenApiDocument {
  openapi: string
  paths?: Record<string, PathItem | undefined>
  components?: { schemas?: Record<string, JsonSchema> }
}

type JsonSchema = Record<string, unknown> | boolean

interface Parameter {
  name: string
  in: 'path' | 'query' | 'header' | 'cookie'
  required?: boolean
  schema?: JsonSchema
}

interface RequestBody {
  required?: boolean
  content?: Record<string, { schema?: JsonSchema }>
}

interface Operation {
  operationId?: string
  parameters?: (Parameter | { $ref: string })[]
  requestBody?: RequestBody | { $ref: string }
}

type PathItem = Partial<Record<(typeof METHODS)[number], Operation>> & { parameters?: Operation['parameters'] }

const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head'] as const

export interface FromOpenApiOptions {
  /** Sends a request: app.fetch, a zz.serve handler, or fetch itself, with baseUrl */
  fetch: (request: Request) => Response | Promise<Response>
  /** Where requests go. Default 'http://localhost', for a handler that only looks at the path */
  baseUrl?: string
  /** Headers for each actor, like its credentials */
  headers?: (actor: ActorRef) => Record<string, string> | Promise<Record<string, string>>
  /** Which operations to check. Default: all of them */
  include?: (method: string, path: string) => boolean
  /** @internal Use zodzilla's own JSON Schema converter even when Zod has one, for testing it */
  converter?: 'zod' | 'zodzilla'
}

/** What a request's input was, for an operation: its path parameters, query and JSON body */
interface Parts {
  params?: Record<string, unknown>
  query?: unknown
  body?: unknown
}

// An input that doesn't fit in a request at all, like the whole input not being an object, isn't sent: it only
// exists where zodzilla puts the parts together, so it's counted as turned away
const UNSENDABLE = Symbol('unsendable')

/**
 * An endpoint for every operation in an OpenAPI 3 document, for zz.suite: its path parameters, query and JSON
 * body, from their JSON Schemas made into Zod. GET and HEAD are reads, and the rest writes. Responses are read
 * by status, and a bad path parameter may get a 404, since it may not match a route at all. Operations with a
 * body that isn't JSON are left out, with a warning that names them
 */
export function fromOpenApi(document: OpenApiDocument, options: FromOpenApiOptions): Endpoint[] {
  if (typeof document?.openapi !== 'string' || !document.openapi.startsWith('3.')) {
    throw new ZodzillaError(
      'fromOpenApi needs an OpenAPI 3.0 or 3.1 document, with its openapi field, parsed from JSON or YAML',
    )
  }
  const convert = converter(document, options.converter)
  const endpoints: Endpoint[] = []
  const skipped: string[] = []
  for (const [path, item] of Object.entries(document.paths ?? {})) {
    if (!item) continue
    for (const method of METHODS) {
      const operation = item[method]
      if (!operation) continue
      const name = `${method.toUpperCase()} ${path}`
      if (options.include && !options.include(method.toUpperCase(), path)) continue
      const parameters = mergeParameters(document, item.parameters, operation.parameters)
      const body = resolve(document, operation.requestBody) as RequestBody | undefined
      const json =
        body?.content && Object.entries(body.content).find(([type]) => /^application\/(.+\+)?json/.test(type))
      if (body?.content && !json) {
        skipped.push(`${name} (its body isn't JSON)`)
        continue
      }
      const shape: Record<string, z.ZodType> = {}
      const params = objectOf(
        parameters.filter((p) => p.in === 'path'),
        convert,
        true,
      )
      if (params) shape.params = params
      const queried = parameters.filter((p) => p.in === 'query')
      const query = objectOf(queried, convert, false)
      // With no query parameter required, a request without a query string is a good one
      if (query) shape.query = queried.some((p) => p.required) ? query : query.optional()
      if (json) {
        const schema = convert(json[1].schema ?? {})
        shape.body = body?.required ? schema : schema.optional()
      }
      const input = z.object(shape)
      const types = {
        params: typesOf(document, parameters, 'path'),
        query: typesOf(document, parameters, 'query'),
      }
      endpoints.push({
        name,
        input,
        kind: method === 'get' || method === 'head' ? 'read' : 'write',
        call: (value, actor) => send(method, path, value, actor, options, params),
        classify: classifyResponse,
        received: (value) => received(value, types),
      })
    }
  }
  if (skipped.length) {
    console.warn(
      `zodzilla: fromOpenApi skipped ${skipped.length} operation${skipped.length === 1 ? '' : 's'}: ${skipped.join(', ')}`,
    )
  }
  return endpoints
}

// Responses to requests whose path parameters break their schema, which may fairly get a 404
const badPaths = new WeakSet<object>()

/** By status, as zz.classify does, but a 404 for a bad path parameter is invalid input turned away */
function classifyResponse(outcome: Parameters<typeof classify>[0]): Classification {
  if (!outcome.threw && outcome.value === UNSENDABLE) return { kind: 'invalid' }
  const classification = classify(outcome)
  const fromBadPath = !outcome.threw && typeof outcome.value === 'object' && badPaths.has(outcome.value as object)
  return classification.kind === 'not-found' && fromBadPath ? { kind: 'invalid' } : classification
}

async function send(
  method: string,
  path: string,
  input: unknown,
  actor: ActorRef,
  options: FromOpenApiOptions,
  params: z.ZodType | undefined,
): Promise<Response | typeof UNSENDABLE> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return UNSENDABLE
  const parts = input as Parts
  let unsendable = false
  let url = path.replace(/\{([^}]+)\}/g, (_, key: string) => {
    const segment = asSegment((parts.params as Record<string, unknown> | undefined)?.[key])
    if (segment === undefined) unsendable = true
    return encodeURIComponent(segment ?? '')
  })
  if (unsendable) return UNSENDABLE
  if (parts.query !== undefined) {
    const query = encodeQuery(parts.query) ?? fallbackQuery(parts.query)
    if (query === undefined) return UNSENDABLE
    if (query) url += `?${query}`
  }
  let body: string | undefined
  if (parts.body !== undefined) {
    // A BigInt, say, can't go in a JSON body
    try {
      body = JSON.stringify(parts.body)
    } catch {
      return UNSENDABLE
    }
  }
  const request = new Request(new URL(url, options.baseUrl ?? 'http://localhost'), {
    method: method.toUpperCase(),
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(await options.headers?.(actor)),
    },
    ...(body === undefined ? {} : { body }),
  })
  const response = await options.fetch(request)
  if (params && !accepts(params, parts.params)) badPaths.add(response)
  return response
}

/** Each parameter's JSON Schema, by name, to read its text back the way a server would */
function typesOf(document: OpenApiDocument, parameters: Parameter[], where: Parameter['in']) {
  return Object.fromEntries(
    parameters
      .filter((p) => p.in === where)
      .map((p) => [p.name, resolve(document, normalise(p.schema ?? {})) as JsonSchema]),
  )
}

/**
 * What a server that follows the document gets from an input: the body after a JSON round trip, and the path
 * parameters and query as text read back by their declared types. Throws for an input that can't be sent
 */
function received(value: unknown, types: { params: Record<string, JsonSchema>; query: Record<string, JsonSchema> }) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ZodzillaError("can't be sent")
  const parts = value as Parts
  const out: Parts = {}
  if (parts.params !== undefined) {
    const params = parts.params as Record<string, unknown>
    out.params = Object.fromEntries(
      Object.entries(params).map(([key, item]) => {
        const segment = asSegment(item)
        if (segment === undefined) throw new ZodzillaError("can't be sent")
        return [key, readBack(segment, types.params[key])]
      }),
    )
  }
  if (parts.query !== undefined) {
    const text = encodeQuery(parts.query) ?? fallbackQuery(parts.query)
    if (text === undefined) throw new ZodzillaError("can't be sent")
    const read = new URLSearchParams(text)
    out.query = Object.fromEntries(
      [...new Set(read.keys())].map((key) => {
        const all = read.getAll(key)
        const type = types.query[key]
        const isList = typeof type === 'object' && type.type === 'array'
        const itemType = isList ? (type.items as JsonSchema | undefined) : type
        const items = all.map((item) => readBack(item, itemType))
        return [key, isList ? items : items.length === 1 ? items[0] : items]
      }),
    )
  }
  if (parts.body !== undefined) {
    const json = JSON.stringify(parts.body)
    if (json === undefined) throw new ZodzillaError("can't be sent")
    out.body = JSON.parse(json)
  }
  return out
}

/** A value as a path segment's text: plain values as they are, and anything else as JSON, if it has any */
function asSegment(value: unknown): string | undefined {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'object' && typeof value !== 'function' && typeof value !== 'symbol') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return undefined
  }
}

/** Text from a URL as a server reads a parameter of a JSON Schema type: a number, true or false, or the text itself */
function readBack(text: string, type: JsonSchema | undefined): unknown {
  const types = typeof type === 'object' ? ([] as unknown[]).concat(type.type ?? []) : []
  if ((types.includes('integer') || types.includes('number')) && text.trim() !== '' && !Number.isNaN(Number(text))) {
    return Number(text)
  }
  if (types.includes('boolean') && (text === 'true' || text === 'false')) return text === 'true'
  if (types.includes('null') && text === 'null') return null
  return text
}

/** A query that encodeQuery can't write field by field, like one with nested objects: those fields as JSON */
function fallbackQuery(query: unknown): string | undefined {
  if (typeof query !== 'object' || query === null || Array.isArray(query)) return undefined
  // A BigInt, say, has no JSON
  try {
    JSON.stringify(query)
  } catch {
    return undefined
  }
  const fields = Object.entries(query).map(([key, value]) => [
    key,
    typeof value === 'string' ? value : JSON.stringify(value),
  ])
  return new URLSearchParams(fields.filter((field): field is [string, string] => field[1] !== undefined)).toString()
}

/** A z.object() of parameters, each required or optional as the document says, or undefined if there are none */
function objectOf(parameters: Parameter[], convert: (schema: JsonSchema) => z.ZodType, path: boolean) {
  if (!parameters.length) return undefined
  return z.object(
    Object.fromEntries(
      parameters.map((p) => {
        const schema = convert(p.schema ?? { type: 'string' })
        return [p.name, path || p.required ? schema : schema.optional()]
      }),
    ),
  )
}

/** A path's parameters with an operation's, the operation's winning where both name the same one */
function mergeParameters(document: OpenApiDocument, ...lists: (Operation['parameters'] | undefined)[]): Parameter[] {
  const merged = new Map<string, Parameter>()
  for (const list of lists) {
    for (const entry of list ?? []) {
      const parameter = resolve(document, entry) as Parameter
      merged.set(`${parameter.in}:${parameter.name}`, parameter)
    }
  }
  return [...merged.values()]
}

/** A $ref'd object from the document, or the object itself */
function resolve(document: OpenApiDocument, value: unknown): unknown {
  let at = value
  for (let hops = 0; hops < 20 && typeof at === 'object' && at !== null && '$ref' in at; hops++) {
    const ref = (at as { $ref: string }).$ref
    if (!ref.startsWith('#/'))
      throw new ZodzillaError(`fromOpenApi can only follow refs within the document, not ${ref}`)
    at = ref
      .slice(2)
      .split('/')
      .reduce<unknown>(
        (node, key) => (node as Record<string, unknown> | undefined)?.[key.replace(/~1/g, '/').replace(/~0/g, '~')],
        document,
      )
  }
  return at
}

/** How to make a document's JSON Schemas into Zod: Zod's own converter where it has one, else zodzilla's */
function converter(document: OpenApiDocument, which: FromOpenApiOptions['converter']) {
  const defs = Object.fromEntries(
    Object.entries(document.components?.schemas ?? {}).map(([name, schema]) => [name, normalise(schema)]),
  )
  const fromJsonSchema = (z as { fromJSONSchema?: (schema: unknown) => z.ZodType }).fromJSONSchema
  if (fromJsonSchema && which !== 'zodzilla') {
    return (schema: JsonSchema) => fromJsonSchema({ ...(normalise(schema) as object), $defs: defs })
  }
  return (schema: JsonSchema) => jsonSchemaToZod(normalise(schema), defs)
}

/**
 * An OpenAPI schema as plain JSON Schema: refs to components.schemas point at $defs, and OpenAPI 3.0's
 * nullable becomes a null type
 */
function normalise(schema: JsonSchema): JsonSchema {
  if (typeof schema !== 'object' || schema === null) return schema
  if (Array.isArray(schema)) return schema.map((item) => normalise(item as JsonSchema)) as unknown as JsonSchema
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(schema)) {
    if (key === '$ref' && typeof value === 'string') out.$ref = value.replace('#/components/schemas/', '#/$defs/')
    else if (key === 'nullable' || key === 'example' || key === 'xml' || key === 'externalDocs') continue
    else out[key] = typeof value === 'object' && value !== null ? normalise(value as JsonSchema) : value
  }
  if (schema.nullable === true) {
    if (typeof out.type === 'string') out.type = [out.type, 'null']
    else return { anyOf: [out, { type: 'null' }] }
  }
  return out
}

const FORMATS: Partial<Record<string, () => z.ZodType>> = {
  uuid: () => z.uuid(),
  email: () => z.email(),
  'date-time': () => z.iso.datetime({ offset: true }),
  date: () => z.iso.date(),
  uri: () => z.url(),
}

/**
 * zodzilla's own converter, for a Zod without z.fromJSONSchema: the common subset of JSON Schema, which is
 * types, enum and const, string, number, array and object constraints, the id, email, date and URL formats,
 * oneOf, anyOf and allOf, and refs to $defs, recursive ones included. It doesn't know if/then/else, not,
 * patternProperties, dependentSchemas or unevaluatedProperties, and gives those fields no rule at all
 */
export function jsonSchemaToZod(schema: JsonSchema, defs: Record<string, JsonSchema> = {}): z.ZodType {
  const made = new Map<string, z.ZodType>()
  const convert = (node: JsonSchema): z.ZodType => {
    if (node === true || (typeof node === 'object' && !Object.keys(node).length)) return z.unknown()
    if (node === false) return z.never()
    const s = node as Record<string, unknown>
    if (typeof s.$ref === 'string') {
      const name = s.$ref.replace('#/$defs/', '')
      if (!made.has(name)) {
        made.set(
          name,
          z.lazy(() => convert(defs[name] ?? {})),
        )
      }
      return made.get(name)!
    }
    if (Array.isArray(s.enum)) return union(s.enum.map((value) => z.literal(value as z.core.util.Literal)))
    if ('const' in s) return z.literal(s.const as z.core.util.Literal)
    if (Array.isArray(s.allOf))
      return (s.allOf as JsonSchema[]).map(convert).reduce((all, part) => z.intersection(all, part))
    for (const key of ['oneOf', 'anyOf'] as const) {
      if (Array.isArray(s[key])) return union((s[key] as JsonSchema[]).map(convert))
    }
    if (Array.isArray(s.type)) return union((s.type as string[]).map((type) => convert({ ...s, type })))
    switch (s.type) {
      case 'string': {
        let string = (FORMATS[s.format as string] ?? (() => z.string()))() as z.ZodString
        if (typeof s.minLength === 'number') string = string.min(s.minLength)
        if (typeof s.maxLength === 'number') string = string.max(s.maxLength)
        if (typeof s.pattern === 'string') string = string.regex(new RegExp(s.pattern, 'u'))
        return string
      }
      case 'integer':
      case 'number': {
        let number = s.type === 'integer' ? z.int() : z.number()
        if (typeof s.minimum === 'number') number = number.min(s.minimum)
        if (typeof s.maximum === 'number') number = number.max(s.maximum)
        if (typeof s.exclusiveMinimum === 'number') number = number.gt(s.exclusiveMinimum)
        if (typeof s.exclusiveMaximum === 'number') number = number.lt(s.exclusiveMaximum)
        if (typeof s.multipleOf === 'number') number = number.multipleOf(s.multipleOf)
        return number
      }
      case 'boolean':
        return z.boolean()
      case 'null':
        return z.null()
      case 'array': {
        let array = z.array(convert((s.items as JsonSchema | undefined) ?? true))
        if (typeof s.minItems === 'number') array = array.min(s.minItems)
        if (typeof s.maxItems === 'number') array = array.max(s.maxItems)
        return array
      }
      case 'object': {
        const required = new Set((s.required as string[] | undefined) ?? [])
        const shape = Object.fromEntries(
          Object.entries((s.properties as Record<string, JsonSchema> | undefined) ?? {}).map(([key, value]) => {
            const field = convert(value)
            return [key, required.has(key) ? field : field.optional()]
          }),
        )
        const object = z.object(shape)
        const extra = s.additionalProperties
        if (extra === false) return object.strict()
        return typeof extra === 'object' && extra !== null ? object.catchall(convert(extra as JsonSchema)) : object
      }
      default:
        return z.unknown()
    }
  }
  return convert(schema)
}

const union = (options: z.ZodType[]) =>
  options.length === 1 ? options[0]! : z.union(options as [z.ZodType, z.ZodType, ...z.ZodType[]])
