// Values generated per second, and check() runs per second. `pnpm bench` builds first and measures the
// compiled output, which is what users run. Seeded, so every run generates the same values.
import fc from 'fast-check'
import * as z from 'zod'
import { check, invalid, valid } from '../dist/index.js'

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

const rows = []
for (const [name, schema] of Object.entries({ User, Order, Event, Tree })) {
  rows.push([`valid(${name})`, generation(valid(schema))])
  rows.push([`invalid(${name})`, generation(invalid(schema))])
}
const subtotal = (order) => order.items.reduce((sum, item) => sum + item.price * item.qty, 0)
rows.push(['check(Order.parse + subtotal)', await checking((raw) => subtotal(Order.parse(raw)), Order)])

const width = Math.max(...rows.map(([name]) => name.length))
for (const [name, perSecond] of rows) {
  console.log(`${name.padEnd(width)}  ${Math.round(perSecond).toLocaleString('en').padStart(10)} /s`)
}
