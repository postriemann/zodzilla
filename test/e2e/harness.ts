import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Browser, type BrowserContext, type Page, chromium } from 'playwright-core'
import { expect } from 'vitest'
import * as z from 'zod'
import { zz } from '../../src/index.js'
import type { FlowEvent } from '../../src/flow.js'

// The tests drive the Chrome that's installed, rather than one Playwright downloads. ZODZILLA_CHROME can point
// at another
export async function launch(): Promise<Browser> {
  const executablePath = process.env.ZODZILLA_CHROME
  try {
    return await chromium.launch({
      ...(executablePath ? { executablePath } : { channel: 'chrome' }),
      headless: true,
      args: ['--hide-scrollbars', '--font-render-hinting=none'],
    })
  } catch (error) {
    throw new Error(
      `The view's end-to-end tests need Google Chrome installed, or ZODZILLA_CHROME set to a Chrome to use. ${String(error).split('\n')[0]}`,
    )
  }
}

/** A page with clipboard access, that keeps a list of any errors it logs or throws */
export async function open(
  browser: Browser,
  url: string,
  viewport = { width: 1440, height: 900 },
  colorScheme: 'dark' | 'light' = 'dark',
): Promise<{ page: Page; context: BrowserContext; errors: string[] }> {
  const context = await browser.newContext({
    viewport,
    colorScheme,
    permissions: ['clipboard-read', 'clipboard-write'],
  })
  // The page shows ⌘ or Ctrl by platform; a Mac's, everywhere, keeps snapshots the same on every machine
  await context.addInitScript(() => Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' }))
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(String(error)))
  page.on('console', (message) => {
    // The view answers a request it turns down with a 4xx, which the page shows, and Chrome logs as well
    if (message.type() === 'error' && !/status of 4\d\d/.test(message.text())) errors.push(message.text())
  })
  await page.goto(url)
  return { page, context, errors }
}

const Item = z.object({ name: z.string().max(20) })
const ItemId = z.object({ id: z.uuid() })
const Update = z.object({ id: z.uuid(), name: z.string().max(20) })

/** Items to make, read and rename, and a list of users. With planted: true, reading an item with a short name crashes */
export function itemsApp({ planted = false, slow = 0 } = {}) {
  const store = new Map<string, string>()
  const wait = () => (slow ? new Promise((resolve) => setTimeout(resolve, slow)) : undefined)
  const notFound = () => Object.assign(new Error('Not found'), { status: 404 })
  return [
    zz.endpoint('items.create', Item, async (input) => {
      await wait()
      const id = crypto.randomUUID()
      store.set(id, Item.parse(input).name)
      return { id }
    }),
    zz.endpoint('items.get', ItemId, async (input) => {
      await wait()
      const name = store.get(ItemId.parse(input).id)
      if (name === undefined) throw notFound()
      if (planted && name.length < 4) throw new TypeError("Cannot read properties of undefined (reading 'trim')")
      return { id: input.id, name }
    }),
    zz.endpoint('items.update', Update, async (input) => {
      await wait()
      if (!store.has(Update.parse(input).id)) throw notFound()
      store.set(input.id, input.name)
      return { id: input.id }
    }),
    zz.endpoint('users.list', z.object({}), () => [{ id: 'u1' }]),
  ]
}

/** A flow over the items: make one, then read it back, which must succeed */
export function makeThenRead(endpoints: readonly zz.Endpoint[], name = 'make then read') {
  const [create, get] = endpoints
  return zz.flow(name, ({ step }) => {
    const item = step(create!, {})
    step(get!, { id: item.id }, { expect: 'success' })
  })
}

/**
 * Events for the snapshot tests, the same every time: a flow that passes, an endpoint checked on its own that
 * never gets past "not found", and a flow that fails and is simplified
 */
export function scriptedEvents(): (
  | FlowEvent
  | { type: 'job'; state: 'running' | 'idle'; check?: string; index?: number; total?: number }
)[] {
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
  const events: ReturnType<typeof scriptedEvents> = []
  const make = { step: 1, endpoint: 'items.create', as: 'owner', expect: 'any' as const, after: [] }
  const read = { step: 2, endpoint: 'items.get', as: 'owner', expect: 'success' as const, after: [1] }
  events.push({ type: 'job', state: 'running', check: 'make then read', index: 1, total: 3 })
  events.push({ type: 'flow', flow: 'make then read', steps: [make, read] })
  for (let run = 1; run <= 4; run++) {
    events.push({ type: 'run', flow: 'make then read', run, shrinking: false })
    events.push({
      type: 'step',
      flow: 'make then read',
      run,
      step: 1,
      kind: 'success',
      ms: 10 + run,
      sent: `{"name":"item ${run}"}`,
      got: `{"id":"${id(run)}"}`,
    })
    events.push({
      type: 'step',
      flow: 'make then read',
      run,
      step: 2,
      kind: 'success',
      ms: 4 + run / 2,
      sent: `{"id":"${id(run)}"}`,
      got: `{"id":"${id(run)}","name":"item ${run}"}`,
    })
  }
  events.push({ type: 'done', flow: 'make then read', passed: true, runs: 4 })
  events.push({ type: 'job', state: 'running', check: 'items.get', index: 2, total: 3 })
  events.push({
    type: 'flow',
    flow: 'items.get',
    steps: [{ step: 1, endpoint: 'items.get', as: 'owner', expect: 'any', after: [] }],
  })
  for (let run = 1; run <= 3; run++) {
    events.push({ type: 'run', flow: 'items.get', run, shrinking: false })
    events.push({
      type: 'step',
      flow: 'items.get',
      run,
      step: 1,
      kind: 'not-found',
      ms: 2 + run,
      sent: `{"id":"${id(90 + run)}"}`,
      got: 'Error: Not found',
      bad: 'invalid',
    })
  }
  events.push({ type: 'done', flow: 'items.get', passed: true, runs: 3 })
  events.push({ type: 'job', state: 'running', check: 'read a renamed item', index: 3, total: 3 })
  const rename = { step: 2, endpoint: 'items.update', as: 'owner', expect: 'any' as const, after: [1] }
  const reread = { step: 3, endpoint: 'items.get', as: 'guest', expect: 'success' as const, after: [1] }
  events.push({ type: 'flow', flow: 'read a renamed item', steps: [make, rename, reread] })
  events.push({ type: 'run', flow: 'read a renamed item', run: 1, shrinking: false })
  events.push({
    type: 'step',
    flow: 'read a renamed item',
    run: 1,
    step: 1,
    kind: 'success',
    ms: 9,
    sent: '{"name":"a"}',
    got: `{"id":"${id(7)}"}`,
  })
  events.push({
    type: 'step',
    flow: 'read a renamed item',
    run: 1,
    step: 2,
    kind: 'success',
    ms: 6,
    sent: `{"id":"${id(7)}","name":""}`,
    got: `{"id":"${id(7)}"}`,
  })
  events.push({
    type: 'step',
    flow: 'read a renamed item',
    run: 1,
    step: 3,
    kind: 'crash',
    ms: 3,
    sent: `{"id":"${id(7)}"}`,
    got: "TypeError: Cannot read properties of undefined (reading 'trim')",
  })
  for (let run = 2; run <= 4; run++) {
    events.push({ type: 'run', flow: 'read a renamed item', run, shrinking: true })
    events.push({
      type: 'step',
      flow: 'read a renamed item',
      run,
      step: 1,
      kind: 'success',
      ms: 5,
      sent: '{"name":""}',
      got: `{"id":"${id(8)}"}`,
    })
  }
  const report = [
    'read a renamed item step 3 (items.get as guest) crashed on valid input',
    '',
    `  1. items.create  as owner  {"name":""}   made up: name`,
    `                            success  {"id":"${id(8)}"}`,
    `  2. items.update  as owner  {"id":"${id(8)}","name":""}   made up: name`,
    `                            success  {"id":"${id(8)}"}`,
    `✗ 3. items.get     as guest  {"id":"${id(8)}"}`,
    "                            crash  TypeError: Cannot read properties of undefined (reading 'trim')",
    '',
    '  found            on run 1, then simplified 3 times',
    "  rerun just this  replay: 'flow:42:0:0*3'",
    '',
    "Thrown by items.get: TypeError: Cannot read properties of undefined (reading 'trim')",
  ].join('\n')
  events.push({
    type: 'failure',
    flow: 'read a renamed item',
    step: 3,
    headline: 'read a renamed item step 3 (items.get as guest) crashed on valid input',
    report,
    replay: 'flow:42:0:0*3',
    plan: { format: 'zodzilla-flow-plan', version: 1, flow: 'read a renamed item', steps: [] },
    error: {
      name: 'TypeError',
      message: 'Cannot read properties of undefined (reading "…")',
      frame: 'at get (src/items.ts:41:22)',
    },
    trace: [
      {
        step: 1,
        endpoint: 'items.create',
        as: 'owner',
        expect: 'any',
        kind: 'success',
        sent: { name: '' },
        got: { id: id(8) },
        ms: 5,
        madeUp: ['name'],
        failed: false,
      },
      {
        step: 2,
        endpoint: 'items.update',
        as: 'owner',
        expect: 'any',
        kind: 'success',
        sent: { id: id(8), name: '' },
        got: { id: id(8) },
        ms: 4,
        madeUp: ['name'],
        pooled: [{ field: 'id', step: 1 }],
        failed: false,
      },
      {
        step: 3,
        endpoint: 'items.get',
        as: 'guest',
        expect: 'success',
        kind: 'crash',
        sent: { id: id(8) },
        got: { error: "TypeError: Cannot read properties of undefined (reading 'trim')" },
        ms: 3,
        madeUp: [],
        failed: true,
      },
    ],
  })
  events.push({ type: 'done', flow: 'read a renamed item', passed: false, runs: 1 })
  events.push({ type: 'job', state: 'idle' })
  return events
}

/** Waits for the page to settle: no highlight still fading, no toast, the pointer out of the way */
export async function settle(page: Page) {
  await page.mouse.move(0, 0)
  await page.addStyleTag({
    content:
      '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }',
  })
  await page.waitForTimeout(700)
}

const here = dirname(fileURLToPath(import.meta.url))
const updating = () =>
  process.env.UPDATE_SCREENSHOTS === '1' || process.argv.includes('-u') || process.argv.includes('--update')

/**
 * Compares a screenshot with the baseline for this platform, allowing a little difference for anti-aliasing.
 * Fonts render differently on each platform, so baselines are kept per platform, and one without a baseline
 * skips the comparison, saying so. -u, or UPDATE_SCREENSHOTS=1, writes new baselines
 */
export async function matchScreenshot(page: Page, name: string) {
  await settle(page)
  const actual = await page.screenshot({ fullPage: false })
  const dir = join(here, '__screenshots__', process.platform)
  const baseline = join(dir, `${name}.png`)
  if (!existsSync(baseline) && !updating() && process.env.CI) {
    // A baseline written on CI would be thrown away with the runner, so it's only reported
    console.warn(`zodzilla e2e: no ${process.platform} baseline for ${name}, so its screenshot wasn't compared`)
    return
  }
  if (updating() || !existsSync(baseline)) {
    if (!updating()) {
      console.warn(
        `zodzilla e2e: no ${process.platform} baseline for ${name}, so it was written. Check it in, if it looks right`,
      )
    }
    mkdirSync(dir, { recursive: true })
    writeFileSync(baseline, actual)
    return
  }
  const result = await compare(page, readFileSync(baseline), actual)
  if (result.ratio > 0.002) {
    const out = join(here, '__screenshots__', 'failed')
    mkdirSync(out, { recursive: true })
    writeFileSync(join(out, `${name}.actual.png`), actual)
    writeFileSync(join(out, `${name}.diff.png`), Buffer.from(result.diff, 'base64'))
    expect.fail(
      `${name} looks different from its baseline: ${(result.ratio * 100).toFixed(2)}% of pixels changed. ` +
        `See test/e2e/__screenshots__/failed/${name}.actual.png and .diff.png, and run with -u if the change is meant`,
    )
  }
}

/** The share of pixels that differ between two PNGs, and an image of where, compared in the browser */
async function compare(page: Page, expected: Buffer, actual: Buffer): Promise<{ ratio: number; diff: string }> {
  const scratch = await page.context().newPage()
  try {
    return await scratch.evaluate(
      async ([a, b]) => {
        const load = async (data: string) => {
          const img = new Image()
          img.src = `data:image/png;base64,${data}`
          await img.decode()
          return img
        }
        const [ia, ib] = await Promise.all([load(a), load(b)])
        if (ia.width !== ib.width || ia.height !== ib.height) return { ratio: 1, diff: '' }
        const canvas = (img: HTMLImageElement) => {
          const c = document.createElement('canvas')
          c.width = img.width
          c.height = img.height
          const ctx = c.getContext('2d')!
          ctx.drawImage(img, 0, 0)
          return ctx.getImageData(0, 0, img.width, img.height)
        }
        const da = canvas(ia),
          db = canvas(ib)
        const out = document.createElement('canvas')
        out.width = ia.width
        out.height = ia.height
        const octx = out.getContext('2d')!
        const diff = octx.createImageData(ia.width, ia.height)
        let changed = 0
        for (let i = 0; i < da.data.length; i += 4) {
          const delta = Math.max(
            Math.abs(da.data[i]! - db.data[i]!),
            Math.abs(da.data[i + 1]! - db.data[i + 1]!),
            Math.abs(da.data[i + 2]! - db.data[i + 2]!),
          )
          const off = delta > 32
          if (off) changed++
          diff.data[i] = off ? 255 : da.data[i]! / 4
          diff.data[i + 1] = off ? 0 : da.data[i + 1]! / 4
          diff.data[i + 2] = off ? 80 : da.data[i + 2]! / 4
          diff.data[i + 3] = 255
        }
        octx.putImageData(diff, 0, 0)
        return { ratio: changed / (da.data.length / 4), diff: out.toDataURL('image/png').split(',')[1]! }
      },
      [expected.toString('base64'), actual.toString('base64')] as const,
    )
  } finally {
    await scratch.close()
  }
}
