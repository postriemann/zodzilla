import fc from 'fast-check'
import type * as core from 'zod/v4/core'
import { regexes } from 'zod/v4/core'
import {
  type Context,
  type Path,
  type Schema,
  accepts,
  acceptedOf,
  BOUNDARY_CHARS,
  budgetedFilter,
  checksOf,
  formatPath,
  reachingLimits,
  UnionOption,
  unsatisfiable,
  validated,
  withHostile,
} from './internal.js'

type FormatDef = core.$ZodCheckStringFormatDef & {
  prefix?: string
  suffix?: string
  includes?: string
  position?: number
  alg?: string
  protocol?: RegExp
  version?: string
}

// Mostly printable ASCII, with control characters and non-ASCII mixed in (8:1:1) to shake out encoding
// bugs. One random draw per character: draws are most of fast-check's generation cost
const BMP = 0xd7ff - 0xa0 + 1
const char = fc
  .integer({ min: 0, max: 10 * BMP - 1 })
  .map((i) => String.fromCharCode(i < 8 * BMP ? 0x20 + (i % 95) : i < 9 * BMP ? i % 0x20 : 0xa0 + (i - 9 * BMP)))

/** One character from `chars`, in a single draw */
const pick = (chars: string) => fc.integer({ min: 0, max: chars.length - 1 }).map((i) => chars[i]!)
const word = (chars: string, minLength: number, maxLength: number) =>
  fc.string({ unit: pick(chars), minLength, maxLength })

const textOf = (minLength: number, maxLength: number | undefined) =>
  fc.string({ unit: char, minLength, ...(maxLength === undefined ? {} : { maxLength }) })

/**
 * Strings made of single UTF-16 code units, so fast-check's length bounds match Zod's .length checks.
 * Now and then they're exactly the max length, one under it, or the min
 */
export const text = (minLength = 0, maxLength?: number) => reachingLimits(textOf, minLength, maxLength, BOUNDARY_CHARS)

export function stringArb(schema: Schema, path: Path, ctx: Context): fc.Arbitrary<string> {
  const own = schema._zod.def as core.$ZodStringDef & Partial<FormatDef>
  let minLength = 0
  let maxLength: number | undefined
  let exact = true
  // z.email() and friends carry their format on the schema's own def; z.string().email() puts it in checks
  const formats: FormatDef[] = own.check === 'string_format' ? [own as FormatDef] : []
  for (const check of checksOf(schema)) {
    switch (check.check) {
      case 'min_length':
        minLength = Math.max(minLength, check.minimum)
        break
      case 'max_length':
        maxLength = Math.min(maxLength ?? Infinity, check.maximum)
        break
      case 'length_equals':
        minLength = maxLength = check.length
        break
      case 'string_format':
        formats.push(check as FormatDef)
        break
      default:
        exact = false
    }
  }
  if (maxLength !== undefined && maxLength < minLength) {
    throw unsatisfiable(path, `length must be at least ${minLength} and at most ${maxLength}`)
  }

  const shape: Shape = { prefix: '', suffix: '', includes: '', lower: false, upper: false }
  let format: FormatDef | undefined
  for (const f of formats) {
    switch (f.format) {
      case 'starts_with':
        if (shape.prefix) exact = false
        shape.prefix = f.prefix ?? ''
        break
      case 'ends_with':
        if (shape.suffix) exact = false
        shape.suffix = f.suffix ?? ''
        break
      case 'includes':
        if (f.position !== undefined) exact = false
        shape.includes += f.includes ?? ''
        break
      case 'lowercase':
        shape.lower = true
        break
      case 'uppercase':
        shape.upper = true
        break
      default:
        if (format) exact = false
        format ??= f
    }
  }

  const hostile = acceptedOf(HOSTILE_STRINGS, schema).map((value) => fc.constant(value))
  if (format) {
    // Formats are always validated: several have rules beyond their pattern (checksums, URL parsing),
    // and length bounds or other formats aren't encoded in it
    const arb = formatArb(format, maxLength, schema, path, ctx) ?? text(minLength, maxLength)
    return validated(withHostile(arb, hostile), schema, path, ctx)
  }
  const arb = shaped(shape, minLength, maxLength, path, text)
  // Swapped into the free part, so a required prefix, suffix or substring stays whole
  const fixed = shape.prefix.length + shape.includes.length + shape.suffix.length
  if (maxLength === undefined || maxLength > fixed) {
    for (const chars of HOSTILE_CHARS) {
      hostile.push(shaped(shape, minLength, maxLength, path, (min, max) => withChar(text(min, max), chars)))
    }
  }
  const mixed = withHostile(arb, hostile)
  return exact && !(shape.lower && shape.upper) ? mixed : validated(mixed, schema, path, ctx)
}

// Text that passes a plain z.string(), or a lenient refine, but breaks code downstream: a lone space as an
// id, and date-like strings that Date.parse() or a loose regex accepts and a date column doesn't
const HOSTILE_STRINGS = [' ', '0', '0000-00-00', '+275760-09-13T00:00:00Z']

// Postgres won't store a NUL in text, and encodeURIComponent() and some encoders throw on a lone surrogate
const HOSTILE_CHARS = ['\0', '\ud800\udbff\udc00\udfff']

/** Strings from `arb` with one character swapped for one of `chars`, or just that character in place of an empty one */
const withChar = (arb: fc.Arbitrary<string>, chars: string) =>
  fc.tuple(arb, fc.nat(), pick(chars)).map(([s, at, c]) => {
    if (!s) return c
    const i = at % s.length
    return s.slice(0, i) + c + s.slice(i + 1)
  })

interface Shape {
  prefix: string
  suffix: string
  includes: string
  lower: boolean
  upper: boolean
}

/** Strings with `shape`'s prefix, suffix, substring and case, around a body from `free` */
function shaped(
  shape: Shape,
  minLength: number,
  maxLength: number | undefined,
  path: Path,
  free: (minLength: number, maxLength: number | undefined) => fc.Arbitrary<string>,
) {
  const fixed = shape.prefix.length + shape.includes.length + shape.suffix.length
  if (maxLength !== undefined && maxLength < fixed) {
    throw unsatisfiable(path, `the required prefix, suffix and substrings are longer than ${maxLength}`)
  }
  const body = free(Math.max(0, minLength - fixed), maxLength === undefined ? undefined : maxLength - fixed)
  if (!fixed && !shape.lower && !shape.upper) return body
  return fc.tuple(body, fc.nat()).map(([s, at]) => {
    const cased = shape.lower
      ? s.replace(/[A-Z]/g, (c) => c.toLowerCase())
      : shape.upper
        ? s.replace(/[a-z]/g, (c) => c.toUpperCase())
        : s
    const i = at % (cased.length + 1)
    return shape.prefix + cased.slice(0, i) + shape.includes + cased.slice(i) + shape.suffix
  })
}

function formatArb(
  format: FormatDef,
  maxLength: number | undefined,
  schema: Schema,
  path: Path,
  ctx: Context,
): fc.Arbitrary<string> | undefined {
  const special = SPECIAL[format.format]?.(format)
  if (special) return special
  return format.pattern && fromPattern(format.pattern, maxLength, schema, path, ctx)
}

/**
 * Strings matching `pattern`, from fast-check's stringMatching, working around the flags it refuses where
 * that's exact. When fast-check can't generate from the pattern at all, falls back to random text kept only
 * when `schema` accepts it, and says why fast-check couldn't help only if that runs out
 */
export function fromPattern(
  pattern: RegExp,
  maxLength: number | undefined,
  schema: Schema,
  path: Path,
  ctx: Context,
): fc.Arbitrary<string> {
  // Sticky only pins where the match starts, which for a whole string a ^ does too
  const source = pattern.flags.includes('y') ? `^(?:${pattern.source})` : pattern.source
  let arb: fc.Arbitrary<string>
  try {
    arb = fc.stringMatching(
      new RegExp(source, pattern.flags.replace(/[iy]/g, '')),
      maxLength === undefined ? {} : { maxLength },
    )
  } catch (error) {
    const reason = unsupportedBecause(error)
    // A union option's place in the path already shows its regex
    const where = path.at(-1) instanceof UnionOption ? formatPath(path) : `${formatPath(path)} matching ${pattern}`
    return budgetedFilter(
      text(0, maxLength),
      (value) => accepts(schema, value),
      ctx.maxRejections,
      () =>
        `Can't generate strings for ${where}: ${reason}, and ${ctx.maxRejections} ` +
        "random strings in a row didn't match it either. Pass an override for that schema in the options: " +
        'overrides: [zz.override(thatSchema, arbitrary)]',
    )
  }
  // Case-insensitive: generate without the flag, then flip the case of some letters, which still matches
  // and tests that the code handles either case
  return pattern.flags.includes('i') ? fc.tuple(arb, fc.nat()).map(([s, mask]) => flipCase(s, mask)) : arb
}

// Only ASCII letters, whose case flips without changing the string's length
const flipCase = (s: string, mask: number) =>
  s.replace(/[A-Za-z]/g, (c, i: number) =>
    (mask >> (i % 30)) & 1 ? (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()) : c,
  )

/** What fast-check's stringMatching refused, in a few words */
function unsupportedBecause(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const flag = /using the flag (\w)/.exec(message)?.[1]
  if (flag) return `fast-check can't generate from the ${flag} flag`
  if (/Lookahead/.test(message)) return "fast-check can't generate from lookaheads"
  if (/Lookbehind/.test(message)) return "fast-check can't generate from lookbehinds"
  if (/Backreference/.test(message)) return "fast-check can't generate from backreferences"
  if (/\\[bB]/.test(message)) return "fast-check can't generate from word boundaries (\\b)"
  return `fast-check can't generate from it (${message})`
}

// Formats whose patterns fast-check can't generate from, that Zod checks beyond the pattern, or that a
// dedicated generator produces several times faster than generating from the pattern
const SPECIAL: Partial<Record<string, (format: FormatDef) => fc.Arbitrary<string> | undefined>> = {
  uuid: (format) => uuid(format.version ? Number(format.version.slice(1)) : [1, 2, 3, 4, 5, 6, 7, 8]),
  guid: () => uuid(),
  ipv4: () => fc.ipV4(),
  // Only for Zod's default email pattern: z.email({ pattern }) falls back to generating from that pattern
  email: (format) => (format.pattern?.source === regexes.email.source ? email : undefined),
  url: (format) => {
    const schemes = ['https', 'http', 'ftp', 'ws', 'wss'].filter((s) => !format.protocol || format.protocol.test(s))
    return fc.webUrl({
      withQueryParameters: true,
      withFragments: true,
      ...(schemes.length ? { validSchemes: schemes } : {}),
    })
  },
  hostname: () => fc.domain(),
  emoji: () =>
    fc.string({
      unit: fc.constantFrom('😀', '🦖', '🔥', '🎉', '👍🏽', '🇸🇪', '❤️', '👨‍👩‍👧'),
      minLength: 1,
      maxLength: 4,
    }),
  duration: () => duration,
  base64: () => bytes.map(toBase64),
  base64url: () => bytes.map((b) => toBase64Url(toBase64(b))),
  jwt: (format) => jwt(format.alg ?? 'HS256'),
  credit_card: () => creditCard,
  iban: () => iban,
  json_string: () => fc.json(),
}

// Zod accepts any case; keep some uppercase in the mix for code that compares IDs case-sensitively
const uuid = (version?: number | number[]) => {
  const lower = fc.uuid(version === undefined ? {} : { version: version as fc.UuidConstraints['version'] })
  return fc.oneof({ weight: 3, arbitrary: lower }, { weight: 1, arbitrary: lower.map((u) => u.toUpperCase()) })
}

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
const ALNUM = `${LETTERS}0123456789`

// Built piece by piece to match Zod's default email pattern:
// (local-segment.)* local-chars local-last-char @ (label.)+ tld
const email = fc
  .tuple(
    fc.array(word(`${ALNUM}_'+-`, 1, 8), { maxLength: 2 }),
    word(`${ALNUM}_'+-`, 0, 8),
    pick(`${ALNUM}_+-`),
    fc.array(fc.tuple(pick(ALNUM), word(`${ALNUM}-`, 0, 10)), { minLength: 1, maxLength: 3 }),
    word(LETTERS, 2, 6),
  )
  .map(
    ([segments, body, last, labels, tld]) =>
      `${segments.map((s) => `${s}.`).join('')}${body}${last}@${labels.map(([a, b]) => `${a}${b}.`).join('')}${tld}`,
  )

const bytes = fc.uint8Array({ maxLength: 48 })
const toBase64 = (b: Uint8Array) => btoa(String.fromCharCode(...b))
const toBase64Url = (s: string) => s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const jsonPart = (value: unknown) => toBase64Url(toBase64(new TextEncoder().encode(JSON.stringify(value))))

const jwt = (alg: string) =>
  fc
    .tuple(fc.dictionary(fc.string(), fc.jsonValue(), { maxKeys: 4 }), fc.uint8Array({ minLength: 16, maxLength: 64 }))
    .map(
      ([claims, signature]) =>
        `${jsonPart({ alg, typ: 'JWT' })}.${jsonPart(claims)}.${toBase64Url(toBase64(signature))}`,
    )

const duration = fc
  .record(
    { Y: fc.nat(99), M: fc.nat(11), D: fc.nat(30), H: fc.nat(23), Mi: fc.nat(59), S: fc.nat(59) },
    { requiredKeys: [] },
  )
  .map((p) => {
    const part = (n: number | undefined, unit: string) => (n === undefined ? '' : `${n}${unit}`)
    const date = part(p.Y, 'Y') + part(p.M, 'M') + part(p.D, 'D')
    const time = part(p.H, 'H') + part(p.Mi, 'M') + part(p.S, 'S')
    return date || time ? `P${date}${time && `T${time}`}` : 'P0D'
  })

// The digit that makes a card number pass the Luhn checksum
function luhnDigit(digits: number[]): number {
  let sum = 0
  for (let i = 0; i < digits.length; i++) {
    let d = digits[digits.length - 1 - i]!
    if (i % 2 === 0) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
  }
  return (10 - (sum % 10)) % 10
}

const creditCard = fc
  .array(fc.integer({ min: 0, max: 9 }), { minLength: 12, maxLength: 18 })
  .map((digits) => digits.join('') + luhnDigit(digits))

// The two check digits that make an IBAN pass its mod-97 checksum
function ibanCheckDigits(country: string, bban: string): string {
  const numeric = (bban + country + '00').replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55))
  let remainder = 0
  for (const digit of numeric) remainder = (remainder * 10 + Number(digit)) % 97
  return String(98 - remainder).padStart(2, '0')
}

const iban = fc
  .tuple(fc.stringMatching(/^[A-Z]{2}$/), fc.stringMatching(/^[A-Z0-9]{11,30}$/))
  .map(([country, bban]) => country + ibanCheckDigits(country, bban) + bban)
