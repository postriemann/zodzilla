import fc from 'fast-check'
import { BOUNDARY_ITEMS, BOUNDARY_ODDS, limitLengths } from './internal.js'

/**
 * How far shrinking an array has got: taking items out, then simplifying them all at once, then one at a time.
 * Each stage starts once the one before stops finding simpler arrays that still fail
 */
type Stage = 'remove' | 'together' | 'apart'

/** What a generated array carries for shrinking: each item's own context, and the stage shrinking is at */
class Shrinking<T> {
  constructor(
    readonly items: readonly fc.Value<T>[],
    readonly stage: Stage = 'remove',
    /** One at a time, items before this one have been simplified as far as they go */
    readonly start = 0,
  ) {}
}

/**
 * Arrays of `element` with lengths as fc.array picks them, plus now and then exactly the max length, one under
 * it, or the min. Shrinking takes out halves first, then quarters and so on down to single items, then
 * simplifies every item at once, and only then one at a time. Unlike fc.array of a fixed length, it can take an
 * array at its max length down to the shortest that still fails, and items that don't matter cost a few tries
 * rather than a few each
 */
export class ArrayOf<T> extends fc.Arbitrary<T[]> {
  private readonly lengths: fc.Arbitrary<number>
  private readonly smallLengths: fc.Arbitrary<number>
  private readonly limits: number[]

  constructor(
    private readonly element: fc.Arbitrary<T>,
    private readonly minLength: number,
    private readonly maxLength: number | undefined,
    /**
     * Try taking items out again once items stop simplifying. For runs of calls, where an item can only come out
     * once later ones no longer depend on it, like a call that made an id another call picked
     */
    private readonly revisit = false,
  ) {
    super()
    const generated = maxGeneratedLength(minLength, maxLength)
    this.lengths = fc.integer({ min: minLength, max: generated })
    this.smallLengths = fc.integer({
      min: minLength,
      max: minLength + Math.floor(Math.log2(generated - minLength + 1)),
    })
    this.limits = maxLength === undefined || maxLength > BOUNDARY_ITEMS ? [] : limitLengths(minLength, maxLength)
  }

  // Picks the length and how much to bias the items the way fc.array does, and one time in BOUNDARY_ODDS a
  // length at a limit instead
  generate(mrng: fc.Random, biasFactor: number | undefined): fc.Value<T[]> {
    let length: number
    let itemBias: number | undefined
    if (this.limits.length && mrng.nextInt(1, BOUNDARY_ODDS) === 1) {
      length = this.limits[mrng.nextInt(0, this.limits.length - 1)]!
    } else {
      // Mostly unbiased items. When they are biased, now and then a short array too
      const unbiased = biasFactor === undefined || mrng.nextInt(1, biasFactor) !== 1
      const short = !unbiased && mrng.nextInt(1, biasFactor) === 1
      length = (short ? this.smallLengths : this.lengths).generate(mrng, undefined).value_
      itemBias = unbiased ? undefined : biasFactor
    }
    const items: fc.Value<T>[] = []
    for (let i = 0; i < length; i++) items.push(this.element.generate(mrng, itemBias))
    return made(new Shrinking(items))
  }

  canShrinkWithoutContext(value: unknown): value is T[] {
    return (
      Array.isArray(value) &&
      value.length >= this.minLength &&
      (this.maxLength === undefined || value.length <= this.maxLength) &&
      value.every((item) => this.element.canShrinkWithoutContext(item))
    )
  }

  shrink(value: T[], context: unknown): fc.Stream<fc.Value<T[]>> {
    // Without a context, as for a pinned example, items shrink without theirs
    const at =
      context instanceof Shrinking ? context : new Shrinking(value.map((item) => new fc.Value(item, undefined)))
    const { items, stage, start } = at as Shrinking<T>
    const again = () => (this.revisit ? this.removals(items) : fc.Stream.nil<fc.Value<T[]>>())
    if (stage === 'apart') return this.apart(items, start).join(again())
    const together = this.together(items).join(this.apart(items, 0))
    return stage === 'remove' ? this.removals(items).join(together) : together.join(again())
  }

  /** The array with a half taken out, then each quarter, and so on down to each single item */
  private removals(items: readonly fc.Value<T>[]): fc.Stream<fc.Value<T[]>> {
    const sizes: number[] = []
    for (let size = Math.ceil(items.length / 2); size >= 1; size = size === 1 ? 0 : Math.ceil(size / 2)) {
      if (items.length - size >= this.minLength) sizes.push(size)
    }
    return fc.Stream.of(...sizes).flatMap((size) => {
      const starts: number[] = []
      for (let from = 0; from < items.length; from += size) starts.push(from)
      return fc.Stream.of(...starts)
        .map((from) => [...items.slice(0, from), ...items.slice(from + size)])
        .filter((rest) => rest.length >= this.minLength)
        .map((rest) => made(new Shrinking(rest)))
    })
  }

  /**
   * The array with every item that can be simplified taking its first step at once, then the items in each half
   * doing so, then each quarter and so on, so that one item that has to stay as it is doesn't hold up the rest
   */
  private together(items: readonly fc.Value<T>[]): fc.Stream<fc.Value<T[]>> {
    const chunks: [from: number, to: number][] = []
    for (let size = items.length; size >= 2; size = Math.ceil(size / 2)) {
      for (let from = 0; from < items.length; from += size) chunks.push([from, Math.min(from + size, items.length)])
      if (size === 2) break
    }
    return fc.Stream.of(...chunks).flatMap(([from, to]) => {
      let changed = false
      const next = items.map((item, i) => {
        if (i < from || i >= to) return item
        const [first] = this.element.shrink(item.value_, item.context).take(1)
        changed ||= first !== undefined
        return first ?? item
      })
      return changed ? fc.Stream.of(made(new Shrinking(next, 'together'))) : fc.Stream.nil()
    })
  }

  /** The array with one item simplified, in turn from `start` */
  private apart(items: readonly fc.Value<T>[], start: number): fc.Stream<fc.Value<T[]>> {
    const indexes: number[] = []
    for (let i = start; i < items.length; i++) indexes.push(i)
    return fc.Stream.of(...indexes).flatMap((i) =>
      this.element
        .shrink(items[i]!.value_, items[i]!.context)
        .map((item) => made(new Shrinking([...items.slice(0, i), item, ...items.slice(i + 1)], 'apart', i))),
    )
  }
}

const made = <T>(at: Shrinking<T>) =>
  new fc.Value(
    at.items.map((item) => item.value_),
    at,
  )

/** How long fc.array makes arrays at most, before shrinking, under fast-check's global size settings */
function maxGeneratedLength(minLength: number, maxLength: number | undefined): number {
  const max = maxLength ?? 2 ** 31 - 1
  const { baseSize = 'small', defaultSizeToMaxWhenMaxSpecified } = fc.readConfigureGlobal()
  if (maxLength !== undefined && defaultSizeToMaxWhenMaxSpecified) return max
  const growth = { xsmall: 0, small: 1, medium: 10, large: 100, xlarge: 1000 }[baseSize]
  const fixed = { xsmall: 1, small: 10, medium: 100, large: 1000, xlarge: 10_000 }[baseSize]
  const fromMin = baseSize === 'xsmall' ? Math.floor(1.1 * minLength) + 1 : (growth + 1) * minLength + fixed
  return Math.min(fromMin, max)
}

/**
 * Arrays whose items are made all together by `items`, like a chain of calls where each depends on what came
 * before, and shrink as ArrayOf's do: taking items out, then simplifying them, each with `element`, which must
 * be able to shrink any item `items` makes
 */
export class MadeArray<T> extends ArrayOf<T> {
  constructor(
    element: fc.Arbitrary<T>,
    minLength: number,
    private readonly items: (mrng: fc.Random, biasFactor: number | undefined) => fc.Value<T>[],
  ) {
    super(element, minLength, undefined, true)
  }

  override generate(mrng: fc.Random, biasFactor: number | undefined): fc.Value<T[]> {
    return made(new Shrinking(this.items(mrng, biasFactor)))
  }
}
