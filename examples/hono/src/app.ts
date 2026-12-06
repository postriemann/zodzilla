import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import * as z from 'zod'

export const CreateOrder = z.object({
  items: z
    .array(z.object({ sku: z.string().min(1), qty: z.int().min(1).max(100) }))
    .min(1)
    .max(50),
  coupon: z.string().max(20).optional(),
})

export const Order = z.object({ id: z.uuid(), units: z.int(), discount: z.number() })

export const ListOrders = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  status: z.array(z.enum(['open', 'paid'])).optional(),
})

const COUPONS: Record<string, number | undefined> = { VIP10: 10, SPRING15: 15 }

export const app = new Hono()

app.post('/orders', zValidator('json', CreateOrder), (c) => {
  const order = c.req.valid('json')
  const units = order.items.reduce((sum, item) => sum + item.qty, 0)
  const discount = order.coupon ? (COUPONS[order.coupon] ?? 0) : 0
  return c.json({ id: crypto.randomUUID(), units, discount }, 201)
})

app.get('/orders', zValidator('query', ListOrders), (c) => {
  const { limit = 20, status = ['open', 'paid'] } = c.req.valid('query')
  return c.json({ limit, status })
})

// Has a bug on purpose: it reads the body without checking it, so a bad body crashes it
app.post('/orders/quick', async (c) => {
  const order = await c.req.json()
  return c.json({ units: order.items.length }, 201)
})
