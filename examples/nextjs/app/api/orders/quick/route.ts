import { CreateOrder } from '../schema'

// Has a bug on purpose: request.json() throws on a body that isn't JSON, and nothing catches it
export async function POST(request: Request) {
  const order = CreateOrder.safeParse(await request.json())
  if (!order.success) return Response.json({ error: 'Invalid order' }, { status: 400 })
  return Response.json({ units: order.data.items.length }, { status: 201 })
}
