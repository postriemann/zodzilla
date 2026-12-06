import { describe, expect, test } from 'vitest'
import * as z from 'zod'
import { AddNote, createApp, CreateOrder, GetNote, GetOrder, type User } from '../examples/tenants/src/app.js'
import { CheckFailure, type Endpoint, type SuiteOptions, zz } from '../src/index.js'

/** The CheckFailure a suite run ends with */
async function failure(run: Promise<unknown>): Promise<CheckFailure> {
  const error = await run.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(CheckFailure)
  return error as CheckFailure
}

/** The toy app's endpoints, actors and isolation settings, as a user would write them */
function setup(planted: boolean) {
  const app = createApp({ planted })
  let globex = app.seed()
  const as = (fn: (input: unknown, user: User) => unknown) => (input: unknown, actor: { context: unknown }) =>
    fn(input, actor.context as User)
  const endpoints: Endpoint[] = [
    { name: 'orders.create', input: CreateOrder, call: as(app.api.createOrder) },
    { name: 'orders.get', input: GetOrder, call: as(app.api.getOrder), kind: 'read' },
    { name: 'notes.add', input: AddNote, call: as(app.api.addNote) },
    { name: 'notes.get', input: GetNote, call: as(app.api.getNote), kind: 'read' },
  ]
  let seeds = 0
  const options: SuiteOptions = {
    actors: {
      'acme-admin': { tenant: 'acme', role: 'admin' },
      'acme-viewer': { tenant: 'acme', role: 'viewer' },
      'globex-admin': { tenant: 'globex', role: 'admin' },
    },
    access: (endpoint, actor) => (endpoint.kind === 'read' || !actor.endsWith('viewer') ? 'allowed' : 'denied'),
    isolation: {
      attacker: 'acme-admin',
      victim: 'globex-admin',
      seed: () => {
        seeds++
        globex = app.seed()
      },
      snapshot: () => app.snapshot('globex'),
      secrets: () => globex.customers,
      foreignIds: () => [...globex.orderIds, ...globex.noteIds],
    },
  }
  return { app, endpoints, options, seeds: () => seeds }
}

describe('isolation', () => {
  test("finds the planted leak, the change to the victim's data, and the permission gap", async () => {
    const { endpoints, options } = setup(true)
    const error = await failure(zz.suite(endpoints, options))
    expect(error.message).toMatch(/\nnotes\.add returned the victim's secret "(Ha•{10}|Gl•{8})" to acme-admin\n/)
    expect(error.message).toMatch(
      /\nacme-admin's call to notes\.add changed globex-admin's data\n\n {2}input +\{"orderId":"[0-9a-f-]{36}","text":""\}\n/,
    )
    expect(error.message).toMatch(/\n {2}changed +\[\d\]\.notes: added \{"text":"","by":"acme"\}\n/)
    expect(error.message).toMatch(/\nacme-viewer was let in to orders\.create\n/)
  })

  test('never prints a secret, anywhere in the report or its fields', async () => {
    const { endpoints, options } = setup(true)
    const error = await failure(zz.suite(endpoints, options))
    const failures = error.failures.map((f) => ({ message: f.message, input: f.input, thrown: String(f.thrown) }))
    const everything = JSON.stringify({ message: error.message, stack: error.stack, failures, input: error.input })
    expect(everything).not.toMatch(/Hank Scorpio|Globex Ltd/)
  })

  test('passes the same app without the planted bugs, with no false alarms', async () => {
    const { endpoints, options } = setup(false)
    await zz.suite(endpoints, options)
  })

  test('seeds before the suite and before each attacker pass', async () => {
    const { endpoints, options, seeds } = setup(false)
    await zz.suite(endpoints, { ...options, numRuns: 10, sequences: false })
    expect(seeds()).toBe(1 + endpoints.length)
  })

  test("only the attacker gets the victim's ids", async () => {
    const ids = ['11111111-1111-4111-8111-111111111111']
    const got = { a: 0, b: 0, c: 0 }
    const Look = z.object({ id: z.uuid() })
    const endpoint: Endpoint = {
      name: 'look',
      input: Look,
      call: (input, actor) => {
        if (Look.parse(input).id === ids[0]) got[actor.name as keyof typeof got]++
      },
    }
    await zz.suite([endpoint], {
      actors: { a: 1, b: 2, c: 3 },
      isolation: { attacker: 'a', victim: 'b', snapshot: () => null, foreignIds: () => ids },
      numRuns: 200,
    })
    expect(got.a).toBeGreaterThan(20)
    expect(got.b + got.c).toBe(0)
  })

  test("mixes the victim's ids into the attacker's id-like fields, about a quarter of the time", async () => {
    const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']
    const seen: Record<string, unknown>[] = []
    const Input = z.object({ orderId: z.uuid(), ref: z.uuid(), name: z.string(), count: z.int() })
    const endpoint: Endpoint = {
      name: 'look',
      input: Input,
      kind: 'read',
      call: (input, actor) => void (actor.name === 'a' && seen.push(Input.parse(input))),
    }
    await zz.suite([endpoint], {
      actors: { a: 1, b: 2 },
      isolation: { attacker: 'a', victim: 'b', snapshot: () => null, foreignIds: () => ids },
      numRuns: 1000,
      seed: 1,
    })
    const share = (key: string) => seen.filter((input) => ids.includes(input[key] as string)).length / seen.length
    // orderId by its name, ref because it's a UUID; name isn't id-like, and count can't take a string
    expect(share('orderId')).toBeGreaterThan(0.15)
    expect(share('orderId')).toBeLessThan(0.35)
    expect(share('ref')).toBeGreaterThan(0.15)
    expect(share('name')).toBe(0)
  })

  test('says what an isolation setting names that isn’t an actor', async () => {
    const { endpoints, options } = setup(false)
    await expect(
      zz.suite(endpoints, { ...options, isolation: { ...options.isolation!, victim: 'initech' } }),
    ).rejects.toThrow(
      /isolation\.victim is 'initech', which isn't one of the actors: acme-admin, acme-viewer, globex-admin/,
    )
  })
})
