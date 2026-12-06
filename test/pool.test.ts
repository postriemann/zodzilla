import { describe, expect, test } from 'vitest'
import * as z from 'zod'
import { fc, zz } from '../src/index.js'

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`)
  }
}

const CreateProject = z.object({ name: z.string() })
const ProjectId = z.object({ projectId: z.uuid() })
const Pin = z.object({ target: z.uuid() })

/** Projects and documents, where getting either by an id that doesn't exist is "not found" */
function app() {
  const projects = new Set<string>()
  const documents = new Map<string, string>()
  const notFound = () => Promise.reject(new HttpError(404))
  return {
    createProject: zz.endpoint('projects.create', CreateProject, (input) => {
      CreateProject.parse(input)
      const id = crypto.randomUUID()
      projects.add(id)
      return { id }
    }),
    getProject: zz.endpoint('projects.get', ProjectId, (input) =>
      projects.has(ProjectId.parse(input).projectId) ? { id: input.projectId } : notFound(),
    ),
    uploadDocument: zz.endpoint('documents.upload', z.object({ projectId: z.uuid() }), (input) => {
      if (!projects.has(input.projectId)) return notFound()
      const id = crypto.randomUUID()
      documents.set(id, input.projectId)
      return { id, projectId: input.projectId }
    }),
    getDocument: zz.endpoint('documents.get', z.object({ documentId: z.uuid() }), (input) =>
      documents.has(input.documentId) ? { id: input.documentId } : notFound(),
    ),
    // An id field with no name to go on, only its format
    pin: zz.endpoint('pins.add', Pin, (input) => {
      const { target } = Pin.parse(input)
      return projects.has(target) || documents.has(target) ? { pinned: true } : notFound()
    }),
    projects,
    documents,
  }
}

const share = (stats: zz.FlowStats, step: number) => {
  const { outcomes } = stats.steps[step - 1]!
  return outcomes.success / stats.runs
}

describe('the id pool in flows', () => {
  test('a made-up id field takes an id an earlier step returned, of its own kind, most of the time', async () => {
    const a = app()
    const flow = zz.flow('without references', ({ step }) => {
      step(a.createProject, {})
      step(a.uploadDocument, {})
      step(a.getProject, {})
      step(a.getDocument, {})
    })
    const stats = await zz.checkFlow(flow, { numRuns: 200, seed: 1 })
    // projectId takes a project's id 4 times in 5, and documentId a document's, when one was made
    expect(share(stats, 2)).toBeGreaterThan(0.65)
    expect(share(stats, 3)).toBeGreaterThan(0.65)
    expect(share(stats, 4)).toBeGreaterThan(0.45)
    const off = await zz.checkFlow(flow, { numRuns: 100, seed: 1, idPool: false })
    expect(off.steps.slice(1).every((step) => step.outcomes.success === 0)).toBe(true)
  })

  test('a field with no kind to go on takes any id of the same type, share of the time', async () => {
    const a = app()
    const flow = zz.flow('pin', ({ step }) => {
      step(a.createProject, {})
      step(a.pin, {})
    })
    const half = await zz.checkFlow(flow, { numRuns: 200, seed: 2 })
    expect(share(half, 2)).toBeGreaterThan(0.35)
    expect(share(half, 2)).toBeLessThan(0.65)
    const always = await zz.checkFlow(flow, { numRuns: 50, seed: 2, idPool: { share: 1 } })
    expect(share(always, 2)).toBe(1)
  })

  test('fields the flow gives are left alone', async () => {
    const a = app()
    const flow = zz.flow('fixed', ({ step }) => {
      step(a.createProject, {})
      step(a.getProject, { projectId: '00000000-0000-4000-8000-000000000000' })
    })
    const stats = await zz.checkFlow(flow, { numRuns: 30 })
    expect(stats.steps[1]!.outcomes.notFound).toBe(30)
  })

  test('which values are ids, and which fields take them, can be changed', async () => {
    const tickets = new Set<string>()
    const open = zz.endpoint('tickets.open', z.object({}), () => {
      const ref = `T-${tickets.size + 1}`
      tickets.add(ref)
      return { ref }
    })
    const close = zz.endpoint('tickets.close', z.object({ ticket: z.string() }), (input) =>
      tickets.has(input.ticket) ? 'closed' : Promise.reject(new HttpError(404)),
    )
    const flow = zz.flow('tickets', ({ step }) => {
      step(open, {})
      step(close, {})
    })
    const stats = await zz.checkFlow(flow, {
      numRuns: 50,
      idPool: { share: 1, isId: (key) => key === 'ref', idLike: (_, path) => path === 'ticket' },
    })
    expect(share(stats, 2)).toBe(1)
  })

  test('the plan marks the fields that draw from the pool, and runPlan fills them from earlier outputs', async () => {
    const a = app()
    const flow = zz.flow('plan', ({ step }) => {
      step(a.createProject, {})
      step(a.getProject, {})
    })
    const [plan] = fc.sample(zz.planFlow(flow), { seed: 3, numRuns: 1 })
    expect(plan!.idPool).toEqual({ share: 0.5 })
    expect(plan!.steps[1]!.input).toMatchObject({
      projectId: { $pool: { pick: expect.any(Number), kind: 'project', otherwise: expect.any(String) } },
    })
    const sent: unknown[] = []
    const runs = async () => {
      sent.length = 0
      return zz.runPlan(plan!, async (step, input) => {
        sent.push(input)
        return { threw: false, value: step.step === 1 ? { id: 'b7a0c6e2-6b7e-4c8e-9a51-1f3d2a9e8c01' } : 'ok' }
      })
    }
    const first = await runs()
    const projectId = (sent[1] as { projectId: string }).projectId
    // The same plan and outputs always draw the same way
    await runs()
    expect((sent[1] as { projectId: string }).projectId).toBe(projectId)
    if (projectId === 'b7a0c6e2-6b7e-4c8e-9a51-1f3d2a9e8c01')
      expect(first[1]!.pooled).toEqual([{ path: ['projectId'], step: 1 }])
  })

  test('the trace says which fields took an id from an earlier step', async () => {
    const a = app()
    const crash = zz.endpoint('documents.crash', z.object({ documentId: z.uuid() }), (input) => {
      if (a.documents.has(input.documentId)) throw new TypeError('planted')
      return 'ok'
    })
    const flow = zz.flow('crash', ({ step }) => {
      const project = step(a.createProject, {})
      step(a.uploadDocument, { projectId: project.id })
      step(crash, {})
    })
    const error = await zz.checkFlow(flow).then(
      () => undefined,
      (e: unknown) => e as Error,
    )
    expect(error?.message).toMatch(
      /\n✗ 3\. documents\.crash +\{"documentId":"[0-9a-f-]{36}"\} +documentId from step 2\n/,
    )
  })
})

describe('the id pool in suites', () => {
  test('in runs of calls, an id field no endpoint names a kind for takes ids earlier calls made', async () => {
    const a = app()
    const endpoints = [a.createProject, a.getProject, a.pin]
    const on = await zz.suite(endpoints, { numRuns: 60, seed: 4 })
    const pins = (report: zz.SuiteReport) => report.endpoints.find((e) => e.name === 'pins.add')!.pastNotFound
    expect(pins(on).sequences).toBeGreaterThan(0.1)
    const off = await zz.suite(endpoints, { numRuns: 60, seed: 4, idPool: false })
    expect(pins(off).sequences).toBe(0)
    // Without the pool, nothing passes ids along, by kind or otherwise
    expect(off.endpoints.find((e) => e.name === 'projects.get')!.pastNotFound.sequences).toBe(0)
  })
})
