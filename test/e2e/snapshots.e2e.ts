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
async function scripted(hash = '', { events = true } = {}): Promise<Page> {
  const endpoints = itemsApp()
  live = await view({
    checks: {
      flows: [makeThenRead(endpoints), makeThenRead(endpoints, 'read a renamed item')],
      endpoints,
      options: { actors: { owner: {}, guest: {} } },
    },
  })
  if (events) for (const event of scriptedEvents()) live.onEvent(event as never)
  const opened = await open(browser, `${live.url}${hash}`)
  errors = opened.errors
  await settle(opened.page)
  return opened.page
}

const structure = (page: Page, selector = 'body') => page.locator(selector).ariaSnapshot()

describe('the page, page by page', () => {
  test('before anything has run', async () => {
    const page = await scripted('', { events: false })
    expect(await structure(page, 'main')).toMatchSnapshot()
    expect(await structure(page, 'nav')).toMatchSnapshot()
    await matchScreenshot(page, 'empty')
  })

  test('the overview, after three checks', async () => {
    const page = await scripted()
    expect(await structure(page, 'header')).toMatchSnapshot()
    expect(await structure(page, 'main')).toMatchSnapshot()
    expect(await structure(page, 'nav')).toMatchSnapshot()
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

  test('the flow editor, with a flow being made', async () => {
    const page = await scripted('#new')
    await page.locator('#flowname').fill('rename what was made')
    for (const endpoint of ['items.create', 'items.update', 'items.get']) {
      await page.locator('.addstep input').fill(endpoint)
      await page.locator('.addstep input').press('Enter')
    }
    await page.getByLabel('What step 3 must do').selectOption('success')
    await expect.poll(() => page.locator('pre.code').textContent()).toContain('zz.flow(')
    await page.locator('#flowname').blur()
    await settle(page)
    expect(await structure(page, 'main')).toMatchSnapshot()
    await matchScreenshot(page, 'editor')
  })
})
