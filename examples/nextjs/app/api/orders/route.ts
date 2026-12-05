import { CreateOrder } from './schema'

const COUPONS: Record<string, number | undefined> = { VIP10: 10, SPRING15: 15 }

export async function POST(request: Request) {
  // A body that isn't JSON makes request.json() throw, so treat it like any other bad body
  const body: unknown = await request.json().catch(() => undefined)
  const order = CreateOrder.safeParse(body)
  if (!order.success) return Response.json({ error: 'Invalid order', issues: order.error.issues }, { status: 400 })

  const units = order.data.items.reduce((sum, item) => sum + item.qty, 0)
  const discount = order.data.coupon ? (COUPONS[order.data.coupon] ?? 0) : 0
  return Response.json({ id: crypto.randomUUID(), units, discount }, { status: 201 })
}
