import { afterEach, describe, expect, test } from 'vitest'
import * as z from 'zod'
import { view, type View } from '../src/view.js'
import { zz } from '../src/index.js'

const Name = z.object({ name: z.string() })
const Id = z.object({ id: z.uuid() })

/** Notes that can be made and read. With planted: true, reading one with an empty name crashes */
function notes({ planted = false } = {}) {
  const store = new Map<string, string>()
  const create = zz.endpoint('notes.create', Name, (input) => {
    const id = crypto.randomUUID()
    store.set(id, Name.parse(input).name)
    return { id }
  })
  const get = zz.endpoint('notes.get', Id, (input) => {
    const name = store.get(Id.parse(input).id)
    if (name === undefined) throw Object.assign(new Error('Not found'), { status: 404 })
    if (planted && !name) throw new TypeError('planted')
    return { name }
  })
  return zz.flow('notes', ({ step }) => {
    const note = step(create, {})
    step(get, { id: note.id }, { expect: 'success' })
  })
}

/** Reads server-sent events from `url` until `until` says to stop */
async function events(url: string, until: (events: zz.FlowEvent[]) => boolean): Promise<zz.FlowEvent[]> {
  const response = await fetch(url)
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  const seen: zz.FlowEvent[] = []
  let buffer = ''
  while (!until(seen)) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const blocks = buffer.split('\n\n')
    buffer = blocks.pop()!
    for (const block of blocks) {
      const data = block.split('\n').find((line) => line.startsWith('data: '))
      if (data) seen.push(JSON.parse(data.slice(6)) as zz.FlowEvent)
    }
  }
  await reader.cancel()
  return seen
}

const finished = (seen: zz.FlowEvent[]) => seen.some((event) => event.type === 'done')

describe('onEvent', () => {
  test('tells of the flow, each run, each step, and the end', async () => {
    const seen: zz.FlowEvent[] = []
    await zz.checkFlow(notes(), { numRuns: 10, onEvent: (event) => void seen.push(event) })
    const [first] = seen
    expect(first).toEqual({
      type: 'flow',
      flow: 'notes',
      steps: [
        { step: 1, endpoint: 'notes.create', as: 'anyone', expect: 'any', after: [] },
        { step: 2, endpoint: 'notes.get', as: 'anyone', expect: 'success', after: [1] },
      ],
    })
    expect(seen.filter((event) => event.type === 'run')).toHaveLength(10)
    const steps = seen.filter((event) => event.type === 'step')
    expect(steps).toHaveLength(20)
    expect(steps[1]).toMatchObject({ flow: 'notes', run: 1, step: 2, kind: 'success', ms: expect.any(Number) })
    expect(seen.at(-1)).toEqual({ type: 'done', flow: 'notes', passed: true, runs: 10 })
  })

  test('tells of failures, and marks the runs that simplify one', async () => {
    const seen: zz.FlowEvent[] = []
    await zz.checkFlow(notes({ planted: true }), { onEvent: (event) => void seen.push(event) }).catch(() => {})
    expect(seen.some((event) => event.type === 'run' && event.shrinking)).toBe(true)
    const failure = seen.find((event) => event.type === 'failure')
    expect(failure).toMatchObject({
      flow: 'notes',
      step: 2,
      headline: 'notes step 2 (notes.get) crashed on valid input',
    })
    expect(seen.at(-1)).toMatchObject({ type: 'done', passed: false })
  })

  test("a listener that throws doesn't stop the check", async () => {
    const stats = await zz.checkFlow(notes(), {
      numRuns: 3,
      onEvent: () => {
        throw new Error('listener')
      },
    })
    expect(stats.runs).toBe(3)
  })
})

describe('zodzilla/view', () => {
  let live: View | undefined
  afterEach(async () => {
    await live?.close()
    live = undefined
  })

  test('serves a page on loopback', async () => {
    live = await view()
    expect(live.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/)
    const page = await fetch(live.url)
    expect(page.headers.get('content-type')).toMatch(/^text\/html/)
    expect(await page.text()).toContain('<title>zodzilla live</title>')
  })

  test('streams events to the page as the flow runs', async () => {
    live = await view()
    const watching = events(`${live.url}events`, finished)
    await zz.checkFlow(notes(), { numRuns: 5, onEvent: live.onEvent })
    const seen = await watching
    expect(seen[0]).toMatchObject({ type: 'flow', flow: 'notes' })
    expect(seen.filter((event) => event.type === 'step')).toHaveLength(10)
  })

  test('a page opened later gets what happened before', async () => {
    live = await view()
    await zz.checkFlow(notes(), { numRuns: 2, onEvent: live.onEvent })
    const seen = await events(`${live.url}events`, finished)
    expect(seen.map((event) => event.type)).toEqual(['flow', 'run', 'step', 'step', 'run', 'step', 'step', 'done'])
  })
})
