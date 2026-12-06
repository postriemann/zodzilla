import { describe, expect, onTestFinished, test, vi } from 'vitest'
import * as z from 'zod'
import { CheckFailure, fc, zz } from '../src/index.js'

/** The CheckFailure a check ends with */
async function failure(run: Promise<unknown>): Promise<CheckFailure> {
  const error = await run.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(CheckFailure)
  return error as CheckFailure
}

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`)
  }
}

interface User {
  id: string
  tenant: string
}

const CreateProject = z.object({ name: z.string().min(1), plan: z.enum(['free', 'pro']) })
const UploadDocument = z.object({ projectId: z.uuid(), title: z.string() })
const ShareProject = z.object({ projectId: z.uuid(), userId: z.string() })
const GetDocument = z.object({ documentId: z.uuid() })

/** Projects and documents in two tenants. With leaky: true, anyone can read a document by its id */
function documentsApp({ leaky = false } = {}) {
  const projects = new Map<string, { id: string; tenant: string; owner: string; shared: Set<string> }>()
  const documents = new Map<string, { id: string; projectId: string; title: string }>()
  const own = (user: User, projectId: string) => {
    const project = projects.get(projectId)
    if (!project || project.tenant !== user.tenant) throw new HttpError(404)
    return project
  }
  const as =
    <T>(fn: (input: never, user: User) => T) =>
    (input: unknown, actor: { context: unknown }) =>
      fn(input as never, actor.context as User)
  return {
    createProject: zz.endpoint(
      'projects.create',
      CreateProject,
      as((input: z.infer<typeof CreateProject>, user) => {
        const project = { id: crypto.randomUUID(), tenant: user.tenant, owner: user.id, shared: new Set<string>() }
        projects.set(project.id, project)
        return { id: project.id, name: CreateProject.parse(input).name }
      }),
    ),
    uploadDocument: zz.endpoint(
      'documents.upload',
      UploadDocument,
      as((input: z.infer<typeof UploadDocument>, user) => {
        const { projectId, title } = UploadDocument.parse(input)
        own(user, projectId)
        const document = { id: crypto.randomUUID(), projectId, title }
        documents.set(document.id, document)
        return { id: document.id, items: [{ id: document.id }] }
      }),
    ),
    shareProject: zz.endpoint(
      'projects.share',
      ShareProject,
      as((input: z.infer<typeof ShareProject>, user) => {
        const { projectId, userId } = ShareProject.parse(input)
        own(user, projectId).shared.add(userId)
        return { shared: true }
      }),
    ),
    getDocument: zz.endpoint(
      'documents.get',
      GetDocument,
      as((input: z.infer<typeof GetDocument>, user) => {
        const document = documents.get(GetDocument.parse(input).documentId)
        if (!document) throw new HttpError(404)
        const project = projects.get(document.projectId)!
        const allowed = project.tenant === user.tenant && (project.owner === user.id || project.shared.has(user.id))
        if (!allowed && !leaky) throw new HttpError(403)
        return document
      }),
    ),
  }
}

const actors: Record<string, User> = {
  owner: { id: 'owner-1', tenant: 'acme' },
  colleague: { id: 'colleague-1', tenant: 'acme' },
  otherTenant: { id: 'intruder-1', tenant: 'globex' },
}

function shareDocument(app: ReturnType<typeof documentsApp>) {
  return zz.flow('share a document', ({ step }) => {
    const project = step(app.createProject, { name: 'Deal room' })
    const doc = step(app.uploadDocument, { projectId: project.id })
    step(app.shareProject, { projectId: project.id, userId: 'colleague-1' })
    step(app.getDocument, { documentId: doc.id }, { as: 'colleague', expect: 'success' })
    step(app.getDocument, { documentId: doc.id }, { as: 'otherTenant', expect: 'denied' })
  })
}

describe('explicit flows', () => {
  test('pass when each step meets its expectation, with later steps using earlier outputs', async () => {
    const stats = await zz.checkFlow(shareDocument(documentsApp()), { actors, numRuns: 50 })
    expect(stats.runs).toBe(50)
    expect(stats.steps.map((s) => [s.endpoint, s.as, s.outcomes.success, s.skipped])).toEqual([
      ['projects.create', 'owner', 50, 0],
      ['documents.upload', 'owner', 50, 0],
      ['projects.share', 'owner', 50, 0],
      ['documents.get', 'colleague', 50, 0],
      ['documents.get', 'otherTenant', 0, 0],
    ])
    expect(stats.steps[4]!.outcomes.denied).toBe(50)
  })

  test('fail when a step misses its expectation, naming the flow, step, endpoint and actor', async () => {
    const error = await failure(zz.checkFlow(shareDocument(documentsApp({ leaky: true })), { actors }))
    expect(error.pass).toBe('flow')
    expect(error.message).toMatch(
      /^share a document step 5 \(documents\.get as otherTenant\) succeeded, but was expected to be denied\n/,
    )
  })

  test('fixed fields stay as given, zz.gen fields come from their arbitrary, and the rest from the schema', async () => {
    const sent: unknown[] = []
    const Note = z.object({ title: z.string(), size: z.enum(['a4', 'letter']), pages: z.int().min(1).max(9) })
    const save = zz.endpoint('notes.save', Note, (input) => void sent.push(Note.parse(input)))
    const flow = zz.flow('save a note', ({ step }) => {
      step(save, { title: 'Minutes', size: zz.gen(fc.constant('letter')) })
    })
    await zz.checkFlow(flow, { numRuns: 30 })
    expect(sent).toHaveLength(30)
    expect(sent.every((note) => (note as { title: string }).title === 'Minutes')).toBe(true)
    expect(sent.every((note) => (note as { size: string }).size === 'letter')).toBe(true)
    expect(new Set(sent.map((note) => (note as { pages: number }).pages)).size).toBeGreaterThan(1)
  })

  test("skip a step whose reference wasn't produced, with the reason, without failing", async () => {
    const app = documentsApp()
    const flow = zz.flow('upload elsewhere', ({ step }) => {
      // The other tenant can't upload to the owner's project, so there's no document to read
      const project = step(app.createProject, {})
      const doc = step(app.uploadDocument, { projectId: project.id }, { as: 'otherTenant', expect: 'not-found' })
      step(app.getDocument, { documentId: doc.items[0].id })
    })
    const stats = await zz.checkFlow(flow, { actors, numRuns: 20 })
    expect(stats.steps[2]!.skipped).toBe(20)
    expect(stats.steps[2]!.skippedBecause).toEqual(["step 2 (documents.upload) didn't produce items[0].id"])
  })

  test('a valid input must never crash a step, whatever it expects', async () => {
    const Rename = z.object({ id: z.uuid(), name: z.string() })
    const app = documentsApp()
    const rename = zz.endpoint('projects.rename', Rename, (input) => Rename.parse(input).name.split(' ')[1]!.trim())
    const flow = zz.flow('rename', ({ step }) => {
      const project = step(app.createProject, {})
      step(rename, { id: project.id })
    })
    const error = await failure(zz.checkFlow(flow, { actors }))
    expect(error.message).toMatch(/^rename step 2 \(projects\.rename as owner\) crashed on valid input\n/)
    expect(error.message).toMatch(/\n\nThrown by projects\.rename: TypeError: /)
  })

  test('fixed fields that break the schema get an error naming the step', async () => {
    const Range = z.object({ from: z.int(), to: z.int() }).refine((r) => r.from < r.to)
    const pick = zz.endpoint('range.pick', Range, () => 'ok')
    const flow = zz.flow('pick', ({ step }) => {
      step(pick, { from: 5, to: 1 })
    })
    await expect(zz.checkFlow(flow, { maxRejections: 20 })).rejects.toThrow(
      /Couldn't make input for step 1 \(range\.pick\) that fits its schema with the fields the flow fixes/,
    )
  })

  test('an actor that isn’t one of the actors gets a clear error', async () => {
    const app = documentsApp()
    const flow = zz.flow('who', ({ step }) => {
      step(app.createProject, {}, { as: 'stranger' })
    })
    await expect(zz.checkFlow(flow, { actors })).rejects.toThrow(
      /step 1 \(projects\.create\) is as 'stranger', which isn't one of the actors: owner, colleague, otherTenant/,
    )
  })

  test('a step with an expectation that never ran gets a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    onTestFinished(() => warn.mockRestore())
    const app = documentsApp()
    const flow = zz.flow('never', ({ step }) => {
      const doc = step(app.uploadDocument, {})
      step(app.getDocument, { documentId: doc.id }, { expect: 'success' })
    })
    await zz.checkFlow(flow, { actors, numRuns: 10 })
    expect(String(warn.mock.calls[0]?.[0])).toMatch(
      /never: step 2 \(documents\.get\) never ran, so what it expects went unchecked: step 1 \(documents\.upload\) didn't produce id/,
    )
  })
})
