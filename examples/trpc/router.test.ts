import { test } from 'vitest'
import * as z from 'zod'
import { fc, zz } from 'zodzilla'
import { createCaller, CreateOrder, FindOrder, Order } from './src/router'
import { handler } from './src/server'

const caller = createCaller({})

// zz.trpc lets procedures throw their own errors on good input, like NOT_FOUND. INTERNAL_SERVER_ERROR is
// how tRPC hands back a crash, so that one still fails the check
test('orders.create', () => zz.trpc(caller.orders.create, { input: CreateOrder, output: Order }))

// Made-up ids are never real orders, so every call would end in NOT_FOUND and the code after the lookup
// would go untested. Mix in an id that exists, and insist some calls get through
const ids = fc.oneof(fc.constant('ord_1'), zz.valid(FindOrder.shape.id))
test('orders.find', () =>
  zz.trpc(caller.orders.find, {
    input: FindOrder,
    overrides: [zz.override(FindOrder.shape.id, ids)],
    minSuccesses: 10,
  }))

// Mutations can also be checked over HTTP, through tRPC's fetch adapter. tRPC wraps the result in result.data
test('POST /trpc/orders.create', () =>
  zz.checkRoute(handler, {
    method: 'POST',
    path: '/trpc/orders.create',
    body: CreateOrder,
    response: z.object({ result: z.object({ data: Order }) }),
  }))

// orders.discount has a bug on purpose, so this check is expected to fail.
// Change test.fails to test to see zodzilla's report.
test.fails('orders.discount', () => zz.trpc(caller.orders.discount, { input: CreateOrder }))
