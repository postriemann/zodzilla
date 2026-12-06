import { TRPCError } from '@trpc/server'
import { describe, expect, onTestFinished, test, vi } from 'vitest'
import * as z from 'zod'
import { CheckFailure, type Endpoint, zz } from '../src/index.js'

/** The CheckFailure a suite run ends with */
async function failure(run: Promise<unknown>): Promise<CheckFailure> {
  const error = await run.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(CheckFailure)
  return error as CheckFailure
}

const quietly = () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  onTestFinished(() => warn.mockRestore())
}

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`)
  }
}

const Order = z.object({ id: z.uuid(), qty: z.int().min(1).max(100), note: z.string().optional() })

describe('the default classifier', () => {
  const threw = (error: unknown) => zz.classify({ threw: true, error })
  const returned = (value: unknown) => zz.classify({ threw: false, value })

  test('knows ZodErrors, crashes, other errors and returns', () => {
    expect(threw(Order.safeParse({}).error)).toEqual({ kind: 'invalid' })
    expect(threw(new Error('wrapped', { cause: Order.safeParse({}).error }))).toEqual({ kind: 'invalid' })
    expect(threw(new TypeError('x is undefined'))).toEqual({ kind: 'crash' })
    expect(threw(new RangeError('too far'))).toEqual({ kind: 'crash' })
    class Sold extends Error {}
    expect(threw(new Sold('sold out'))).toEqual({ kind: 'refused', code: 'Sold' })
    expect(returned({ ok: true })).toEqual({ kind: 'success' })
  })

  test('knows errors with an HTTP status, and tRPC errors, by their shape', () => {
    expect(threw(new HttpError(403))).toEqual({ kind: 'denied' })
    expect(threw(Object.assign(new Error('gone'), { statusCode: 404 }))).toEqual({ kind: 'not-found' })
    expect(threw(new HttpError(409))).toEqual({ kind: 'refused', code: '409' })
    expect(threw(new HttpError(503))).toEqual({ kind: 'crash' })
    expect(threw(new TRPCError({ code: 'UNAUTHORIZED' }))).toEqual({ kind: 'denied' })
    expect(threw(new TRPCError({ code: 'NOT_FOUND' }))).toEqual({ kind: 'not-found' })
    expect(threw(new TRPCError({ code: 'BAD_REQUEST', cause: Order.safeParse({}).error }))).toEqual({ kind: 'invalid' })
    expect(threw(new TRPCError({ code: 'INTERNAL_SERVER_ERROR' }))).toEqual({ kind: 'crash' })
    expect(threw(new TRPCError({ code: 'CONFLICT' }))).toEqual({ kind: 'refused', code: 'CONFLICT' })
  })

  test('classifies a response by its status', () => {
    expect(returned(new Response('{}', { status: 201 }))).toEqual({ kind: 'success' })
    expect(returned(new Response('', { status: 401 }))).toEqual({ kind: 'denied' })
    expect(returned(new Response('', { status: 422 }))).toEqual({ kind: 'invalid' })
    expect(returned(new Response('', { status: 500 }))).toEqual({ kind: 'crash' })
  })
})

describe('zz.suite', () => {
  const sound: Endpoint = { name: 'orders.create', input: Order, call: (raw) => Order.parse(raw) }
  // Crashes on any note, valid or not
  const crashy: Endpoint = {
    name: 'orders.note',
    input: Order,
    call: (raw) => Order.parse(raw).note!.trim(),
  }
  // Never validates, so takes bad input as readily as good
  const careless: Endpoint = { name: 'orders.echo', input: Order, call: (raw) => raw }

  test('passes endpoints that handle good input and reject bad, with counts for each', async () => {
    const report = await zz.suite([sound], { numRuns: 100 })
    expect(report.passed).toBe(true)
    const [endpoint] = report.endpoints
    expect(endpoint).toMatchObject({ name: 'orders.create', kind: 'write', neverSucceeded: false })
    expect(endpoint!.runs.valid).toEqual({ ran: 100, planned: 100 })
    expect(endpoint!.outcomes.anyone!.success).toBe(100)
    expect(endpoint!.outcomes.anyone!.invalid).toBe(100)
  })

  test("reports each endpoint's failures, and doesn't let one stop the others", async () => {
    const error = await failure(zz.suite([crashy, sound, careless]))
    expect(error.message).toMatch(/^2 of 3 endpoints failed\n/)
    expect(error.message).toMatch(/\norders\.note crashed on valid input\n/)
    expect(error.message).toMatch(/\norders\.echo took invalid input: it classified as success\n/)
    expect(error.message).toMatch(/rerun just this +ZODZILLA_REPLAY='orders\.note=valid:-?\d+:[\d:*]+'/)
  })

  test('accepts invalid input turned away as denied, since permissions may come first', async () => {
    const guarded: Endpoint = {
      name: 'orders.guarded',
      input: Order,
      call: (raw) => {
        if (!Order.safeParse(raw).success) throw new HttpError(403)
        return 'ok'
      },
    }
    await zz.suite([guarded])
  })

  test('keeps going after a failure by default, and collect: false stops each endpoint at its first', async () => {
    const twoBugs: Endpoint = {
      name: 'orders.twoBugs',
      input: Order,
      call: (raw) => {
        const order = Order.parse(raw)
        if (order.qty === 100) throw new RangeError('qty at the limit')
        if (order.note === '') throw new TypeError('empty note')
      },
    }
    const collected = await failure(zz.suite([twoBugs], { seed: 1, numRuns: 300 }))
    expect(collected.failures.map((f) => (f.thrown as Error).name).sort()).toEqual(['RangeError', 'TypeError'])
    const first = await failure(zz.suite([twoBugs], { seed: 1, numRuns: 300, collect: false }))
    expect(first.failures).toHaveLength(1)
  })

  test('budgetMs caps the whole suite, and the report says which endpoints ran short', async () => {
    const slow: Endpoint = {
      name: 'orders.slow',
      input: Order,
      call: async (raw) => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        return Order.parse(raw)
      },
    }
    const started = Date.now()
    const report = await zz.suite([slow, sound], { budgetMs: 300, numRuns: 100 })
    expect(Date.now() - started).toBeLessThan(1500)
    const [short, full] = report.endpoints
    expect(short!.runs.valid.ran).toBeLessThan(100)
    expect(short!.partial).toMatch(/^ran \d+ of 100 good inputs and \d+ of 100 bad ones before running out of time$/)
    // The slow endpoint's leftover time goes to the next
    expect(full!.partial).toBeUndefined()
  })

  test("skips an endpoint zodzilla can't generate input for, and runs the rest", async () => {
    quietly()
    const custom: Endpoint = { name: 'files.upload', input: z.custom<Blob>((v) => v instanceof Blob), call: () => 'ok' }
    const report = await zz.suite([custom, sound], { numRuns: 100 })
    expect(report.endpoints[0]!.skipped).toMatch(/^Can't generate values for \(root\)/)
    expect(report.endpoints[1]!.runs.valid.ran).toBe(100)
  })

  test('ZODZILLA_REPLAY runs only the endpoints it names', async () => {
    const first = await failure(zz.suite([crashy, sound]))
    const token = first.failures[0]!.replay
    vi.stubEnv('ZODZILLA_REPLAY', `orders.note=${token}`)
    onTestFinished(() => void vi.unstubAllEnvs())
    const calls: string[] = []
    const watched = { ...sound, call: (raw: unknown) => (calls.push('create'), Order.parse(raw)) }
    const again = await failure(zz.suite([crashy, watched]))
    expect(again.failures[0]!.input).toEqual(first.failures[0]!.input)
    expect(calls).toEqual([])
  })
})

describe('actors and access', () => {
  type Who = { role: 'admin' | 'viewer' }
  const actors: Record<string, Who> = { admin: { role: 'admin' }, viewer: { role: 'viewer' } }
  const writesNeedAdmin = (endpoint: Endpoint, actor: string) =>
    endpoint.kind === 'read' ? 'allowed' : actor === 'admin' ? 'allowed' : 'denied'
  const removeChecked: Endpoint = {
    name: 'orders.delete',
    input: Order,
    call: (raw, actor) => {
      const order = Order.parse(raw)
      if ((actor.context as Who).role !== 'admin') throw new HttpError(403)
      return order.id
    },
  }

  test('every good input runs as each actor, with its context', async () => {
    const seen: string[] = []
    const endpoint: Endpoint = {
      name: 'orders.get',
      kind: 'read',
      input: Order,
      call: (raw, actor) => {
        seen.push(`${actor.name}:${(actor.context as Who).role}`)
        return Order.parse(raw)
      },
    }
    const report = await zz.suite([endpoint], { actors, numRuns: 20 })
    expect(seen.filter((s) => s === 'admin:admin')).toHaveLength(20 + 20)
    expect(seen.filter((s) => s === 'viewer:viewer')).toHaveLength(20)
    expect(report.endpoints[0]!.outcomes.viewer!.success).toBe(20)
  })

  test('an actor access denies must never get success', async () => {
    await zz.suite([removeChecked], { actors, access: writesNeedAdmin })
    const forgot: Endpoint = { ...removeChecked, call: (raw) => Order.parse(raw).id }
    const error = await failure(zz.suite([forgot], { actors, access: writesNeedAdmin }))
    expect(error.message).toMatch(/\nviewer was let in to orders\.delete\n\n {2}input +\{/)
  })

  test('an actor access allows must never be denied', async () => {
    const wrongWay: Endpoint = {
      ...removeChecked,
      call: (raw, actor) => {
        Order.parse(raw)
        if ((actor.context as Who).role === 'admin') throw new HttpError(403)
        return 'ok'
      },
    }
    const error = await failure(
      zz.suite([wrongWay], { actors, access: (_, actor) => (actor === 'admin' ? 'allowed' : 'any') }),
    )
    expect(error.message).toMatch(/\nadmin was turned away from orders\.delete\n/)
  })

  test('bad input runs once, as the first actor access allows', async () => {
    const seen = new Set<string>()
    const endpoint: Endpoint = {
      name: 'orders.update',
      input: Order,
      call: (raw, actor) => {
        if (!Order.safeParse(raw).success) seen.add(actor.name)
        return Order.parse(raw)
      },
    }
    const report = await zz.suite([endpoint], {
      actors,
      access: (_, actor) => (actor === 'viewer' ? 'allowed' : 'any'),
    })
    expect([...seen]).toEqual(['viewer'])
    expect(report.endpoints[0]!.outcomes.viewer!.invalid).toBe(report.endpoints[0]!.runs.invalid.ran)
  })

  test('crash reports say which actor it was', async () => {
    const adminOnlyBug: Endpoint = {
      name: 'orders.export',
      input: Order,
      call: (raw, actor) => {
        const order = Order.parse(raw)
        return (actor.context as Who).role === 'admin' ? order.note!.trim() : order.id
      },
    }
    const error = await failure(zz.suite([adminOnlyBug], { actors }))
    expect(error.message).toMatch(/\norders\.export crashed on valid input, as admin\n/)
  })
})
