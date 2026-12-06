import type { IncomingMessage, ServerResponse } from 'node:http'
import express, { type ErrorRequestHandler } from 'express'
import Fastify from 'fastify'
import { afterAll, describe, expect, test } from 'vitest'
import * as z from 'zod'
import { CheckFailure, zz } from '../src/index.js'

const CreateOrder = z.object({
  items: z
    .array(z.object({ sku: z.string().min(1), qty: z.int().min(1).max(100) }))
    .min(1)
    .max(20),
  coupon: z.string().max(20).optional(),
})
const COUPONS: Record<string, { percent: number }> = { VIP10: { percent: 10 } }

const post = { method: 'POST', path: '/orders', body: CreateOrder } as const

/** The CheckFailure a checkRoute() run ends with */
async function failure(run: Promise<unknown>): Promise<CheckFailure> {
  const error = await run.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(CheckFailure)
  return error as CheckFailure
}

const firstFrame = (error: Error) => error.stack?.split('\n').find((line) => /^\s+at /.test(line))

describe('a plain Node request listener', () => {
  async function listener(req: IncomingMessage, res: ServerResponse) {
    let text = ''
    for await (const chunk of req) text += String(chunk)
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body))
    }
    if (req.url === '/old-orders') return send(308, {}, { location: '/orders' })
    if (req.headers.authorization !== 'Bearer key') return send(401, { error: 'who are you' })
    try {
      const order = CreateOrder.safeParse(JSON.parse(text))
      if (!order.success) return send(400, { error: 'bad order' })
      send(201, { units: order.data.items.length })
    } catch {
      send(400, { error: 'not JSON' })
    }
  }

  test('gets requests with their method, path, headers and body, and its responses come back', async () => {
    const server = await zz.serve(listener)
    afterAll(() => server.close())
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    await zz.checkRoute(server.handler, { ...post, auth: { headers: { authorization: 'Bearer key' } } })
    // Redirects come back as they are, rather than being followed
    const moved = await server.handler(new Request('http://localhost/old-orders', { method: 'POST' }))
    expect(moved.status).toBe(308)
  })

  test('close stops the server', async () => {
    const server = await zz.serve(listener)
    await server.close()
    await expect(server.handler(new Request('http://localhost/orders', { method: 'POST' }))).rejects.toThrow()
  })
})

describe('Express', () => {
  // Express only logs errors when NODE_ENV isn't 'test', which Vitest sets, so log them here
  const logErrors: ErrorRequestHandler = (err: { status?: number }, _req, res, _next) => {
    console.error(err)
    res.status(err.status ?? 500).json({ error: 'sorry' })
  }
  const app = express()
    .use(express.json())
    .post('/orders', (req, res) => {
      const order = CreateOrder.safeParse(req.body)
      if (!order.success) return void res.status(400).json({ error: 'bad order' })
      res.status(201).json({ units: order.data.items.length })
    })
    .post('/discounts', (req, res) => {
      const order = CreateOrder.parse(req.body)
      res.json({ percent: order.coupon ? COUPONS[order.coupon]!.percent : 0 })
    })
    .use(logErrors)

  test('an app that validates passes, broken JSON included', async () => {
    const server = await zz.serve(app)
    afterAll(() => server.close())
    await zz.checkRoute(server.handler, post)
  })

  test('a crash is reported with the line it happened on, from the log', async () => {
    const server = await zz.serve(app)
    afterAll(() => server.close())
    const error = await failure(zz.checkRoute(server.handler, { ...post, path: '/discounts' }))
    expect(error.message).toMatch(/^POST \/discounts returned 500 for a valid body\n/)
    expect(error.message).toMatch(/\n\nLogged while handling it: TypeError: Cannot read properties of undefined/)
    expect(firstFrame(error)).toMatch(/serve\.test\.ts/)
  })
})

describe('Fastify', () => {
  const app = Fastify()
  app.post('/orders', async (request, reply) => {
    const order = CreateOrder.safeParse(request.body)
    if (!order.success) return reply.status(400).send({ error: 'bad order' })
    return reply.status(201).send({ units: order.data.items.length })
  })
  app.post('/discounts', async (request) => {
    const order = CreateOrder.parse(request.body)
    return { percent: order.coupon ? COUPONS[order.coupon]!.percent : 0 }
  })
  app.setErrorHandler((error: Error & { statusCode?: number }, _request, reply) => {
    if (!error.statusCode || error.statusCode >= 500) console.error(error)
    return reply.status(error.statusCode ?? 500).send({ error: 'sorry' })
  })

  test('an app that validates passes, through its http.Server', async () => {
    await app.ready()
    const server = await zz.serve(app.server)
    afterAll(() => server.close())
    await zz.checkRoute(server.handler, post)
  })

  test('it may turn away a body with a __proto__ key, as Fastify does to stop prototype poisoning', async () => {
    await app.ready()
    const server = await zz.serve(app.server)
    afterAll(() => server.close())
    const poisoned: unknown = JSON.parse('{"items":[{"sku":"a","qty":1,"__proto__":""}]}')
    const stats = await zz.checkRoute(server.handler, { ...post, examples: [poisoned], numRuns: 1 })
    expect(stats.valid.refused).toEqual({ 400: 1 })
  })

  test('a crash is reported with the line it happened on, from the log', async () => {
    await app.ready()
    const server = await zz.serve(app.server)
    afterAll(() => server.close())
    const error = await failure(zz.checkRoute(server.handler, { ...post, path: '/discounts' }))
    expect(error.message).toMatch(/^POST \/discounts returned 500 for a valid body\n/)
    expect(error.message).toMatch(/\n\nLogged while handling it: TypeError: Cannot read properties of undefined/)
    expect(firstFrame(error)).toMatch(/serve\.test\.ts/)
  })
})
