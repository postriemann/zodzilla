import { initTRPC, TRPCError } from '@trpc/server'
import * as z from 'zod'

const t = initTRPC.create()

export const CreateOrder = z.object({
  items: z
    .array(z.object({ sku: z.string().min(1), qty: z.int().min(1).max(100) }))
    .min(1)
    .max(50),
  coupon: z.string().max(20).optional(),
})

export const FindOrder = z.object({ id: z.string() })

export const Order = z.object({ id: z.string(), units: z.int(), discount: z.number() })

const ORDERS = new Map([['ord_1', { id: 'ord_1', units: 3, discount: 0 }]])
const COUPONS: Record<string, { percent: number }> = { VIP10: { percent: 10 }, SPRING15: { percent: 15 } }

export const appRouter = t.router({
  orders: t.router({
    create: t.procedure.input(CreateOrder).mutation(({ input }) => {
      const units = input.items.reduce((sum, item) => sum + item.qty, 0)
      const discount = input.coupon ? (COUPONS[input.coupon]?.percent ?? 0) : 0
      return { id: crypto.randomUUID(), units, discount }
    }),
    find: t.procedure.input(FindOrder).query(({ input }) => {
      const order = ORDERS.get(input.id)
      if (!order) throw new TRPCError({ code: 'NOT_FOUND', message: `No order ${input.id}` })
      return order
    }),
    // Has a bug on purpose: a coupon code nobody's set up crashes it
    discount: t.procedure.input(CreateOrder).mutation(({ input }) => ({
      percent: input.coupon ? COUPONS[input.coupon].percent : 0,
    })),
  }),
})

export const createCaller = t.createCallerFactory(appRouter)
