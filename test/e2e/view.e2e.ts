import { readFileSync } from 'node:fs'
import type { Browser, BrowserContext, Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest'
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
const checks = (planted = false): ViewChecks => {
  const endpoints = itemsApp({ planted })
  return {
    flows: [makeThenRead(endpoints), makeThenRead(itemsApp({ planted: true }), 'read whatever was made')],
    endpoints,
    options: { actors, numRuns: 15 },
  }
}
const sidebar = (page: Page) => page.locator('nav')

describe('with nothing to run', () => {
  test('says what to do, and shows checks run elsewhere as they come in', async () => {
    const page = await start()
    await expect.poll(() => page.locator('h1').textContent()).toBe('Waiting for a check to start')
    expect(await page.locator('link[rel="icon"]').count()).toBe(2)
    await zz.checkFlow(makeThenRead(itemsApp()), { numRuns: 5, onEvent: live!.onEvent })
    await expect.poll(() => page.locator('.results tbody tr').count()).toBe(1)
    expect(await page.locator('.results tbody tr').textContent()).toMatch(/PASSED.*make then read/)
  })
})

describe('the catalog', () => {
  test('lists flows, and endpoints in groups, with a search and the number shown', async () => {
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
    await page.getByLabel('Select make then read').check()
    await page.getByLabel('Select items.get').check()
    await page.getByLabel('Select items.create').check()
    await expect.poll(() => run.textContent()).toBe('Run 1 flow and 2 endpoints')
    await page.getByRole('button', { name: 'As chains' }).click()
    await expect.poll(() => run.textContent()).toBe('Run 1 flow and 2 endpoints as chains')
    expect(await page.locator('#help').textContent()).toMatch(/run together, in random chains/)
  })
})

describe('running checks', () => {
  test('a check picked on its own opens as it runs, and passes', async () => {
    const page = await start(checks())
    await page.getByLabel('Select make then read').check()
    await page.locator('#run').click()
    await expect.poll(() => page.evaluate(() => location.hash)).toBe('#check/make%20then%20read')
    await expect.poll(() => page.locator('.crumbs .status').textContent(), { timeout: 30_000 }).toBe('PASSED')
    expect(await page.locator('#graph .node').count()).toBe(2)
    expect(
      await sidebar(page).locator('.row', { hasText: 'make then read' }).locator('.dot').getAttribute('class'),
    ).toBe('dot passed')
  })

  test('endpoints run one at a time show in the results, with a hint when none succeeded', async () => {
    const page = await start(checks())
    await page.getByLabel('Select items.get').check()
    await page.getByLabel('Select users.list').check()
    await page.locator('#run').click()
    await expect.poll(() => page.locator('.results tbody tr').count(), { timeout: 30_000 }).toBe(2)
    await page.locator('.results tbody tr', { hasText: 'items.get' }).click()
    await expect
      .poll(() => page.locator('.notice').textContent())
      .toMatch(/No call succeeded\. Every call came back not found/)
  })

  test('Stop stops after the check that is running', async () => {
    const endpoints = itemsApp({ slow: 30 })
    const page = await start({
      flows: [makeThenRead(endpoints), makeThenRead(endpoints, 'again')],
      options: { numRuns: 200 },
    })
    await page.getByLabel('Select make then read').check()
    await page.getByLabel('Select again').check()
    await page.locator('#run').click()
    await page.locator('#stop').click()
    await expect.poll(() => page.locator('#stop').isHidden(), { timeout: 60_000 }).toBe(true)
    expect(await page.locator('.results tbody tr').count()).toBe(1)
  })
})

describe('failures', () => {
  test('have a page of their own, with the report in full and buttons to copy it', async () => {
    const page = await start(checks())
    await page.getByLabel('Select read whatever was made').check()
    await page.locator('#run').click()
    await expect.poll(() => page.locator('#pages .count.bad').textContent(), { timeout: 30_000 }).toBe('1')
    await page
      .locator('#pages')
      .getByRole('button', { name: /Failures/ })
      .click()
    await expect.poll(() => page.locator('.fitem').count()).toBe(1)
    expect(await page.locator('pre.report').textContent()).toMatch(
      /^read whatever was made step 2 \(items\.get as owner\) crashed on valid input\n/,
    )
    expect(await page.locator('pre.report').textContent()).toMatch(/Thrown by items\.get: TypeError/)
    // Copying is asynchronous, so each check waits for the clipboard to change
    const clipboard = () => page.evaluate(() => navigator.clipboard.readText())
    await page.getByRole('button', { name: 'Copy replay' }).click()
    await expect.poll(clipboard).toMatch(/^flow:/)
    await page.getByRole('button', { name: 'Copy plan' }).click()
    await expect.poll(clipboard).toMatch(/zodzilla-flow-plan/)
    expect(JSON.parse(await clipboard())).toMatchObject({ format: 'zodzilla-flow-plan' })
  })

  test('show on the overview, and on their check, which link to each other', async () => {
    const page = await start(checks())
    await page.getByLabel('Select read whatever was made').check()
    await page.locator('#run').click()
    await expect.poll(() => page.locator('.crumbs .status').textContent(), { timeout: 30_000 }).toBe('FAILED')
    await page.getByRole('button', { name: 'Open in Failures ›' }).click()
    await expect.poll(() => page.evaluate(() => location.hash)).toMatch(/^#failures\//)
    await page.locator('dl.facts').getByRole('button', { name: 'read whatever was made' }).click()
    await expect.poll(() => page.locator('.crumbs .title').textContent()).toBe('read whatever was made')
  })
})

describe('exporting', () => {
  test('Export JSON downloads every check and its failures, for an agent', async () => {
    const page = await start(checks())
    await page.getByLabel('Select read whatever was made').check()
    await page.getByLabel('Select make then read').check()
    await page.locator('#run').click()
    await expect.poll(() => page.locator('.results tbody tr').count(), { timeout: 30_000 }).toBe(2)
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#exportjson').click()])
    expect(download.suggestedFilename()).toMatch(/^zodzilla-results-.*\.json$/)
    const exported = JSON.parse(readFileSync((await download.path())!, 'utf8'))
    expect(exported.format).toBe('zodzilla-view-export')
    const byName = Object.fromEntries(exported.checks.map((c: { name: string }) => [c.name, c]))
    expect(byName['make then read'].status).toBe('passed')
    expect(byName['read whatever was made'].status).toBe('failed')
    expect(byName['read whatever was made'].failures[0].report).toMatch(/Thrown by items\.get/)
    await page.evaluate(() => navigator.clipboard.writeText(''))
    await page.locator('#copyjson').click()
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toMatch(/zodzilla-view-export/)
    expect(JSON.parse(await page.evaluate(() => navigator.clipboard.readText())).checks).toHaveLength(2)
  })
})

describe('the flow editor', () => {
  async function newFlow(page: Page, name: string, endpoints: string[]) {
    await sidebar(page).getByRole('button', { name: '+ New flow' }).click()
    await page.locator('#flowname').fill(name)
    for (const endpoint of endpoints) {
      await page.locator('.addstep input').fill(endpoint)
      await page.locator('.addstep input').press('Enter')
    }
  }

  test('makes a flow, linking an id field to the step that made one, then saves and runs it', async () => {
    const page = await start(checks())
    await newFlow(page, 'rename what was made', ['items.create', 'items.update', 'items.get'])
    expect(await page.locator('.stepcard').count()).toBe(3)
    expect(await page.getByLabel('Where step 2’s id comes from', { exact: true }).inputValue()).toBe('step')
    expect(await page.getByLabel('Which step 2’s id comes from', { exact: true }).inputValue()).toBe('1')
    await page.getByLabel('Where step 2’s name comes from', { exact: true }).selectOption('value')
    await page.getByLabel('Step 2’s name', { exact: true }).fill('renamed')
    await page.getByLabel('What step 3 must do').selectOption('success')
    await expect
      .poll(() => page.locator('pre.code').textContent())
      .toContain("step(endpoint('items.update'), { id: step1.id, name: 'renamed' }")
    await page.getByRole('button', { name: 'Save and run' }).click()
    await expect.poll(() => page.locator('.crumbs .status').textContent(), { timeout: 30_000 }).toBe('PASSED')
    expect(await sidebar(page).locator('.row', { hasText: 'rename what was made' }).count()).toBe(1)
  })

  test('moving and removing steps keeps references pointing at the right step', async () => {
    const page = await start(checks())
    await newFlow(page, 'shuffle', ['items.create', 'items.get'])
    await page.getByRole('button', { name: 'Move step 2 up', exact: true }).click()
    // items.get is now first, and can't take an id from a step after it, so its id goes back to made up
    expect(await page.getByLabel('Where step 1’s id comes from', { exact: true }).inputValue()).toBe('made-up')
    await page.getByRole('button', { name: 'Move step 2 up', exact: true }).click()
    await page.getByLabel('Where step 2’s id comes from', { exact: true }).selectOption('step')
    await page.getByRole('button', { name: 'Remove step 1', exact: true }).click()
    expect(await page.locator('.stepcard').count()).toBe(1)
    expect(await page.getByLabel('Where step 1’s id comes from', { exact: true }).inputValue()).toBe('made-up')
  })

  test('says why it can’t save, then edits and deletes a saved flow', async () => {
    const page = await start(checks())
    await sidebar(page).getByRole('button', { name: '+ New flow' }).click()
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(() => page.locator('.errors').textContent()).toBe('Give the flow a name')
    await page.locator('#flowname').fill('make then read')
    await page.locator('.addstep input').fill('items.create')
    await page.locator('.addstep input').press('Enter')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect
      .poll(() => page.locator('.errors').textContent())
      .toMatch(/A flow in your code is already called "make then read"/)
    await page.locator('#flowname').fill('just make one')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(() => page.locator('.errors').count()).toBe(0)
    await page.getByRole('button', { name: 'Cancel' }).click()
    await sidebar(page).getByRole('button', { name: 'Edit just make one' }).click()
    await expect.poll(() => page.locator('#flowname').inputValue()).toBe('just make one')
    page.once('dialog', (dialog) => void dialog.accept())
    await page.getByRole('button', { name: 'Delete' }).click()
    await expect.poll(() => sidebar(page).locator('.row', { hasText: 'just make one' }).count()).toBe(0)
  })
})

describe('getting around', () => {
  test('/ searches, Escape goes back, and Back works', async () => {
    const page = await start(checks())
    await page.locator('main').click()
    await page.keyboard.press('/')
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('q')
    await page.keyboard.press('Escape')
    await page
      .locator('#pages')
      .getByRole('button', { name: /Failures/ })
      .click()
    await expect.poll(() => page.evaluate(() => location.hash)).toBe('#failures')
    await page.keyboard.press('Escape')
    await expect.poll(() => page.evaluate(() => location.hash)).toBe('')
    await page.goBack()
    await expect.poll(() => page.locator('h1').textContent()).toBe('Failures')
  })

  test('a link opens a check, the failures, or a flow to edit, straight away', async () => {
    const page = await start(checks())
    await page.getByLabel('Select make then read').check()
    await page.locator('#run').click()
    await expect.poll(() => page.locator('.crumbs .status').textContent(), { timeout: 30_000 }).toBe('PASSED')
    const other = await open(browser, `${live!.url}#check/make%20then%20read`)
    await expect.poll(() => other.page.locator('.crumbs .title').textContent()).toBe('make then read')
    await other.page.goto(`${live!.url}#failures`)
    await expect.poll(() => other.page.locator('h1').textContent()).toBe('Failures')
    await other.context.close()
    expect(other.errors).toEqual([])
  })

  test('fits a phone, with no sideways scrolling', async () => {
    const page = await start(checks(), { width: 390, height: 844 })
    await page.getByLabel('Select make then read').check()
    await page.locator('#run').click()
    await expect.poll(() => page.locator('.crumbs .status').textContent(), { timeout: 30_000 }).toBe('PASSED')
    for (const hash of ['', '#failures', '#new', '#check/make%20then%20read']) {
      await page.evaluate((h) => (location.hash = h), hash)
      await page.waitForTimeout(150)
      expect(await page.evaluate(() => document.documentElement.scrollWidth), hash || 'overview').toBeLessThanOrEqual(
        390,
      )
    }
  })
})
