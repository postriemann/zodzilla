import { test } from 'vitest'
import * as z from 'zod'
import { zz } from 'zodzilla'
import { fromTrpc } from 'zodzilla/trpc'
import { appRouter, createCaller, CreateOrder, FindOrder, Order } from './src/router'
import { handler } from './src/server'

const caller = createCaller({})

// zz.trpc lets procedures throw their own errors on good input, like NOT_FOUND. INTERNAL_SERVER_ERROR is
// how tRPC hands back a crash, so that one still fails the check
test('orders.create', () => zz.trpc(caller.orders.create, { input: CreateOrder, output: Order }))

// Made-up ids are never real orders, so every call would end in NOT_FOUND and the code after the lookup
// would go untested. Mix in an id that exists, and insist some calls get through
test('orders.find', () =>
  zz.trpc(caller.orders.find, {
    input: FindOrder,
    overrides: [zz.mixIn(FindOrder.shape.id, ['ord_1'])],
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

// Every procedure at once, with zodzilla/trpc finding them in the router. orders.discount has its bug, so the
// whole app is expected to fail; leaving it out, the rest pass. Change test.fails to test to see the report.
test('every procedure but the buggy one', () =>
  zz.suite(fromTrpc(appRouter, { include: (path) => path !== 'orders.discount' })))

test.fails('every procedure', () => zz.suite(fromTrpc(appRouter)))
