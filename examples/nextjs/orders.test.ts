import { test } from 'vitest'
import { zz } from 'zodzilla'
import { POST as quickOrder } from './app/api/orders/quick/route'
import { POST as createOrder } from './app/api/orders/route'
import { CreateOrder, Order } from './app/api/orders/schema'

// A route handler takes a Request and returns a Response, so it's checked directly, without starting Next
test('POST /api/orders', () =>
  zz.checkRoute(createOrder, { method: 'POST', path: '/api/orders', body: CreateOrder, response: Order }))

// POST /api/orders/quick has a bug on purpose, so this check is expected to fail.
// Change test.fails to test to see zodzilla's report.
test.fails('POST /api/orders/quick', () =>
  zz.checkRoute(quickOrder, { method: 'POST', path: '/api/orders/quick', body: CreateOrder }))
