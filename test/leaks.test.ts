import { zValidator } from '@hono/zod-validator'
import { initTRPC, TRPCError } from '@trpc/server'
import { Hono } from 'hono'
import { describe, expect, onTestFinished, test, vi } from 'vitest'
import * as z from 'zod'
import { CheckFailure, fc, zz } from '../src/index.js'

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
}

// Two tenants' orders in one table
const ORDERS = new Map([
  ['8c1f6a5e-4b0d-4c2e-9d3a-1f2e3d4c5b6a', { tenant: 'acme', customer: 'Wile E. Coyote', total: 12 }],
  ['3f9d2c1b-7a6e-4d5c-8b4a-9e8f7d6c5b4a', { tenant: 'globex', customer: 'Hank Scorpio', total: 900 }],
])
const theirs = [...ORDERS].filter(([, order]) => order.tenant === 'globex')
const theirIds = theirs.map(([id]) => id)
const GetOrder = z.object({ id: z.uuid() })

/** A caller for tenant acme, to a router that checks the tenant of an order, or forgets to */
function callerFor(checksTenant: boolean) {
  const t = initTRPC.context<{ tenant: string }>().create()
  const router = t.router({
    get: t.procedure.input(GetOrder).query(({ input, ctx }) => {
      const order = ORDERS.get(input.id)
      if (!order || (checksTenant && order.tenant !== ctx.tenant)) {
        throw new TRPCError({ code: 'NOT_FOUND', message: `No order ${input.id}` })
      }
      return order
    }),
  })
  return t.createCallerFactory(router)({ tenant: 'acme' })
}

describe('mustNotContain', () => {
  const recipe = {
    input: GetOrder,
    // Their ids, half the time, where an id goes
    overrides: [zz.mixIn((_, path) => path === 'id', theirIds)],
    minSuccesses: 0,
    mustNotContain: ['Hank Scorpio', ...theirIds],
  }

  test("catches another tenant's data coming back", async () => {
    const caller = callerFor(false)
    const error = await failure(zz.trpc(caller.get, recipe))
    expect(error.message).toMatch(/^get returned text from mustNotContain: "Hank Scorpio"\n/)
    expect(error.message).toMatch(/\n {2}returned +\{.*"customer":"Hank Scorpio".*\}\n/)
  })

  test('passes code that checks the tenant, though its error echoes the id it was given', async () => {
    quietly()
    const caller = callerFor(true)
    await zz.trpc(caller.get, recipe)
  })

  test('looks in error messages, and takes regexes', async () => {
    const lookup = (raw: unknown) => {
      const { id } = GetOrder.parse(raw)
      const order = ORDERS.get(id)
      if (order?.tenant === 'globex')
        throw new Error(`Forbidden: that order belongs to ${order.customer.toUpperCase()}`)
      return 'ok'
    }
    const error = await failure(
      zz.check(lookup, { ...recipe, allowErrors: [Error], mustNotContain: [/hank scorpio/i] }),
    )
    expect(error.message).toMatch(
      /^lookup threw an error whose message has text from mustNotContain: \/hank scorpio\/i\n/,
    )
  })

  test('looks at response bodies and headers', async () => {
    const app = new Hono().get('/orders/:id', zValidator('param', GetOrder), (c) => {
      const order = ORDERS.get(c.req.valid('param').id)
      if (!order) return c.json({ error: 'not found' }, 404)
      c.header('x-customer', order.customer)
      return c.json({ total: order.total })
    })
    const error = await failure(
      zz.checkRoute(app.fetch, {
        method: 'GET',
        path: '/orders/:id',
        params: GetOrder,
        allowStatus: [404],
        overrides: [zz.mixIn((_, path) => path === 'id', theirIds)],
        mustNotContain: ['Hank Scorpio'],
      }),
    )
    expect(error.message).toMatch(/^GET \/orders\/:id sent back text from mustNotContain: "Hank Scorpio"\n/)
    expect(error.message).toMatch(/\n {2}found in +its x-customer header\n/)
  })
})

test('mustNotContain works in sequences too', async () => {
  const caller = callerFor(false)
  const error = await failure(
    zz.sequence({
      steps: [zz.step(caller.get, { input: GetOrder })],
      overrides: [zz.mixIn((_, path) => path === 'id', theirIds)],
      mustNotContain: ['Hank Scorpio'],
    }),
  )
  expect(error.message).toMatch(/^get handed back text from mustNotContain: "Hank Scorpio", at step 1 of 1\n/)
})

describe('mixIn', () => {
  test('mixes values into what zodzilla makes, only where the schema accepts them', () => {
    const Ref = z.object({ id: z.uuid(), code: z.string().max(3) })
    const ids = ['8c1f6a5e-4b0d-4c2e-9d3a-1f2e3d4c5b6a', 'not-a-uuid']
    const values = fc.sample(zz.valid(Ref, { overrides: [zz.mixIn(() => true, [...ids, 'abcd', 'ab'])] }), {
      numRuns: 2000,
      seed: 1,
    })
    const share = (match: (v: z.infer<typeof Ref>) => boolean) => values.filter(match).length / values.length
    expect(share((v) => v.id === ids[0])).toBeGreaterThan(0.4)
    expect(share((v) => v.id !== ids[0])).toBeGreaterThan(0.4)
    expect(share((v) => v.code === 'ab')).toBeGreaterThan(0.4)
    expect(values.every((v) => Ref.safeParse(v).success)).toBe(true)
  })

  test('takes a share, and a schema instance', () => {
    const Id = z.uuid()
    const values = fc.sample(
      zz.valid(z.array(Id), { overrides: [zz.mixIn(Id, ['8c1f6a5e-4b0d-4c2e-9d3a-1f2e3d4c5b6a'], { share: 0.1 })] }),
      {
        numRuns: 2000,
        seed: 1,
      },
    )
    const items = values.flat()
    const known = items.filter((id) => id === '8c1f6a5e-4b0d-4c2e-9d3a-1f2e3d4c5b6a').length / items.length
    expect(known).toBeGreaterThan(0.05)
    expect(known).toBeLessThan(0.15)
  })
})
