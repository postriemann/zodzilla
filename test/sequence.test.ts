import { zValidator } from '@hono/zod-validator'
import { initTRPC, TRPCError } from '@trpc/server'
import { Hono } from 'hono'
import { describe, expect, onTestFinished, test, vi } from 'vitest'
import * as z from 'zod'
import { CheckFailure, zz } from '../src/index.js'

/** The CheckFailure a check run ends with */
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
  return warn
}

const CreateOrder = z.object({ items: z.array(z.object({ sku: z.string(), qty: z.int().min(1) })).min(1) })
const GetOrder = z.object({ id: z.string() })
const UpdateOrder = z.object({ id: z.string(), coupon: z.string().max(10).optional() })

function shop() {
  const orders = new Map<string, { id: string; units: number; coupon?: string }>()
  let next = 0
  const t = initTRPC.create()
  const found = (id: string) => {
    const order = orders.get(id)
    if (!order) throw new TRPCError({ code: 'NOT_FOUND' })
    return order
  }
  const router = t.router({
    orders: t.router({
      create: t.procedure.input(CreateOrder).mutation(({ input }) => {
        const order = { id: `ord_${++next}`, units: input.items.reduce((sum, item) => sum + item.qty, 0) }
        orders.set(order.id, order)
        return order
      }),
      get: t.procedure.input(GetOrder).query(({ input }) => found(input.id)),
      // A bug only an order that exists reaches: a blank coupon
      update: t.procedure.input(UpdateOrder).mutation(({ input }) => {
        const order = found(input.id)
        if (input.coupon !== undefined) order.coupon = input.coupon.trim()[0]!.toUpperCase()
        return order
      }),
    }),
  })
  return { orders, caller: t.createCallerFactory(router)({}) }
}

describe('zz.sequence', () => {
  test('gets past NOT_FOUND, where checking one procedure alone never does', async () => {
    quietly()
    const { caller } = shop()
    // Made-up ids never find an order, so the bug stays out of reach
    await zz.trpc(caller.orders.update, { input: UpdateOrder })

    const { caller: fresh, orders } = shop()
    const error = await failure(
      zz.sequence({
        steps: [
          zz.step(fresh.orders.create, { input: CreateOrder }),
          zz.step(fresh.orders.get, { input: GetOrder }),
          zz.step(fresh.orders.update, { input: UpdateOrder }),
        ],
        beforeEach: () => orders.clear(),
        seed: 1,
      }),
    )
    expect(error.pass).toBe('sequence')
    expect(error.message).toMatch(/^orders\.update threw on valid input, at step 2 of 2\n/)
    // Simplified down to the two steps the bug needs, the second using the id the first gave
    expect(error.message).toMatch(/\n {2}1\. orders\.create +\{"items":\[\{"sku":"","qty":1\}\]\} +gave "ord_\d+"\n/)
    expect(error.message).toMatch(/\n {2}2\. orders\.update +\{"id":"ord_\d+","coupon":"[^"]*"\}\n/)
    expect(error.message).toMatch(/\n\nThrown by orders\.update: TRPCError \[INTERNAL_SERVER_ERROR\] <- TypeError/)

    const again = await failure(
      zz.sequence({
        steps: [
          zz.step(fresh.orders.create, { input: CreateOrder }),
          zz.step(fresh.orders.get, { input: GetOrder }),
          zz.step(fresh.orders.update, { input: UpdateOrder }),
        ],
        beforeEach: () => orders.clear(),
        replay: error.replay,
      }),
    )
    expect(again.message.split('\n')[0]).toBe(error.message.split('\n')[0])
  })

  test('passes, with counts for each step, when nothing breaks', async () => {
    const { caller, orders } = shop()
    let runs = 0
    const stats = await zz.sequence({
      steps: [zz.step(caller.orders.create, { input: CreateOrder }), zz.step(caller.orders.get, { input: GetOrder })],
      beforeEach: () => {
        runs++
        orders.clear()
      },
      numRuns: 50,
    })
    expect(stats.runs).toBe(50)
    expect(runs).toBe(50)
    expect(stats.steps['orders.get']!.succeeded).toBeGreaterThan(0)
    expect(stats.steps['orders.get']!.refused['TRPCError [NOT_FOUND]']).toBeGreaterThan(0)
  })

  test('takes and gives say where ids come from and go', async () => {
    const people = new Map<number, string>()
    const add = (input: { name: string }) => {
      const handle = people.size + 1
      people.set(handle, input.name)
      return { handle }
    }
    const rename = (input: { who: number; name: string }) => {
      if (!people.has(input.who)) return 'nobody'
      if (input.name === '') throw new RangeError('blank name')
      people.set(input.who, input.name)
      return 'renamed'
    }
    const error = await failure(
      zz.sequence({
        steps: [
          zz.step(add, {
            input: z.object({ name: z.string().min(1) }),
            gives: (out) => (out as { handle: number }).handle,
          }),
          zz.step(rename, { input: z.object({ who: z.int().min(1), name: z.string() }) }),
        ],
        takes: (_, path) => path === 'who',
        beforeEach: () => people.clear(),
        seed: 1,
      }),
    )
    expect(error.message).toMatch(/^rename threw on valid input, at step 2 of 2\n/)
    expect(error.message).toMatch(/gave 1\n {2}2\. rename +\{"who":1,"name":""\}/)
  })

  test('steps can be requests to an endpoint', async () => {
    const orders = new Map<string, { units: number }>()
    const app = new Hono()
      .post('/orders', zValidator('json', CreateOrder), (c) => {
        const id = `ord_${orders.size + 1}`
        orders.set(id, { units: c.req.valid('json').items.length })
        return c.json({ id }, 201)
      })
      .get('/orders/:id', zValidator('param', GetOrder), (c) => {
        const order = orders.get(c.req.valid('param').id)
        if (!order) return c.json({ error: 'not found' }, 404)
        // A bug only an order that exists reaches
        if (order.units === 1) throw new RangeError('one-item orders have no bulk price')
        return c.json({ units: order.units })
      })
    const error = await failure(
      zz.sequence({
        steps: [
          zz.request(app.fetch, { method: 'POST', path: '/orders', body: CreateOrder }),
          zz.request(app.fetch, { method: 'GET', path: '/orders/:id', params: GetOrder, allowStatus: [404] }),
        ],
        beforeEach: () => orders.clear(),
        seed: 1,
      }),
    )
    expect(error.message).toMatch(/^GET \/orders\/:id returned 500 for a valid request, at step 2 of 2\n/)
    expect(error.message).toMatch(/\n {2}2\. GET \/orders\/:id +GET \/orders\/ord_1\n/)
  })
})
