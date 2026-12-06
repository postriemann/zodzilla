import { type Path, type Schema, accepts, defOf, formatPath } from './internal.js'
import type { Matcher } from './options.js'
import { type Pool, type PoolEntry, draw } from './pool.js'
import { locate, setAt } from './sequence.js'

/** What an endpoint makes for later calls, and what it takes from earlier ones: the ids that link calls */
export interface Links {
  /** Ids a successful call gives, by kind */
  produces: Record<string, (output: unknown) => readonly unknown[]>
  /** Input paths that take an id, and of which kind, like { orderId: 'order' } */
  consumes: Record<string, string>
}

/**
 * What an endpoint is about, from its name: 'orders.create', 'POST /orders/{id}' and 'createOrder' are all about
 * an order
 */
export function resourceOf(name: string): string {
  const path = /^[A-Z]+ (\/.*)$/.exec(name)?.[1]
  const parts = path ? path.split('/').filter((part) => part && !/^[{:]/.test(part)) : name.split('.').slice(0, -1)
  const last = parts.at(-1)
  if (last !== undefined) return singular(last)
  // One word, like createOrder, get_orders or getOrdersPaginated: the word after the verb
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[_-]+/)
    .filter(Boolean)
  return words.length > 1 && VERBS.has(words[0]!) ? singular(words[1]!) : singular(name)
}

// Words a name can start with before the thing it's about
const VERBS = new Set(
  (
    'get list find fetch search query read load view count create insert add new make post update set edit rename ' +
    'patch put upsert save delete remove archive unarchive restore destroy share unshare move copy duplicate'
  ).split(' '),
)

/** A word as one of a thing: orders is order, categories category, and camelCase lower case */
export function singular(word: string): string {
  const lower = word
    .replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)
    .replace(/^_/, '')
    .toLowerCase()
  if (lower.endsWith('ies')) return `${lower.slice(0, -3)}y`
  if (/(ss|us|is)$/.test(lower)) return lower
  return lower.replace(/s$/, '')
}

/**
 * The ids in what a call returned: its id, the ids of a list it is, or of a list or object it wraps in a field
 * like items, data or results
 */
export function idsOf(output: unknown): unknown[] {
  const own = (value: unknown) => {
    const id = typeof value === 'object' && value !== null ? (value as { id?: unknown }).id : undefined
    return typeof id === 'string' || typeof id === 'number' ? [id] : []
  }
  if (Array.isArray(output)) return output.slice(0, 50).flatMap(own)
  const ids = own(output)
  if (ids.length || typeof output !== 'object' || output === null) return ids
  for (const key of ['items', 'data', 'results', 'nodes', 'rows', 'records']) {
    const inner = (output as Record<string, unknown>)[key]
    if (Array.isArray(inner)) return inner.slice(0, 50).flatMap(own)
    if (typeof inner === 'object' && inner !== null) return own(inner)
  }
  return []
}

/** The kind of id a field holds, from its name: orderId and order_id hold an order, and id what the endpoint is about */
export function kindOfKey(key: string, resource: string): string | undefined {
  if (key === 'id') return resource
  const match = /^(.+?)(Ids?|_ids?)$/.exec(key)
  return match ? singular(match[1]!) : undefined
}

/**
 * An endpoint's links: what it says it produces and consumes, or what its name and input schema suggest. A
 * call gives the id in what it returns, of the kind its name is about, and a field called id, or ending in Id
 * or _id, takes one
 */
export function linksOf(endpoint: {
  name: string
  input: Schema
  produces?: Links['produces']
  consumes?: Links['consumes']
}): Links {
  const resource = resourceOf(endpoint.name)
  const consumes: Record<string, string> = {}
  if (!endpoint.consumes) {
    for (const [path, key] of fieldPaths(endpoint.input)) {
      const kind = kindOfKey(key, resource)
      if (kind !== undefined) consumes[path] = kind
    }
  }
  return {
    produces: endpoint.produces ?? { [resource]: idsOf },
    consumes: endpoint.consumes ?? consumes,
  }
}

/** Every field in a schema, as [path, key], with paths as messages write them, like 'items[].orderId' */
function fieldPaths(schema: Schema, at: Path = [], out: [string, string][] = [], seen = new Set<Schema>()) {
  if (seen.has(schema)) return out
  seen.add(schema)
  const def = defOf(schema)
  switch (def.type) {
    case 'object':
      for (const [key, field] of Object.entries(def.shape)) {
        const path = [...at, key]
        out.push([formatPath(path, ''), key])
        // A list of ids, like orderIds, takes one in each item
        if (/(Ids|_ids)$/.test(key)) out.push([formatPath([...path, '[]'], ''), key])
        fieldPaths(field, path, out, seen)
      }
      break
    case 'array':
      fieldPaths(def.element, [...at, '[]'], out, seen)
      break
    case 'union':
      for (const option of def.options) fieldPaths(option, at, out, seen)
      break
    case 'intersection':
      fieldPaths(def.left, at, out, seen)
      fieldPaths(def.right, at, out, seen)
      break
    case 'optional':
    case 'nullable':
    case 'default':
    case 'prefault':
    case 'readonly':
    case 'nonoptional':
    case 'catch':
      fieldPaths(def.innerType, at, out, seen)
      break
    case 'pipe':
      fieldPaths(def.in, at, out, seen)
      break
    case 'lazy':
      fieldPaths(def.getter(), at, out, seen)
      break
  }
  return out
}

// Ids from earlier calls go in four times in five; the fifth keeps the made-up value
const MADE_UP_EVERY = 5

/**
 * An input with ids from `pools` in the fields `consumes` names, each field's choice made by one of `picks`:
 * most of the time an id of its kind, and which, else the made-up value. Shrinking takes picks to 0, the first
 * id. The input as it was if the ids don't fit its schema
 */
export function placeIds(
  schema: Schema,
  input: unknown,
  consumes: Links['consumes'],
  pools: ReadonlyMap<string, readonly unknown[]>,
  picks: readonly number[],
): unknown {
  let out = input
  let turn = 0
  for (const [path, kind] of Object.entries(consumes)) {
    const pool = pools.get(kind)
    if (!pool?.length) continue
    const fields: PropertyKey[][] = []
    const at: Matcher = (_, where) => where === path
    locate(schema, out, [], [], at, fields)
    for (const field of fields) {
      const pick = picks[turn++ % picks.length] ?? 0
      if (pick % MADE_UP_EVERY === MADE_UP_EVERY - 1) continue
      out = setAt(out, field, pool[Math.floor(pick / MADE_UP_EVERY) % pool.length])
    }
  }
  return out === input || accepts(schema, out) ? out : input
}

/**
 * An input with ids from the run's pool in the id-like fields placeIds didn't decide: ones of no kind it knows,
 * or of a kind the run hasn't made yet. The input as it was if the ids don't fit its schema
 */
export function drawIds(
  schema: Schema,
  input: unknown,
  resource: string,
  consumes: Links['consumes'],
  pools: ReadonlyMap<string, readonly unknown[]>,
  entries: readonly PoolEntry[],
  picks: readonly number[],
  pool: Pool,
): unknown {
  if (!entries.length) return input
  const fields: PropertyKey[][] = []
  locate(schema, input, [], [], pool.idLike, fields)
  let out = input
  // Picks from the other end to placeIds', so the two don't choose alike
  let turn = picks.length - 1
  for (const field of fields) {
    const kind = consumes[formatPath(field.map((key) => (typeof key === 'number' ? '[]' : key)) as Path, '')]
    if (kind !== undefined && pools.get(kind)?.length) continue
    const key = [...field].reverse().find((part): part is string => typeof part === 'string')
    const current = field.reduce<unknown>((at, part) => (at as Record<PropertyKey, unknown> | undefined)?.[part], out)
    const pick = picks[((turn-- % picks.length) + picks.length) % picks.length] ?? 0
    const entry = draw(entries, key === undefined ? undefined : kindOfKey(key, resource), current, pick, pool.share)
    if (entry) out = setAt(out, field, entry.value)
  }
  return out === input || accepts(schema, out) ? out : input
}
