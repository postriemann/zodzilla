import { test } from 'vitest'
import { zz } from 'zodzilla'
import { app, CreateOrder, Order } from './src/app'

// Elysia turns bad bodies away with a 422, which zodzilla accepts along with 400
test('POST /orders', () =>
  zz.checkRoute(app.handle, { method: 'POST', path: '/orders', body: CreateOrder, response: Order }))

// POST /orders/discounted has a bug on purpose, so this check is expected to fail.
// Change test.fails to test to see zodzilla's report.
test.fails('POST /orders/discounted', () =>
  zz.checkRoute(app.handle, { method: 'POST', path: '/orders/discounted', body: CreateOrder }))
