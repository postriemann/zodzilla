import { test } from 'vitest'
import { type Endpoint, type SuiteOptions, zz } from 'zodzilla'
import { AddNote, createApp, CreateOrder, GetNote, GetOrder, UpdateOrder, type User } from './src/app'

/** The whole app as a suite: its endpoints, who calls them, and the tenant to attack */
function suiteFor(app: ReturnType<typeof createApp>) {
  let globex = app.seed()
  // Each endpoint calls the app as the actor, whose context is the signed-in user
  const as = (fn: (input: unknown, user: User) => unknown) => (input: unknown, actor: { context: unknown }) =>
    fn(input, actor.context as User)
  const endpoints: Endpoint[] = [
    { name: 'orders.create', input: CreateOrder, call: as(app.api.createOrder) },
    { name: 'orders.get', input: GetOrder, call: as(app.api.getOrder), kind: 'read' },
    { name: 'orders.update', input: UpdateOrder, call: as(app.api.updateOrder) },
    { name: 'notes.add', input: AddNote, call: as(app.api.addNote) },
    { name: 'notes.get', input: GetNote, call: as(app.api.getNote), kind: 'read' },
  ]
  const options: SuiteOptions = {
    actors: {
      'acme-admin': { tenant: 'acme', role: 'admin' },
      'acme-viewer': { tenant: 'acme', role: 'viewer' },
      'globex-admin': { tenant: 'globex', role: 'admin' },
    },
    // Anyone may read, but only admins may write
    access: (endpoint, actor) => (endpoint.kind === 'read' || actor.endsWith('admin') ? 'allowed' : 'denied'),
    // acme attacks globex: globex's data must not change, or reach acme
    isolation: {
      attacker: 'acme-admin',
      victim: 'globex-admin',
      seed: () => void (globex = app.seed()),
      snapshot: () => app.snapshot('globex'),
      secrets: () => globex.customers,
      foreignIds: () => [...globex.orderIds, ...globex.noteIds],
    },
  }
  return { endpoints, options }
}

test('the app keeps tenants apart, and checks who may write', () => {
  const { endpoints, options } = suiteFor(createApp({ planted: false }))
  return zz.suite(endpoints, options)
})

// The planted app lets one tenant attach a note to another's order and read the order back, lets viewers create
// orders, and crashes renaming an order, which only a run that creates one first reaches. So this suite is
// expected to fail. Change test.fails to test to see zodzilla's report.
test.fails('the planted app leaks between tenants, lets viewers write, and crashes renaming', () => {
  const { endpoints, options } = suiteFor(createApp({ planted: true }))
  return zz.suite(endpoints, options)
})
