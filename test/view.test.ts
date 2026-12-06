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
    // The whole report, as the CheckFailure has it, how to rerun it, and the plan to pin
    const full = failure as { report: string; replay: string; plan: zz.FlowPlan }
    expect(full.report).toMatch(/^notes step 2 \(notes\.get\) crashed on valid input\n\n.*✗ 2\. notes\.get/s)
    expect(full.replay).toMatch(/^flow:/)
    expect(full.plan).toMatchObject({ format: 'zodzilla-flow-plan', flow: 'notes' })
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

  test("the page's own script parses, as it's served", async () => {
    live = await view()
    const html = await (await fetch(live.url)).text()
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]!)
    expect(scripts.length).toBeGreaterThan(0)
    // Parsing is all this does: the script only runs in a browser
    for (const script of scripts) expect(() => new Function(script)).not.toThrow()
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

describe('choosing checks in the page', () => {
  let live: View | undefined
  afterEach(async () => {
    await live?.close()
    live = undefined
  })

  const Item = z.object({ name: z.string() })
  const ItemId = z.object({ id: z.uuid() })
  function itemEndpoints() {
    const store = new Set<string>()
    return [
      zz.endpoint('items.create', Item, () => {
        const id = crypto.randomUUID()
        store.add(id)
        return { id }
      }),
      zz.endpoint('items.get', ItemId, (input) => {
        if (!store.has(ItemId.parse(input).id)) throw Object.assign(new Error('Not found'), { status: 404 })
        return { id: input.id }
      }),
    ]
  }

  const tokenOf = async (url: string) => /data-token="([0-9a-f-]+)"/.exec(await (await fetch(url)).text())![1]!
  const run = (url: string, token: string | undefined, body: unknown) =>
    fetch(`${url}run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { 'x-zodzilla-token': token } : {}) },
      body: JSON.stringify(body),
    })

  test('lists the flows and endpoints it was given', async () => {
    live = await view({ checks: { flows: [notes()], endpoints: itemEndpoints() } })
    const catalog = await (await fetch(`${live.url}catalog`)).json()
    expect(catalog).toEqual({
      flows: [
        {
          name: 'notes',
          steps: [
            { step: 1, endpoint: 'notes.create' },
            { step: 2, endpoint: 'notes.get' },
          ],
        },
      ],
      endpoints: [{ name: 'items.create' }, { name: 'items.get' }],
      running: false,
    })
  })

  test('runs the flows you pick, streaming them like any other check', async () => {
    live = await view({ checks: { flows: [notes()], options: { numRuns: 3 } } })
    const token = await tokenOf(live.url)
    const watching = events(`${live.url}events`, (seen) =>
      seen.some((event) => (event as { state?: string }).state === 'idle'),
    )
    expect((await run(live.url, token, { flows: ['notes'], endpoints: [] })).status).toBe(202)
    const seen = await watching
    expect(seen.filter((event) => event.type === 'step')).toHaveLength(6)
    expect(seen.find((event) => event.type === 'done')).toMatchObject({ flow: 'notes', passed: true, runs: 3 })
  })

  test('runs endpoints one at a time, with bad input too, or as chains', async () => {
    live = await view({ checks: { endpoints: itemEndpoints(), options: { numRuns: 4 } } })
    const token = await tokenOf(live.url)
    const idle = (seen: zz.FlowEvent[]) => seen.filter((event) => (event as { state?: string }).state === 'idle').length
    let watching = events(`${live.url}events`, (seen) => idle(seen) >= 1)
    await run(live.url, token, { flows: [], endpoints: ['items.get'], mode: 'single' })
    let seen = await watching
    expect(seen.find((event) => event.type === 'flow')).toMatchObject({ flow: 'items.get' })
    expect(seen.find((event) => event.type === 'step')).toMatchObject({ bad: expect.any(String) })
    watching = events(`${live.url}events`, (seen) => idle(seen) >= 2)
    await run(live.url, token, { flows: [], endpoints: ['items.create', 'items.get'], mode: 'chains' })
    seen = await watching
    expect(seen.filter((event) => event.type === 'flow').at(-1)).toMatchObject({ flow: 'chains of 2 endpoints' })
  })

  test("won't run without the page's token, from another site, or what it wasn't given", async () => {
    live = await view({ checks: { flows: [notes()] } })
    const token = await tokenOf(live.url)
    expect((await run(live.url, undefined, { flows: ['notes'], endpoints: [] })).status).toBe(403)
    const elsewhere = await fetch(`${live.url}run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-zodzilla-token': token, origin: 'https://example.com' },
      body: JSON.stringify({ flows: ['notes'], endpoints: [] }),
    })
    expect(elsewhere.status).toBe(403)
    const unknown = await run(live.url, token, { flows: ['rm -rf'], endpoints: [] })
    expect(unknown.status).toBe(400)
    expect(await unknown.json()).toEqual({ error: 'No flow called "rm -rf"' })
  })

  test('one run at a time', async () => {
    const slow = zz.endpoint('slow.wait', z.object({}), () => new Promise((resolve) => setTimeout(resolve, 20)))
    const waiting = zz.flow('notes', ({ step }) => void step(slow))
    live = await view({ checks: { flows: [waiting], options: { numRuns: 50 } } })
    const token = await tokenOf(live.url)
    expect((await run(live.url, token, { flows: ['notes'], endpoints: [] })).status).toBe(202)
    expect((await run(live.url, token, { flows: ['notes'], endpoints: [] })).status).toBe(409)
  })

  test('finishing from the page closes the view', async () => {
    live = await view({ checks: { flows: [notes()] } })
    const token = await tokenOf(live.url)
    const finished = await fetch(`${live.url}finish`, { method: 'POST', headers: { 'x-zodzilla-token': token } })
    expect(finished.status).toBe(200)
    await live.closed
    live = undefined
  })
})

describe('exporting results as JSON', () => {
  let live: View | undefined
  afterEach(async () => {
    await live?.close()
    live = undefined
  })

  test('gives every check, its steps, and each failure in full, for an agent to debug from', async () => {
    live = await view({ checks: { flows: [notes({ planted: true })], options: { numRuns: 30 } } })
    await zz.checkFlow(notes(), { numRuns: 5, onEvent: live.onEvent })
    await zz.checkFlow(notes({ planted: true }), { onEvent: live.onEvent }).catch(() => {})
    const exported = await (await fetch(`${live.url}export.json`)).json()
    expect(exported).toMatchObject({
      format: 'zodzilla-view-export',
      version: 1,
      about: expect.stringContaining('ZODZILLA_REPLAY'),
    })
    const [check] = exported.checks
    expect(check).toMatchObject({ name: 'notes', kind: 'flow', status: 'failed' })
    expect(check.simplifyingTries).toBeGreaterThan(0)
    const get = check.steps[1]
    expect(get).toMatchObject({ step: 2, endpoint: 'notes.get', expect: 'success', after: [1] })
    // Tries at simplifying the failure aren't counted with the runs
    expect(get.outcomes.crash).toBeLessThanOrEqual(check.runs)
    expect(get.ms.p95).toEqual(expect.any(Number))
    expect(get.recentCalls.length).toBeGreaterThan(0)
    expect(check.failures[0]).toMatchObject({
      step: 2,
      headline: 'notes step 2 (notes.get) crashed on valid input',
      report: expect.stringContaining('Thrown by notes.get'),
      replay: expect.stringMatching(/^flow:/),
      plan: { format: 'zodzilla-flow-plan' },
    })
  })

  test('gives one check, by name', async () => {
    live = await view()
    await zz.checkFlow(notes(), { numRuns: 2, onEvent: live.onEvent })
    const one = await (await fetch(`${live.url}export.json?check=notes`)).json()
    expect(one.checks.map((c: { name: string }) => c.name)).toEqual(['notes'])
    const none = await (await fetch(`${live.url}export.json?check=other`)).json()
    expect(none.checks).toEqual([])
  })
})
