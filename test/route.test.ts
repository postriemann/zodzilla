import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { describe, expect, test } from 'vitest'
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
async function failure(run: Promise<void>): Promise<CheckFailure> {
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

describe('misuse', () => {
  test("schemas JSON can't carry get a clear error", async () => {
    const Event = z.object({ at: z.date() })
    const app = new Hono().post('/events', (c) => c.json({}, 201))
    await expect(
      checkRoute(app.fetch, { method: 'POST', path: '/events', body: Event, maxRejections: 50 }),
    ).rejects.toThrow(/something JSON can't carry, like z\.date\(\).*z\.coerce\.date\(\)/)
  })

  test('GET is refused, since there is no body to send', async () => {
    const app = new Hono()
    await expect(checkRoute(app.fetch, { ...post, method: 'GET' as 'POST' })).rejects.toThrow(
      /needs POST, PUT, PATCH or DELETE, not GET/,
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

test('headers can be worked out for each request', async () => {
  let calls = 0
  const headers = () => ({ 'x-request-id': String(++calls) })
  const app = new Hono().post('/orders', zValidator('json', CreateOrder), (c) => c.json({}, 201))
  await checkRoute(app.fetch, { ...post, headers })
  expect(calls).toBeGreaterThanOrEqual(200)
})
