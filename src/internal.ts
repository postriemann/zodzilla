import fc from 'fast-check'
import type * as core from 'zod/v4/core'
import { safeParse } from 'zod/v4/core'
import type { Options } from './options.js'

export type Schema = core.$ZodType

/** Where a node sits in the schema: object keys, tuple indexes, and '[]' for any array element */
export type Path = readonly PropertyKey[]

export class ZodzillaError extends Error {
  override name = 'ZodzillaError'
}

export const defOf = (schema: Schema) => (schema as core.$ZodTypes)._zod.def

export const checksOf = (schema: Schema) =>
  (schema._zod.def.checks ?? []).map((check) => (check as core.$ZodChecks)._zod.def)

export const accepts = (schema: Schema, value: unknown) => safeParse(schema, value).success

export function formatPath(path: Path, root = '(root)'): string {
  let out = ''
  for (const key of path) {
    if (key === '[]') out += '[]'
    else if (typeof key === 'number') out += `[${key}]`
    else if (typeof key === 'string' && /^[A-Za-z_$][\w$]*$/.test(key)) out += out ? `.${key}` : key
    else out += `[${JSON.stringify(String(key))}]`
  }
  return out || root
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
    `Can't generate values for ${formatPath(path)} (${defOf(schema).type}). ` +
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
      overrides: new Map(options.overrides),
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
