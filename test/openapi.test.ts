import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { describe, expect, onTestFinished, test, vi } from 'vitest'
import * as z from 'zod'
import { fromOpenApi, jsonSchemaToZod, type OpenApiDocument } from '../src/adapters/openapi.js'
import { CheckFailure, zz } from '../src/index.js'

/** The CheckFailure a suite run ends with */
async function failure(run: Promise<unknown>): Promise<CheckFailure> {
  const error = await run.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(CheckFailure)
  return error as CheckFailure
}

const warnings = () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  onTestFinished(() => warn.mockRestore())
  return warn
}

const spec: OpenApiDocument = {
  openapi: '3.0.3',
  paths: {
    '/orders': {
      get: {
        parameters: [
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100 } },
          { name: 'status', in: 'query', schema: { type: 'array', items: { $ref: '#/components/schemas/Status' } } },
        ],
      },
      post: {
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/NewOrder' } } },
        },
      },
    },
    '/orders/{id}': {
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
      get: {},
      delete: {},
    },
    '/uploads': {
      post: { requestBody: { content: { 'multipart/form-data': { schema: { type: 'object' } } } } },
    },
  },
  components: {
    schemas: {
      Status: { type: 'string', enum: ['open', 'paid'] },
      NewOrder: {
        type: 'object',
        required: ['qty'],
        properties: { qty: { type: 'integer', minimum: 1 }, note: { type: 'string', nullable: true } },
      },
    },
  },
}

// The same API, written in Hono with Zod. With planted: true, a note crashes it
function app({ planted }: { planted: boolean }) {
  const NewOrder = z.object({ qty: z.int().min(1), note: z.string().nullable().optional() })
  const Query = z.object({
    limit: z.coerce.number().int().min(1).max(100).optional(),
    status: z.union([z.enum(['open', 'paid']), z.array(z.enum(['open', 'paid']))]).optional(),
  })
  const orders = new Map<string, z.infer<typeof NewOrder>>()
  return new Hono()
    .get('/orders', zValidator('query', Query), (c) =>
      c.json([...orders.values()].slice(0, c.req.valid('query').limit)),
    )
    .post('/orders', zValidator('json', NewOrder), (c) => {
      const order = c.req.valid('json')
      if (planted && order.note) order.note = order.note.split(' ')[1]!.toUpperCase()
      const id = crypto.randomUUID()
      orders.set(id, order)
      return c.json({ id }, 201)
    })
    .get('/orders/:id', zValidator('param', z.object({ id: z.uuid() })), (c) => {
      const order = orders.get(c.req.valid('param').id)
      return order ? c.json(order) : c.json({ error: 'not found' }, 404)
    })
    .delete('/orders/:id', (c) => (z.uuid().safeParse(c.req.param('id')).success ? c.body(null, 204) : c.json({}, 404)))
}

describe('fromOpenApi', () => {
  test('makes an endpoint of each operation, and leaves out ones whose body isn’t JSON', () => {
    const warn = warnings()
    const endpoints = fromOpenApi(spec, { fetch: app({ planted: false }).fetch })
    expect(endpoints.map((e) => [e.name, e.kind])).toEqual([
      ['GET /orders', 'read'],
      ['POST /orders', 'write'],
      ['GET /orders/{id}', 'read'],
      ['DELETE /orders/{id}', 'write'],
    ])
    expect(String(warn.mock.calls[0]?.[0])).toMatch(
      /fromOpenApi skipped 1 operation: POST \/uploads \(its body isn't JSON\)/,
    )
    const post = endpoints[1]!
    expect(z.safeParse(post.input, { body: { qty: 1, note: null } }).success).toBe(true)
    expect(z.safeParse(post.input, { body: { qty: 0 } }).success).toBe(false)
  })

  test('passes an app that does what the document says, a 404 for a bad path parameter included', async () => {
    warnings()
    const report = await zz.suite(fromOpenApi(spec, { fetch: app({ planted: false }).fetch }))
    const remove = report.endpoints.find((e) => e.name === 'DELETE /orders/{id}')!
    expect(remove.outcomes.anyone!.invalid).toBeGreaterThan(0)
  })

  test('finds a crash, with the request that caused it', async () => {
    warnings()
    const error = await failure(zz.suite(fromOpenApi(spec, { fetch: app({ planted: true }).fetch })))
    expect(error.message).toMatch(
      /\nPOST \/orders crashed on valid input\n\n {2}input +\{"body":\{"qty":1,"note":"[^"]*"\}\}\n {2}status +500\n/,
    )
  })

  test('sends each actor’s headers', async () => {
    warnings()
    const guarded = new Hono()
      .use('*', async (c, next) => (c.req.header('authorization') === 'Bearer good' ? next() : c.json({}, 401)))
      .route('/', app({ planted: false }))
    const report = await zz.suite(
      fromOpenApi(spec, {
        fetch: guarded.fetch,
        headers: (actor): Record<string, string> => (actor.name === 'member' ? { authorization: 'Bearer good' } : {}),
        include: (method, path) => method === 'GET' && path === '/orders',
      }),
      { actors: { member: null, anonymous: null }, numRuns: 20 },
    )
    expect(report.endpoints[0]!.outcomes.member!.success).toBe(20)
    expect(report.endpoints[0]!.outcomes.anonymous!.denied).toBe(20)
  })

  test("zodzilla's own converter handles the common subset, as Zod's does", () => {
    const defs = {
      Tree: {
        type: 'object',
        properties: { name: { type: 'string' }, children: { type: 'array', items: { $ref: '#/$defs/Tree' } } },
        required: ['name'],
      },
    }
    const cases: [object, unknown[], unknown[]][] = [
      [{ type: 'string', format: 'uuid' }, ['8c1f6a5e-4b0d-4c2e-9d3a-1f2e3d4c5b6a'], ['x']],
      [{ type: 'integer', minimum: 1, maximum: 10 }, [1, 10], [0, 5.5, 11]],
      [
        { type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: false },
        [{ a: 'x' }],
        [{}, { a: 'x', b: 1 }],
      ],
      [{ type: ['string', 'null'] }, ['x', null], [1]],
      [{ enum: ['a', 'b'] }, ['a'], ['c']],
      [{ oneOf: [{ type: 'string' }, { type: 'integer' }] }, ['x', 1], [true]],
      [
        {
          allOf: [
            { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
            { type: 'object', properties: { b: { type: 'integer' } }, required: ['b'] },
          ],
        },
        [{ a: 'x', b: 1 }],
        [{ a: 'x' }],
      ],
      [{ type: 'string', format: 'date-time' }, ['2024-01-01T00:00:00Z', '2024-01-01T00:00:00+01:00'], ['yesterday']],
      [{ type: 'string', pattern: '^ord_[a-z]+$', maxLength: 8 }, ['ord_abc'], ['ord_', 'ord_abcdef']],
      [{ type: 'array', items: { type: 'string' }, minItems: 1 }, [['a']], [[], [1]]],
      [{ $ref: '#/$defs/Tree' }, [{ name: 'a', children: [{ name: 'b' }] }], [{ name: 'a', children: [{}] }]],
    ]
    for (const [schema, good, bad] of cases) {
      const ours = jsonSchemaToZod(schema as never, defs)
      const zods = z.fromJSONSchema({ ...schema, $defs: defs } as never)
      for (const value of [...good, ...bad]) {
        expect(z.safeParse(ours, value).success, `${JSON.stringify(schema)} on ${JSON.stringify(value)}`).toBe(
          good.includes(value),
        )
        expect(z.safeParse(zods, value).success).toBe(good.includes(value))
      }
    }
  })

  test('works with its own converter end to end', async () => {
    warnings()
    await zz.suite(fromOpenApi(spec, { fetch: app({ planted: false }).fetch, converter: 'zodzilla' }))
  })

  test('says what it needs from something that isn’t an OpenAPI 3 document', () => {
    expect(() => fromOpenApi({ swagger: '2.0' } as never, { fetch: () => new Response() })).toThrow(
      /fromOpenApi needs an OpenAPI 3\.0 or 3\.1 document/,
    )
  })
})
