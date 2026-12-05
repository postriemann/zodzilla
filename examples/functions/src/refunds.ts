import * as z from 'zod'

export class NotFoundError extends Error {}

export const RefundRequest = z.object({
  orderId: z.string().min(1),
  amount: z.number().positive().max(10_000),
  reason: z.enum(['damaged', 'late', 'other']).default('other'),
})

export const Refund = z.object({
  orderId: z.string(),
  amount: z.number().positive(),
  status: z.enum(['approved', 'needs-review']),
})

const ORDERS = new Map([
  ['ord_1', { total: 120 }],
  ['ord_2', { total: 45.5 }],
])

/** Takes raw input, say from a queue message, and checks it before using it */
export function requestRefund(raw: unknown) {
  const request = RefundRequest.parse(raw)
  const order = ORDERS.get(request.orderId)
  if (!order) throw new NotFoundError(`No order ${request.orderId}`)
  return {
    orderId: request.orderId,
    amount: Math.min(request.amount, order.total),
    status: request.amount > 100 ? ('needs-review' as const) : ('approved' as const),
  }
}

/** Takes a request that's already been parsed, so the default reason is filled in */
export function refundLabel(request: z.output<typeof RefundRequest>) {
  return `${request.reason.toUpperCase()}: £${request.amount.toFixed(2)}`
}

export const Bill = z.object({ total: z.number().nonnegative().max(10_000), people: z.int().min(0).max(20) })

/** Has a bug on purpose: a bill split between 0 people comes out as Infinity, or NaN when the total is 0 */
export function splitBill(raw: unknown) {
  const bill = Bill.parse(raw)
  return bill.total / bill.people
}
