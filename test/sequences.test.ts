import { describe, expect, test } from 'vitest'
import * as z from 'zod'
import { createApp, CreateOrder, GetOrder, UpdateOrder, type User } from '../examples/tenants/src/app.js'
import { CheckFailure, type Endpoint, type SuiteOptions, zz } from '../src/index.js'
import { idsOf } from '../src/links.js'

/** The CheckFailure a suite run ends with */
async function failure(run: Promise<unknown>): Promise<CheckFailure> {
  const error = await run.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(CheckFailure)
  return error as CheckFailure
}

/** The tenants app's order endpoints, as a user would write them, with no word on ids */
function orders(planted: boolean) {
  const app = createApp({ planted })
  app.seed()
  const as = (fn: (input: unknown, user: User) => unknown) => (input: unknown, actor: { context: unknown }) =>
    fn(input, actor.context as User)
  const endpoints: Endpoint[] = [
    { name: 'orders.create', input: CreateOrder, call: as(app.api.createOrder) },
    { name: 'orders.get', input: GetOrder, call: as(app.api.getOrder), kind: 'read' },
    { name: 'orders.update', input: UpdateOrder, call: as(app.api.updateOrder) },
  ]
  const options: SuiteOptions = { actors: { admin: { tenant: 'acme', role: 'admin' } } }
  return { app, endpoints, options }
}

describe('sequences in a suite', () => {
  test('find a crash only an order that exists reaches, which single calls miss', async () => {
    const single = orders(true)
    const report = await zz.suite(single.endpoints, { ...single.options, sequences: false })
    const update = report.endpoints.find((e) => e.name === 'orders.update')!
    expect(update.neverSucceeded).toBe(true)

    const { endpoints, options } = orders(true)
    const error = await failure(zz.suite(endpoints, options))
    expect(error.message).toMatch(/\norders\.update crashed on valid input, at step 2\n/)
    expect(error.message).toMatch(
      /\n {2}1\. orders\.create +\{"customer":".*","total":\d+\} +gave "[0-9a-f-]{36}"\n {2}2\. orders\.update +\{"id":"[0-9a-f-]{36}","customer":"[^"]*"\}\n/,
    )
    expect(error.message).toMatch(/rerun just this +ZODZILLA_REPLAY='orders\.(get|update)=sequence:-?\d+:[\d:*]+'/)
  })

  test('report how many good calls got past "not found", from single calls and from sequences', async () => {
    const { endpoints, options } = orders(false)
    const report = await zz.suite(endpoints, options)
    const get = report.endpoints.find((e) => e.name === 'orders.get')!
    expect(get.pastNotFound.singleCalls).toBe(0)
    expect(get.pastNotFound.sequences).toBeGreaterThan(0.3)
    expect(report.pastNotFound.sequences).toBeGreaterThan(report.pastNotFound.singleCalls!)
    expect(report.sequences).toMatchObject({ runs: { ran: expect.any(Number), planned: expect.any(Number) } })
  })

  test('work out which ids each endpoint makes and takes from names, or take them as given', async () => {
    const seen: unknown[] = []
    const Raise = z.object({ amount: z.int().min(1) })
    const Pay = z.object({ invoice: z.string(), amount: z.int().min(1) })
    const endpoints: Endpoint[] = [
      {
        name: 'billing.raise',
        input: Raise,
        call: (raw) => ({ ref: `inv_${Raise.parse(raw).amount}` }),
        produces: { invoice: (out) => [(out as { ref: string }).ref] },
      },
      {
        name: 'billing.pay',
        input: Pay,
        consumes: { invoice: 'invoice' },
        call: (raw) => void seen.push(Pay.parse(raw).invoice),
      },
    ]
    await zz.suite(endpoints, { numRuns: 50 })
    expect(seen.some((invoice) => /^inv_\d+$/.test(invoice as string))).toBe(true)
  })

  test('can be turned off', async () => {
    const { endpoints, options } = orders(true)
    const report = await zz.suite(endpoints, { ...options, sequences: false })
    expect(report.sequences).toBeUndefined()
  })
})

test('idsOf finds ids in what an endpoint returns', () => {
  expect(idsOf({ id: 'a' })).toEqual(['a'])
  expect(idsOf([{ id: 1 }, { id: 2 }])).toEqual([1, 2])
  expect(idsOf({ items: [{ id: 'x' }], total: 1 })).toEqual(['x'])
  expect(idsOf({ data: { id: 'y' } })).toEqual(['y'])
  expect(idsOf('nope')).toEqual([])
})
