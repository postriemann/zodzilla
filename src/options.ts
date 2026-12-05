import type { Arbitrary } from 'fast-check'
import type * as core from 'zod/v4/core'
import type { Schema } from './internal.js'

export interface Options {
  /** Arbitraries to use instead of generating from a schema. Build entries with override() */
  overrides?: Iterable<Override>
  /** Add unknown keys to some objects that allow them, to catch code that trusts raw input after parsing. Default true */
  extraKeys?: boolean
  /** How many generated values in a row a refinement or pipe may reject before giving up. Default 1000 */
  maxRejections?: number
  /** How deep recursive (z.lazy) schemas nest. Default 5 */
  maxDepth?: number
}

/** A schema as an override's predicate sees it, with the description from .describe() or .meta() where Zod has one */
export type MatchedSchema = Schema & { readonly description?: string | undefined }

/** What zodzilla knows about a schema, for telling apart ones that share a path, like a union's options */
export interface MatchInfo {
  /** A few words on what the schema is, as messages put it, like "string matching /^b:[^:]+$/ with a .refine()" */
  description: string
  /** When the schema is one option of a union: which one, counting from 1, and how many there are */
  option?: { position: number; of: number }
}

/** Whether an override applies, given a schema, its path (like 'ids[]' or 'user.email', '' at the root) and more */
export type Matcher = (schema: MatchedSchema, path: string, info: MatchInfo) => boolean

export type Override = readonly [target: Schema | Matcher, arbitrary: Arbitrary<unknown>]

/** Use `arbitrary` wherever `schema` (this exact instance) appears */
export function override<S extends Schema>(schema: S, arbitrary: Arbitrary<core.input<S>>): Override
/**
 * Use `arbitrary` for every schema `match` returns true for: one you can't import, say, inside a library's
 * union. Match on its path, its .describe() or .meta() description, or what `info` says: zodzilla's own
 * description of it, and which union option it is
 */
export function override(match: Matcher, arbitrary: Arbitrary<unknown>): Override
export function override(target: Schema | Matcher, arbitrary: Arbitrary<unknown>): Override {
  return [target, arbitrary]
}
