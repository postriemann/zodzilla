import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { jwt } from 'hono/jwt'
import * as z from 'zod'

// In a real app this comes from the environment
export const SECRET = 'example-secret'

export const CreateOrder = z.object({
  items: z
    .array(z.object({ sku: z.string().min(1), qty: z.int().min(1).max(100) }))
    .min(1)
    .max(50),
})

export const Refund = z.object({ orderId: z.string().min(1), amount: z.number().positive().max(10_000) })

export const app = new Hono()

app.post('/orders', jwt({ secret: SECRET, alg: 'HS256' }), zValidator('json', CreateOrder), (c) => {
  const order = c.req.valid('json')
  return c.json({ id: crypto.randomUUID(), units: order.items.reduce((sum, item) => sum + item.qty, 0) }, 201)
})

// Has a bug on purpose: it forgot the jwt() middleware, so anyone can issue a refund
app.post('/refunds', zValidator('json', Refund), (c) => c.json({ refunded: c.req.valid('json').amount }, 201))
