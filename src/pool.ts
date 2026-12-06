import { ZodzillaError } from './internal.js'
import { idLike } from './isolation.js'
import type { Matcher } from './options.js'

/** How ids flow from what calls return into later calls' input, with no setup */
export interface IdPoolOptions {
  /**
   * How often a made-up id-like field takes a guess from the pool: any id of the same type, for a field whose
   * kind the pool has none of. A field whose kind it has takes one 4 times in 5. Default 0.5
   */
  share?: number
  /** Which input fields are id-like. Default: zz.idLike */
  idLike?: Matcher
  /** Which values in what a call returns are ids, by the key they're at. Default: zz.isId */
  isId?: (key: string, value: unknown) => boolean
}

export interface Pool {
  share: number
  idLike: Matcher
  isId: (key: string, value: unknown) => boolean
}

/** The pool's settings from an idPool option: on, unless it's false */
export function poolFrom(option: boolean | IdPoolOptions | undefined): Pool | undefined {
  if (option === false) return undefined
  const { share = 0.5, idLike: fields = idLike, isId: values = isId } = option === true ? {} : (option ?? {})
  if (!(share >= 0 && share <= 1)) throw new ZodzillaError(`idPool's share should be from 0 to 1, not ${share}`)
  return { share, idLike: fields, isId: values }
}

// Keys that say they hold an id, or a list of them, and strings shaped like a UUID or GUID
const ID_KEY = /(^ids?$|Ids?$|_ids?$)/
const ID_SHAPED = /^\{?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}?$/i

/**
 * Whether a value in what a call returned is an id: a string shaped like a UUID or GUID, or a string or number
 * at a key like id, projectId or project_id
 */
export const isId = (key: string, value: unknown): boolean =>
  ((typeof value === 'string' && value !== '') || (typeof value === 'number' && Number.isFinite(value))) &&
  (ID_KEY.test(key) || (typeof value === 'string' && ID_SHAPED.test(value)))

/** An id in the pool: its value, its kind if its key says, and the step or endpoint it came from */
export interface PoolEntry {
  value: unknown
  kind: string | undefined
  step: number
}

// Lists that wrap a call's results say nothing about what's in them
const WRAPPERS = new Set(['items', 'data', 'results', 'nodes', 'rows', 'records', 'edges'])
// Enough to find the ids in any reasonable response, without walking a huge one
const MAX_DEPTH = 6
const MAX_ITEMS = 50
const MAX_IDS = 200

/**
 * The ids in what a call returned, with their kinds: an `id` is of the kind of the object it's in, by the key
 * that object is at, or else what the endpoint is about, and `projectId` is a project
 */
export function idsIn(
  output: unknown,
  resource: string,
  isIdValue: Pool['isId'],
  kindOf: (key: string, resource: string) => string | undefined,
): { value: unknown; kind: string | undefined }[] {
  const out: { value: unknown; kind: string | undefined }[] = []
  const walk = (value: unknown, key: string, owner: string, depth: number) => {
    if (out.length >= MAX_IDS || depth > MAX_DEPTH) return
    if (Array.isArray(value)) {
      for (const item of value.slice(0, MAX_ITEMS)) walk(item, key, owner, depth + 1)
      return
    }
    if (typeof value === 'object' && value !== null) {
      for (const [field, inner] of Object.entries(value)) {
        const named = typeof inner === 'object' && inner !== null && !WRAPPERS.has(field)
        walk(inner, field, named ? (kindOf(`${field}Id`, owner) ?? owner) : owner, depth + 1)
      }
      return
    }
    if (isIdValue(key, value)) out.push({ value, kind: kindOf(key, owner) })
  }
  walk(output, '', resource, 0)
  return out
}

// Ids of a field's own kind go in four times in five; the fifth keeps the made-up value
const MADE_UP_EVERY = 5

/**
 * The pool entry a made-up field takes, if any, chosen by `pick`: one of its kind most of the time, when the
 * pool has one, or else any of the same type `share` of the time
 */
export function draw(
  pool: readonly PoolEntry[],
  kind: string | undefined,
  otherwise: unknown,
  pick: number,
  share: number,
): PoolEntry | undefined {
  const seen = new Set<unknown>()
  const unique = pool.filter((entry) => !seen.has(entry.value) && seen.add(entry.value))
  const own = kind === undefined ? [] : unique.filter((entry) => entry.kind === kind)
  if (own.length) {
    return pick % MADE_UP_EVERY === MADE_UP_EVERY - 1 ? undefined : own[Math.floor(pick / MADE_UP_EVERY) % own.length]
  }
  if (pick % 1000 >= share * 1000) return undefined
  const alike = unique.filter((entry) => typeof entry.value === typeof otherwise)
  return alike.length ? alike[Math.floor(pick / MADE_UP_EVERY) % alike.length] : undefined
}
