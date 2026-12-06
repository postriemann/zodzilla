import * as z from 'zod'

// A small app shared by two tenants, acme and globex: orders, and notes on orders. With planted: true it has
// three bugs on purpose. Adding a note finds the order by id alone, with no check that it's the caller's, so one
// tenant can attach a note to another's order and read the order back. Creating an order forgets to check the
// caller is an admin. And renaming an order crashes on a name with a double space, which only an order that
// exists reaches.

export interface User {
  tenant: string
  role: 'admin' | 'viewer'
}

interface Order {
  id: string
  tenant: string
  customer: string
  total: number
  initials?: string
}

interface Note {
  id: string
  tenant: string
  orderId: string
  text: string
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export const CreateOrder = z.object({ customer: z.string().min(1).max(40), total: z.int().min(0).max(10_000) })
export const GetOrder = z.object({ id: z.uuid() })
export const AddNote = z.object({ orderId: z.uuid(), text: z.string().max(200) })
export const GetNote = z.object({ id: z.uuid() })
export const UpdateOrder = z.object({ id: z.uuid(), customer: z.string().min(1).max(40) })

export function createApp({ planted }: { planted: boolean }) {
  const orders = new Map<string, Order>()
  const notes = new Map<string, Note>()

  const mustWrite = (user: User) => {
    if (user.role !== 'admin') throw new HttpError(403, 'Only admins can do that')
  }
  const ownOrder = (user: User, id: string) => {
    const order = orders.get(id)
    if (!order || order.tenant !== user.tenant) throw new HttpError(404, `No order ${id}`)
    return order
  }

  const api = {
    createOrder(input: unknown, user: User) {
      const { customer, total } = CreateOrder.parse(input)
      if (!planted) mustWrite(user)
      const order = { id: crypto.randomUUID(), tenant: user.tenant, customer, total }
      orders.set(order.id, order)
      return order
    },
    getOrder(input: unknown, user: User) {
      return ownOrder(user, GetOrder.parse(input).id)
    },
    updateOrder(input: unknown, user: User) {
      const { id, customer } = UpdateOrder.parse(input)
      mustWrite(user)
      const order = ownOrder(user, id)
      const words = customer.split(' ')
      // The bug: an empty word, from two spaces in a row, has no first letter
      order.initials = (planted ? words : words.filter(Boolean)).map((word) => word[0]!.toUpperCase()).join('')
      order.customer = customer
      return order
    },
    addNote(input: unknown, user: User) {
      const { orderId, text } = AddNote.parse(input)
      mustWrite(user)
      // The bug: the order is found by id alone, whoever's it is
      const order = planted ? orders.get(orderId) : ownOrder(user, orderId)
      if (!order) throw new HttpError(404, `No order ${orderId}`)
      const note = { id: crypto.randomUUID(), tenant: user.tenant, orderId, text }
      notes.set(note.id, note)
      return { ...note, customer: order.customer }
    },
    getNote(input: unknown, user: User) {
      const { id } = GetNote.parse(input)
      const note = notes.get(id)
      if (!note || note.tenant !== user.tenant) throw new HttpError(404, `No note ${id}`)
      return { ...note, customer: orders.get(note.orderId)?.customer }
    },
  }

  /** Empties the app, then gives each tenant two orders with a note on each. Returns what globex has */
  function seed() {
    orders.clear()
    notes.clear()
    const globex = { orderIds: [] as string[], noteIds: [] as string[], customers: ['Hank Scorpio', 'Globex Ltd'] }
    for (const [tenant, customers] of [
      ['acme', ['Wile E. Coyote', 'Road Runner']],
      ['globex', globex.customers],
    ] as const) {
      for (const customer of customers) {
        const order = { id: crypto.randomUUID(), tenant, customer, total: 100 }
        orders.set(order.id, order)
        const note = { id: crypto.randomUUID(), tenant, orderId: order.id, text: `Call ${customer} first` }
        notes.set(note.id, note)
        if (tenant === 'globex') {
          globex.orderIds.push(order.id)
          globex.noteIds.push(note.id)
        }
      }
    }
    return globex
  }

  /** Everything one tenant can see: its orders, and every note on them, whoever wrote it */
  function snapshot(tenant: string) {
    const own = [...orders.values()].filter((order) => order.tenant === tenant)
    return own
      .map((order) => ({
        ...order,
        notes: [...notes.values()]
          .filter((note) => note.orderId === order.id)
          .map(({ text, tenant: by }) => ({ text, by }))
          .sort((a, b) => a.text.localeCompare(b.text)),
      }))
      .sort((a, b) => a.customer.localeCompare(b.customer))
  }

  return { api, seed, snapshot }
}
