import fc from 'fast-check'
import type * as core from 'zod/v4/core'
import { parse } from 'zod/v4/core'
import {
  type Context,
  type Path,
  type Schema,
  acceptedOf,
  BOUNDARY_ITEMS,
  checksOf,
  collection,
  defOf,
  depthOptions,
  formatPath,
  overrideFor,
  recurse,
  sizeBounds,
  sometimes,
  unsupported,
  validated,
  withContext,
  withShare,
  ZodzillaError,
} from './internal.js'
import { ArrayOf } from './arrays.js'
import { bigintArb, dateArb, numberArb } from './numbers.js'
import { MixIn, type Options } from './options.js'
import { fromPattern, stringArb } from './strings.js'
import { buildChoices, noOptions, probeCache, unionOptions } from './union.js'

/** Values the schema accepts, shaped like what you'd pass to schema.parse() */
export function valid<S extends Schema>(schema: S, options: Options = {}): fc.Arbitrary<core.input<S>> {
  return withContext(options, (ctx) => arbitrary(schema, [], ctx)) as fc.Arbitrary<core.input<S>>
}

/** What schema.parse() returns for those values, with transforms and defaults applied */
export function parsed<S extends Schema>(schema: S, options: Options = {}): fc.Arbitrary<core.output<S>> {
  return valid(schema, options).map((value) => parse(schema, value))
}

// Kinds whose builders read their own checks. Checks on any other kind are refinements, handled by validation
const READS_CHECKS = new Set(['string', 'number', 'bigint', 'date', 'array', 'set', 'map', 'file'])

export function arbitrary(schema: Schema, path: Path, ctx: Context): fc.Arbitrary<unknown> {
  const override = overrideFor(schema, path, ctx)
  if (override && !(override instanceof MixIn)) return override
  const built = build(schema, path, ctx)
  const arb =
    READS_CHECKS.has(defOf(schema).type) || checksOf(schema).length === 0 ? built : validated(built, schema, path, ctx)
  if (!override) return arb
  const fitting = acceptedOf(override.values, schema)
  return fitting.length ? withShare(arb, fc.constantFrom(...fitting), override.share) : arb
}

function build(schema: Schema, path: Path, ctx: Context): fc.Arbitrary<unknown> {
  const def = defOf(schema)
  switch (def.type) {
    case 'string':
      return stringArb(schema, path, ctx)
    case 'number':
      return numberArb(schema, path, ctx)
    case 'bigint':
      return bigintArb(schema, path, ctx)
    case 'date':
      return dateArb(schema, path, ctx)
    case 'boolean':
      return fc.boolean()
    case 'symbol':
      return fc.string().map((description) => Symbol(description))
    case 'undefined':
    case 'void':
      return fc.constant(undefined)
    case 'null':
      return fc.constant(null)
    case 'nan':
      return fc.constant(Number.NaN)
    case 'any':
    case 'unknown':
      return fc.anything()
    case 'literal':
    case 'enum': {
      const values = [...(schema._zod.values ?? [])]
      if (!values.length) throw new ZodzillaError(`${formatPath(path)} is an empty enum, so no value is valid there`)
      return fc.constantFrom(...values)
    }
    case 'template_literal':
      return templateArb(schema as core.$ZodTemplateLiteral, path, ctx)
    case 'array': {
      const { min, max, other } = sizeBounds(schema)
      const element = arbitrary(def.element, [...path, '[]'], ctx)
      // Inside recursive schemas, fast-check's own arrays thin out as they nest, which keeps trees finite, and
      // there are no boundary lengths, which would make them explode
      const arb = ctx.recursive
        ? collection(ctx, min, max, (minLength, maxLength) =>
            fc.array(element, {
              minLength,
              ...(maxLength === undefined ? {} : { maxLength }),
              depthIdentifier: ctx.depth,
            }),
          )
        : new ArrayOf(element, min, max)
      return other ? validated(arb, schema, path, ctx) : arb
    }
    case 'set': {
      const { min, max, other } = sizeBounds(schema)
      const element = arbitrary(def.valueType, [...path, '[]'], ctx)
      const set = (minLength: number, maxLength: number | undefined, size?: 'max') =>
        fc
          .uniqueArray(element, {
            minLength,
            ...(maxLength === undefined ? {} : { maxLength }),
            ...(size ? { size } : {}),
            comparator: 'SameValueZero',
            depthIdentifier: ctx.depth,
          })
          .map((items) => new Set(items))
      // Sets fill towards their max rather than to exactly it: there may not be that many distinct elements
      const arb = collection(ctx, min, max, (minLength, maxLength) =>
        ctx.recursive || maxLength === undefined || maxLength > BOUNDARY_ITEMS
          ? set(minLength, maxLength)
          : sometimes(set(minLength, maxLength), set(minLength, maxLength, 'max')),
      )
      return other ? validated(arb, schema, path, ctx) : arb
    }
    case 'map': {
      const { min, max, other } = sizeBounds(schema)
      const entry = fc.tuple(
        arbitrary(def.keyType, [...path, '<key>'], ctx),
        arbitrary(def.valueType, [...path, '[]'], ctx),
      )
      const arb = collection(ctx, min, max, (minLength, maxLength) =>
        fc
          .uniqueArray(entry, {
            minLength,
            ...(maxLength === undefined ? {} : { maxLength }),
            selector: ([key]) => key,
            comparator: 'SameValueZero',
            depthIdentifier: ctx.depth,
          })
          .map((entries) => new Map(entries)),
      )
      return other ? validated(arb, schema, path, ctx) : arb
    }
    case 'tuple':
      return tupleArb(def, path, ctx)
    case 'object':
      return objectArb(def, path, ctx)
    case 'record':
      return recordArb(schema, def, path, ctx)
    case 'union': {
      const { choices, labels } = buildChoices(def.options, (option, step) =>
        defOf(option).type === 'never' ? undefined : arbitrary(option, [...path, step], ctx),
      )
      if (!choices.length) {
        if (def.options.every((option) => defOf(option).type === 'never')) {
          throw new ZodzillaError(`${formatPath(path)} is a union with no possible options`)
        }
        throw noOptions(formatPath(path), labels)
      }
      const arb = fc.oneof(
        depthOptions(ctx),
        ...unionOptions(choices, () => formatPath(path), probeCache('valid', ctx)),
      )
      // z.xor() needs exactly one option to match, which picking a single option doesn't guarantee
      const exclusive = def.inclusive === false && !('discriminator' in def)
      return exclusive ? validated(arb, schema, path, ctx) : arb
    }
    case 'intersection': {
      const left = arbitrary(def.left, path, ctx)
      const right = arbitrary(def.right, path, ctx)
      const objects = defOf(def.left).type === 'object' && defOf(def.right).type === 'object'
      const merged = objects ? fc.tuple(left, right).map(([l, r]) => ({ ...(l as object), ...(r as object) })) : left
      return validated(merged, schema, path, ctx)
    }
    case 'optional':
    case 'default':
    case 'prefault':
      return fc.option(arbitrary(def.innerType, path, ctx), { nil: undefined, ...depthOptions(ctx) })
    case 'nullable':
      return fc.option(arbitrary(def.innerType, path, ctx), { nil: null, ...depthOptions(ctx) })
    case 'nonoptional':
      return validated(arbitrary(def.innerType, path, ctx), schema, path, ctx)
    case 'readonly':
      return arbitrary(def.innerType, path, ctx)
    case 'catch':
      // .catch() swallows failures, so any value at all is valid input
      return fc.oneof(arbitrary(def.innerType, path, ctx), fc.anything())
    case 'pipe': {
      const bag = schema._zod.bag as { truthy?: string[]; falsy?: string[]; case?: string }
      if (bag.truthy && bag.falsy) return stringboolArb(bag.truthy, bag.falsy, bag.case === 'insensitive')
      // Codecs can turn an output back into an input, so generate outputs and encode them
      if (def.reverseTransform) {
        const encode = def.reverseTransform
        const encoded = arbitrary(def.out, path, ctx).map((value) => encode(value, { value, issues: [] }))
        return validated(encoded, schema, path, ctx)
      }
      // Otherwise generate for the input side, and keep what the output side (and any transform) accepts
      return validated(arbitrary(def.in, path, ctx), schema, path, ctx)
    }
    case 'transform':
      return fc.anything()
    case 'lazy':
      return recurse('valid', schema, ctx, () => arbitrary(def.getter(), path, ctx))
    case 'promise':
      return arbitrary(def.innerType, path, ctx).map((value) => Promise.resolve(value))
    case 'file': {
      const mime = checksOf(schema).find((check) => check.check === 'mime_type')?.mime[0] ?? ''
      const file = fc
        .uint8Array({ maxLength: 64 })
        .map((b) => new File([new Uint8Array(b)], 'file.bin', { type: mime }))
      return validated(file, schema, path, ctx)
    }
    case 'never':
      throw new ZodzillaError(`${formatPath(path)} is z.never(), so no value is valid there`)
    default:
      throw unsupported(schema, path)
  }
}

function stringboolArb(truthy: string[], falsy: string[], anyCase: boolean) {
  const words = fc.constantFrom(...truthy, ...falsy)
  if (!anyCase) return words
  return fc
    .tuple(words, fc.nat())
    .map(([word, mask]) => [...word].map((c, i) => ((mask >> i) & 1 ? c.toUpperCase() : c.toLowerCase())).join(''))
}

function templateArb(schema: core.$ZodTemplateLiteral, path: Path, ctx: Context) {
  return validated(fromPattern(schema._zod.pattern, undefined, schema, path, ctx), schema, path, ctx)
}

function tupleArb(def: core.$ZodTupleDef, path: Path, ctx: Context) {
  const fixed = fc.tuple(...def.items.map((item, i) => arbitrary(item, [...path, i], ctx)))
  if (def.rest) {
    const rest = arbitrary(def.rest, [...path, '[]'], ctx)
    const tail = collection(ctx, 0, undefined, (minLength, maxLength) =>
      fc.array(rest, { minLength, ...(maxLength === undefined ? {} : { maxLength }), depthIdentifier: ctx.depth }),
    )
    return fc.tuple(fixed, tail).map(([head, more]) => [...head, ...more])
  }
  // Trailing optional items can be left off entirely
  const optionalTail = trailingOptional(def.items)
  return optionalTail
    ? fc.tuple(fixed, fc.nat(optionalTail)).map(([items, cut]) => items.slice(0, items.length - cut))
    : fixed
}

export function trailingOptional(items: readonly Schema[]): number {
  let count = 0
  while (count < items.length && items[items.length - 1 - count]!._zod.optin) count++
  return count
}

function objectArb(def: core.$ZodObjectDef, path: Path, ctx: Context) {
  const model: Record<string, fc.Arbitrary<unknown>> = {}
  const requiredKeys: string[] = []
  for (const [key, value] of Object.entries(def.shape)) {
    model[key] = arbitrary(value, [...path, key], ctx)
    if (!value._zod.optin) requiredKeys.push(key)
  }
  const known = fc.record(model, { requiredKeys, noNullPrototype: true })
  const extras = extraKeys(def, path, ctx)
  if (!extras) return known
  // About a quarter of objects get extra keys. Cross-shrinking towards the first option (none) lets a
  // counterexample lose them when they aren't what broke the code
  const maybeExtras = fc.oneof(
    { withCrossShrink: true },
    { weight: 3, arbitrary: fc.constant(undefined) },
    { weight: 1, arbitrary: extras },
  )
  return fc.tuple(known, maybeExtras).map(withExtras)
}

// Enough to show whether unknown keys are stripped, without building deep structures for every object
const plainValue = fc.oneof(fc.string({ maxLength: 8 }), fc.integer(), fc.boolean(), fc.constant(null))

/** Keys an object accepts beyond its shape: stripped by default, kept by loose objects and catchalls */
function extraKeys(def: core.$ZodObjectDef, path: Path, ctx: Context) {
  if (!ctx.extraKeys) return undefined
  const catchall = def.catchall && defOf(def.catchall).type
  if (catchall === 'never') return undefined
  const values =
    !def.catchall || catchall === 'unknown' || catchall === 'any'
      ? plainValue
      : arbitrary(def.catchall, [...path, '*'], ctx)
  const key = fc.string({ minLength: 1, maxLength: 10 }).filter((k) => !Object.hasOwn(def.shape, k))
  return fc.array(fc.tuple(key, values), { minLength: 1, maxLength: 2, depthIdentifier: ctx.depth })
}

function withExtras([known, extras]: [Record<string, unknown>, [string, unknown][] | undefined]) {
  if (!extras) return known
  const out = { ...known }
  for (const [key, value] of extras) {
    // A "__proto__" key has to be defined, not assigned, to become an own property as it would from JSON.parse
    if (key === '__proto__')
      Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true })
    else out[key] = value
  }
  return out
}

/** The keys of a record keyed by an enum or literal, which Zod requires all of (unless partial) */
export function finiteKeys(keyType: Schema): string[] | undefined {
  const kind = defOf(keyType).type
  return kind === 'enum' || kind === 'literal' ? [...(keyType._zod.values ?? [])].map(String) : undefined
}

function recordArb(schema: Schema, def: core.$ZodRecordDef, path: Path, ctx: Context) {
  const keys = finiteKeys(def.keyType)
  if (keys) {
    const model = Object.fromEntries(keys.map((key) => [key, arbitrary(def.valueType, [...path, key], ctx)]))
    return fc.record(model, { requiredKeys: def.partial ? [] : keys, noNullPrototype: true })
  }
  const key = arbitrary(def.keyType, [...path, '<key>'], ctx).map(String)
  const value = arbitrary(def.valueType, [...path, '*'], ctx)
  const arb = collection(ctx, 0, undefined, (minKeys, maxKeys) =>
    fc.dictionary(key, value, {
      minKeys,
      ...(maxKeys === undefined ? {} : { maxKeys }),
      noNullPrototype: true,
      depthIdentifier: ctx.depth,
    }),
  )
  // Non-string key schemas (numbers, unions of literals) get stringified, so check Zod still accepts them
  return defOf(def.keyType).type === 'string' ? arb : validated(arb, schema, path, ctx)
}
