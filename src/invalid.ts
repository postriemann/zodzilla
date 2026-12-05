import fc from 'fast-check'
import type * as core from 'zod/v4/core'
import { safeParse } from 'zod/v4/core'
import {
  type Context,
  type Path,
  type Schema,
  accepts,
  budgetedFilter,
  checksOf,
  defOf,
  depthOptions,
  formatPath,
  optionLabel,
  issueList,
  recurse,
  sizeBounds,
  withContext,
  UnionOption,
  ZodzillaError,
} from './internal.js'
import { bigintBounds, dateBounds, numberBounds } from './numbers.js'
import type { Options } from './options.js'
import { text } from './strings.js'
import { unionOptions } from './union.js'
import { arbitrary, finiteKeys, trailingOptional } from './valid.js'

export interface InvalidInput {
  /** The value to pass to the code under test */
  value: unknown
  /** Where the broken rule lives, as a Zod issue path */
  path: PropertyKey[]
  /** What Zod reports when parsing value */
  issues: core.$ZodIssue[]
}

interface Broken {
  value: unknown
  path: PropertyKey[]
}

/** Values the schema rejects, each breaking a single rule, so code can be checked for clean rejection */
export function invalid<S extends Schema>(schema: S, options: Options = {}): fc.Arbitrary<InvalidInput> {
  return withContext(options, (ctx) => {
    const arb = broken(schema, [], ctx)
    if (!arb) throw new ZodzillaError('The schema accepts any value, so there is no invalid input to generate')
    return arb.map(({ value, path }) => describeInvalid(schema, value, path))
  })
}

export function describeInvalid(schema: Schema, value: unknown, path: PropertyKey[]): InvalidInput {
  let issues: core.$ZodIssue[] | undefined
  const bad = {
    value,
    path,
    // Parsed on first look: check() only looks when it reports a failure
    get issues() {
      return (issues ??= safeParse(schema, value).error?.issues ?? [])
    },
  }
  // fast-check prints counterexamples with this: the bad value and Zod's verdict, not the whole object
  return Object.defineProperty(bad, fc.toStringMethod, {
    value: () => `${fc.stringify(value)} /* ${issueList(bad.issues)} */`,
  })
}

// One value of each kind. A schema that accepts all of them is treated as accepting anything
const probes: unknown[] = [undefined, null, true, 0, Number.NaN, '', 'x', 0n, [], {}, new Date(0), Symbol('probe')]

/** Whether a schema accepts one value of every kind, which zodzilla takes to mean it accepts anything */
export const acceptsAnything = (schema: Schema) => probes.every((probe) => accepts(schema, probe))

// Values of every type, for "wrong type" inputs. Whatever the schema accepts is filtered out
const anyType = fc.oneof(
  fc.constant(undefined),
  fc.constant(null),
  fc.boolean(),
  fc.integer(),
  fc.double(),
  fc.string({ maxLength: 8 }),
  fc.bigInt(),
  fc.date(),
  fc.array(fc.anything({ maxDepth: 1 }), { maxLength: 3 }),
  fc.object({ maxDepth: 1 }),
)

const here = (value: unknown): Broken => ({ value, path: [] })

function broken(schema: Schema, at: Path, ctx: Context): fc.Arbitrary<Broken> | undefined {
  const def = defOf(schema)
  if (def.type === 'lazy') {
    return recurse('invalid', schema, ctx, () => {
      const inner = broken(def.getter(), at, ctx)
      if (!inner) throw new ZodzillaError(`${formatPath(at)} accepts any value, so it can't be made invalid`)
      return inner
    }) as fc.Arbitrary<Broken>
  }
  const strategies: fc.Arbitrary<Broken>[] = []
  // First, because inside recursive schemas fast-check falls back to the first option as it nests, and this one doesn't recurse
  if (probes.some((probe) => !accepts(schema, probe))) strategies.push(anyType.map(here))
  strategies.push(...specific(schema, at, ctx))
  if (!strategies.length) return undefined
  return budgetedFilter(
    fc.oneof(depthOptions(ctx), ...strategies),
    (b) => !accepts(schema, b.value),
    ctx.maxRejections,
    () =>
      `Couldn't generate an invalid value for ${formatPath(at)}: ${ctx.maxRejections} attempts in a row were accepted`,
  )
}

/** Ways to break a schema that are specific to its kind, on top of passing the wrong type */
function specific(schema: Schema, at: Path, ctx: Context): fc.Arbitrary<Broken>[] {
  const def = defOf(schema)
  const out: fc.Arbitrary<Broken>[] = []
  switch (def.type) {
    case 'string': {
      const { min, max } = sizeBounds(schema)
      if (min > 0) out.push(text(0, min - 1).map(here))
      if (max !== undefined) out.push(text(max + 1, max + 8).map(here))
      // Random text breaks most formats, regexes and refinements
      if (checksOf(schema).length || 'format' in def) out.push(text().map(here))
      return out
    }
    case 'number': {
      const b = numberBounds(schema)
      const finite = { noNaN: true, noDefaultInfinity: true }
      out.push(fc.constantFrom(Number.NaN, Infinity, -Infinity).map(here))
      if (Number.isFinite(b.min)) out.push(fc.double({ ...finite, max: b.min, maxExcluded: !b.minExcluded }).map(here))
      if (Number.isFinite(b.max)) out.push(fc.double({ ...finite, min: b.max, minExcluded: !b.maxExcluded }).map(here))
      if (b.int)
        out.push(fc.double({ ...finite, noInteger: true }).map(here), fc.constantFrom(2 ** 53, -(2 ** 53)).map(here))
      if (b.step) out.push(fc.integer({ min: -1000, max: 1000 }).map((k) => here((k + 0.5) * b.step)))
      return out
    }
    case 'bigint': {
      const { min, max, step } = bigintBounds(schema)
      if (min !== undefined) out.push(fc.bigInt({ max: min - 1n }).map(here))
      if (max !== undefined) out.push(fc.bigInt({ min: max + 1n }).map(here))
      if (step && step > 1n) out.push(fc.bigInt().map((k) => here(k * step + 1n)))
      return out
    }
    case 'date': {
      const { min, max } = dateBounds(schema)
      out.push(fc.constant(null).map(() => here(new Date(Number.NaN))))
      if (min !== undefined) out.push(fc.date({ max: new Date(min - 1), noInvalidDate: true }).map(here))
      if (max !== undefined) out.push(fc.date({ min: new Date(max + 1), noInvalidDate: true }).map(here))
      return out
    }
    case 'literal':
    case 'enum': {
      const values = [...(schema._zod.values ?? [])]
      if (values.length) out.push(fc.constantFrom(...values).map((v) => here(nearMiss(v))))
      return out
    }
    case 'template_literal':
      return [text().map(here)]
    case 'array': {
      const { min, max } = sizeBounds(schema)
      const element = arbitrary(def.element, [...at, '[]'], ctx)
      if (min > 0) out.push(fc.array(element, { maxLength: min - 1 }).map(here))
      if (max !== undefined) out.push(fc.array(element, { minLength: max + 1, maxLength: max + 3 }).map(here))
      const bad = broken(def.element, [...at, '[]'], ctx)
      if (bad && max !== 0) {
        out.push(
          fc.tuple(arbitrary(schema, at, ctx), bad, fc.nat()).map(([items, b, i]) => {
            const copy = [...(items as unknown[])]
            const index = copy.length ? i % copy.length : 0
            copy[index] = b.value
            return { value: copy, path: [index, ...b.path] }
          }),
        )
      }
      return out
    }
    case 'set': {
      const { min, max } = sizeBounds(schema)
      const element = arbitrary(def.valueType, [...at, '[]'], ctx)
      const sets = (minLength: number, maxLength: number) =>
        fc
          .uniqueArray(element, { minLength, maxLength, comparator: 'SameValueZero' })
          .map((items) => here(new Set(items)))
      if (min > 0) out.push(sets(0, min - 1))
      if (max !== undefined) out.push(sets(max + 1, max + 3))
      const bad = broken(def.valueType, [...at, '[]'], ctx)
      if (bad && max !== 0) out.push(bad.map((b) => here(new Set([b.value]))))
      return out
    }
    case 'tuple': {
      const whole = arbitrary(schema, at, ctx) as fc.Arbitrary<unknown[]>
      const required = def.items.length - trailingOptional(def.items)
      if (required > 0) out.push(whole.map((items) => here(items.slice(0, required - 1))))
      if (!def.rest) {
        // Pad skipped optional items so the extra element really lands past the end
        const pad = (items: unknown[]) => [
          ...items,
          ...Array<undefined>(def.items.length - items.length).fill(undefined),
        ]
        out.push(fc.tuple(whole, fc.anything()).map(([items, extra]) => here([...pad(items), extra])))
      }
      def.items.forEach((item, i) => {
        const bad = broken(item, [...at, i], ctx)
        if (!bad) return
        out.push(
          fc.tuple(whole, bad).map(([items, b]) => {
            const copy = [...items]
            while (copy.length < i) copy.push(undefined)
            copy[i] = b.value
            return { value: copy, path: [i, ...b.path] }
          }),
        )
      })
      return out
    }
    case 'object': {
      const whole = arbitrary(schema, at, ctx) as fc.Arbitrary<Record<string, unknown>>
      for (const [key, value] of Object.entries(def.shape)) {
        if (!value._zod.optin) out.push(whole.map((o) => ({ value: omit(o, key), path: [key] })))
        const bad = broken(value, [...at, key], ctx)
        if (bad)
          out.push(fc.tuple(whole, bad).map(([o, b]) => ({ value: { ...o, [key]: b.value }, path: [key, ...b.path] })))
      }
      if (def.catchall && defOf(def.catchall).type === 'never') {
        const extraKey = fc.string({ minLength: 1, maxLength: 10 }).filter((key) => !Object.hasOwn(def.shape, key))
        out.push(fc.tuple(whole, extraKey, fc.anything()).map(([o, key, v]) => here({ ...o, [key]: v })))
      }
      return out
    }
    case 'record': {
      const whole = arbitrary(schema, at, ctx) as fc.Arbitrary<Record<string, unknown>>
      const bad = broken(def.valueType, [...at, '*'], ctx)
      const keys = finiteKeys(def.keyType)
      if (keys) {
        for (const key of keys) {
          if (!def.partial) out.push(whole.map((o) => ({ value: omit(o, key), path: [key] })))
          if (bad)
            out.push(
              fc.tuple(whole, bad).map(([o, b]) => ({ value: { ...o, [key]: b.value }, path: [key, ...b.path] })),
            )
        }
      } else if (bad) {
        const key = arbitrary(def.keyType, [...at, '<key>'], ctx).map(String)
        out.push(
          fc.tuple(whole, key, bad).map(([o, k, b]) => ({ value: { ...o, [k]: b.value }, path: [k, ...b.path] })),
        )
      }
      return out
    }
    case 'union': {
      // Breaking one option might leave another satisfied; the caller's filter drops those. The problem
      // is reported at the union itself, since Zod can't say which option was meant
      const choices = def.options.flatMap((option, i) => {
        const step = new UnionOption(i + 1, def.options.length, option)
        const bad = broken(option, [...at, step], ctx)
        return bad ? [{ arb: bad.map((b) => here(b.value)), schema: option, label: optionLabel(step) }] : []
      })
      if (choices.length) out.push(...(unionOptions(choices, () => formatPath(at)) as fc.Arbitrary<Broken>[]))
      return out
    }
    case 'intersection': {
      for (const side of [def.left, def.right]) {
        const bad = broken(side, at, ctx)
        if (bad) out.push(bad.map((b) => here(b.value)))
      }
      return out
    }
    case 'optional':
    case 'nullable':
    case 'default':
    case 'prefault':
    case 'nonoptional':
    case 'readonly': {
      const bad = broken(def.innerType, at, ctx)
      return bad ? [bad] : []
    }
    case 'pipe': {
      const bad = broken(def.in, at, ctx)
      if (bad) out.push(bad)
      // Input the first stage accepts but a later stage or transform rejects, like "maybe" for z.stringbool()
      out.push(arbitrary(def.in, at, ctx).map(here))
      return out
    }
    default:
      return out
  }
}

/** The right value in the wrong form: a different case, a trailing space, or a different type */
function nearMiss(value: unknown): unknown {
  if (typeof value === 'string') {
    const swapped = value.toUpperCase() === value ? value.toLowerCase() : value.toUpperCase()
    return swapped === value ? `${value} ` : swapped
  }
  return typeof value === 'bigint' ? Number(value) : String(value)
}

function omit(o: Record<string, unknown>, key: string) {
  const { [key]: _, ...rest } = o
  return rest
}
