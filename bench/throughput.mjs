// Values generated per second, check() and checkRoute() runs per second, and how fast Zod parses the same
// values, for comparison. `pnpm bench` builds first and measures the compiled output, which is what users run.
// Seeded, so every run generates the same values.
import { zValidator } from '@hono/zod-validator'
import fc from 'fast-check'
import { Hono } from 'hono'
import * as z from 'zod'
import { check, checkRoute, invalid, valid } from '../dist/index.js'

const User = z.object({
  id: z.uuid(),
  email: z.email(),
  name: z.string().min(1).max(40),
  age: z.int().min(13).max(120),
  tags: z.array(z.string().max(10)).max(5),
})
const Order = z.object({
  items: z.array(z.object({ price: z.number().nonnegative().max(1e6), qty: z.int().min(1).max(100) })).max(20),
  coupon: z.string().optional(),
})
const Event = z.object({ id: z.uuidv4(), at: z.iso.datetime(), ip: z.ipv4(), kind: z.enum(['click', 'view']) })
const Tree = z.lazy(() => z.object({ name: z.string(), children: z.array(Tree) }))

const SEED = 42
const RUNS = 20_000

function generation(arb) {
  fc.sample(arb, { numRuns: 1000, seed: SEED })
  const start = performance.now()
  fc.sample(arb, { numRuns: RUNS, seed: SEED })
  return RUNS / ((performance.now() - start) / 1000)
}

async function checking(fn, schema) {
  await check(fn, { input: schema, numRuns: 1000, seed: SEED })
  const start = performance.now()
  await check(fn, { input: schema, numRuns: RUNS / 2, seed: SEED })
  // Valid and invalid passes each make RUNS / 2 calls
  return RUNS / ((performance.now() - start) / 1000)
}

async function checkingRoute(handler, options) {
  await checkRoute(handler, { ...options, numRuns: 1000, seed: SEED })
  const start = performance.now()
  await checkRoute(handler, { ...options, numRuns: RUNS / 2, seed: SEED })
  // Valid and invalid passes each send RUNS / 2 requests
  return RUNS / ((performance.now() - start) / 1000)
}

// Zod checking values zodzilla made, already in memory, so only Zod is timed
function parsing(schema, values) {
  const parses = RUNS * 10
  for (let i = 0; i < parses / 10; i++) schema.safeParse(values[i % values.length])
  const start = performance.now()
  for (let i = 0; i < parses; i++) schema.safeParse(values[i % values.length])
  return parses / ((performance.now() - start) / 1000)
}

const schemas = { User, Order, Event, Tree }
const subtotal = (order) => order.items.reduce((sum, item) => sum + item.price * item.qty, 0)
// An endpoint the way Hono's docs suggest building one
const app = new Hono().post('/orders', zValidator('json', Order), (c) =>
  c.json({ total: subtotal(c.req.valid('json')) }, 201),
)

const sections = {
  'Generating values': Object.entries(schemas).flatMap(([name, schema]) => [
    [`valid(${name})`, generation(valid(schema))],
    [`invalid(${name})`, generation(invalid(schema))],
  ]),
  'Checking a function': [
    ['check(Order.parse + subtotal)', await checking((raw) => subtotal(Order.parse(raw)), Order)],
  ],
  'Checking an endpoint': [
    ['checkRoute(Hono POST /orders)', await checkingRoute(app.fetch, { method: 'POST', path: '/orders', body: Order })],
  ],
  'Zod parsing the same values': Object.entries(schemas).flatMap(([name, schema]) => {
    const good = fc.sample(valid(schema), { numRuns: 10_000, seed: SEED })
    const bad = fc.sample(invalid(schema), { numRuns: 10_000, seed: SEED }).map((b) => b.value)
    return [
      [`${name}.safeParse(valid)`, parsing(schema, good)],
      [`${name}.safeParse(invalid)`, parsing(schema, bad)],
    ]
  }),
}

const width = Math.max(...Object.values(sections).flatMap((rows) => rows.map(([name]) => name.length)))
for (const [title, rows] of Object.entries(sections)) {
  console.log(`\n${title}`)
  for (const [name, perSecond] of rows) {
    console.log(`  ${name.padEnd(width)}  ${Math.round(perSecond).toLocaleString('en').padStart(10)} /s`)
  }
}
