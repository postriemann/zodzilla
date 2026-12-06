import { readFileSync } from 'node:fs'
import type { Browser, BrowserContext, Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest'
import * as z from 'zod'
import { zz } from '../../src/index.js'
import { type View, type ViewChecks, view } from '../../src/view.js'
import { itemsApp, launch, makeThenRead, open } from './harness.js'

let browser: Browser
let live: View | undefined
let context: BrowserContext | undefined
let errors: string[] = []

beforeAll(async () => {
  browser = await launch()
})
afterAll(async () => {
  await browser?.close()
})
afterEach(async () => {
  await context?.close()
  context = undefined
  await live?.close()
  live = undefined
  // Every test also checks the page logged and threw nothing
  expect(errors, errors.join('\n')).toEqual([])
})

async function start(checks?: ViewChecks, viewport?: { width: number; height: number }): Promise<Page> {
  live = await view(checks ? { checks } : {})
  const opened = await open(browser, live.url, viewport)
  errors = opened.errors
  context = opened.context
  return opened.page
}

const actors = { owner: {}, guest: {} }
// slow keeps each call a few milliseconds, so a test can see a check running before it finishes
const checks = ({ slow = 0 } = {}): ViewChecks => {
  const endpoints = itemsApp({ slow })
  return {
    flows: [makeThenRead(endpoints), makeThenRead(itemsApp({ planted: true, slow }), 'read whatever was made')],
    endpoints,
    options: { actors, numRuns: 15 },
  }
}
const sidebar = (page: Page) => page.locator('aside.side')
const status = (page: Page) => page.locator('.pagehead .status').textContent()
const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText())
const pick = (page: Page, name: string) => sidebar(page).getByLabel(`Select ${name}`, { exact: true }).check()
const results = (page: Page) => page.locator('#results tbody tr')
const nav = (page: Page, name: RegExp | string) => page.locator('#pages').getByRole('button', { name })
/** A row's own buttons show on hover or focus, as a person would find them */
async function rowAction(page: Page, row: string, name: string) {
  await sidebar(page).locator('.row', { hasText: row }).first().hover()
  await sidebar(page).getByRole('button', { name, exact: true }).click()
}

/** Runs the planted flow from the page, and waits for its failure */
async function failOnce(page: Page) {
  await pick(page, 'read whatever was made')
  await page.locator('#run').click()
  await expect.poll(() => page.locator('#pages .count.bad').textContent(), { timeout: 30_000 }).toBe('1')
}

describe('with nothing to run', () => {
  test('says what to do, and shows checks run elsewhere as they come in', async () => {
    const page = await start()
    await expect.poll(() => page.locator('h1').textContent()).toBe('Waiting for a check to start')
    expect(await page.locator('link[rel="icon"]').count()).toBe(2)
    await zz.checkFlow(makeThenRead(itemsApp()), { numRuns: 5, onEvent: live!.onEvent })
    await expect.poll(() => results(page).count()).toBe(1)
    expect(await results(page).textContent()).toMatch(/PASSED.*make then read/)
  })
})

describe('the sidebar', () => {
  test('lists flows, and endpoints in groups, with a filter', async () => {
    const page = await start(checks())
    await expect.poll(() => sidebar(page).locator('.row').count()).toBe(6)
    expect(await sidebar(page).locator('.group .name').allTextContents()).toEqual(['items', 'users'])
    await page.locator('#q').fill('get')
    await expect.poll(() => sidebar(page).locator('.row .name').allTextContents()).toEqual(['get'])
    await page.locator('#q').fill('nothing like this')
    await expect.poll(() => sidebar(page).textContent()).toMatch(/Nothing matches/)
  })

  test('a group folds, and its box picks every endpoint in it', async () => {
    const page = await start(checks())
    const group = sidebar(page).locator('.group', { hasText: 'items' })
    await group.getByRole('checkbox').check()
    await expect.poll(() => page.locator('.selbar .count').textContent()).toBe('3 selected')
    await group.getByRole('button').click()
    await expect.poll(() => group.getByRole('button').getAttribute('aria-expanded')).toBe('false')
    await expect.poll(() => sidebar(page).locator('.row.endpoint').count()).toBe(1)
  })

  test('the Run button says what it will run, and how', async () => {
    const page = await start(checks())
    const run = page.locator('#run')
    expect(await run.textContent()).toBe('Pick checks to run')
    expect(await run.isDisabled()).toBe(true)
    await pick(page, 'make then read')
    await pick(page, 'items.get')
    await pick(page, 'items.create')
    await expect.poll(() => run.textContent()).toBe('Run 1 flow and 2 endpoints')
    await page.getByRole('button', { name: 'As chains' }).click()
    await expect.poll(() => run.textContent()).toBe('Run 1 flow and 2 endpoints as chains')
    expect(await page.locator('#help').textContent()).toMatch(/run together, in random chains/)
  })

  test('what you pick, and how, is kept for next time', async () => {
    const page = await start(checks())
    await pick(page, 'items.get')
    await page.getByRole('button', { name: 'As chains' }).click()
    await page.getByLabel('More runs').click()
    await page.reload()
    await expect.poll(() => sidebar(page).getByLabel('Select items.get', { exact: true }).isChecked()).toBe(true)
    expect(await page.getByRole('button', { name: 'As chains', exact: true }).getAttribute('aria-pressed')).toBe('true')
    expect(await page.locator('#numruns').inputValue()).toBe('60')
  })
})

describe('running checks', () => {
  test('a check picked on its own opens as it runs, and passes', async () => {
    const page = await start(checks())
    await pick(page, 'make then read')
    await page.locator('#run').click()
    await expect.poll(() => page.evaluate(() => location.hash)).toBe('#check/make%20then%20read')
    await expect.poll(() => status(page), { timeout: 30_000 }).toBe('PASSED')
    expect(await page.locator('#graph .node').count()).toBe(2)
    expect(
      await sidebar(page).locator('.row', { hasText: 'make then read' }).locator('.dot').getAttribute('class'),
    ).toBe('dot passed')
    expect(await page.title()).toBe('zodzilla live')
  })

  test('a row’s ▶ runs just that check, and Run again reruns it', async () => {
    const page = await start(checks({ slow: 15 }))
    await rowAction(page, 'make then read', 'Run make then read')
    await expect.poll(() => status(page), { timeout: 30_000 }).toBe('PASSED')
    await page.getByRole('button', { name: 'Run again' }).click()
    await expect.poll(() => status(page), { timeout: 30_000 }).toBe('RUNNING')
    await expect.poll(() => status(page), { timeout: 30_000 }).toBe('PASSED')
  })

  test('endpoints run one at a time fill in the results, with a hint when none succeeded', async () => {
    const page = await start(checks())
    await pick(page, 'items.get')
    await pick(page, 'users.list')
    await page.locator('#run').click()
    await expect.poll(() => results(page).count(), { timeout: 30_000 }).toBe(2)
    await page.getByRole('button', { name: 'Sort by check' }).click()
    await expect.poll(() => results(page).locator('td.name').allTextContents()).toEqual(['items.get', 'users.list'])
    await page.getByRole('button', { name: 'Sort by check' }).click()
    await expect.poll(() => results(page).locator('td.name').allTextContents()).toEqual(['users.list', 'items.get'])
    await results(page).filter({ hasText: 'items.get' }).click()
    await expect
      .poll(() => page.locator('.notice').textContent())
      .toMatch(/No call succeeded\. Every call came back not found/)
  })

  test("a check's calls can be filtered by how they were sorted, and each opens to show what it sent", async () => {
    const page = await start(checks())
    await rowAction(page, 'get', 'Run items.get')
    await expect.poll(() => status(page), { timeout: 30_000 }).toBe('PASSED')
    const calls = page.locator('.calls tbody tr')
    await page
      .locator('.callbar')
      .getByRole('button', { name: /^not-found/ })
      .click()
    await expect.poll(async () => (await calls.allTextContents()).every((row) => row.includes('NOT FOUND'))).toBe(true)
    await calls.first().click()
    await expect.poll(() => page.locator('.calls tr.more').textContent()).toMatch(/^sent\{"id":/)
  })

  test("a wide graph scrolls, and stays where it's scrolled while calls come in and after", async () => {
    // Each update takes the id the step before it returned, so the graph is a long line, wider than its box
    const [create, , update] = itemsApp({ slow: 10 }) as zz.Endpoint[]
    const chain = zz.flow('rename and rename again', ({ step }) => {
      let last = step(create!, {})
      for (let i = 0; i < 5; i++) last = step(update!, { id: last.id })
    })
    const page = await start({ flows: [chain], options: { numRuns: 40 } })
    await pick(page, 'rename and rename again')
    await page.locator('#run').click()
    // The page redraws every frame while calls come in, so each look at a box finds and reads it in one go, as a
    // locator's two steps could land either side of a redraw
    const scroll = (selector: string, to?: { left?: number; top?: number }) =>
      page.evaluate(
        ([selector, to]) => {
          const box = document.querySelector(selector as string)!
          if (to)
            Object.assign(
              box,
              to.left === undefined ? {} : { scrollLeft: to.left },
              to.top === undefined ? {} : { scrollTop: to.top },
            )
          return { left: box.scrollLeft, top: box.scrollTop, wide: box.scrollWidth > box.clientWidth }
        },
        [selector, to] as const,
      )
    await expect.poll(async () => (await scroll('#graph')).wide).toBe(true)
    // While calls are still coming in
    await scroll('#graph', { left: 400 })
    await page.waitForTimeout(400)
    expect((await scroll('#graph')).left).toBe(400)
    await expect.poll(() => status(page), { timeout: 30_000 }).toBe('PASSED')
    // And once they've stopped, past the page's own redraws
    await scroll('#graph', { left: 250 })
    await page.waitForTimeout(2_500)
    expect((await scroll('#graph')).left).toBe(250)
    // The calls keep their place too
    await scroll('.calls', { top: 120 })
    await page.waitForTimeout(1_500)
    expect((await scroll('.calls')).top).toBe(120)
  })

  test('a crash on bad input shows as that, not as what the good input got back', async () => {
    // Good input finds nothing, a 404; bad input crashes it
    const Id = z.object({ id: z.uuid() })
    const remove = zz.endpoint('items.remove', Id, (input) => {
      if (!Id.safeParse(input).success) throw new TypeError('Cannot read the id')
      throw Object.assign(new Error('No such item'), { status: 404 })
    })
    const page = await start({ endpoints: [remove], options: { numRuns: 5 } })
    await pick(page, 'items.remove')
    await page.locator('#run').click()
    await expect.poll(() => status(page), { timeout: 30_000 }).toBe('FAILED')
    // Its calls count the bad input too, so the crash shows
    expect(await page.locator('.calls td .k-pill').allTextContents()).toEqual(['NOT FOUND', 'BAD: CRASH'])
    await nav(page, /Overview/).click()
    await expect.poll(() => results(page).count()).toBe(1)
    expect(await results(page).locator('.mix').getAttribute('title')).toBe(
      'Good input: 1 not-found\nBad input: 1 crash',
    )
    expect(await page.locator('.issue .hl').textContent()).toBe('TypeError: Cannot read the id')
    await page.locator('.issue').click()
    await expect.poll(() => page.locator('.tstep.failed summary .kind').textContent()).toBe('CRASH ON BAD INPUT')
  })

  test('Stop stops after the check that is running', async () => {
    const endpoints = itemsApp({ slow: 30 })
    const page = await start({
      flows: [makeThenRead(endpoints), makeThenRead(endpoints, 'again')],
      options: { numRuns: 200 },
    })
    await pick(page, 'make then read')
    await pick(page, 'again')
    await page.locator('#run').click()
    await page.locator('#stop').click()
    await expect.poll(() => page.locator('#stop').isHidden(), { timeout: 60_000 }).toBe(true)
    expect(await results(page).count()).toBe(1)
  })
})

describe('failures', () => {
  test('have a page of their own, with a trace of the steps, and what each sent and got back', async () => {
    const page = await start(checks())
    await failOnce(page)
    expect(await page.title()).toBe('✗ 1 · zodzilla live')
    await nav(page, /Failures/).click()
    await expect.poll(() => page.locator('.issue').count()).toBe(1)
    expect(await page.locator('.issue').textContent()).toMatch(/^Crash/)
    // The failing step opens by itself, with what it sent and the error it got back
    const failing = page.locator('.tstep.failed')
    expect(await failing.getAttribute('open')).toBe('')
    expect(await failing.textContent()).toMatch(/items\.get as owner, expects success.*CRASH/)
    expect(await failing.locator('.json').nth(1).textContent()).toMatch(
      /"error": "TypeError: Cannot read properties of undefined/,
    )
    // The step before it opens on a click
    await page.locator('.tstep').first().locator(':scope > summary').click()
    await expect.poll(() => page.locator('.tstep').first().getAttribute('open')).toBe('')
    expect(await page.locator('.errorbox').textContent()).toMatch(/Thrown by items\.get: TypeError/)
    expect(await page.locator('pre.report').textContent()).toMatch(
      /^read whatever was made step 2 \(items\.get as owner\) crashed/,
    )
  })

  test('copy for an agent, as a test, or as a command to rerun it', async () => {
    const page = await start(checks())
    await failOnce(page)
    await nav(page, /Failures/).click()
    await page.getByRole('button', { name: 'Copy for agent' }).click()
    await expect.poll(() => clipboard(page)).toMatch(/^## zodzilla found a failure/)
    const forAgent = await clipboard(page)
    expect(forAgent).toMatch(/ZODZILLA_REPLAY='read whatever was made=flow:/)
    expect(forAgent).toMatch(/### Trace, as data\n\n.*\n\n```json\n\[/)
    await page.getByRole('button', { name: 'Copy as test' }).click()
    await expect
      .poll(() => clipboard(page))
      .toMatch(/zz\.checkFlow\(readWhateverWasMade, \{\n {4}actors,\n {4}examples: \[\{"format":"zodzilla-flow-plan"/)
    await page.getByRole('button', { name: 'Copy replay command' }).click()
    await expect
      .poll(() => clipboard(page))
      .toMatch(/^ZODZILLA_REPLAY='read whatever was made=flow:[^']+' npx vitest run$/)
    await page.getByRole('button', { name: 'Copy replay', exact: true }).click()
    await expect.poll(() => clipboard(page)).toMatch(/^flow:/)
    await page.getByRole('button', { name: 'Copy plan' }).click()
    await expect.poll(() => clipboard(page)).toMatch(/zodzilla-flow-plan/)
  })

  test('show on the overview and on their check, link to each other, and rerun', async () => {
    const page = await start(checks({ slow: 15 }))
    await failOnce(page)
    await expect.poll(() => status(page), { timeout: 30_000 }).toBe('FAILED')
    await page.getByRole('button', { name: 'Open in Failures ›' }).click()
    await expect.poll(() => page.evaluate(() => location.hash)).toMatch(/^#failures\//)
    await page.locator('dl.facts').getByRole('button', { name: 'read whatever was made' }).click()
    await expect.poll(() => page.locator('h1').textContent()).toBe('read whatever was made')
    await nav(page, 'Overview').click()
    await page.getByRole('button', { name: 'Rerun 1 failed' }).click()
    await expect.poll(() => status(page), { timeout: 30_000 }).toBe('RUNNING')
    await expect.poll(() => status(page), { timeout: 30_000 }).toBe('FAILED')
  })
})

describe('exporting', () => {
  test('Export JSON downloads every check, its failures and their traces, for an agent', async () => {
    const page = await start(checks())
    await pick(page, 'read whatever was made')
    await pick(page, 'make then read')
    await page.locator('#run').click()
    await expect.poll(() => results(page).count(), { timeout: 30_000 }).toBe(2)
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#exportjson').click()])
    expect(download.suggestedFilename()).toMatch(/^zodzilla-results-.*\.json$/)
    const exported = JSON.parse(readFileSync((await download.path())!, 'utf8'))
    expect(exported.format).toBe('zodzilla-view-export')
    const byName = Object.fromEntries(exported.checks.map((c: { name: string }) => [c.name, c]))
    expect(byName['make then read'].status).toBe('passed')
    expect(byName['read whatever was made'].status).toBe('failed')
    expect(byName['read whatever was made'].failures[0].report).toMatch(/Thrown by items\.get/)
    expect(byName['read whatever was made'].failures[0].trace).toHaveLength(2)
    await page.evaluate(() => navigator.clipboard.writeText(''))
    await page.locator('#copyjson').click()
    await expect.poll(() => clipboard(page)).toMatch(/zodzilla-view-export/)
    expect(JSON.parse(await clipboard(page)).checks).toHaveLength(2)
  })
})

describe('flows and endpoints', () => {
  const endpointRows = (page: Page) => page.locator('#endpoint-table tbody tr.ep')

  test('Endpoints lists each endpoint with the ids it takes and makes, filters them, and runs the picked', async () => {
    const page = await start(checks())
    await nav(page, /Endpoints/).click()
    await expect.poll(() => page.evaluate(() => location.hash)).toBe('#endpoints')
    await expect.poll(() => endpointRows(page).count()).toBe(4)
    const row = (name: string) => endpointRows(page).filter({ has: page.getByLabel(`Select ${name}`, { exact: true }) })
    expect(await row('items.create').locator('.idchip.makes').allTextContents()).toEqual(['item'])
    expect(await row('items.get').locator('.idchip.takes').allTextContents()).toEqual(['item'])
    // Words match names, fields and kinds of id, and Escape clears them
    const filter = page.getByLabel('Filter endpoints')
    await filter.fill('name item')
    await expect.poll(() => endpointRows(page).count()).toBe(2)
    expect(await filter.evaluate((input) => input === document.activeElement)).toBe(true)
    await filter.press('Escape')
    await expect.poll(() => endpointRows(page).count()).toBe(4)
    // Picking in the table picks in the sidebar too, and its button runs what's picked
    await page.locator('#endpoint-table').getByLabel('Select items.get', { exact: true }).check()
    await expect.poll(() => sidebar(page).getByLabel('Select items.get', { exact: true }).isChecked()).toBe(true)
    await page.getByRole('button', { name: 'Run 1 one at a time' }).click()
    await expect.poll(() => page.evaluate(() => location.hash)).toBe('#check/items.get')
    await expect.poll(() => status(page), { timeout: 30_000 }).toBe('PASSED')
    await nav(page, /Endpoints/).click()
    await expect.poll(() => row('items.get').locator('.status').textContent()).toBe('PASSED')
    await page
      .getByRole('group', { name: 'Status' })
      .getByRole('button', { name: /Passed/ })
      .click()
    await expect.poll(() => endpointRows(page).count()).toBe(1)
  })

  test('a check opens before it runs, with its steps, their input, and what makes the ids it takes', async () => {
    const page = await start(checks())
    // Clicking a row opens it; only its box picks it
    await sidebar(page).locator('.row', { hasText: 'make then read' }).first().click()
    await expect.poll(() => page.evaluate(() => location.hash)).toBe('#check/make%20then%20read')
    expect(await sidebar(page).getByLabel('Select make then read', { exact: true }).isChecked()).toBe(false)
    expect(await status(page)).toBe('NOT RUN')
    expect(await page.locator('.crumbs').textContent()).toBe('Flows/make then read')
    await expect.poll(() => page.locator('#graph .node').count()).toBe(2)
    await page.getByRole('button', { name: 'Step 2, items.get' }).click()
    const step = page.getByRole('complementary', { name: 'Step 2' })
    await expect.poll(() => step.locator('dd').first().textContent()).toBe('step 1 › id')
    await step.getByRole('button', { name: 'About items.get ›' }).click()
    await expect.poll(() => page.evaluate(() => location.hash)).toBe('#check/items.get')
    expect(await page.locator('.notice').textContent()).toMatch(/It takes ids: id \(item\)/)
    await page.getByRole('complementary', { name: 'Links' }).getByRole('button', { name: 'items.create' }).click()
    await expect.poll(() => page.evaluate(() => location.hash)).toBe('#check/items.create')
    await page.keyboard.press('Escape')
    await expect.poll(() => page.evaluate(() => location.hash)).toBe('#endpoints')
  })

  test('New flow from here makes the ids an endpoint takes first, and the flow runs', async () => {
    const page = await start(checks())
    await sidebar(page).locator('.row', { hasText: 'update' }).first().click()
    await page.getByRole('button', { name: 'New flow from here' }).click()
    await expect.poll(() => page.locator('#flowname').inputValue()).toBe('reach items.update')
    expect(await page.locator('.gnode').evaluateAll((nodes) => nodes.map((n) => n.getAttribute('aria-label')))).toEqual(
      ['Step 1, items.create', 'Step 2, items.update'],
    )
    expect(
      await page.locator('.gnode', { hasText: 'items.update' }).locator('.grow[data-field="id"] .gval').textContent(),
    ).toBe('← step 1')
    await page.getByRole('button', { name: 'Save and run' }).click()
    await expect.poll(() => status(page), { timeout: 30_000 }).toBe('PASSED')
    await nav(page, /Flows/).click()
    const card = page.getByRole('region', { name: 'reach items.update' })
    expect(await card.locator('.tag').textContent()).toBe('made here')
    expect(await card.getByRole('listitem').count()).toBe(2)
  })

  test('Flows shows each flow’s steps, and a flow from code is edited as a copy', async () => {
    const page = await start(checks())
    await page.keyboard.press('g')
    await page.keyboard.press('l')
    await expect.poll(() => page.evaluate(() => location.hash)).toBe('#flows')
    const card = page.getByRole('region', { name: 'make then read', exact: true })
    expect(await card.locator('.tag').textContent()).toBe('code')
    expect(await card.getByRole('listitem').allTextContents()).toEqual([
      '1items.createas owner',
      '2items.getas ownerSUCCESS← 1',
    ])
    await card.getByRole('button', { name: 'Edit a copy of make then read' }).click()
    await expect.poll(() => page.locator('#flowname').inputValue()).toBe('make then read copy')
    expect(
      await page.locator('.gnode', { hasText: 'items.get' }).locator('.grow[data-field="id"] .gval').textContent(),
    ).toBe('← step 1')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(() => sidebar(page).locator('.row', { hasText: 'make then read copy' }).count()).toBe(1)
  })
})

describe('the command palette', () => {
  test('⌘K finds a check, opens it with ↵ and runs it with ⌘↵, and finds actions', async () => {
    const page = await start(checks())
    await page.keyboard.press('Meta+k')
    await page.keyboard.type('mkthenrd')
    await expect
      .poll(() => page.locator('[role="option"][aria-selected="true"]').textContent())
      .toMatch(/make then read/)
    await page.keyboard.press('Enter')
    await expect.poll(() => page.evaluate(() => location.hash)).toBe('#check/make%20then%20read')
    expect(await status(page)).toBe('NOT RUN')
    await page.keyboard.press('Meta+k')
    await page.keyboard.type('mkthenrd')
    await page.keyboard.press('Meta+Enter')
    await expect.poll(() => status(page), { timeout: 30_000 }).toBe('PASSED')
    await page.keyboard.press('Meta+k')
    await page.keyboard.type('go to fail')
    await page.keyboard.press('Enter')
    await expect.poll(() => page.evaluate(() => location.hash)).toBe('#failures')
    await page.locator('#openpalette').click()
    await page.keyboard.press('Escape')
    expect(await page.locator('#overlay').isHidden()).toBe(true)
  })
})

describe('the flow editor', () => {
  const node = (page: Page, endpoint: string) => page.locator('.gnode', { hasText: endpoint })
  const steps = (page: Page) =>
    page.locator('.gnode').evaluateAll((nodes) => nodes.map((n) => n.getAttribute('aria-label')))
  const field = (page: Page, endpoint: string, name: string) =>
    node(page, endpoint).locator(`.grow[data-field="${name}"] .gval`).textContent()
  const place = (page: Page, endpoint: string) =>
    node(page, endpoint).evaluate((n) => [(n as HTMLElement).style.left, (n as HTMLElement).style.top])
  /** Drags endpoints from the list onto the canvas, each where it's put */
  async function newFlow(page: Page, name: string, endpoints: [string, number, number][]) {
    await sidebar(page).getByRole('button', { name: '+ New flow' }).click()
    await page.locator('#flowname').fill(name)
    for (const [i, [endpoint, x, y]] of endpoints.entries()) {
      await page
        .getByLabel(`Add ${endpoint}`, { exact: true })
        .dragTo(page.locator('#gcanvas'), { targetPosition: { x, y } })
      await expect.poll(() => page.locator('.gnode').count()).toBe(i + 1)
    }
  }
  /** Drags from one step's ● onto a field of another */
  async function link(page: Page, from: string, to: string, name: string) {
    const a = (await node(page, from).locator('.gport.out').boundingBox())!
    const b = (await node(page, to).locator(`.grow[data-field="${name}"]`).boundingBox())!
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2)
    await page.mouse.down()
    await page.mouse.move(b.x + 30, b.y + b.height / 2, { steps: 8 })
    await page.mouse.up()
  }

  test('builds a flow by dragging endpoints in, linking an id to the step that made one, then saves and runs it', async () => {
    const page = await start(checks())
    await newFlow(page, 'rename what was made', [
      ['items.create', 140, 120],
      ['items.update', 430, 120],
      ['items.get', 430, 330],
    ])
    // The editor takes the whole width
    expect(await sidebar(page).isHidden()).toBe(true)
    expect(await steps(page)).toEqual(['Step 1, items.create', 'Step 2, items.update', 'Step 3, items.get'])
    expect(await field(page, 'items.update', 'id')).toBe('← step 1')
    expect(await field(page, 'items.get', 'id')).toBe('← step 1')
    expect(await page.locator('.gedge').count()).toBe(2)
    await node(page, 'items.update').locator('.gname').click()
    await page.getByLabel('Where step 2’s name comes from', { exact: true }).selectOption('value')
    await page.getByLabel('Step 2’s name', { exact: true }).fill('renamed')
    await page.getByLabel('Step 2’s name', { exact: true }).press('Tab')
    await expect.poll(() => field(page, 'items.update', 'name')).toBe('"renamed"')
    await node(page, 'items.get').locator('.gname').click()
    await page.getByLabel('What step 3 must do').selectOption('success')
    await page.locator('.gcode summary').click()
    await expect
      .poll(() => page.locator('#gcode').textContent())
      .toContain("step(endpoint('items.update'), { id: step1.id, name: 'renamed' }")
    await page.getByRole('button', { name: 'Save and run' }).click()
    await expect.poll(() => status(page), { timeout: 30_000 }).toBe('PASSED')
    expect(await sidebar(page).locator('.row', { hasText: 'rename what was made' }).count()).toBe(1)
  })

  test('links steps by dragging from one to another, refuses a loop, and numbers steps in the order they run', async () => {
    const page = await start(checks())
    await newFlow(page, 'shuffle', [
      ['items.get', 140, 120],
      ['items.create', 430, 120],
    ])
    expect(await steps(page)).toEqual(['Step 1, items.get', 'Step 2, items.create'])
    expect(await field(page, 'items.get', 'id')).toBe('made up')
    // items.get takes from items.create, so runs after it, wherever it sits
    await link(page, 'items.create', 'items.get', 'id')
    await expect.poll(() => steps(page)).toEqual(['Step 1, items.create', 'Step 2, items.get'])
    expect(await field(page, 'items.get', 'id')).toBe('← step 1')
    await link(page, 'items.get', 'items.create', 'name')
    await expect.poll(() => page.locator('#toast').textContent()).toMatch(/That would make a loop/)
    expect(await field(page, 'items.create', 'name')).toBe('made up')
    // Removing the step it took from puts the id back to made up
    await page.getByRole('button', { name: 'Remove step 1', exact: true }).click()
    await expect.poll(() => steps(page)).toEqual(['Step 1, items.get'])
    expect(await field(page, 'items.get', 'id')).toBe('made up')
    expect(await page.locator('.gedge').count()).toBe(0)
  })

  test('says why it can’t save, then edits and deletes a saved flow, which keeps where its steps are', async () => {
    const page = await start(checks())
    await sidebar(page).getByRole('button', { name: '+ New flow' }).click()
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(() => page.locator('.errors').textContent()).toBe('Give the flow a name')
    await page.locator('#flowname').fill('make then read')
    await page.getByLabel('Search endpoints to add').fill('items.create')
    await page.getByLabel('Search endpoints to add').press('Enter')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect
      .poll(() => page.locator('.errors').textContent())
      .toMatch(/A flow in your code is already called "make then read"/)
    await page.locator('#flowname').fill('just make one')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(() => page.locator('.errors').count()).toBe(0)
    const at = await place(page, 'items.create')
    await page.getByRole('button', { name: 'Cancel' }).click()
    await sidebar(page).getByRole('button', { name: 'Edit just make one' }).click()
    await expect.poll(() => page.locator('#flowname').inputValue()).toBe('just make one')
    expect(await place(page, 'items.create')).toEqual(at)
    page.once('dialog', (dialog) => void dialog.accept())
    await page.getByRole('button', { name: 'Delete' }).click()
    await expect.poll(() => sidebar(page).locator('.row', { hasText: 'just make one' }).count()).toBe(0)
  })
})

describe('getting around', () => {
  test('keys: / filters, ? lists shortcuts, g f and Escape move between pages, and Back works', async () => {
    const page = await start(checks())
    await page.locator('main').click()
    await page.keyboard.press('/')
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('q')
    await page.keyboard.press('Escape')
    await page.keyboard.press('?')
    await expect.poll(() => page.getByRole('dialog', { name: 'Keyboard shortcuts' }).isVisible()).toBe(true)
    await page.keyboard.press('Escape')
    await page.keyboard.press('g')
    await page.keyboard.press('f')
    await expect.poll(() => page.evaluate(() => location.hash)).toBe('#failures')
    await page.keyboard.press('Escape')
    await expect.poll(() => page.evaluate(() => location.hash)).toBe('')
    await page.goBack()
    await expect.poll(() => page.locator('h1').textContent()).toBe('Failures')
  })

  test('the theme switches, and is kept', async () => {
    const page = await start(checks())
    const theme = () => page.evaluate(() => document.documentElement.getAttribute('data-theme'))
    expect(await theme()).toBe('dark')
    await page.locator('#theme').click()
    expect(await theme()).toBe('light')
    await page.reload()
    await expect.poll(theme).toBe('light')
  })

  test('a link opens a check, the failures, or a flow to edit, straight away', async () => {
    const page = await start(checks())
    await pick(page, 'make then read')
    await page.locator('#run').click()
    await expect.poll(() => status(page), { timeout: 30_000 }).toBe('PASSED')
    const other = await open(browser, `${live!.url}#check/make%20then%20read`)
    await expect.poll(() => other.page.locator('h1').textContent()).toBe('make then read')
    await other.page.goto(`${live!.url}#failures`)
    await expect.poll(() => other.page.locator('h1').textContent()).toBe('Failures')
    await other.context.close()
    expect(other.errors).toEqual([])
  })

  test('fits a phone, with no sideways scrolling', async () => {
    const page = await start(checks(), { width: 390, height: 844 })
    await pick(page, 'read whatever was made')
    await page.locator('#run').click()
    await expect.poll(() => status(page), { timeout: 30_000 }).toBe('FAILED')
    for (const hash of ['', '#failures', '#new', '#check/read%20whatever%20was%20made']) {
      await page.evaluate((h) => (location.hash = h), hash)
      await page.waitForTimeout(150)
      expect(await page.evaluate(() => document.documentElement.scrollWidth), hash || 'overview').toBeLessThanOrEqual(
        390,
      )
    }
  })
})
