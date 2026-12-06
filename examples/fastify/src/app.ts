import Fastify from 'fastify'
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

export const app = Fastify()

app.post('/orders', async (request, reply) => {
  const order = CreateOrder.safeParse(request.body)
  if (!order.success) return reply.status(400).send({ error: z.prettifyError(order.error) })
  const units = order.data.items.reduce((sum, item) => sum + item.qty, 0)
  const discount = order.data.coupon ? (COUPONS[order.data.coupon]?.percent ?? 0) : 0
  return reply.status(201).send({ id: crypto.randomUUID(), units, discount })
})

// Has a bug on purpose: a coupon code nobody's set up crashes it
app.post('/orders/discount', async (request, reply) => {
  const order = CreateOrder.safeParse(request.body)
  if (!order.success) return reply.status(400).send({ error: z.prettifyError(order.error) })
  return { percent: order.data.coupon ? COUPONS[order.data.coupon]!.percent : 0 }
})

// Fastify doesn't log unless you give it a logger. Logging crashes here lets zodzilla's report show the line
// that crashed. Errors with a status, like broken JSON, keep it
app.setErrorHandler((error: Error & { statusCode?: number }, _request, reply) => {
  if (!error.statusCode || error.statusCode >= 500) console.error(error)
  return reply
    .status(error.statusCode ?? 500)
    .send({ error: error.statusCode ? 'bad request' : 'something went wrong' })
})
