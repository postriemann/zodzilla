import { TRPCError } from '@trpc/server'
import { test } from 'vitest'
import * as z from 'zod'
import { zz } from 'zodzilla'
import { createCaller, CreateOrder, FindOrder, Order } from './src/router'
import { handler } from './src/server'

const caller = createCaller({})

// Procedures may throw their own errors on good input, like NOT_FOUND. INTERNAL_SERVER_ERROR is how
// tRPC hands back a crash, so that one still fails the check
const procedureErrors = (e: unknown) => e instanceof TRPCError && e.code !== 'INTERNAL_SERVER_ERROR'

test('orders.create', () => zz.check(caller.orders.create, { input: CreateOrder, output: Order }))

test('orders.find', () => zz.check(caller.orders.find, { input: FindOrder, allowErrors: procedureErrors }))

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
test.fails('orders.discount', () =>
  zz.check(caller.orders.discount, { input: CreateOrder, allowErrors: procedureErrors }))
