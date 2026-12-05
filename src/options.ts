import type { Arbitrary } from 'fast-check'
import type * as core from 'zod/v4/core'
import type { Schema } from './internal.js'

export interface Options {
  /** Arbitraries to use instead of generating from a schema, keyed by the exact schema instance. Build entries with override() */
  overrides?: Iterable<Override>
  /** Add unknown keys to some objects that allow them, to catch code that trusts raw input after parsing. Default true */
  extraKeys?: boolean
  /** How many generated values in a row a refinement or pipe may reject before giving up. Default 1000 */
  maxRejections?: number
  /** How deep recursive (z.lazy) schemas nest. Default 5 */
  maxDepth?: number
}

export type Override = readonly [schema: Schema, arbitrary: Arbitrary<unknown>]

/** Use `arbitrary` wherever `schema` (this exact instance) appears */
export const override = <S extends Schema>(schema: S, arbitrary: Arbitrary<core.input<S>>): Override => [
  schema,
  arbitrary,
]
