import { test } from 'vitest'
import { zz } from 'zodzilla'
import { app, CreateOrder, ListOrders, Order } from './src/app'

test('POST /orders', () =>
  zz.checkRoute(app.fetch, { method: 'POST', path: '/orders', body: CreateOrder, response: Order }))

test('GET /orders', () => zz.checkRoute(app.fetch, { method: 'GET', path: '/orders', query: ListOrders }))

// POST /orders/quick has a bug on purpose, so this check is expected to fail.
// Change test.fails to test to see zodzilla's report.
test.fails('POST /orders/quick', () =>
  zz.checkRoute(app.fetch, { method: 'POST', path: '/orders/quick', body: CreateOrder }))
