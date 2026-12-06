import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import * as z from 'zod'
import { AddNote, createApp, CreateOrder, GetNote, GetOrder, type User } from '../examples/tenants/src/app.js'
import { CheckFailure, type Endpoint, type SuiteReport, zz } from '../src/index.js'

/** The CheckFailure a suite run ends with */
async function failure(run: Promise<unknown>): Promise<CheckFailure> {
  const error = await run.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(CheckFailure)
  return error as CheckFailure
}

const Item = z.object({ sku: z.string(), label: z.string().optional() })

// One helper with one bug, behind three endpoints
function describeItem(item: z.infer<typeof Item>) {
  return item.label!.toUpperCase()
}
const behind = (name: string): Endpoint => ({ name, input: Item, call: (raw) => describeItem(Item.parse(raw)) })

describe('grouping', () => {
  test('one bug behind several endpoints is one group, listing them all', async () => {
    const sound: Endpoint = { name: 'items.list', input: Item, call: (raw) => Item.parse(raw) }
    const error = await failure(zz.suite([behind('items.create'), sound, behind('items.update'), behind('items.show')]))
    expect(error.message).toMatch(
      /^3 of 4 endpoints failed\n\n1 of 1, in items\.create, items\.update and items\.show \(\d+ runs\):\n/,
    )
    expect(error.message.match(/crashed on valid input/g)).toHaveLength(1)
    expect(error.failures).toHaveLength(1)
  })

  test('different problems stay apart', async () => {
    const careless: Endpoint = { name: 'items.echo', input: Item, call: (raw) => raw }
    const error = await failure(zz.suite([behind('items.create'), careless]))
    expect(error.message).toMatch(/\n1 of 2, in items\.create \(\d+ runs?\):\nitems\.create crashed on valid input\n/)
    expect(error.message).toMatch(/\n2 of 2, in items\.echo \(\d+ runs?\):\nitems\.echo took invalid input/)
  })
})

describe('the JSON report', () => {
  /** The planted tenants app, as in the tenants example */
  function tenants() {
    const app = createApp({ planted: true })
    let globex = app.seed()
    const as = (fn: (input: unknown, user: User) => unknown) => (input: unknown, actor: { context: unknown }) =>
      fn(input, actor.context as User)
    const endpoints: Endpoint[] = [
      { name: 'orders.create', input: CreateOrder, call: as(app.api.createOrder) },
      { name: 'orders.get', input: GetOrder, call: as(app.api.getOrder), kind: 'read' },
      { name: 'notes.add', input: AddNote, call: as(app.api.addNote) },
      { name: 'notes.get', input: GetNote, call: as(app.api.getNote), kind: 'read' },
    ]
    return {
      endpoints,
      options: {
        actors: {
          'acme-admin': { tenant: 'acme', role: 'admin' },
          'acme-viewer': { tenant: 'acme', role: 'viewer' },
          'globex-admin': { tenant: 'globex', role: 'admin' },
        },
        access: (endpoint: Endpoint, actor: string) =>
          endpoint.kind === 'read' || actor.endsWith('admin') ? ('allowed' as const) : ('denied' as const),
        isolation: {
          attacker: 'acme-admin',
          victim: 'globex-admin',
          seed: () => void (globex = app.seed()),
          snapshot: () => app.snapshot('globex'),
          secrets: () => globex.customers,
          foreignIds: () => [...globex.orderIds, ...globex.noteIds],
        },
      },
    }
  }

  test('is written to a file, with groups, outcomes per actor, and secrets masked', async () => {
    const { endpoints, options } = tenants()
    const file = join(await mkdtemp(join(tmpdir(), 'zodzilla-')), 'report.json')
    await failure(zz.suite(endpoints, { ...options, report: { json: file } }))
    const text = await readFile(file, 'utf8')
    expect(text).not.toMatch(/Hank Scorpio|Globex Ltd/)
    const report = JSON.parse(text) as SuiteReport
    expect(report).toMatchObject({ format: 'zodzilla-suite-report', version: 1, passed: false })
    const classes = report.groups.map((group) => group.class).sort()
    expect(classes).toEqual(['changed-victim', 'leak', 'let-in'])
    const leak = report.groups.find((group) => group.class === 'leak')!
    expect(leak).toMatchObject({ endpoints: ['notes.add'], repro: { endpoint: 'notes.add', actor: 'acme-admin' } })
    expect(leak.title).toMatch(/^notes\.add returned the victim's secret "(Ha|Gl)•+" to acme-admin$/)
    expect(leak.repro.replay).toMatch(/^attacker:-?\d+:[\d:*]+$/)
    const letIn = report.groups.find((group) => group.class === 'let-in')!
    expect(letIn.repro.actor).toBe('acme-viewer')
    const add = report.endpoints.find((endpoint) => endpoint.name === 'notes.add')!
    expect(add.runs.attacker).toEqual({ ran: expect.any(Number), planned: expect.any(Number) })
    expect(Object.keys(add.outcomes).sort()).toEqual(['acme-admin', 'acme-viewer', 'globex-admin'])
  })

  test('goes to a function too, and is what a passing suite resolves to', async () => {
    const sound: Endpoint = { name: 'items.list', input: Item, call: (raw) => Item.parse(raw), kind: 'read' }
    let handed: SuiteReport | undefined
    const report = await zz.suite([sound], { report: { json: (r) => void (handed = r) } })
    expect(handed).toEqual(report)
    expect(report).toMatchObject({ format: 'zodzilla-suite-report', version: 1, passed: true, groups: [] })
    expect(report.endpoints[0]).toMatchObject({ name: 'items.list', kind: 'read', neverSucceeded: false })
  })

  test('says what an error was, for grouping on your side', async () => {
    let handed: SuiteReport | undefined
    await failure(zz.suite([behind('items.create')], { report: { json: (r) => void (handed = r) } }))
    const [group] = handed!.groups
    expect(group).toMatchObject({
      class: 'crash',
      endpoints: ['items.create'],
      error: { name: 'TypeError', message: 'Cannot read properties of undefined (reading "…")' },
    })
    expect(group!.error!.frame).toMatch(/describeItem .*report\.test\.ts/)
  })
})
