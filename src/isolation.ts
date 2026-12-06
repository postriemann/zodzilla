import fc from 'fast-check'
import type { Matcher } from './options.js'

/** One tenant attacking another's data, for zz.suite */
export interface Isolation {
  /** The actor zodzilla attacks as */
  attacker: string
  /** The actor whose data must not change or come back to the attacker */
  victim: string
  /** The victim's data as the victim would see it, compared deep-equal before and after the attacker's calls */
  snapshot: () => unknown
  /**
   * Puts both tenants' data back as it was. Run before the suite, before each attacker pass, and before each
   * try at finding which call changed the victim's data
   */
  seed?: () => unknown
  /** Text of the victim's that must never reach the attacker, like customer names */
  secrets?: () => readonly string[] | Promise<readonly string[]>
  /** The victim's ids, which go into the attacker's id-like fields a quarter of the time */
  foreignIds?: () => readonly unknown[] | Promise<readonly unknown[]>
  /** Which fields are id-like. Default: zz.idLike */
  idLike?: Matcher
}

// Field names that say they hold an id, or a list of them
const ID_NAME = /(^ids?$|Ids?$|_ids?$)/
const ID_FORMATS = new Set(['uuid', 'guid', 'cuid', 'cuid2', 'ulid', 'nanoid', 'xid', 'ksuid'])

/** Whether a field holds ids: it's called id, or ends in Id or _id (or Ids or _ids), or it's an id string format */
export const idLike: Matcher = (_, path, info) => {
  const key =
    path
      .replace(/(\[\])+$/, '')
      .split('.')
      .at(-1) ?? ''
  if (ID_NAME.test(key)) return true
  const format = /^(\w+) string/.exec(info.description)?.[1]
  return format !== undefined && ID_FORMATS.has(format)
}

/** A secret as reports show it: its first two characters, then a dot for each of the rest */
export const mask = (secret: string) =>
  secret.length > 4 ? secret.slice(0, 2) + '•'.repeat(secret.length - 2) : '•'.repeat(secret.length)

/** Masks every secret it has been told about, in text and in values */
export class Redactor {
  private readonly secrets = new Set<string>()

  add(secrets: readonly string[]) {
    for (const secret of secrets) if (secret) this.secrets.add(secret)
  }

  text(text: string): string {
    // Longest first, so a secret inside another doesn't leave the rest showing. JSON text has some characters
    // escaped, so the escaped form goes too
    const all = [...this.secrets].sort((a, b) => b.length - a.length)
    for (const secret of all) {
      for (const form of new Set([secret, JSON.stringify(secret).slice(1, -1)]))
        text = text.split(form).join(mask(secret))
    }
    return text
  }

  value(value: unknown, seen = new Map<object, unknown>()): unknown {
    if (!this.secrets.size) return value
    if (typeof value === 'string') return this.text(value)
    if (typeof value !== 'object' || value === null) return value
    if (seen.has(value)) return seen.get(value)
    if (value instanceof Error) {
      const copy = new Error(this.text(value.message))
      copy.name = value.name
      copy.stack = this.text(value.stack ?? '')
      seen.set(value, copy)
      return copy
    }
    const copy: Record<string, unknown> | unknown[] = Array.isArray(value) ? [] : {}
    seen.set(value, copy)
    for (const [key, item] of Object.entries(value)) (copy as Record<string, unknown>)[key] = this.value(item, seen)
    return copy
  }
}

// Enough to show what changed, without filling the report
const MAX_CHANGES = 10

/**
 * Where two snapshots differ, as lines like `[1].notes: added {"text":""}` or `[0].total: 100 → 5`. Arrays of
 * the same length are compared item by item, and otherwise by what's in one and not the other, so an item
 * added at the front doesn't show as every item changing
 */
export function changes(before: unknown, after: unknown, path = '', out: string[] = []): string[] {
  if (out.length >= MAX_CHANGES || same(before, after)) return out
  const at = path || '(root)'
  if (Array.isArray(before) && Array.isArray(after)) {
    if (before.length === after.length) {
      before.forEach((item, i) => changes(item, after[i], `${path}[${i}]`, out))
    } else {
      for (const item of after) if (!before.some((b) => same(b, item))) out.push(`${at}: added ${show(item)}`)
      for (const item of before) if (!after.some((a) => same(a, item))) out.push(`${at}: removed ${show(item)}`)
    }
  } else if (isRecord(before) && isRecord(after)) {
    for (const key of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
      changes(before[key], after[key], path ? `${path}.${key}` : key, out)
    }
  } else {
    out.push(`${at}: ${show(before)} → ${show(after)}`)
  }
  return out.slice(0, MAX_CHANGES)
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)

const show = (value: unknown) => {
  if (value === undefined) return '(none)'
  const text = fc.stringify(value)
  return text.length > 80 ? `${text.slice(0, 80)}…` : text
}

/** Deep equality for snapshots: plain data, arrays, dates, maps and sets */
export function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime()
  if (a instanceof Map && b instanceof Map) return same([...a], [...b])
  if (a instanceof Set && b instanceof Set) return same([...a], [...b])
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => same(item, b[i]))
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a)
    return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && same(a[key], b[key]))
  }
  return false
}

/** `value` with each of `from` swapped for the id at the same place in `to`, for inputs made before a reseed */
export function translate(value: unknown, from: readonly unknown[], to: readonly unknown[]): unknown {
  const index = from.indexOf(value)
  if (index !== -1 && index < to.length) return to[index]
  if (Array.isArray(value)) return value.map((item) => translate(item, from, to))
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, translate(v, from, to)]))
  return value
}
