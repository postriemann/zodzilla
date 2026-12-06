import express, { type ErrorRequestHandler } from 'express'
import * as z from 'zod'

export const CreateOrder = z.object({
  items: z
    .array(z.object({ sku: z.string().min(1), qty: z.int().min(1).max(100) }))
    .min(1)
    .max(50),
  coupon: z.string().max(20).optional(),
})

export const Order = z.object({ id: z.uuid(), units: z.int(), discount: z.number() })

const COUPONS: Record<string, { percent: number }> = { VIP10: { percent: 10 }, SPRING15: { percent: 15 } }

export const app = express()

app.use(express.json())

app.post('/orders', (req, res) => {
  const order = CreateOrder.safeParse(req.body)
  if (!order.success) return void res.status(400).json({ error: z.prettifyError(order.error) })
  const units = order.data.items.reduce((sum, item) => sum + item.qty, 0)
  const discount = order.data.coupon ? (COUPONS[order.data.coupon]?.percent ?? 0) : 0
  res.status(201).json({ id: crypto.randomUUID(), units, discount })
})

// Has a bug on purpose: a coupon code nobody's set up crashes it
app.post('/orders/discount', (req, res) => {
  const order = CreateOrder.safeParse(req.body)
  if (!order.success) return void res.status(400).json({ error: z.prettifyError(order.error) })
  res.json({ percent: order.data.coupon ? COUPONS[order.data.coupon]!.percent : 0 })
})

// Express only logs errors itself when NODE_ENV isn't 'test', and Vitest sets it to 'test'. Logging them
// here lets zodzilla's report show the line that crashed. Errors with a status, like broken JSON, keep it
const logErrors: ErrorRequestHandler = (err: { status?: number }, _req, res, _next) => {
  if (!err.status || err.status >= 500) console.error(err)
  res.status(err.status ?? 500).json({ error: err.status ? 'bad request' : 'something went wrong' })
}
app.use(logErrors)
