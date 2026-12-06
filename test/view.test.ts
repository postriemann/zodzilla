import { request } from 'node:http'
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
    // The simplified run that fails, step by step, as data a page can draw: what each step sent and got back
    const { trace, error } = failure as Extract<zz.FlowEvent, { type: 'failure' }>
    expect(error).toMatchObject({ name: 'TypeError', message: 'planted' })
    expect(trace).toEqual([
      {
        step: 1,
        endpoint: 'notes.create',
        as: 'anyone',
        expect: 'any',
        kind: 'success',
        sent: { name: '' },
        got: { id: expect.stringMatching(/^[0-9a-f-]{36}$/) },
        ms: expect.any(Number),
        madeUp: ['name'],
        failed: false,
      },
      {
        step: 2,
        endpoint: 'notes.get',
        as: 'anyone',
        expect: 'success',
        kind: 'crash',
        sent: { id: expect.stringMatching(/^[0-9a-f-]{36}$/) },
        got: { error: 'TypeError: planted' },
        ms: expect.any(Number),
        madeUp: [],
        failed: true,
      },
    ])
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

  test("lists the flows and endpoints it was given, with each endpoint's fields and the actors", async () => {
    live = await view({
      checks: { flows: [notes()], endpoints: itemEndpoints(), options: { actors: { owner: {}, guest: {} } } },
    })
    const catalog = await (await fetch(`${live.url}catalog`)).json()
    // A flow comes with its shape, to show before it runs, and as a spec, to copy into the editor
    expect(catalog.flows).toEqual([
      {
        name: 'notes',
        source: 'code',
        editable: false,
        steps: [
          { step: 1, endpoint: 'notes.create', as: 'owner', expect: 'any', after: [] },
          { step: 2, endpoint: 'notes.get', as: 'owner', expect: 'success', after: [1] },
        ],
        spec: {
          name: 'notes',
          steps: [
            { endpoint: 'notes.create', input: {} },
            { endpoint: 'notes.get', expect: 'success', input: { id: { $ref: { step: 1, path: ['id'] } } } },
          ],
        },
      },
    ])
    // An endpoint comes with what it takes and the ids it makes for others, and whether it changes anything
    expect(catalog.endpoints).toEqual([
      {
        name: 'items.create',
        resource: 'item',
        kind: 'write',
        makes: ['item'],
        takes: [],
        fields: [{ name: 'name', type: 'string', optional: false, idLike: false }],
      },
      {
        name: 'items.get',
        resource: 'item',
        kind: 'write',
        makes: [],
        takes: [{ field: 'id', kind: 'item' }],
        fields: [{ name: 'id', type: 'uuid string', optional: false, idLike: true, kind: 'item' }],
      },
    ])
    expect(catalog.actors).toEqual(['owner', 'guest'])
    expect(catalog.running).toBe(false)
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

  test('turns away a page that says its origin is null, as a sandboxed frame does, and stays up', async () => {
    live = await view({ checks: { flows: [notes()] } })
    const token = await tokenOf(live.url)
    const sandboxed = await fetch(`${live.url}stop`, {
      method: 'POST',
      headers: { 'x-zodzilla-token': token, origin: 'null' },
    })
    expect(sandboxed.status).toBe(403)
    expect((await fetch(`${live.url}catalog`)).status).toBe(200)
  })

  test('only answers to its own address, so a site that points its name at loopback gets nothing', async () => {
    live = await view({ checks: { flows: [notes()] } })
    const { port } = new URL(live.url)
    // fetch won't send a Host of its own choosing, which is what a rebound name looks like
    const get = (path: string, host: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        request({ host: '127.0.0.1', port, path, headers: { host } }, (response) => {
          let body = ''
          response.on('data', (chunk) => (body += chunk))
          response.on('end', () => resolve({ status: response.statusCode!, body }))
        })
          .on('error', reject)
          .end()
      })
    for (const path of ['/', '/catalog', '/export.json']) {
      const elsewhere = await get(path, `attacker.example:${port}`)
      expect(elsewhere.status).toBe(403)
      expect(elsewhere.body).not.toMatch(/data-token|notes/)
    }
    expect((await get('/', `localhost:${port}`)).body).toMatch(/data-token/)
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
      error: { name: 'TypeError' },
    })
    expect(check.failures[0].trace.map((t: { kind: string }) => t.kind)).toEqual(['success', 'crash'])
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

describe('making flows in the page', () => {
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
  const spec: zz.FlowSpec = {
    name: 'make then read',
    steps: [
      { endpoint: 'items.create' },
      { endpoint: 'items.get', expect: 'success', input: { id: { $ref: { step: 1, path: ['id'] } } } },
    ],
  }
  const tokenOf = async (url: string) => /data-token="([0-9a-f-]+)"/.exec(await (await fetch(url)).text())![1]!
  const send = (url: string, token: string, path: string, body: unknown) =>
    fetch(url + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-zodzilla-token': token },
      body: JSON.stringify(body),
    })

  test('saves a flow made in the page, lists it, and runs it', async () => {
    live = await view({ checks: { endpoints: itemEndpoints(), options: { numRuns: 4 } } })
    const token = await tokenOf(live.url)
    expect((await send(live.url, token, 'flows', { spec })).status).toBe(200)
    const catalog = await (await fetch(`${live.url}catalog`)).json()
    expect(catalog.flows).toEqual([
      {
        name: 'make then read',
        source: 'page',
        editable: true,
        steps: [
          { step: 1, endpoint: 'items.create', as: 'anyone', expect: 'any', after: [] },
          { step: 2, endpoint: 'items.get', as: 'anyone', expect: 'success', after: [1] },
        ],
        spec,
      },
    ])
    const idle = (seen: zz.FlowEvent[]) => seen.some((event) => (event as { state?: string }).state === 'idle')
    const watching = events(`${live.url}events`, idle)
    await send(live.url, token, 'run', { flows: ['make then read'], endpoints: [] })
    const seen = await watching
    expect(seen.find((event) => event.type === 'done')).toMatchObject({ flow: 'make then read', passed: true })
  })

  test("says what's wrong with a flow it can't save", async () => {
    live = await view({ checks: { flows: [notes()], endpoints: itemEndpoints(), options: { actors: { owner: {} } } } })
    const token = await tokenOf(live.url)
    const bad = await send(live.url, token, 'flows', { spec: { name: 'x', steps: [{ endpoint: 'nope' }] } })
    expect(bad.status).toBe(400)
    expect((await bad.json()).error).toMatch(/step 1 calls nope/)
    const stranger = await send(live.url, token, 'flows', {
      spec: { name: 'x', steps: [{ endpoint: 'items.create', as: 'mallory' }] },
    })
    expect((await stranger.json()).error).toMatch(/x: step 1 is as 'mallory', which isn't one of the actors: owner/)
    const taken = await send(live.url, token, 'flows', { spec: { ...spec, name: 'notes' } })
    expect((await taken.json()).error).toMatch(/A flow in your code is already called "notes"/)
  })

  test('deletes a flow made in the page, but not one from code', async () => {
    live = await view({ checks: { flows: [notes()], endpoints: itemEndpoints() } })
    const token = await tokenOf(live.url)
    await send(live.url, token, 'flows', { spec })
    expect((await send(live.url, token, 'flows/delete', { name: 'make then read' })).status).toBe(200)
    expect((await send(live.url, token, 'flows/delete', { name: 'notes' })).status).toBe(400)
    const catalog = await (await fetch(`${live.url}catalog`)).json()
    expect(catalog.flows.map((f: { name: string }) => f.name)).toEqual(['notes'])
  })

  test('writes a flow made in the page as code', async () => {
    live = await view({ checks: { endpoints: itemEndpoints() } })
    const response = await send(live.url, await tokenOf(live.url), 'flows/code', { spec })
    expect((await response.json()).code).toBe(zz.flowSpecToCode(spec))
  })

  test('keeps flows made in the page in flowsFile, for next time', async () => {
    const file = `${(await import('node:os')).tmpdir()}/zodzilla-flows-${crypto.randomUUID()}.json`
    live = await view({ checks: { endpoints: itemEndpoints(), flowsFile: file } })
    await send(live.url, await tokenOf(live.url), 'flows', { spec })
    await live.close()
    live = await view({ checks: { endpoints: itemEndpoints(), flowsFile: file } })
    const catalog = await (await fetch(`${live.url}catalog`)).json()
    expect(catalog.flows.map((f: { name: string }) => f.name)).toEqual(['make then read'])
    const saved = JSON.parse((await import('node:fs')).readFileSync(file, 'utf8'))
    expect(saved).toEqual({ format: 'zodzilla-flow-specs', version: 1, flows: [spec] })
  })
})
