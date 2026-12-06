import fc from 'fast-check'
import type * as core from 'zod/v4/core'
import { safeParse } from 'zod/v4/core'
import type { Matcher, Options } from './options.js'

export type Schema = core.$ZodType

/** One option of a union, as a step in a path, so messages can say which option they mean */
export class UnionOption {
  constructor(
    /** Counting from 1 */
    readonly position: number,
    readonly of: number,
    readonly schema: Schema,
  ) {}
}

/** Where a node sits in the schema: object keys, tuple indexes, '[]' for any array element, and union options */
export type Path = readonly (PropertyKey | UnionOption)[]

export class ZodzillaError extends Error {
  override name = 'ZodzillaError'
}

export const defOf = (schema: Schema) => (schema as core.$ZodTypes)._zod.def

export const checksOf = (schema: Schema) =>
  (schema._zod.def.checks ?? []).map((check) => (check as core.$ZodChecks)._zod.def)

export const accepts = (schema: Schema, value: unknown) => safeParse(schema, value).success

const fitting = new Map<readonly unknown[], WeakMap<Schema, unknown[]>>()

/** Which of `values` a schema accepts, worked out once per schema, since every check builds afresh */
export function acceptedOf<T>(values: readonly T[], schema: Schema): T[] {
  let bySchema = fitting.get(values)
  if (!bySchema) fitting.set(values, (bySchema = new WeakMap()))
  let fit = bySchema.get(schema)
  if (!fit) bySchema.set(schema, (fit = values.filter((value) => accepts(schema, value))))
  return fit as T[]
}

/**
 * A path for messages, like `ids[] (union option 2 of 3: string matching /^b:/)`. `what` goes first in the
 * brackets, for a note on the schema itself, like its type
 */
export function formatPath(path: Path, root = '(root)', what?: string): string {
  let out = ''
  const options: string[] = what ? [what] : []
  path.forEach((key, i) => {
    if (key instanceof UnionOption) options.push(`${i === path.length - 1 ? '' : 'in '}${optionLabel(key)}`)
    else if (key === '[]') out += '[]'
    else if (typeof key === 'number') out += `[${key}]`
    else if (typeof key === 'string' && /^[A-Za-z_$][\w$]*$/.test(key)) out += out ? `.${key}` : key
    else out += `[${JSON.stringify(String(key))}]`
  })
  return options.length ? `${out || root} (${options.join('; ')})` : out || root
}

export const optionLabel = (option: UnionOption) =>
  `union option ${option.position} of ${option.of}: ${describeSchema(option.schema)}`

/** A few words on what a schema is, for messages: its type, a string's format or regex, any .refine() */
export function describeSchema(schema: Schema): string {
  const refined = checksOf(schema).some((check) => (check.check as string) === 'custom')
  return refined ? `${kindOf(schema)} with a .refine()` : kindOf(schema)
}

// Formats that shape a string rather than name what it is
const SHAPING = new Set(['regex', 'starts_with', 'ends_with', 'includes', 'lowercase', 'uppercase'])

const show = (value: unknown) =>
  typeof value === 'string' ? JSON.stringify(value) : typeof value === 'bigint' ? `${value}n` : String(value)

function kindOf(schema: Schema): string {
  const def = defOf(schema)
  switch (def.type) {
    case 'string': {
      const own = def as { check?: string; format?: string; pattern?: RegExp }
      const formats = [...(own.check === 'string_format' ? [own] : []), ...checksOf(schema)] as {
        format?: string
        pattern?: RegExp
      }[]
      const regex = formats.find((f) => f.format === 'regex')?.pattern
      if (regex) return `string matching ${regex}`
      const named = formats.find((f) => f.format && !SHAPING.has(f.format))
      return named ? `${named.format} string` : 'string'
    }
    case 'number': {
      const own = def as { format?: string }
      const formats = [own.format, ...checksOf(schema).map((check) => (check as { format?: string }).format)]
      return formats.some((f) => f && f !== 'float32' && f !== 'float64') ? 'integer' : 'number'
    }
    case 'literal':
    case 'enum': {
      const values = [...(schema._zod.values ?? [])].map(show)
      const listed = values.length > 4 ? `${values.slice(0, 4).join(' | ')} | …` : values.join(' | ')
      return `${def.type} ${listed}`
    }
    case 'object': {
      const keys = Object.keys(def.shape)
      if (!keys.length) return 'object'
      return `object (${keys.length > 4 ? `${keys.slice(0, 4).join(', ')}, …` : keys.join(', ')})`
    }
    case 'array':
      return `array of ${kindOf(def.element)}`
    case 'union':
      return `union of ${def.options.length}`
    case 'optional':
    case 'nullable':
      return `${describeSchema(def.innerType)} (${def.type})`
    case 'default':
    case 'prefault':
      return `${describeSchema(def.innerType)} (with a default)`
    case 'readonly':
      return describeSchema(def.innerType)
    case 'catch':
      return `${describeSchema(def.innerType)} (with a .catch())`
    case 'pipe':
      return defOf(def.out).type === 'transform'
        ? `${describeSchema(def.in)} with a transform`
        : `${describeSchema(def.in)} piped into ${kindOf(def.out)}`
    case 'lazy':
      return 'recursive schema'
    case 'template_literal':
      return `template literal matching ${(schema as core.$ZodTemplateLiteral)._zod.pattern}`
    default:
      return def.type
  }
}

const warned = new WeakSet<object>()

/** Warns once per key (a schema, usually) for the life of the process, about something going untested */
export function warnOnce(key: object, message: string) {
  if (warned.has(key)) return
  warned.add(key)
  console.warn(`zodzilla: ${message}`)
}

export const issueList = (issues: readonly core.$ZodIssue[], root?: string) =>
  issues.map((issue) => `${formatPath(issue.path, root)}: ${issue.message}`).join('; ')

export const unsatisfiable = (path: Path, reason: string) =>
  new ZodzillaError(`No value fits ${formatPath(path)}: ${reason}`)

export const unsupported = (schema: Schema, path: Path) =>
  new ZodzillaError(
    // A union option's place in the path already describes it
    `Can't generate values for ${formatPath(path, undefined, path.at(-1) instanceof UnionOption ? undefined : describeSchema(schema))}. ` +
      'Pass an override for that schema in the options: overrides: [zz.override(thatSchema, arbitrary)]',
  )

/** Length or size bounds from a schema's checks */
export function sizeBounds(schema: Schema) {
  let min = 0
  let max: number | undefined
  let other = false
  for (const check of checksOf(schema)) {
    switch (check.check) {
      case 'min_length':
      case 'min_size':
        min = Math.max(min, check.minimum)
        break
      case 'max_length':
      case 'max_size':
        max = Math.min(max ?? Infinity, check.maximum)
        break
      case 'length_equals':
        min = max = check.length
        break
      case 'size_equals':
        min = max = check.size
        break
      default:
        other = true
    }
  }
  return { min, max, other }
}

/**
 * Like arbitrary.filter(), but gives up with a useful error after `budget` rejections in a row
 * instead of spinning forever. The budget only applies to generation: shrinking a failure can
 * legitimately reject many candidates.
 */
class BudgetedFilter<T> extends fc.Arbitrary<T> {
  constructor(
    private readonly arb: fc.Arbitrary<T>,
    private readonly keep: (value: T) => boolean,
    private readonly budget: number,
    private readonly exhausted: () => Error,
  ) {
    super()
  }

  generate(mrng: fc.Random, biasFactor: number | undefined): fc.Value<T> {
    for (let attempt = 0; attempt < this.budget; attempt++) {
      const candidate = this.arb.generate(mrng, biasFactor)
      if (this.keep(candidate.value)) return candidate
    }
    throw this.exhausted()
  }

  canShrinkWithoutContext(value: unknown): value is T {
    return this.arb.canShrinkWithoutContext(value) && this.keep(value)
  }

  shrink(value: T, context: unknown): fc.Stream<fc.Value<T>> {
    return this.arb.shrink(value, context).filter((candidate) => this.keep(candidate.value))
  }
}

export const budgetedFilter = <T>(
  arb: fc.Arbitrary<T>,
  keep: (value: T) => boolean,
  budget: number,
  describe: () => string,
): fc.Arbitrary<T> => new BudgetedFilter(arb, keep, budget, () => new ZodzillaError(describe()))

/** Keep only the values schema accepts: for refinements, pipes, and anything else not modelled exactly */
export const validated = <T>(arb: fc.Arbitrary<T>, schema: Schema, path: Path, ctx: Context) =>
  budgetedFilter(
    arb,
    (value) => accepts(schema, value),
    ctx.maxRejections,
    () =>
      `Couldn't generate a valid value for ${formatPath(path)}: ${ctx.maxRejections} attempts in a row ` +
      'failed its schema (usually a strict .refine() or a pipe). Pass an override for that schema in the ' +
      'options: overrides: [zz.override(thatSchema, arbitrary)]',
  )

export interface Context {
  overrides: ReadonlyMap<Schema, fc.Arbitrary<unknown>>
  matchers: readonly (readonly [Matcher, fc.Arbitrary<unknown>])[]
  extraKeys: boolean
  maxRejections: number
  maxDepth: number
  /** True while building inside a z.lazy(), where collections and optionals have to thin out with depth */
  recursive: boolean
  depth: fc.DepthIdentifier
  tie: (key: string) => fc.Arbitrary<unknown>
  members: Record<string, fc.Arbitrary<unknown>>
  lazyKeys: { valid: Map<Schema, string>; invalid: Map<Schema, string> }
}

/** Runs a build inside fc.letrec so z.lazy() schemas can refer back to themselves */
export function withContext<T>(options: Options, build: (ctx: Context) => fc.Arbitrary<T>): fc.Arbitrary<T> {
  const members = fc.letrec<Record<string, unknown>>((tie) => {
    const ctx: Context = {
      ...splitOverrides(options),
      extraKeys: options.extraKeys ?? true,
      maxRejections: options.maxRejections ?? 1000,
      maxDepth: options.maxDepth ?? 5,
      recursive: false,
      depth: fc.createDepthIdentifier(),
      tie,
      members: {},
      lazyKeys: { valid: new Map(), invalid: new Map() },
    }
    ctx.members.root = build(ctx)
    return ctx.members
  })
  return members.root as fc.Arbitrary<T>
}

/** Overrides keyed by schema instance go in a map; ones with a predicate are tried in order */
function splitOverrides(options: Options): Pick<Context, 'overrides' | 'matchers'> {
  const overrides = new Map<Schema, fc.Arbitrary<unknown>>()
  const matchers: [Matcher, fc.Arbitrary<unknown>][] = []
  for (const [target, arb] of options.overrides ?? []) {
    if (typeof target === 'function') matchers.push([target, arb])
    else overrides.set(target, arb)
  }
  return { overrides, matchers }
}

/** The override for a schema, if any: by instance first, then the first predicate that matches */
export function overrideFor(schema: Schema, path: Path, ctx: Context): fc.Arbitrary<unknown> | undefined {
  const exact = ctx.overrides.get(schema)
  if (exact || !ctx.matchers.length) return exact
  // Predicates see the path as messages show it, without union options: 'ids[]', 'user.email', '' at the root
  const at = formatPath(
    path.filter((key) => !(key instanceof UnionOption)),
    '',
  )
  const step = path.at(-1)
  const info = {
    description: describeSchema(schema),
    ...(step instanceof UnionOption && step.schema === schema
      ? { option: { position: step.position, of: step.of } }
      : {}),
  }
  return ctx.matchers.find(([match]) => match(schema, at, info))?.[1]
}

/** Builds a z.lazy() schema once per kind, handing out a letrec reference on every later visit */
export function recurse(
  kind: keyof Context['lazyKeys'],
  schema: Schema,
  ctx: Context,
  build: () => fc.Arbitrary<unknown>,
): fc.Arbitrary<unknown> {
  const keys = ctx.lazyKeys[kind]
  let key = keys.get(schema)
  if (key === undefined) {
    key = `${kind}${keys.size}`
    keys.set(schema, key)
    const outer = ctx.recursive
    ctx.recursive = true
    ctx.members[key] = build()
    ctx.recursive = outer
  }
  return ctx.tie(key)
}

/** fast-check depth settings inside recursive schemas: deeper levels favour the first (smallest) choice */
export const depthOptions = (ctx: Context) =>
  ctx.recursive ? { depthIdentifier: ctx.depth, depthSize: 'small' as const, maxDepth: ctx.maxDepth } : {}

// Strings up to this many characters, and arrays and sets up to BOUNDARY_ITEMS items, now and then come
// out at exactly their max length, one under it, or their min. Past that, values so big get slow to build
export const BOUNDARY_CHARS = 1_000
export const BOUNDARY_ITEMS = 100

/**
 * Mixes in, at a low weight, values from `boundary`: ones at or near a length limit. fast-check's default
 * sizes keep lengths to about 10 whatever the max, so a limit like a 70-character name would otherwise
 * never be reached. Cross-shrinking lets a counterexample drop back to a normal length when that isn't
 * what broke the code
 */
export const sometimes = <T>(arb: fc.Arbitrary<T>, boundary: fc.Arbitrary<T>) =>
  fc.oneof({ withCrossShrink: true }, { weight: BOUNDARY_ODDS - 1, arbitrary: arb }, { weight: 1, arbitrary: boundary })

/** One value in this many is at a length limit */
export const BOUNDARY_ODDS = 25

// Each value that's hostile to databases, of those that fit a schema, comes out about one time in this many,
// so on a simple schema each turns up within about that many runs
const HOSTILE_EVERY = 20

/**
 * Mixes in values that pass validation but make databases and other code downstream fall over, each about
 * one time in HOSTILE_EVERY
 */
export const withHostile = <T>(arb: fc.Arbitrary<T>, hostile: fc.Arbitrary<T>[]): fc.Arbitrary<T> =>
  hostile.length ? new Mixed(arb, hostile, hostile.length, HOSTILE_EVERY) : arb

/** Mixes in values from `extra`, about `share` of the time (from 0 to 1) */
export const withShare = <T>(arb: fc.Arbitrary<T>, extra: fc.Arbitrary<T>, share: number): fc.Arbitrary<T> =>
  new Mixed(arb, [extra], Math.round(share * 1000), 1000)

/** The context of a mixed-in value: which one, its own context, and how to make the ordinary value instead */
class Picked {
  constructor(
    readonly index: number,
    readonly context: unknown,
    readonly ordinary: fc.Random,
    readonly biasFactor: number | undefined,
  ) {}
}

/**
 * Like fc.oneof with cross-shrinking: `odds` times in `outOf`, a value from one of `extra` in turn, else one
 * from `arb`. But an ordinary value goes through untouched, which matters when it's as cheap to make as an
 * integer. Shrinking a mixed-in value first tries one from `arb`, so a failure that isn't about it drops back
 * to an ordinary value
 */
class Mixed<T> extends fc.Arbitrary<T> {
  constructor(
    private readonly arb: fc.Arbitrary<T>,
    private readonly extra: fc.Arbitrary<T>[],
    private readonly odds: number,
    private readonly outOf: number,
  ) {
    super()
  }

  generate(mrng: fc.Random, biasFactor: number | undefined): fc.Value<T> {
    const pick = mrng.nextInt(1, this.outOf)
    if (pick > this.odds) return this.arb.generate(mrng, biasFactor)
    const index = (pick - 1) % this.extra.length
    const ordinary = mrng.clone()
    const value = this.extra[index]!.generate(mrng, biasFactor)
    return new fc.Value(value.value_, new Picked(index, value.context, ordinary, biasFactor))
  }

  canShrinkWithoutContext(value: unknown): value is T {
    return this.arb.canShrinkWithoutContext(value)
  }

  shrink(value: T, context: unknown): fc.Stream<fc.Value<T>> {
    if (!(context instanceof Picked)) return this.arb.shrink(value, context)
    const { index, ordinary, biasFactor } = context
    return fc.Stream.of(ordinary)
      .map((mrng) => this.arb.generate(mrng.clone(), biasFactor))
      .join(
        this.extra[index]!.shrink(value, context.context).map(
          (shrunk) => new fc.Value(shrunk.value_, new Picked(index, shrunk.context, ordinary, biasFactor)),
        ),
      )
  }
}

/** `make(min, max)`, plus now and then exactly the max length, one under it, or the min */
export function reachingLimits<T>(
  make: (min: number, max: number | undefined) => fc.Arbitrary<T>,
  min: number,
  max: number | undefined,
  limit: number,
): fc.Arbitrary<T> {
  const arb = make(min, max)
  if (max === undefined || max > limit) return arb
  return sometimes(arb, fc.oneof(...limitLengths(min, max).map((n) => make(n, n))))
}

/** The lengths at a limit: the max, one under it, and the min, if it's more than 0 */
export const limitLengths = (min: number, max: number) =>
  [...new Set([max, max - 1, ...(min > 0 ? [min] : [])])].filter((n) => n >= min)

/** A collection arbitrary that, inside recursive schemas, tends to empty as it nests so trees stay finite */
export function collection<T>(
  ctx: Context,
  minLength: number,
  maxLength: number | undefined,
  make: (minLength: number, maxLength: number | undefined) => fc.Arbitrary<T>,
): fc.Arbitrary<T> {
  const arb = make(minLength, maxLength)
  return ctx.recursive && minLength === 0 ? fc.oneof(depthOptions(ctx), make(0, 0), arb) : arb
}
