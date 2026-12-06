import { describe, expect, test } from 'vitest'
import * as z from 'zod'
import { CheckFailure, zz } from '../src/index.js'

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`)
  }
}

const CreateItem = z.object({ name: z.string().max(20) })
const ItemId = z.object({ id: z.uuid() })
const UpdateItem = z.object({ id: z.uuid(), name: z.string().max(20) })

/** Items that can be made, read, renamed and deleted. With planted: true, renaming a deleted item crashes */
function items({ planted = false } = {}) {
  // A deleted item stays as a tombstone, with its name gone
  const store = new Map<string, { name: string | null }>()
  const live = (id: string) => {
    const item = store.get(id)
    if (!item || item.name === null) throw new HttpError(404)
    return item
  }
  return [
    zz.endpoint('items.create', CreateItem, (input) => {
      const id = crypto.randomUUID()
      store.set(id, { name: CreateItem.parse(input).name })
      return { id }
    }),
    zz.endpoint('items.get', ItemId, (input) => live(ItemId.parse(input).id)),
    zz.endpoint('items.update', UpdateItem, (input) => {
      const { id, name } = UpdateItem.parse(input)
      const item = planted ? store.get(id) : live(id)
      if (!item) throw new HttpError(404)
      // Planted: a tombstone's name is null
      return { id, name: `${item.name!.trim()} → ${name}` }
    }),
    zz.endpoint('items.delete', ItemId, (input) => {
      live(ItemId.parse(input).id).name = null
      return { deleted: true }
    }),
  ]
}

describe('zz.checkChains', () => {
  test('finds a crash only a chain of calls reaches, with no flow written, simplified to the calls it needs', async () => {
    const error = await zz.checkChains(items({ planted: true })).then(
      () => undefined,
      (e: unknown) => e,
    )
    expect(error).toBeInstanceOf(CheckFailure)
    const failure = error as CheckFailure
    expect(failure.message).toMatch(/\nitems\.update crashed on valid input, at step 3\n/)
    // The run's last call, of the endpoint whose runs found it, never ran: the report stops at the failure
    const steps = (failure.input as { steps: { endpoint: string }[] }).steps.map((step) => step.endpoint)
    expect(steps.slice(0, 3)).toEqual(['items.create', 'items.delete', 'items.update'])
    expect(failure.message).not.toMatch(/\n {2}4\. /)
  })

  test('reports how far calls got past "not found", as single calls and in chains', async () => {
    const report = await zz.checkChains(items(), { numRuns: 50, seed: 1 })
    const get = report.endpoints.find((e) => e.name === 'items.get')!
    expect(get.pastNotFound.singleCalls).toBe(0)
    expect(get.pastNotFound.chains).toBeGreaterThan(0.5)
    // Across the endpoints that take ids, leaving out ones that make them, which never stop at "not found"
    expect(report.pastNotFound.singleCalls).toBe(0)
    expect(report.pastNotFound.chains).toBeGreaterThan(0.6)
    expect(report.runs.ran).toBeGreaterThan(0)
  })

  test('without the id pool, chains get no further than single calls', async () => {
    const report = await zz.checkChains(items(), { numRuns: 30, seed: 1, idPool: false })
    expect(report.pastNotFound.chains).toBeLessThan(0.05)
  })

  test('reads names like createWidget and getWidgetsPaginated, as tRPC routers often name procedures', async () => {
    const widgets = new Set<string>()
    const Get = z.object({ widgetId: z.uuid() })
    const report = await zz.checkChains(
      [
        zz.endpoint('createWidget', z.object({}), () => {
          const id = crypto.randomUUID()
          widgets.add(id)
          return { id }
        }),
        zz.endpoint('getWidget', Get, (input) => {
          if (!widgets.has(Get.parse(input).widgetId)) throw new HttpError(404)
          return { id: input.widgetId }
        }),
      ],
      { numRuns: 30, seed: 2 },
    )
    expect(report.pastNotFound.chains).toBeGreaterThan(0.5)
  })

  test('tells onEvent about each endpoint, the ids that link them, and every call, for zodzilla/view', async () => {
    const seen: zz.FlowEvent[] = []
    await zz.checkChains(items(), { numRuns: 5, seed: 3, onEvent: (event) => void seen.push(event) })
    const [shape] = seen
    expect(shape).toMatchObject({ type: 'flow', flow: 'chains' })
    const steps = (shape as Extract<zz.FlowEvent, { type: 'flow' }>).steps
    expect(steps.map((s) => [s.endpoint, s.after])).toEqual([
      ['items.create', []],
      ['items.get', [1]],
      ['items.update', [1]],
      ['items.delete', [1]],
    ])
    const calls = seen.filter((event) => event.type === 'step')
    expect(calls.length).toBeGreaterThan(20)
    expect(calls.every((call) => call.flow === 'chains' && call.step >= 1 && call.step <= 4)).toBe(true)
    expect(seen.some((event) => event.type === 'run')).toBe(true)
    expect(seen.at(-1)).toMatchObject({ type: 'done', flow: 'chains', passed: true })
  })

  test('tells onEvent about what failed', async () => {
    const seen: zz.FlowEvent[] = []
    await zz.checkChains(items({ planted: true }), { onEvent: (event) => void seen.push(event) }).catch(() => {})
    expect(seen.find((event) => event.type === 'failure')).toMatchObject({
      flow: 'chains',
      step: 3,
      headline: expect.stringMatching(/^items\.update crashed on valid input/),
      report: expect.stringContaining('Thrown by items.update'),
      replay: expect.stringMatching(/^sequence:/),
    })
    expect(seen.at(-1)).toMatchObject({ type: 'done', passed: false })
  })

  test('says what it needs when no endpoint makes ids another takes', async () => {
    const lonely = zz.endpoint('health.check', z.object({}), () => 'ok')
    await expect(zz.checkChains([lonely])).rejects.toThrow(
      /checkChains needs an endpoint that makes ids and another that takes them/,
    )
  })
})
