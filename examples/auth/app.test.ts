import { sign } from 'hono/jwt'
import { test } from 'vitest'
import { zz } from 'zodzilla'
import { app, CreateOrder, Refund, SECRET } from './src/app'

// A fresh token for each request, as a signed-in user
const auth = {
  headers: async () => ({
    authorization: `Bearer ${await sign({ sub: 'user_1', exp: Math.floor(Date.now() / 1000) + 600 }, SECRET, 'HS256')}`,
  }),
}

// Also sends good bodies with no token, or a broken one, and checks they're turned away
test('POST /orders', () => zz.checkRoute(app.fetch, { method: 'POST', path: '/orders', body: CreateOrder, auth }))

// POST /refunds has a bug on purpose, so this check is expected to fail.
// Change test.fails to test to see zodzilla's report.
test.fails('POST /refunds', () => zz.checkRoute(app.fetch, { method: 'POST', path: '/refunds', body: Refund, auth }))
