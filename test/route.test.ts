import { createHmac, timingSafeEqual } from 'node:crypto'
import { zValidator } from '@hono/zod-validator'
import { initTRPC } from '@trpc/server'
import { fetchRequestHandler } from '@trpc/server/adapters/fetch'
import { Hono } from 'hono'
import { bearerAuth } from 'hono/bearer-auth'
import { jwt, sign } from 'hono/jwt'
import { describe, expect, onTestFinished, test, vi } from 'vitest'
import * as z from 'zod'
import { CheckFailure, checkRoute, rawBody, zz } from '../src/index.js'

const CreateOrder = z.object({
  items: z
    .array(z.object({ sku: z.string().min(1), qty: z.int().min(1).max(100) }))
    .min(1)
    .max(20),
  coupon: z.string().max(20).optional(),
})
const Created = z.object({ id: z.string(), units: z.int() })
const units = (order: z.output<typeof CreateOrder>) => order.items.reduce((sum, item) => sum + item.qty, 0)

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

describe('checkRoute passes', () => {
  test('a Hono endpoint that validates with zValidator', async () => {
    const app = new Hono().post('/orders', zValidator('json', CreateOrder), (c) =>
      c.json({ id: 'ord_1', units: units(c.req.valid('json')) }, 201),
    )
    await checkRoute(app.fetch, { ...post, response: Created })
  })

  test('a plain fetch handler that handles broken JSON', async () => {
    async function handler(request: Request) {
      const json = await request.json().catch(() => undefined)
      const order = CreateOrder.safeParse(json)
      if (!order.success) return Response.json({ error: 'bad order' }, { status: 400 })
      return Response.json({ id: 'ord_1', units: units(order.data) }, { status: 201 })
    }
    await checkRoute(handler, { ...post, response: Created })
  })

  test('statuses that are part of how the endpoint works, with allowStatus', async () => {
    const app = new Hono().post('/orders', zValidator('json', CreateOrder), (c) =>
      c.req.valid('json').items.length > 1 ? c.json({ error: 'one item per order for now' }, 409) : c.json({}, 201),
    )
    const error = await failure(checkRoute(app.fetch, post))
    expect(error.message).toMatch(/^POST \/orders returned 409 for a valid body\n/)
    await checkRoute(app.fetch, { ...post, allowStatus: [409] })
  })

  test('one that refuses every valid body with an allowed status, with a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    onTestFinished(() => warn.mockRestore())
    const app = new Hono().post('/orders', zValidator('json', CreateOrder), (c) => c.json({ error: 'closed' }, 503))
    const stats = await checkRoute(app.fetch, { ...post, allowStatus: [503] })
    expect(stats.valid).toEqual({ runs: stats.valid.runs, succeeded: 0, refused: { 503: stats.valid.runs } })
    // zValidator turns invalid JSON and invalid bodies alike away with a 400
    expect(stats.invalid).toEqual({ runs: stats.invalid.runs, rejected: { 400: stats.invalid.runs } })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toMatch(
      /None of the (\d+) valid bodies sent to POST \/orders succeeded: all \1 got 503, which allowStatus lets through\./,
    )
    const error = await failure(checkRoute(app.fetch, { ...post, allowStatus: [503], minSuccesses: 10 }))
    expect(error.message).toMatch(
      /^None of the \d+ valid bodies sent to POST \/orders succeeded, fewer than minSuccesses \(10\)\n/,
    )
  })

  test('endpoints that reject with other statuses, with rejectStatus', async () => {
    const app = new Hono().post(
      '/orders',
      zValidator('json', CreateOrder, (result, c) => (result.success ? undefined : c.json({ error: 'nope' }, 403))),
      (c) => c.json({}, 201),
    )
    const error = await failure(checkRoute(app.fetch, post))
    expect(error.message).toMatch(
      /^POST \/orders rejected an invalid body with 403, not 400 or 422\. .*set rejectStatus\n/,
    )
    // Hono still answers broken JSON with a 400 before the hook runs
    await checkRoute(app.fetch, { ...post, rejectStatus: [400, 403] })
  })

  test('sends the headers it is given', async () => {
    const app = new Hono().post('/orders', zValidator('json', CreateOrder), (c) =>
      c.req.header('authorization') === 'Bearer test' ? c.json({}, 201) : c.json({ error: 'who are you' }, 401),
    )
    const error = await failure(checkRoute(app.fetch, post))
    expect(error.message).toMatch(/returned 401 for a valid body/)
    await checkRoute(app.fetch, { ...post, headers: { authorization: 'Bearer test' } })
  })
})

test('around wraps every request, and hands back its response', async () => {
  const app = new Hono().post('/orders', zValidator('json', CreateOrder), (c) => c.json({}, 201))
  const methods: string[] = []
  const stats = await checkRoute(app.fetch, {
    ...post,
    around: async (call, request) => {
      methods.push(request.method)
      return call()
    },
  })
  expect(methods).toHaveLength(stats.valid.runs + stats.invalid.runs)
  expect(new Set(methods)).toEqual(new Set(['POST']))
  await expect(checkRoute(app.fetch, { ...post, around: async () => 'nope' as unknown as Response })).rejects.toThrow(
    /around should resolve to the Response from call\(\)/,
  )
})

describe('checkRoute fails, with a report', () => {
  test('when a valid body crashes the endpoint into a 500', async () => {
    const app = new Hono().post('/orders', zValidator('json', CreateOrder), (c) => {
      const order = c.req.valid('json')
      return c.json({ code: order.coupon!.toUpperCase() }, 201)
    })
    const error = await failure(checkRoute(app.fetch, post))
    expect(error.pass).toBe('valid')
    expect(error.message).toMatch(/^POST \/orders returned 500 for a valid body\n\n {2}body +\{"items":\[/)
    expect(error.message).toMatch(/\n {2}status +500\n {2}response +Internal Server Error\n/)
    expect(error.message).toMatch(/\n\nLogged while handling it: TypeError: Cannot read properties of undefined/)
    // Hono turned the crash into a 500, but the stack still leads to the line that crashed
    const firstFrame = error.stack?.split('\n').find((line) => /^\s+at /.test(line))
    expect(firstFrame).toMatch(/route\.test\.ts/)
  })

  test('a logged error shows its cause chain, and the code frame comes from the deepest cause', async () => {
    function lookUpCoupon(code: string) {
      if (code.trim() === '') throw new RangeError('coupon code is blank')
      return 0
    }
    const app = new Hono().post('/orders', zValidator('json', CreateOrder), (c) => {
      const { coupon } = c.req.valid('json')
      try {
        return c.json({ discount: coupon === undefined ? 0 : lookUpCoupon(coupon) }, 201)
      } catch (error) {
        throw new Error('Something went wrong', { cause: error })
      }
    })
    const error = await failure(checkRoute(app.fetch, post))
    expect(error.message).toMatch(
      /\n\nLogged while handling it: Error: Something went wrong <- RangeError: coupon code is blank$/,
    )
    const firstFrame = error.stack?.split('\n').find((line) => /^\s+at /.test(line))
    expect(firstFrame).toMatch(/lookUpCoupon .*route\.test\.ts/)
  })

  test('a crash logged with console.warn is caught too', async () => {
    const app = new Hono().post('/orders', zValidator('json', CreateOrder), (c) => {
      const { coupon } = c.req.valid('json')
      if (coupon === undefined) return c.json({}, 201)
      console.warn(new RangeError(`no coupon called ${coupon}`))
      return c.json({ error: 'sorry' }, 500)
    })
    const error = await failure(checkRoute(app.fetch, post))
    expect(error.message).toMatch(/\n\nLogged while handling it: RangeError: no coupon called /)
  })

  describe('captureLogs, for loggers that write to stdout', () => {
    // Writes JSON lines to stdout, the way pino does, so console capture never sees them
    const write = (line: string) => process.stdout.write(`${line}\n`)
    const logger = {
      error(entry: { err: Error }, msg: string) {
        const { err } = entry
        write(JSON.stringify({ level: 50, msg, err: { type: err.name, message: err.message, stack: err.stack } }))
      },
    }
    function findCoupon(code: string) {
      if (code.trim() === '') throw new RangeError('coupon code is blank')
    }
    const app = new Hono().post('/orders', zValidator('json', CreateOrder), (c) => {
      const { coupon } = c.req.valid('json')
      try {
        if (coupon !== undefined) findCoupon(coupon)
        return c.json({}, 201)
      } catch (err) {
        logger.error({ err: err as Error }, 'request failed')
        return c.json({ error: 'sorry' }, 500)
      }
    })

    test('picks the error out of an entry with an err field, and unhooks after every request', async () => {
      let hooked = 0
      const error = await failure(
        checkRoute(app.fetch, {
          ...post,
          captureLogs: (record) => {
            hooked++
            const original = logger.error
            logger.error = (entry) => record(entry)
            return () => {
              hooked--
              logger.error = original
            }
          },
        }),
      )
      expect(hooked).toBe(0)
      expect(error.message).toMatch(/\n\nLogged while handling it: RangeError: coupon code is blank$/)
      expect(error.stack?.split('\n').find((line) => /^\s+at /.test(line))).toMatch(/findCoupon .*route\.test\.ts/)
    })

    test('reads an error back out of a JSON line', async () => {
      const error = await failure(
        checkRoute(app.fetch, {
          ...post,
          captureLogs: (record) => {
            const original = process.stdout.write
            process.stdout.write = ((line: string) => (record(line), true)) as typeof process.stdout.write
            return () => void (process.stdout.write = original)
          },
        }),
      )
      expect(error.message).toMatch(/\n\nLogged while handling it: RangeError: coupon code is blank$/)
      expect(error.stack?.split('\n').find((line) => /^\s+at /.test(line))).toMatch(/findCoupon .*route\.test\.ts/)
    })
  })

  test('with maxFailures, different crashes behind the same 500 are told apart', async () => {
    const app = new Hono().post('/orders', zValidator('json', CreateOrder), (c) => {
      const { coupon, items } = c.req.valid('json')
      if (coupon?.trim() === '') throw new TypeError('blank coupon')
      if (items.length > 1) throw new RangeError('one item per order')
      return c.json({}, 201)
    })
    const error = await failure(checkRoute(app.fetch, { ...post, numRuns: 300, seed: 1, maxFailures: 3 }))
    expect(error.message).toMatch(/^POST \/orders failed in 2 different ways\n/)
    expect(error.failures.map((f) => (f.thrown as Error).name).sort()).toEqual(['RangeError', 'TypeError'])
  })

  test("when the response doesn't match the response schema", async () => {
    const app = new Hono().post('/orders', zValidator('json', CreateOrder), (c) =>
      c.json({ id: 1, units: 'lots' }, 201),
    )
    const error = await failure(checkRoute(app.fetch, { ...post, response: Created }))
    expect(error.message).toMatch(/^POST \/orders returned a response that doesn't match the response schema\n/)
    expect(error.message).toMatch(/\n {2}mismatch +id: Invalid input: expected string, received number; units: /)
  })

  test("when a handler doesn't validate at all", async () => {
    async function handler(request: Request) {
      const order = await request.json()
      return Response.json({ units: order.items.length }, { status: 201 })
    }
    const error = await failure(checkRoute(handler, post))
    expect(error.pass).toBe('invalid')
    // Depending on the body: broken JSON or a missing field throws, a wrong-shaped field gets through
    expect(error.message).toMatch(/^POST \/orders (threw on|accepted) an invalid body\n/)
  })

  test('when broken JSON crashes the endpoint, with a raw body to pin', async () => {
    async function handler(request: Request) {
      const parsed = await request.json().then(
        (json: unknown) => ({ json }),
        () => undefined,
      )
      if (!parsed) return new Response('Internal Server Error', { status: 500 })
      return CreateOrder.safeParse(parsed.json).success
        ? Response.json({}, { status: 201 })
        : Response.json({}, { status: 400 })
    }
    const error = await failure(checkRoute(handler, post))
    expect(error.message).toMatch(
      /^POST \/orders returned 500 for an invalid body, instead of rejecting it with 400 or 422\n/,
    )
    expect(error.message).toMatch(/\n {2}why bad +it isn't valid JSON\n/)
    expect(error.message).toMatch(/\n {2}always test it +examples: \[zz\.rawBody\(".*"\)\](\n|$)/)
  })
})

describe('examples and replay', () => {
  const SECRET = 'LAUNCH-2026'
  const app = new Hono().post('/orders', zValidator('json', CreateOrder), (c) => {
    if (c.req.valid('json').coupon === SECRET) throw new TypeError('coupon table missing')
    return c.json({}, 201)
  })

  test('a pinned body always runs', async () => {
    await checkRoute(app.fetch, post)
    const pinned = { items: [{ sku: 'a', qty: 1 }], coupon: SECRET }
    const error = await failure(checkRoute(app.fetch, { ...post, examples: [pinned] }))
    expect(error.input).toEqual(pinned)
  })

  test('a pinned raw body goes to the invalid pass', async () => {
    // Not a cut-off body, so random runs never send it
    async function handler(request: Request) {
      const text = await request.text()
      if (text === 'nope') return new Response('boom', { status: 500 })
      const json = (() => {
        try {
          return JSON.parse(text) as unknown
        } catch {
          return undefined
        }
      })()
      return new Response(null, { status: CreateOrder.safeParse(json).success ? 201 : 400 })
    }
    await checkRoute(handler, post)
    const error = await failure(checkRoute(handler, { ...post, examples: [zz.rawBody('nope')] }))
    expect(error.pass).toBe('invalid')
    expect(error.input).toBe('nope')
  })

  test('replay reruns just the reported request', async () => {
    const buggy = new Hono().post('/orders', zValidator('json', CreateOrder), (c) =>
      c.json({ code: c.req.valid('json').coupon!.trim() }, 201),
    )
    const first = await failure(checkRoute(buggy.fetch, post))
    const again = await failure(checkRoute(buggy.fetch, { ...post, replay: first.replay }))
    expect(again.input).toEqual(first.input)
  })
})

describe('GET requests, query strings and path parameters', () => {
  const Params = z.object({ org: z.uuid() })
  const Query = z.object({
    cursor: z.iso.datetime().optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    tag: z.array(z.string()).optional(),
  })
  const route = { method: 'GET', path: '/orgs/:org/orders', params: Params, query: Query } as const
  const orders = () =>
    new Hono().get('/orgs/:org/orders', zValidator('param', Params), zValidator('query', Query), (c) =>
      c.json({ org: c.req.valid('param').org, limit: c.req.valid('query').limit ?? 20 }),
    )

  test('an endpoint that validates its path and query passes', async () => {
    const stats = await checkRoute(orders().fetch, route)
    expect(stats.valid.succeeded).toBe(stats.valid.runs)
    // Broken encoding only has to be handled, and Hono makes sense of it; a bad path parameter may not route
    expect(stats.invalid.rejected['400']).toBeGreaterThan(stats.invalid.runs / 2)
    expect(Object.keys(stats.invalid.rejected).every((status) => ['200', '400', '404'].includes(status))).toBe(true)
  })

  test('a crash is reported with the whole request, and a pin with each part', async () => {
    // Crashes on an empty tag
    const app = new Hono().get('/orgs/:org/orders', zValidator('param', Params), zValidator('query', Query), (c) => {
      const { tag } = c.req.valid('query')
      return c.json({ initials: tag?.map((t) => t[0]!.toUpperCase()) })
    })
    const error = await failure(checkRoute(app.fetch, route))
    expect(error.message).toMatch(/^GET \/orgs\/:org\/orders returned 500 for a valid request\n/)
    expect(error.message).toMatch(/\n {2}request +GET \/orgs\/[0-9a-fA-F-]{36}\/orders\?(.*&)?tag=/)
    expect(error.message).toMatch(
      /\n {2}always test it +examples: \[\{ params: \{"org":"[0-9a-fA-F-]{36}"\}, query: \{.*\} \}\]/,
    )
    const input = error.input as { params: { org: string }; query: { tag: string[] } }
    expect(input.query.tag.length).toBeGreaterThanOrEqual(2)
    const again = await failure(checkRoute(app.fetch, { ...route, examples: [input] }))
    expect(again.input).toEqual(input)
  })

  test('an endpoint that reads its query without checking it fails on a bad one', async () => {
    const Paging = z.object({ limit: z.coerce.number().int().min(1).max(100).optional() })
    const app = new Hono().get('/orgs/:org/orders', zValidator('param', Params), (c) => {
      const limit = c.req.query('limit')
      const pages = limit === undefined ? 1 : Math.ceil(500 / Number(limit))
      if (!Number.isFinite(pages)) throw new RangeError(`no page size ${limit}`)
      return c.json({ pages })
    })
    const error = await failure(checkRoute(app.fetch, { ...route, query: Paging, seed: 1 }))
    expect(error.pass).toBe('invalid')
    // A bad limit, or one with broken encoding, which Hono decodes to something just as bad
    expect(error.message).toMatch(/^GET \/orgs\/:org\/orders (returned 500 for|accepted) an? (invalid )?request/)
    expect(error.message).toMatch(/\n {2}why bad +(query\.limit: |its query has broken percent-encoding)/)
  })

  test('a bad path parameter may get a 404, since it may not match a route at all', async () => {
    const app = new Hono().get('/orgs/:org/orders', zValidator('query', Query), (c) =>
      Params.safeParse(c.req.param()).success ? c.json({}) : c.json({ error: 'no such org' }, 404),
    )
    await checkRoute(app.fetch, route)
  })

  test('broken percent-encoding must not crash the endpoint', async () => {
    // Decodes the query string itself, which throws on a lone %
    async function handler(request: Request) {
      const search = new URL(request.url).search.slice(1)
      const query: Record<string, string | string[]> = {}
      for (const pair of search ? search.split('&') : []) {
        const [key = '', value = ''] = pair.split('=').map(decodeURIComponent)
        query[key] = key in query ? [query[key]!].flat().concat(value) : value
      }
      return Response.json({}, { status: z.object({ q: z.string().optional() }).safeParse(query).success ? 200 : 400 })
    }
    const error = await failure(
      checkRoute(handler, { method: 'GET', path: '/search', query: z.object({ q: z.string().optional() }) }),
    )
    expect(error.message).toMatch(/^GET \/search threw on a request with broken percent-encoding in its query\n/)
    expect(error.message).toMatch(/\n {2}request +GET \/search\?/)
  })

  test('query values arrive as text, so a z.number() gets a clear error', async () => {
    const app = new Hono().get('/items', (c) => c.json({}))
    await expect(
      checkRoute(app.fetch, {
        method: 'GET',
        path: '/items',
        query: z.object({ page: z.number() }),
        maxRejections: 50,
      }),
    ).rejects.toThrow(/query strings carry only text.*z\.coerce\.number\(\)/)
  })

  test('header functions get the path with its query string', async () => {
    const paths: string[] = []
    await checkRoute(orders().fetch, {
      ...route,
      numRuns: 20,
      headers: ({ path, body }) => {
        paths.push(path)
        expect(body).toBe('')
        return {}
      },
    })
    expect(paths.some((path) => /^\/orgs\/[^/]+\/orders\?/.test(path))).toBe(true)
  })

  test('a tRPC query, through the fetch adapter, with JSON in its query', async () => {
    const t = initTRPC.create()
    const Find = z.object({ id: z.string().min(1) })
    const router = t.router({
      find: t.procedure.input(Find).query(({ input }) => ({ id: input.id, found: input.id === 'ord_1' })),
    })
    const handler = (req: Request) => fetchRequestHandler({ endpoint: '/trpc', req, router, createContext: () => ({}) })
    await checkRoute(handler, {
      method: 'GET',
      path: '/trpc/find',
      query: Find,
      ...zz.jsonQuery('input'),
    })
  })

  test('misuse gets a clear error', async () => {
    const app = new Hono()
    await expect(checkRoute(app.fetch, { method: 'GET', path: '/orders', body: CreateOrder })).rejects.toThrow(
      /GET requests have no body/,
    )
    await expect(checkRoute(app.fetch, { method: 'GET', path: '/orgs/:org/orders', query: Query })).rejects.toThrow(
      /path has :org in it, so give params a schema/,
    )
    await expect(checkRoute(app.fetch, { method: 'GET', path: '/orders' })).rejects.toThrow(
      /nothing to vary: give it a body, query or params schema/,
    )
  })
})

describe('misuse', () => {
  test("schemas JSON can't carry get a clear error", async () => {
    const Event = z.object({ at: z.date() })
    const app = new Hono().post('/events', (c) => c.json({}, 201))
    await expect(
      checkRoute(app.fetch, { method: 'POST', path: '/events', body: Event, maxRejections: 50 }),
    ).rejects.toThrow(/something JSON can't carry, like z\.date\(\).*z\.coerce\.date\(\)/)
  })

  test('methods with no use here are refused', async () => {
    const app = new Hono()
    await expect(checkRoute(app.fetch, { ...post, method: 'OPTIONS' as 'POST' })).rejects.toThrow(
      /needs GET, HEAD, POST, PUT, PATCH or DELETE, not OPTIONS/,
    )
  })

  test('handlers typed with a Request subclass still fit', () => {
    class NextishRequest extends Request {}
    const POST = async (_request: NextishRequest) => new Response(null, { status: 201 })
    // Never called: this only checks the types
    const typesOnly = () => checkRoute(POST, post)
    expect(typesOnly).toBeTypeOf('function')
  })

  test('rawBody is exported for pinning', () => {
    expect(rawBody('{').text).toBe('{')
    expect(zz.checkRoute).toBe(checkRoute)
  })
})

describe('auth', () => {
  const secret = 'test-secret'
  const bearer = async () => ({
    authorization: `Bearer ${await sign({ sub: 'u1', exp: Math.floor(Date.now() / 1000) + 600 }, secret, 'HS256')}`,
  })
  const orders = () => new Hono().post('/orders', zValidator('json', CreateOrder), (c) => c.json({}, 201))

  test('headers can be worked out for each request', async () => {
    let calls = 0
    const headers = () => ({ 'x-request-id': String(++calls) })
    await checkRoute(orders().fetch, { ...post, headers })
    expect(calls).toBeGreaterThanOrEqual(200)
  })

  test('header functions get the request, so a signature can cover the exact body sent', async () => {
    const key = 'webhook-secret'
    const sign = (body: string) => `sha256=${createHmac('sha256', key).update(body).digest('hex')}`
    const Event = z.object({ type: z.enum(['push', 'ping']), id: z.int() })
    const app = new Hono()
      .use('/webhooks', async (c, next) => {
        const given = Buffer.from(c.req.header('x-hub-signature-256') ?? '')
        const expected = Buffer.from(sign(await c.req.text()))
        if (given.length !== expected.length || !timingSafeEqual(given, expected)) return c.json({}, 401)
        await next()
      })
      .post('/webhooks', zValidator('json', Event), (c) => c.json({}, 202))
    const route = { method: 'POST', path: '/webhooks', body: Event } as const
    const seen: { method: string; path: string; body: string }[] = []
    const signed = (request: { method: string; path: string; body: string }) => {
      seen.push(request)
      return { 'x-hub-signature-256': sign(request.body) }
    }
    await checkRoute(app.fetch, { ...route, headers: signed })
    expect(seen[0]).toMatchObject({ method: 'POST', path: '/webhooks' })
    expect(seen.some(({ body }) => Event.safeParse(JSON.parse(body)).success)).toBe(true)
    // As credentials, the signature gets broken too, and every broken one must be turned away
    await checkRoute(app.fetch, { ...route, auth: { headers: signed } })
  })

  test('an endpoint behind JWT auth passes, with missing and broken credentials turned away', async () => {
    const app = new Hono()
      .use('/orders', jwt({ secret, alg: 'HS256' }))
      .post('/orders', zValidator('json', CreateOrder), (c) => c.json({}, 201))
    await checkRoute(app.fetch, { ...post, auth: { headers: bearer } })
  })

  test("so does one that turns malformed headers away with a 400, like Hono's bearerAuth", async () => {
    const app = new Hono()
      .use('/orders', bearerAuth({ token: 'good-token' }))
      .post('/orders', zValidator('json', CreateOrder), (c) => c.json({}, 201))
    await checkRoute(app.fetch, { ...post, auth: { headers: { authorization: 'Bearer good-token' } } })
  })

  test('an endpoint that forgot its auth middleware fails', async () => {
    const error = await failure(checkRoute(orders().fetch, { ...post, auth: { headers: bearer } }))
    expect(error.pass).toBe('auth')
    expect(error.message).toMatch(/^POST \/orders let in a request with no credentials\n/)
    expect(error.message).toMatch(/\n {2}credentials +none\n/)
  })

  test('one whose auth crashes on a malformed token fails, with the line that crashed', async () => {
    // Decodes the token's payload without checking the token has one
    const app = new Hono()
      .use('/orders', async (c, next) => {
        const token = c.req.header('authorization')?.split(' ')[1] ?? ''
        const payload = JSON.parse(atob(token.split('.')[1]!)) as { sub?: string }
        if (!payload.sub) return c.json({ error: 'who are you' }, 401)
        await next()
      })
      .post('/orders', zValidator('json', CreateOrder), (c) => c.json({}, 201))
    const error = await failure(checkRoute(app.fetch, { ...post, auth: { headers: bearer } }))
    expect(error.message).toMatch(/^POST \/orders returned 500 for a request with /)
    expect(error.stack?.split('\n').find((line) => /^\s+at /.test(line))).toMatch(/route\.test\.ts/)
  })

  test('one that never checks the signature lets a token with a broken signature in', async () => {
    // Reads the payload but never verifies the signature, so any token that decodes gets in
    const app = new Hono()
      .use('/orders', async (c, next) => {
        const [, payload] = (c.req.header('authorization')?.split(' ')[1] ?? '').split('.')
        try {
          if (!(JSON.parse(atob(payload!.replace(/-/g, '+').replace(/_/g, '/'))) as { sub?: string }).sub) throw 0
        } catch {
          return c.json({ error: 'who are you' }, 401)
        }
        await next()
      })
      .post('/orders', zValidator('json', CreateOrder), (c) => c.json({}, 201))
    const error = await failure(checkRoute(app.fetch, { ...post, auth: { headers: bearer }, numRuns: 300, seed: 1 }))
    // Any break that leaves the payload readable gets in: a changed character or extra ones in the signature
    expect(error.message).toMatch(
      /^POST \/orders let in a request with its authorization header (changed by one character|10,000 characters too long)\n/,
    )
  })

  test('one that gets a 4xx for valid bodies is checked against good credentials, to catch leniency', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    onTestFinished(() => warn.mockRestore())
    // Reads the token after the space, ignoring the scheme, then finds nothing for any body
    const handler = async (request: Request) =>
      new Response('', { status: (request.headers.get('authorization') ?? '').split(' ')[1] === 'key' ? 404 : 401 })
    const route = {
      method: 'POST',
      path: '/x',
      body: CreateOrder,
      allowStatus: [404],
      rejectStatus: [404],
      auth: { headers: { authorization: 'Bearer key' } },
    } as const
    const error = await failure(checkRoute(handler, route))
    expect(error.pass).toBe('auth')
    expect(error.message).toMatch(
      /^POST \/x let in a request with its authorization header using "Basic" instead of "Bearer", which got 404 just as good credentials do\. If 404 is also how it turns bad credentials away, set auth\.rejectStatus\n/,
    )
    // Unless 404 is what it answers bad credentials with
    await checkRoute(handler, { ...route, auth: { ...route.auth, rejectStatus: [401, 404] } })
  })

  test('rejectStatus makes the statuses for broken credentials stricter', async () => {
    const app = new Hono()
      .use('/orders', bearerAuth({ token: 'good-token' }))
      .post('/orders', zValidator('json', CreateOrder), (c) => c.json({}, 201))
    const headers = { authorization: 'Bearer good-token' }
    const error = await failure(checkRoute(app.fetch, { ...post, auth: { headers, rejectStatus: [401] } }))
    expect(error.message).toMatch(
      /^POST \/orders turned away a request with .+ with 400, not 401\. .*set auth\.rejectStatus\n/,
    )
  })

  test('replay reruns an auth failure', async () => {
    const first = await failure(checkRoute(orders().fetch, { ...post, auth: { headers: bearer } }))
    expect(first.replay).toMatch(/^auth:/)
    const again = await failure(
      checkRoute(orders().fetch, { ...post, auth: { headers: bearer }, replay: first.replay }),
    )
    expect(again.message.split('\n')[0]).toBe(first.message.split('\n')[0])
  })
})
