import fc from 'fast-check'
import type * as core from 'zod/v4/core'
import {
  type Context,
  type Path,
  type Schema,
  acceptedOf,
  checksOf,
  unsatisfiable,
  validated,
  withHostile,
} from './internal.js'

const NUMBER_FORMATS: Partial<Record<string, { int: boolean; min: number; max: number }>> = {
  safeint: { int: true, min: Number.MIN_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER },
  int32: { int: true, min: -(2 ** 31), max: 2 ** 31 - 1 },
  uint32: { int: true, min: 0, max: 2 ** 32 - 1 },
  float32: { int: false, min: -3.4028234663852886e38, max: 3.4028234663852886e38 },
  float64: { int: false, min: -Number.MAX_VALUE, max: Number.MAX_VALUE },
}

const BIGINT_FORMATS: Partial<Record<string, [bigint, bigint]>> = {
  int64: [-(2n ** 63n), 2n ** 63n - 1n],
  uint64: [0n, 2n ** 64n - 1n],
}

const safe = (n: number) => Math.min(Number.MAX_SAFE_INTEGER, Math.max(Number.MIN_SAFE_INTEGER, n))

export function numberBounds(schema: Schema) {
  const own = schema._zod.def as core.$ZodNumberDef & { check?: string; format?: string }
  const b = { min: -Infinity, max: Infinity, minExcluded: false, maxExcluded: false, int: false, step: 0, exact: true }
  const raise = (value: number, excluded: boolean) => {
    if (value > b.min || (value === b.min && excluded)) Object.assign(b, { min: value, minExcluded: excluded })
  }
  const lower = (value: number, excluded: boolean) => {
    if (value < b.max || (value === b.max && excluded)) Object.assign(b, { max: value, maxExcluded: excluded })
  }
  const applyFormat = (name: string | undefined) => {
    const format = name === undefined ? undefined : NUMBER_FORMATS[name]
    if (!format) return void (b.exact = false)
    b.int ||= format.int
    raise(format.min, false)
    lower(format.max, false)
  }
  // z.int() and friends carry their format on the schema's own def
  if (own.check === 'number_format') applyFormat(own.format)
  for (const check of checksOf(schema)) {
    switch (check.check) {
      case 'greater_than':
        raise(Number(check.value), !check.inclusive)
        break
      case 'less_than':
        lower(Number(check.value), !check.inclusive)
        break
      case 'multiple_of':
        if (b.step) b.exact = false
        else b.step = Math.abs(Number(check.value))
        break
      case 'number_format':
        applyFormat(check.format)
        break
      default:
        b.exact = false
    }
  }
  return b
}

export function numberArb(schema: Schema, path: Path, ctx: Context): fc.Arbitrary<number> {
  const { min, max, minExcluded, maxExcluded, int, step, exact } = numberBounds(schema)
  const lo = safe(minExcluded && Number.isInteger(min) ? min + 1 : Math.ceil(min))
  const hi = safe(maxExcluded && Number.isInteger(max) ? max - 1 : Math.floor(max))
  let arb: fc.Arbitrary<number>
  let modelled = exact
  if (step) {
    const kLo = safe(Math.ceil((Number.isFinite(min) ? min : Number.MIN_SAFE_INTEGER) / step))
    const kHi = safe(Math.floor((Number.isFinite(max) ? max : Number.MAX_SAFE_INTEGER) / step))
    if (kLo > kHi) throw unsatisfiable(path, `no multiple of ${step} lies between ${min} and ${max}`)
    arb = fc.integer({ min: kLo, max: kHi }).map((k) => k * step)
    // Float steps (0.1 * 3 !== 0.3) and exclusive bounds are left to validation
    modelled &&= Number.isInteger(step) && !minExcluded && !maxExcluded
  } else if (int) {
    if (lo > hi) throw unsatisfiable(path, `no integer lies between ${min} and ${max}`)
    arb = fc.integer({ min: lo, max: hi })
  } else {
    if (min > max || (min === max && (minExcluded || maxExcluded))) {
      throw unsatisfiable(path, `no number lies between ${min} and ${max}`)
    }
    const double = fc.double({
      noNaN: true,
      noDefaultInfinity: true,
      ...(Number.isFinite(min) ? { min, minExcluded } : {}),
      ...(Number.isFinite(max) ? { max, maxExcluded } : {}),
    })
    // Mix in integers: they're what most code expects, and where off-by-one bugs live
    arb = lo <= hi ? fc.oneof(fc.integer({ min: lo, max: hi }), double) : double
  }
  const hostile = withHostile(
    arb,
    acceptedOf(HOSTILE_NUMBERS, schema).map((n) => fc.constant(n)),
  )
  return modelled ? hostile : validated(hostile, schema, path, ctx)
}

// Numbers that pass a z.number() but break code downstream, like a LIMIT, an OFFSET or an int4 column: the
// next double after 1, the smallest double, one past the largest int4, and the first integer a double can't
// count past exactly
const HOSTILE_NUMBERS = [1.0000000000000002, 5e-324, 2147483648, 2 ** 53]

export function bigintBounds(schema: Schema) {
  const own = schema._zod.def as core.$ZodBigIntDef & { check?: string; format?: string }
  const b: { min?: bigint; max?: bigint; step?: bigint; exact: boolean } = { exact: true }
  const raise = (value: bigint) => void (b.min = b.min === undefined || value > b.min ? value : b.min)
  const lower = (value: bigint) => void (b.max = b.max === undefined || value < b.max ? value : b.max)
  const applyFormat = (name: string | undefined) => {
    const range = name === undefined ? undefined : BIGINT_FORMATS[name]
    if (!range) return void (b.exact = false)
    raise(range[0])
    lower(range[1])
  }
  if (own.check === 'bigint_format') applyFormat(own.format)
  for (const check of checksOf(schema)) {
    switch (check.check) {
      case 'greater_than': {
        const value = BigInt(check.value as bigint)
        raise(check.inclusive ? value : value + 1n)
        break
      }
      case 'less_than': {
        const value = BigInt(check.value as bigint)
        lower(check.inclusive ? value : value - 1n)
        break
      }
      case 'multiple_of': {
        const value = BigInt(check.value as bigint)
        if (b.step) b.exact = false
        else b.step = value < 0n ? -value : value
        break
      }
      case 'bigint_format':
        applyFormat(check.format)
        break
      default:
        b.exact = false
    }
  }
  return b
}

const ceilDiv = (a: bigint, d: bigint) => (a >= 0n ? (a + d - 1n) / d : -(-a / d))
const floorDiv = (a: bigint, d: bigint) => (a >= 0n ? a / d : -((-a + d - 1n) / d))

export function bigintArb(schema: Schema, path: Path, ctx: Context): fc.Arbitrary<bigint> {
  const { min, max, step, exact } = bigintBounds(schema)
  if (min !== undefined && max !== undefined && min > max) {
    throw unsatisfiable(path, `no bigint lies between ${min} and ${max}`)
  }
  const bounds = (lo: bigint | undefined, hi: bigint | undefined) => ({
    ...(lo === undefined ? {} : { min: lo }),
    ...(hi === undefined ? {} : { max: hi }),
  })
  const arb = step
    ? fc
        .bigInt(
          bounds(
            min === undefined ? undefined : ceilDiv(min, step),
            max === undefined ? undefined : floorDiv(max, step),
          ),
        )
        .map((k) => k * step)
    : fc.bigInt(bounds(min, max))
  return exact ? arb : validated(arb, schema, path, ctx)
}

const toTime = (value: unknown) => (value instanceof Date ? value.getTime() : Number(value))

export function dateBounds(schema: Schema) {
  const b: { min?: number; max?: number; exact: boolean } = { exact: true }
  for (const check of checksOf(schema)) {
    switch (check.check) {
      case 'greater_than': {
        const t = toTime(check.value) + (check.inclusive ? 0 : 1)
        b.min = b.min === undefined ? t : Math.max(b.min, t)
        break
      }
      case 'less_than': {
        const t = toTime(check.value) - (check.inclusive ? 0 : 1)
        b.max = b.max === undefined ? t : Math.min(b.max, t)
        break
      }
      default:
        b.exact = false
    }
  }
  return b
}

export function dateArb(schema: Schema, path: Path, ctx: Context): fc.Arbitrary<Date> {
  const { min, max, exact } = dateBounds(schema)
  if (min !== undefined && max !== undefined && min > max) {
    throw unsatisfiable(path, `no date lies between ${new Date(min).toISOString()} and ${new Date(max).toISOString()}`)
  }
  const arb = fc.date({
    noInvalidDate: true,
    ...(min === undefined ? {} : { min: new Date(min) }),
    ...(max === undefined ? {} : { max: new Date(max) }),
  })
  return exact ? arb : validated(arb, schema, path, ctx)
}
