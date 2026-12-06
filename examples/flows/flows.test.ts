import { expect, test } from 'vitest'
import { CheckFailure, type FlowPlan, zz } from 'zodzilla'
import { actors, createApp, endpointsFor } from './src/app'
import { collaborate } from './src/flows'

/** The CheckFailure a check ends with */
async function failure(run: Promise<unknown>): Promise<CheckFailure> {
  const error = await run.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(CheckFailure)
  return error as CheckFailure
}

const stepsOf = (error: CheckFailure) => (error.input as FlowPlan).steps.map((s) => `${s.endpoint} as ${s.as}`)

test('the app does what the flow expects at every step', async () => {
  const stats = await zz.checkFlow(collaborate(createApp()), { actors })
  // Every step ran in every run: nothing stopped at "not found"
  expect(stats.steps.every((step) => step.skipped === 0)).toBe(true)
})

test('finds the crash only a shared project reaches, and simplifies it to the three steps that reach it', async () => {
  const error = await failure(zz.checkFlow(collaborate(createApp({ planted: ['crash'] })), { actors }))
  expect(error.message).toMatch(
    /^collaborate on a project step 4 \(projects\.get as colleague\) crashed on valid input\n/,
  )
  expect(stepsOf(error)).toEqual(['projects.create as owner', 'projects.share as owner', 'projects.get as colleague'])
  // Only a viewer's share has no editor details
  expect((error.input as FlowPlan).steps[1]!.input).toMatchObject({ role: 'viewer' })
})

test('finds another tenant reading a document, at the step that expects them to be denied', async () => {
  const error = await failure(zz.checkFlow(collaborate(createApp({ planted: ['leak'] })), { actors }))
  expect(error.message).toMatch(
    /^collaborate on a project step 6 \(documents\.get as otherTenant\) succeeded, but was expected to be denied\n/,
  )
  expect(stepsOf(error)).toEqual([
    'projects.create as owner',
    'documents.upload as owner',
    'documents.get as otherTenant',
  ])
})

// Change test.fails to test to see the report: a trace of the steps, with both bugs, each simplified
test.fails('finds both bugs at once, with maxFailures', async () => {
  await zz.checkFlow(collaborate(createApp({ planted: ['crash', 'leak'] })), { actors, maxFailures: 2 })
})

// Random chains of calls, with no flow written: zodzilla works out from names which calls make ids and which
// take them
const everyEndpoint = (app: ReturnType<typeof createApp>) => Object.values(endpointsFor(app))

test('every chain of calls works on the app', async () => {
  await zz.checkChains(everyEndpoint(createApp()), { actors })
})

test('finds the crash in updating a deleted document, from chains alone', async () => {
  const error = await failure(zz.checkChains(everyEndpoint(createApp({ planted: ['deleted'] })), { actors }))
  expect(error.message).toMatch(/\ndocuments\.update crashed on valid input, as \w+, at step \d+\n/)
  // The run's last call, of the endpoint whose runs found it, never ran: the report stops at the failure
  const steps = (error.input as { steps: { endpoint: string }[] }).steps.map((step) => step.endpoint)
  expect(steps.slice(0, 4)).toEqual(['projects.create', 'documents.upload', 'documents.delete', 'documents.update'])
})

test('the id pool gets most calls past "not found", where made-up ids get almost none', async () => {
  const app = createApp()
  const withPool = await zz.checkChains(everyEndpoint(app), { actors })
  const without = await zz.checkChains(everyEndpoint(app), { actors, idPool: false })
  expect(withPool.pastNotFound.chains).toBeGreaterThan(0.6)
  expect(without.pastNotFound.chains).toBeLessThan(0.05)
  expect(withPool.pastNotFound.singleCalls).toBeLessThan(0.05)
})
