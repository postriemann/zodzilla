import fastCheck from 'fast-check'
import { describe, expect, onTestFinished, test, vi } from 'vitest'
import * as z from 'zod'
import { check, CheckFailure, fc, invalid, parsed, valid, zz } from '../src/index.js'

const LineItem = z.object({ price: z.number().nonnegative().max(1e6), qty: z.int().min(1).max(100) })
const Order = z.object({ items: z.array(LineItem).max(20), coupon: z.string().optional() })
const Money = z.number().nonnegative()

const subtotal = (order: z.output<typeof Order>) => order.items.reduce((sum, item) => sum + item.price * item.qty, 0)

// Stands in for code that blows up on bad input, deterministically
const crashesOnInvalid = (raw: unknown) => {
  if (!Order.safeParse(raw).success) throw new TypeError('boom')
  return 'ok'
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    options?: ErrorOptions,
  ) {
    super(`HTTP ${status}`, options)
  }
}

/** The CheckFailure a check() run ends with */
async function failure(run: Promise<unknown>): Promise<CheckFailure> {
  const error = await run.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(CheckFailure)
  return error as CheckFailure
}

describe('check passes', () => {
  test('code that validates and handles every valid input', async () => {
    await check((raw) => subtotal(Order.parse(raw)), { input: Order, output: Money })
  })

  test('async code', async () => {
    await check(async (raw) => subtotal(await Order.parseAsync(raw)), { input: Order, output: Money })
  })

  test('code that wraps the ZodError in its own error', async () => {
    const handler = (raw: unknown) => {
      const parsed = Order.safeParse(raw)
      if (!parsed.success) throw new HttpError(400, { cause: parsed.error })
      return subtotal(parsed.data)
    }
    await check(handler, { input: Order, output: Money })
  })

  test("code that rejects with its own errors, under rejects: 'throws'", async () => {
    const handler = (raw: unknown) => {
      if (!Order.safeParse(raw).success) throw new HttpError(400)
      return 'ok'
    }
    await check(handler, { input: Order, rejects: 'throws' })
  })

  test('code that returns an error result, with a predicate', async () => {
    const handler = (raw: unknown) => {
      const parsed = Order.safeParse(raw)
      return parsed.success ? { ok: true as const, total: subtotal(parsed.data) } : { ok: false as const }
    }
    await check(handler, {
      input: Order,
      rejects: (outcome) => !outcome.threw && (outcome.value as { ok: boolean }).ok === false,
    })
  })

  test('rejects: false skips invalid input', async () => {
    await check((raw) => subtotal(raw as z.output<typeof Order>), { input: Order, rejects: false })
  })
})

describe('check fails, with a report', () => {
  test('when valid input makes the code throw', async () => {
    function applyCoupon(raw: unknown) {
      return Order.parse(raw).coupon!.toUpperCase()
    }
    const error = await failure(check(applyCoupon, { input: Order }))
    expect(error.pass).toBe('valid')
    expect(error.message).toMatch(/^applyCoupon threw on valid input\n\n {2}input +\{/)
    expect(error.message).toMatch(/\n {2}found +on run \d+(, then simplified \d+ times?)?\n/)
    expect(error.message).toMatch(/\n {2}rerun just this +replay: 'valid:-?\d+:[\d:*]+'\n/)
    expect(error.message).toMatch(/\n {2}always test it +examples: \[\{.*\}\]\n/)
    expect(error.message).toMatch(/\n\nThrown by applyCoupon: TypeError: Cannot read properties of undefined/)
    expect(error.thrown).toBeInstanceOf(TypeError)
    // The stack leads to the line in fn that threw, not into zodzilla or fast-check
    const firstFrame = error.stack?.split('\n').find((line) => /^\s+at /.test(line))
    expect(firstFrame).toMatch(/applyCoupon .*check\.test\.ts/)
  })

  test("when the result doesn't match the output schema", async () => {
    const averagePrice = (raw: unknown) => {
      const order = Order.parse(raw)
      return subtotal(order) / order.items.length
    }
    const error = await failure(check(averagePrice, { input: Order, output: Money }))
    expect(error.message).toMatch(/^averagePrice returned a value that doesn't match the output schema\n/)
    expect(error.message).toMatch(
      /\n {2}returned +Number\.NaN\n {2}mismatch +\(root\): Invalid input: expected number, received NaN/,
    )
    // Nothing threw, so the stack leads to the check() call
    expect(error.stack?.split('\n').find((line) => /^\s+at /.test(line))).toMatch(/check\.test\.ts/)
  })

  test("when code doesn't validate its input", async () => {
    // Depending on which invalid input comes first, this crashes or carries on regardless
    const handler = (raw: unknown) => subtotal(raw as z.output<typeof Order>)
    const error = await failure(check(handler, { input: Order }))
    expect(error.pass).toBe('invalid')
    expect(error.message).toMatch(/^handler (crashed on|accepted) invalid input/)
  })

  test('when invalid input crashes the code instead of being rejected', async () => {
    const error = await failure(check(crashesOnInvalid, { input: Order }))
    expect(error.message).toMatch(/^crashesOnInvalid crashed on invalid input instead of rejecting it\n/)
    expect(error.message).toMatch(/\n {2}why bad +\S.*: \S/)
    expect(error.message).toMatch(/Thrown by crashesOnInvalid: TypeError: boom/)
  })

  test('when invalid input is silently accepted', async () => {
    const handler = (raw: unknown) => {
      const parsed = Order.safeParse(raw)
      return parsed.success ? subtotal(parsed.data) : 0
    }
    const error = await failure(check(handler, { input: Order }))
    expect(error.message).toMatch(/^handler accepted invalid input\n/)
    expect(error.message).toMatch(/\n {2}returned +0\n/)
  })

  test('when invalid input is rejected with an error that is not a ZodError', async () => {
    const handler = (raw: unknown) => {
      if (!Order.safeParse(raw).success) throw new HttpError(400)
      return 'ok'
    }
    const error = await failure(check(handler, { input: Order }))
    expect(error.message).toMatch(/^handler threw on invalid input, but not a ZodError\. .*rejects: 'throws'/)
  })

  test("when code crashes on invalid input, even under rejects: 'throws'", async () => {
    const error = await failure(check(crashesOnInvalid, { input: Order, rejects: 'throws' }))
    expect(error.message).toMatch(/^crashesOnInvalid crashed on invalid input/)
  })

  test('when a rejects predicate is not satisfied', async () => {
    const error = await failure(check(crashesOnInvalid, { input: Order, rejects: (outcome) => !outcome.threw }))
    expect(error.message).toMatch(/^crashesOnInvalid's response to invalid input didn't satisfy rejects/)
  })
})

describe('errors with causes', () => {
  const Page = z.object({ cursor: z.string() })
  // Stands in for a database driver, two layers down from the code under test
  function runQuery() {
    throw Object.assign(new Error('date/time field value out of range: "0"'), { code: '22008' })
  }
  function fetchPage(raw: unknown) {
    Page.parse(raw)
    try {
      runQuery()
    } catch (error) {
      throw new Error('Query failed', { cause: error })
    }
  }
  const listOrders = (raw: unknown) => {
    try {
      fetchPage(raw)
    } catch (error) {
      if (error instanceof z.ZodError) throw error
      throw new Error('Something went wrong', { cause: error })
    }
  }

  test('reports show the whole chain, with codes, and the code frame comes from the deepest cause', async () => {
    const error = await failure(check(listOrders, { input: Page }))
    expect(error.message).toMatch(
      /\n\nThrown by listOrders: Error: Something went wrong <- Error: Query failed <- Error \[22008\]: date\/time field value out of range: "0"$/,
    )
    const firstFrame = error.stack?.split('\n').find((line) => /^\s+at /.test(line))
    expect(firstFrame).toMatch(/runQuery .*check\.test\.ts/)
  })

  test('a cause with the same message as its wrapper is named, not repeated', async () => {
    const fn = (raw: unknown) => {
      Page.parse(raw)
      const crash = new TypeError('x is undefined')
      throw Object.assign(new Error(crash.message, { cause: crash }), { name: 'TRPCError', code: 'INTERNAL' })
    }
    const error = await failure(check(fn, { input: Page }))
    expect(error.message).toMatch(/\n\nThrown by fn: TRPCError \[INTERNAL\] <- TypeError: x is undefined$/)
  })

  test('long and circular chains are cut short', async () => {
    const fn = (raw: unknown) => {
      Page.parse(raw)
      let error = new Error('level 0')
      for (let level = 1; level < 10; level++) error = new Error(`level ${level}`, { cause: error })
      throw error
    }
    const long = await failure(check(fn, { input: Page }))
    expect(long.message).toMatch(/Thrown by fn: Error: level 9 <- (Error: level \d <- ){5}…$/)

    const circular = (raw: unknown) => {
      Page.parse(raw)
      const a = new Error('a')
      a.cause = new Error('b', { cause: a })
      throw a
    }
    const looped = await failure(check(circular, { input: Page }))
    expect(looped.message).toMatch(/Thrown by circular: Error: a <- Error: b$/)
  })

  test('causes that are not errors are shown as values', async () => {
    const fn = (raw: unknown) => {
      Page.parse(raw)
      throw new Error('failed', { cause: { status: 503 } })
    }
    const error = await failure(check(fn, { input: Page }))
    expect(error.message).toMatch(/Thrown by fn: Error: failed <- \{"status":503\}$/)
  })
})

describe('allowErrors', () => {
  class NotFound extends Error {}
  const findOrder = (raw: unknown) => {
    const order = Order.parse(raw)
    if (order.items.length === 0) throw new NotFound('no items')
    return subtotal(order)
  }

  test('without it, errors that are part of the contract fail the check', async () => {
    const error = await failure(check(findOrder, { input: Order }))
    expect(error.thrown).toBeInstanceOf(NotFound)
  })

  test('takes error classes', async () => {
    await check(findOrder, { input: Order, allowErrors: [NotFound] })
  })

  test('takes a predicate', async () => {
    await check(findOrder, { input: Order, allowErrors: (e) => e instanceof Error && e.message === 'no items' })
  })

  test("doesn't excuse mishandling invalid input", async () => {
    const lookup = (_raw: unknown) => {
      throw new NotFound('never validates')
    }
    const error = await failure(check(lookup, { input: Order, allowErrors: [NotFound] }))
    expect(error.pass).toBe('invalid')
  })
})

describe('checks where valid inputs are refused', () => {
  // Doesn't set its name, so it's "Error" unless reports use the class name
  class AppError extends Error {}
  const Range = z.object({ from: z.int(), to: z.int() })
  const refuseAll = (raw: unknown) => {
    Range.parse(raw)
    throw new AppError('range not allowed')
  }

  test('pass with a warning that says which allowed error took every valid input', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    onTestFinished(() => warn.mockRestore())
    const stats = await check(refuseAll, { input: Range, allowErrors: [AppError] })
    expect(stats.valid).toEqual({ runs: stats.valid.runs, succeeded: 0, refused: { AppError: stats.valid.runs } })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toMatch(
      /None of the (\d+) valid inputs to refuseAll succeeded: all \1 threw AppError, which allowErrors lets through\./,
    )
  })

  test('fail when fewer than minSuccesses succeed', async () => {
    const error = await failure(check(refuseAll, { input: Range, allowErrors: [AppError], minSuccesses: 1 }))
    expect(error.pass).toBe('valid')
    expect(error.message).toMatch(
      /^None of the \d+ valid inputs to refuseAll succeeded, fewer than minSuccesses \(1\)\n/,
    )
    expect(error.message).toMatch(/\n {2}refused +all \d+ threw AppError, which allowErrors lets through/)
  })

  test('count what happened to every input, in each pass', async () => {
    const span = (raw: unknown) => {
      const range = Range.parse(raw)
      if (range.from > range.to) throw new AppError('backwards')
      return range.to - range.from
    }
    const stats = await check(span, { input: Range, allowErrors: [AppError] })
    expect(stats.valid.succeeded).toBeGreaterThan(0)
    expect(stats.valid.succeeded + stats.valid.refused.AppError!).toBe(stats.valid.runs)
    expect(stats.invalid).toEqual({ runs: stats.invalid.runs, rejected: { ZodError: stats.invalid.runs } })
  })

  test('reports name an error by its class when it has no name of its own', async () => {
    const error = await failure(check(refuseAll, { input: Range }))
    expect(error.message).toMatch(/Thrown by refuseAll: AppError: range not allowed$/)
  })
})

describe("given: 'parsed'", () => {
  const Settings = z.object({ currency: z.enum(['usd', 'eur']).default('usd'), limit: z.int().min(1).default(10) })
  const label = (settings: z.output<typeof Settings>) => `${settings.currency.toUpperCase()} x${settings.limit}`

  test('passes parsed values, with defaults applied', async () => {
    await check(label, { input: Settings, given: 'parsed' })
  })

  test('where raw input would crash the same code', async () => {
    const error = await failure(check(label as (raw: unknown) => string, { input: Settings, rejects: false }))
    expect(error.message).toMatch(/^label threw on valid input/)
  })

  test('has no rejects option, since nothing invalid is passed', () => {
    // Never called: this only checks the types
    const typesOnly = () =>
      // @ts-expect-error rejects doesn't apply when fn only gets parsed values
      check(label, { input: Settings, given: 'parsed', rejects: 'throws' })
    expect(typesOnly).toBeTypeOf('function')
  })
})

describe('examples', () => {
  const SECRET = 'LAUNCH-2026'
  const launch = (raw: unknown) => {
    const order = Order.parse(raw)
    if (order.coupon === SECRET) throw new TypeError('coupon table missing')
    return subtotal(order)
  }

  test('random runs miss a rare input', async () => {
    await check(launch, { input: Order })
  })

  test('a pinned example always runs', async () => {
    const error = await failure(check(launch, { input: Order, examples: [{ items: [], coupon: SECRET }] }))
    expect(error.input).toEqual({ items: [], coupon: SECRET })
  })

  test('invalid examples go to the invalid pass', async () => {
    const handler = (raw: unknown) => {
      if ((raw as { items?: unknown })?.items === 'all') return 0
      return subtotal(Order.parse(raw))
    }
    await check(handler, { input: Order })
    const error = await failure(check(handler, { input: Order, examples: [{ items: 'all' }] }))
    expect(error.pass).toBe('invalid')
    expect(error.input).toEqual({ items: 'all' })
  })
})

describe('replay', () => {
  const buggy = (raw: unknown) => Order.parse(raw).coupon!.length

  test('re-runs exactly the reported case', async () => {
    const first = await failure(check(buggy, { input: Order }))
    const again = await failure(check(buggy, { input: Order, replay: first.replay }))
    expect(again.input).toEqual(first.input)
    expect(again.message).toMatch(/found +on run 1\n/)
  })

  test('passes once the bug is fixed', async () => {
    const first = await failure(check(buggy, { input: Order }))
    await check((raw) => Order.parse(raw).coupon?.length ?? 0, { input: Order, replay: first.replay })
  })

  test('rejects a malformed replay', async () => {
    await expect(check(buggy, { input: Order, replay: 'nope' })).rejects.toThrow(
      /replay should be copied from a failure report/,
    )
  })

  test('a seed reproduces the same failure', async () => {
    const first = await failure(check(buggy, { input: Order, seed: 42 }))
    const second = await failure(check(buggy, { input: Order, seed: 42 }))
    expect(second.input).toEqual(first.input)
    expect(second.replay).toBe(first.replay)
  })
})

describe('exports', () => {
  test('zz carries the whole API under one name', () => {
    expect(zz.check).toBe(check)
    expect(zz.valid).toBe(valid)
    expect(zz.parsed).toBe(parsed)
    expect(zz.invalid).toBe(invalid)
    expect(zz.CheckFailure).toBe(CheckFailure)
  })

  test('fc is fast-check, so overrides need no extra import', () => {
    expect(fc).toBe(fastCheck)
    expect(zz.fc).toBe(fastCheck)
  })
})

test('reports call an anonymous function "fn"', async () => {
  const error = await failure(check((raw) => Order.parse(raw).coupon!.length, { input: Order }))
  expect(error.message).toMatch(/^fn threw on valid input/)
  expect(error.message).toMatch(/Thrown by fn: TypeError/)
})

test('a name option names the code in reports, for a wrapper around it', async () => {
  const convert = (raw: unknown, names: string[]) => `${names[0]}: ${Order.parse(raw).coupon!.length}`
  const error = await failure(check((raw) => convert(raw, ['a']), { input: Order, name: 'convert' }))
  expect(error.message).toMatch(/^convert threw on valid input/)
  expect(error.message).toMatch(/Thrown by convert: TypeError/)
})

describe('around', () => {
  test('wraps every call, sees its input, and hands back its result', async () => {
    const seen: unknown[] = []
    let active = 0
    const stats = await check((raw) => subtotal(Order.parse(raw)), {
      input: Order,
      output: Money,
      around: async (call, input) => {
        seen.push(input)
        active++
        try {
          return await call()
        } finally {
          active--
        }
      },
    })
    expect(seen).toHaveLength(stats.valid.runs + stats.invalid.runs)
    expect(active).toBe(0)
  })

  test('an error from the call reaches the report as if fn threw it', async () => {
    function applyCoupon(raw: unknown) {
      return Order.parse(raw).coupon!.toUpperCase()
    }
    const error = await failure(check(applyCoupon, { input: Order, around: (call) => call() }))
    expect(error.message).toMatch(/^applyCoupon threw on valid input\n/)
    expect(error.thrown).toBeInstanceOf(TypeError)
  })
})

test('a name that is not a string gets a clear error', async () => {
  const notAName = Promise.reject(new Error('procedure not found'))
  await expect(check(crashesOnInvalid, { input: Order, name: notAName as unknown as string })).rejects.toThrow(
    /^name should be a string, like 'orders\.create', not a Promise\./,
  )
})

describe('an input schema that accepts any value', () => {
  // .catch() turns every failure into a value, so nothing is invalid and every input is "valid"
  const Loose = z
    .array(z.unknown())
    .catch([])
    .transform((items) => items.length)

  test('gets a warning, and the invalid pass is skipped', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    onTestFinished(() => warn.mockRestore())
    await check((raw) => Loose.parse(raw), { input: Loose, name: 'countItems' })
    await check((raw) => Loose.parse(raw), { input: Loose, name: 'countItems' })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/countItems accepts any value.*point zodzilla at/s)
  })
})

describe('simplifying large arrays', () => {
  const Item = z.object({ sku: z.string(), qty: z.int().min(1).max(100), note: z.string().optional() })
  const Basket = z.object({ items: z.array(Item).max(100) })

  test('halves come off first, and a body made at its max length can still get shorter', async () => {
    let calls = 0
    const tooMany = (raw: unknown) => {
      calls++
      if (Basket.parse(raw).items.length > 50) throw new Error('too many items for one query')
    }
    for (const seed of [1, 2, 3]) {
      calls = 0
      const error = await failure(check(tooMany, { input: Basket, seed, rejects: false, numRuns: 1000 }))
      expect((error.input as z.infer<typeof Basket>).items).toHaveLength(51)
      expect(calls).toBeLessThan(250)
    }
  })

  test('stops after maxShrinks tries, and says so', async () => {
    const Full = z.object({ items: z.array(Item).length(100) })
    let calls = 0
    const anyBig = (raw: unknown) => {
      calls++
      if (Full.parse(raw).items.some((item) => item.qty > 50)) throw new Error('qty over 50')
    }
    const error = await failure(check(anyBig, { input: Full, seed: 1, rejects: false, maxShrinks: 40 }))
    const found = Number(/on run (\d+)/.exec(error.message)?.[1])
    expect(calls - found).toBeLessThanOrEqual(40)
    expect(error.message).toMatch(
      /\n {2}found +on run \d+, then simplified \d+ times?, stopping at maxShrinks \(40 tries\)\n/,
    )
    // The replay still gives what was reported
    const again = await failure(check(anyBig, { input: Full, rejects: false, replay: error.replay }))
    expect(again.input).toEqual(error.input)
  })
})

describe('maxFailures', () => {
  const Page = z.object({ cursor: z.string() })
  // Two bugs: the first hides the second unless the check keeps going
  const listOrders = (raw: unknown) => {
    const { cursor } = Page.parse(raw)
    if (cursor === '') throw new TypeError('bug 1')
    if (cursor.includes('\0')) throw new RangeError('bug 2')
  }

  test('by default, a check reports only its first failure', async () => {
    const error = await failure(check(listOrders, { input: Page, numRuns: 300, seed: 1 }))
    expect(error.message).toMatch(/^listOrders threw on valid input\n/)
    expect(error.failures).toEqual([error])
  })

  test('keeps a check going, and reports each kind of failure with its own replay', async () => {
    const error = await failure(check(listOrders, { input: Page, numRuns: 300, seed: 1, maxFailures: 5 }))
    expect(error.message).toMatch(
      /^listOrders failed in 2 different ways\n\n1 of 2, on \d+ runs?: listOrders threw on valid input\n/,
    )
    expect(error.message).toMatch(/\n\n2 of 2, on \d+ runs?: listOrders threw on valid input\n/)
    expect(error.failures.map((f) => (f.thrown as Error).message).sort()).toEqual(['bug 1', 'bug 2'])
    // Simplifying one kind of failure doesn't slide into the other: bug 2's input still has its NUL
    const second = error.failures.find((f) => (f.thrown as Error).message === 'bug 2')!
    expect((second.input as { cursor: string }).cursor).toContain('\0')
    const again = await failure(check(listOrders, { input: Page, replay: second.replay }))
    expect((again.thrown as Error).message).toBe('bug 2')
    // The top-level fields are the first failure's
    expect(error.replay).toBe(error.failures[0]!.replay)
  })

  test('stops at maxFailures', async () => {
    const threeBugs = (raw: unknown) => {
      const { cursor } = Page.parse(raw)
      if (cursor === '') throw new TypeError('bug 1')
      if (cursor.includes('\0')) throw new RangeError('bug 2')
      if (cursor.length > 3) throw new SyntaxError('bug 3')
    }
    const error = await failure(check(threeBugs, { input: Page, numRuns: 300, seed: 1, maxFailures: 2 }))
    expect(error.failures).toHaveLength(2)
  })

  test('collects across passes', async () => {
    const careless = (raw: unknown) => (raw as { cursor: string }).cursor.trim() || undefined
    const error = await failure(check(careless, { input: Page, numRuns: 200, seed: 1, maxFailures: 5 }))
    expect(new Set(error.failures.map((f) => f.pass))).toEqual(new Set(['invalid']))
    const both = (raw: unknown) => {
      if ((raw as { cursor?: unknown })?.cursor === '') throw new TypeError('bug 1')
      return 'ok'
    }
    const twoPasses = await failure(check(both, { input: Page, numRuns: 200, seed: 1, maxFailures: 5 }))
    expect(twoPasses.failures.map((f) => f.pass)).toEqual(['valid', 'invalid'])
  })

  test('must be a whole number of at least 1', async () => {
    await expect(check(listOrders, { input: Page, maxFailures: 0 })).rejects.toThrow(
      /maxFailures should be a whole number of at least 1/,
    )
  })
})

describe('the environment', () => {
  const buggy = (raw: unknown) => Order.parse(raw).coupon!.length
  const counted = () => {
    let calls = 0
    return { fn: (raw: unknown) => void (calls++, Order.parse(raw)), calls: () => calls }
  }

  test('ZODZILLA_NUM_RUNS and ZODZILLA_SEED apply where the options say nothing', async () => {
    vi.stubEnv('ZODZILLA_NUM_RUNS', '7')
    onTestFinished(() => void vi.unstubAllEnvs())
    expect((await check(counted().fn, { input: Order })).valid.runs).toBe(7)
    expect((await check(counted().fn, { input: Order, numRuns: 3 })).valid.runs).toBe(3)
    vi.stubEnv('ZODZILLA_SEED', '42')
    const fromEnv = await failure(check(buggy, { input: Order }))
    vi.stubEnv('ZODZILLA_SEED', '')
    const fromOption = await failure(check(buggy, { input: Order, seed: 42 }))
    expect(fromEnv.replay).toBe(fromOption.replay)
  })

  test('ZODZILLA_REPLAY reruns the checks it names, over their replay option', async () => {
    const first = await failure(check(buggy, { input: Order, seed: 1 }))
    vi.stubEnv('ZODZILLA_REPLAY', `other=valid:5:0;buggy=${first.replay}`)
    onTestFinished(() => void vi.unstubAllEnvs())
    const again = await failure(check(buggy, { input: Order, replay: 'valid:999:0' }))
    expect(again.input).toEqual(first.input)
    expect(again.message).toMatch(/found +on run 1\n/)
    // Checks it doesn't name run as usual
    const { fn, calls } = counted()
    await check(fn, { input: Order, numRuns: 10 })
    expect(calls()).toBe(20)
  })

  test('malformed values get a clear error', async () => {
    onTestFinished(() => void vi.unstubAllEnvs())
    vi.stubEnv('ZODZILLA_NUM_RUNS', 'lots')
    await expect(check(buggy, { input: Order })).rejects.toThrow(
      /ZODZILLA_NUM_RUNS should be a whole number, not 'lots'/,
    )
    vi.unstubAllEnvs()
    vi.stubEnv('ZODZILLA_REPLAY', 'buggy')
    await expect(check(buggy, { input: Order })).rejects.toThrow(
      /ZODZILLA_REPLAY should look like 'name=token;name=token'/,
    )
  })
})

describe('replay tokens', () => {
  // Shrinking 100 numbers down takes many steps, which makes a long path
  const Numbers = z.array(z.int().min(0).max(1000)).length(100)
  const noBigOnes = (raw: unknown) => {
    if (Numbers.parse(raw).some((n) => n > 10)) throw new Error('too big')
  }
  const expand = (token: string) =>
    token.replace(/(\d+)\*(\d+)/g, (_, value: string, times: string) => Array(Number(times)).fill(value).join(':'))

  test('are compact, with repeated steps run-length encoded', async () => {
    const first = await failure(check(noBigOnes, { input: Numbers, seed: 1, rejects: false }))
    expect(first.replay).toMatch(/\d+\*\d+/)
    expect(first.replay.length).toBeLessThan(expand(first.replay).length)
  })

  test('still accept the long form from v0.1.0', async () => {
    const first = await failure(check(noBigOnes, { input: Numbers, seed: 1, rejects: false }))
    const again = await failure(check(noBigOnes, { input: Numbers, rejects: false, replay: expand(first.replay) }))
    expect(again.input).toEqual(first.input)
  })
})
