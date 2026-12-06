import type { Browser, Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest'
import { type View, view } from '../../src/view.js'
import { itemsApp, launch, makeThenRead, matchScreenshot, open, scriptedEvents, settle } from './harness.js'

// The page fed the same events every time, so what it shows, down to the timings, never changes. Its structure,
// as the accessibility tree has it, is checked everywhere; how it looks, where there's a baseline screenshot

let browser: Browser
let live: View | undefined
let errors: string[] = []

beforeAll(async () => {
  browser = await launch()
})
afterAll(async () => {
  await browser?.close()
})
afterEach(async () => {
  expect(errors).toEqual([])
  await live?.close()
  live = undefined
})

/** A view with a fixed catalog, fed the scripted events, and a page on it */
async function scripted(hash = '', { events = true, colorScheme = 'dark' as 'dark' | 'light' } = {}): Promise<Page> {
  const endpoints = itemsApp()
  live = await view({
    checks: {
      flows: [makeThenRead(endpoints), makeThenRead(endpoints, 'read a renamed item')],
      endpoints,
      options: { actors: { owner: {}, guest: {} } },
    },
  })
  if (events) for (const event of scriptedEvents()) live.onEvent(event as never)
  const opened = await open(browser, `${live.url}${hash}`, undefined, colorScheme)
  errors = opened.errors
  await settle(opened.page)
  return opened.page
}

const structure = (page: Page, selector = 'body') => page.locator(selector).ariaSnapshot()

describe('the page, page by page', () => {
  test('before anything has run', async () => {
    const page = await scripted('', { events: false })
    expect(await structure(page, 'main')).toMatchSnapshot()
    expect(await structure(page, 'aside.side')).toMatchSnapshot()
    await matchScreenshot(page, 'empty')
  })

  test('the overview, after three checks', async () => {
    const page = await scripted()
    expect(await structure(page, '.topbar')).toMatchSnapshot()
    expect(await structure(page, 'main')).toMatchSnapshot()
    expect(await structure(page, 'aside.side')).toMatchSnapshot()
    await matchScreenshot(page, 'overview')
  })

  test('a check that passed', async () => {
    const page = await scripted('#check/make%20then%20read')
    expect(await structure(page, 'main')).toMatchSnapshot()
    await matchScreenshot(page, 'check')
  })

  test('an endpoint whose calls never succeeded', async () => {
    const page = await scripted('#check/items.get')
    expect(await structure(page, 'main')).toMatchSnapshot()
  })

  test('the failures', async () => {
    const page = await scripted('#failures')
    expect(await structure(page, 'main')).toMatchSnapshot()
    await matchScreenshot(page, 'failures')
  })

  test('a failure, with its trace opened at the failing step', async () => {
    const page = await scripted('#failures/read%20a%20renamed%20item%230')
    expect(await structure(page, '.split')).toMatchSnapshot()
    await matchScreenshot(page, 'failure')
  })

  test('the endpoints, with what each takes and makes', async () => {
    const page = await scripted('#endpoints')
    expect(await structure(page, 'main')).toMatchSnapshot()
    await matchScreenshot(page, 'endpoints')
  })

  test('the flows, with their steps', async () => {
    const page = await scripted('#flows')
    expect(await structure(page, 'main')).toMatchSnapshot()
    await matchScreenshot(page, 'flows')
  })

  test('a flow before it has run', async () => {
    const page = await scripted('#check/read%20a%20renamed%20item', { events: false })
    expect(await structure(page, 'main')).toMatchSnapshot()
    await matchScreenshot(page, 'definition')
  })

  test('an endpoint before it has run', async () => {
    const page = await scripted('#check/items.update', { events: false })
    expect(await structure(page, 'main')).toMatchSnapshot()
  })

  test('the overview, in the light theme', async () => {
    const page = await scripted('', { colorScheme: 'light' })
    await matchScreenshot(page, 'overview-light')
  })

  test('the command palette', async () => {
    const page = await scripted()
    await page.keyboard.press('Meta+k')
    await page.keyboard.type('item')
    await settle(page)
    expect(await structure(page, '.palette')).toMatchSnapshot()
    await matchScreenshot(page, 'palette')
  })

  test('the flow editor, with a flow being made', async () => {
    const page = await scripted('#new')
    await page.locator('#flowname').fill('rename what was made')
    for (const [endpoint, x, y] of [
      ['items.create', 140, 120],
      ['items.update', 430, 120],
      ['items.get', 430, 330],
    ] as const) {
      await page
        .getByLabel(`Add ${endpoint}`, { exact: true })
        .dragTo(page.locator('#gcanvas'), { targetPosition: { x, y } })
    }
    await page.getByLabel('What step 3 must do').selectOption('success')
    await page.locator('.gcode summary').click()
    await expect.poll(() => page.locator('#gcode').textContent()).toContain('zz.flow(')
    await page.locator('#flowname').blur()
    await settle(page)
    expect(await structure(page, 'main')).toMatchSnapshot()
    await matchScreenshot(page, 'editor')
  })
})
