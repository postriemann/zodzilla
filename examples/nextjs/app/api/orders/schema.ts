import * as z from 'zod'

// In a file of its own: Next only allows route handlers and route config to be exported from route.ts
export const CreateOrder = z.object({
  items: z
    .array(z.object({ sku: z.string().min(1), qty: z.int().min(1).max(100) }))
    .min(1)
    .max(50),
  coupon: z.string().max(20).optional(),
})

export const Order = z.object({ id: z.uuid(), units: z.int(), discount: z.number() })
