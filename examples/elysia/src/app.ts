import { Elysia } from 'elysia'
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

export const app = new Elysia()
  // Elysia doesn't log crashes itself. Logging them lets zodzilla's report show the line that crashed
  .onError(({ error }) => {
    console.error(error)
  })
  .post(
    '/orders',
    ({ body, set }) => {
      const units = body.items.reduce((sum, item) => sum + item.qty, 0)
      const discount = body.coupon ? (COUPONS[body.coupon]?.percent ?? 0) : 0
      set.status = 201
      return { id: crypto.randomUUID(), units, discount }
    },
    { body: CreateOrder },
  )
  // Has a bug on purpose: a coupon code nobody's set up crashes it, though the body is valid
  .post(
    '/orders/discounted',
    ({ body, set }) => {
      const discount = body.coupon ? COUPONS[body.coupon].percent : 0
      set.status = 201
      return { discount }
    },
    { body: CreateOrder },
  )
