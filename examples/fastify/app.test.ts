import { afterAll, test } from 'vitest'
import { zz } from 'zodzilla'
import { app, CreateOrder, Order } from './src/app'

// Fastify handlers don't take a Request, so start its server on a free port and send requests to it
await app.ready()
const server = await zz.serve(app.server)
afterAll(() => server.close())

test('POST /orders', () =>
  zz.checkRoute(server.handler, { method: 'POST', path: '/orders', body: CreateOrder, response: Order }))

// POST /orders/discount has a bug on purpose, so this check is expected to fail.
// Change test.fails to test to see zodzilla's report.
test.fails('POST /orders/discount', () =>
  zz.checkRoute(server.handler, { method: 'POST', path: '/orders/discount', body: CreateOrder }))
