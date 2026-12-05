import fc from 'fast-check'
import { type Schema, warnOnce, ZodzillaError } from './internal.js'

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
 * A union's options, each standing in for another option when it can't be generated itself, so one
 * option that a strict refinement makes impossible doesn't stop the whole union. It warns once about
 * an option it gives up on, since that option goes untested, and throws only when none can be generated.
 */
export function unionOptions(choices: Choice[], where: () => string): fc.Arbitrary<unknown>[] {
  const union = new Union(choices, where)
  return choices.map((_, index) => new UnionOption(union, index))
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
  ) {}

  /** Whether the option at `index` can be generated at all */
  usableAt(index: number): boolean {
    const known = this.usable[index]
    if (known !== undefined) return known
    // Asked again while it's being checked, through a recursive schema: assume it can
    if (this.probing.has(index)) return true
    const choice = this.choices[index]!
    this.probing.add(index)
    try {
      fc.sample(choice.arb, { seed: PROBE_SEED, numRuns: 1 })
      this.usable[index] = true
    } catch (error) {
      if (!(error instanceof ZodzillaError)) throw error
      this.usable[index] = false
      warnOnce(
        choice.schema,
        `${error.message.replace(/\.?$/, '.')} Meanwhile zodzilla generates the union's other options, so this one goes untested.`,
      )
    } finally {
      this.probing.delete(index)
    }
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
        throw new ZodzillaError(
          `Couldn't generate a value for ${this.where()}: none of its options could be generated ` +
            `(${this.choices.map((choice) => choice.label).join('; ')}). Pass an override for one of them in ` +
            'the options: overrides: [zz.override(thatSchema, arbitrary)]',
        )
      }
      index = left[mrng.nextInt(0, left.length - 1)]!
    }
  }
}

class UnionOption extends fc.Arbitrary<unknown> {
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
