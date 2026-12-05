import { test } from 'vitest'
import * as z from 'zod'
import { zz } from 'zodzilla'
import { NotFoundError, Refund, RefundRequest, refundLabel, requestRefund, Bill, splitBill } from './src/refunds'

// Most generated order IDs don't exist, so NotFoundError is expected. The pinned example makes sure
// a refund for a real order is checked too
test('requestRefund', () =>
  zz.check(requestRefund, {
    input: RefundRequest,
    output: Refund,
    allowErrors: [NotFoundError],
    examples: [{ orderId: 'ord_1', amount: 50 }],
  }))

// refundLabel takes parsed data, so it only gets valid requests, with the default reason filled in
test('refundLabel', () => zz.check(refundLabel, { input: RefundRequest, given: 'parsed' }))

// splitBill has a bug on purpose, so this check is expected to fail: its result isn't always a number.
// Change test.fails to test to see zodzilla's report.
test.fails('splitBill', () => zz.check(splitBill, { input: Bill, output: z.number().nonnegative() }))
