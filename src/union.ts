import fc from 'fast-check'
import { type Context, type Schema, optionLabel, UnionOption, warnOnce, ZodzillaError } from './internal.js'

export interface Choice {
  arb: fc.Arbitrary<unknown>
  schema: Schema
  /** Which option this is, for messages, like "union option 2 of 3: string matching /^b:/" */
  label: string
}

// Whether an option can be generated at all is checked once, from this fixed seed, so the answer
// doesn't depend on which run happens to ask first. That keeps a replayed run giving the same value
const PROBE_SEED = 0x20d

/**
 * Builds each option of a union with `build`, leaving out (with a warning, since it goes untested) any
 * option that can't be built at all, like a z.custom() with no override. `build` returns undefined for an
 * option that has nothing to offer, like z.never()
 */
export function buildChoices(
  options: readonly Schema[],
  build: (option: Schema, step: UnionOption) => fc.Arbitrary<unknown> | undefined,
): { choices: Choice[]; labels: string[] } {
  const choices: Choice[] = []
  const labels: string[] = []
  options.forEach((option, i) => {
    const step = new UnionOption(i + 1, options.length, option)
    labels.push(optionLabel(step))
    try {
      const arb = build(option, step)
      if (arb) choices.push({ arb, schema: option, label: optionLabel(step) })
    } catch (error) {
      if (!(error instanceof ZodzillaError)) throw error
      warnUntested(option, error)
    }
  })
  return { choices, labels }
}

export const noOptions = (where: string, labels: string[]) =>
  new ZodzillaError(
    `Couldn't generate a value for ${where}: none of its options could be generated (${labels.join('; ')}). ` +
      'Pass an override for one of them in the options: overrides: [zz.override(thatSchema, arbitrary)]',
  )

const warnUntested = (option: Schema, error: Error) =>
  warnOnce(
    option,
    `${error.message.replace(/\.?$/, '.')} Meanwhile zodzilla generates the union's other options, so this one goes untested.`,
  )

/**
 * A union's options, each standing in for another option when it can't be generated itself, so one
 * option that a strict refinement makes impossible doesn't stop the whole union. It warns once about
 * an option it gives up on, since that option goes untested, and throws only when none can be generated.
 */
export function unionOptions(
  choices: Choice[],
  where: () => string,
  cache: WeakMap<Schema, boolean> | undefined,
): fc.Arbitrary<unknown>[] {
  const union = new Union(choices, where, cache)
  return choices.map((_, index) => new OptionArbitrary(union, index))
}

// Whether each option schema can be generated, kept across contexts, so every pass and every check on the
// same schema doesn't pay up to maxRejections attempts per unusable option to find out again. Keyed by what
// changes the answer
const probed = new Map<string, WeakMap<Schema, boolean>>()

/** The cache of whether options can be generated, for a context. None with overrides, which change the answers */
export function probeCache(side: 'valid' | 'invalid', ctx: Context): WeakMap<Schema, boolean> | undefined {
  if (ctx.overrides.size || ctx.matchers.length) return undefined
  const key = [side, ctx.maxRejections, ctx.maxDepth, ctx.extraKeys, ctx.recursive].join(':')
  let cache = probed.get(key)
  if (!cache) probed.set(key, (cache = new WeakMap()))
  return cache
}

/** The context a generated value carries, so shrinking goes back to the option that made it */
class Picked {
  constructor(
    readonly index: number,
    readonly context: unknown,
  ) {}
}

class Union {
  private readonly usable: (boolean | undefined)[] = []
  private readonly probing = new Set<number>()

  constructor(
    readonly choices: Choice[],
    private readonly where: () => string,
    private readonly cache: WeakMap<Schema, boolean> | undefined,
  ) {}

  /** Whether the option at `index` can be generated at all */
  usableAt(index: number): boolean {
    const known = this.usable[index]
    if (known !== undefined) return known
    const choice = this.choices[index]!
    const cached = this.cache?.get(choice.schema)
    if (cached !== undefined) return (this.usable[index] = cached)
    // Asked again while it's being checked, through a recursive schema: assume it can
    if (this.probing.has(index)) return true
    this.probing.add(index)
    try {
      fc.sample(choice.arb, { seed: PROBE_SEED, numRuns: 1 })
      this.usable[index] = true
    } catch (error) {
      if (!(error instanceof ZodzillaError)) throw error
      this.usable[index] = false
      warnUntested(choice.schema, error)
    } finally {
      this.probing.delete(index)
    }
    if (this.usable[index] !== undefined) this.cache?.set(choice.schema, this.usable[index])
    return this.usable[index] ?? true
  }

  generate(first: number, mrng: fc.Random, biasFactor: number | undefined): fc.Value<unknown> {
    const tried = new Set<number>()
    let index = first
    for (;;) {
      tried.add(index)
      if (this.usableAt(index)) {
        try {
          const value = this.choices[index]!.arb.generate(mrng, biasFactor)
          return new fc.Value(value.value_, new Picked(index, value.context))
        } catch (error) {
          // It can be generated, but gave up this time: another option stands in for this run
          if (!(error instanceof ZodzillaError)) throw error
        }
      }
      const left = this.choices.map((_, i) => i).filter((i) => !tried.has(i) && this.usableAt(i))
      if (!left.length) {
        throw noOptions(
          this.where(),
          this.choices.map((choice) => choice.label),
        )
      }
      index = left[mrng.nextInt(0, left.length - 1)]!
    }
  }
}

class OptionArbitrary extends fc.Arbitrary<unknown> {
  constructor(
    private readonly union: Union,
    private readonly index: number,
  ) {
    super()
  }

  generate(mrng: fc.Random, biasFactor: number | undefined): fc.Value<unknown> {
    return this.union.generate(this.index, mrng, biasFactor)
  }

  canShrinkWithoutContext(value: unknown): value is unknown {
    return this.union.choices.some((choice) => choice.arb.canShrinkWithoutContext(value))
  }

  shrink(value: unknown, context: unknown): fc.Stream<fc.Value<unknown>> {
    // Without a context (a pinned example), shrink with whichever option the value fits
    const index =
      context instanceof Picked
        ? context.index
        : this.union.choices.findIndex((choice) => choice.arb.canShrinkWithoutContext(value))
    if (index === -1) return fc.Stream.nil()
    const inner = context instanceof Picked ? context.context : undefined
    return this.union.choices[index]!.arb.shrink(value, inner).map(
      (shrunk) => new fc.Value(shrunk.value_, new Picked(index, shrunk.context)),
    )
  }
}
