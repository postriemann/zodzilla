import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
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

  test("an endpoint that doesn't say what it returns, like one from an adapter, gives untyped references", async () => {
    const untyped: zz.Endpoint = { name: 'things.make', input: z.object({}), call: () => ({ thing: { id: 'x' } }) }
    const take = zz.endpoint('things.take', z.object({ id: z.string() }), (input) => input.id)
    const flow = zz.flow('untyped', ({ step }) => {
      const made = step(untyped, {})
      step(take, { id: made.thing.id }, { expect: 'success' })
    })
    const stats = await zz.checkFlow(flow, { numRuns: 3 })
    expect(stats.steps[1]!.outcomes.success).toBe(3)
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

describe('plans apart from running them', () => {
  const app = documentsApp()
  const sample = (seed: number) => fc.sample(zz.planFlow(shareDocument(app), { actors }), { seed, numRuns: 3 })

  test('a plan is plain data: each step, its actor, and its input, with references as $ref', () => {
    const [plan] = sample(1)
    expect(plan!.format).toBe('zodzilla-flow-plan')
    expect(plan!.flow).toBe('share a document')
    expect(plan!.steps.map((s) => [s.step, s.endpoint, s.as, s.expect])).toEqual([
      [1, 'projects.create', 'owner', 'any'],
      [2, 'documents.upload', 'owner', 'any'],
      [3, 'projects.share', 'owner', 'any'],
      [4, 'documents.get', 'colleague', 'success'],
      [5, 'documents.get', 'otherTenant', 'denied'],
    ])
    expect(plan!.steps[1]!.input).toMatchObject({ projectId: { $ref: { step: 1, path: ['id'] } } })
    expect(plan!.steps[4]!.input).toMatchObject({ documentId: { $ref: { step: 2, path: ['id'] } } })
  })

  test('planning is deterministic: the same seed gives the same plans', () => {
    expect(zz.planToJson(sample(7))).toBe(zz.planToJson(sample(7)))
    expect(zz.planToJson(sample(7))).not.toBe(zz.planToJson(sample(8)))
  })

  test('runPlan runs the steps in order with your executor, filling in references from earlier outputs', async () => {
    const [plan] = sample(3)
    const sent: [string, unknown][] = []
    const records = await zz.runPlan(plan!, async (step, input) => {
      sent.push([step.endpoint, input])
      if (step.endpoint === 'projects.create') return { threw: false, value: { id: 'p1' } }
      if (step.endpoint === 'documents.upload') return { threw: false, value: Response.json({ id: 'd1' }) }
      if (step.as === 'otherTenant') return { threw: true, error: new HttpError(403) }
      return { threw: false, value: 'ok' }
    })
    expect(sent.map(([endpoint]) => endpoint)).toEqual(plan!.steps.map((s) => s.endpoint))
    expect(sent[1]![1]).toMatchObject({ projectId: 'p1' })
    // A response's body is read as JSON for references
    expect(sent[3]![1]).toMatchObject({ documentId: 'd1' })
    expect(records.map((r) => r.classification?.kind)).toEqual(['success', 'success', 'success', 'success', 'denied'])
    expect(records[1]!.output).toEqual({ id: 'd1' })
    expect(records.every((r) => typeof r.ms === 'number' && r.ms >= 0)).toBe(true)
  })

  test('runPlan skips a step whose reference is missing, and takes a classifier of your own', async () => {
    const [plan] = sample(4)
    const records = await zz.runPlan(
      plan!,
      async (step) => ({ threw: false, value: step.endpoint === 'projects.create' ? { name: 'no id' } : 'ok' }),
      { classify: (outcome, step) => (step.step === 3 ? { kind: 'denied' } : zz.classify(outcome)) },
    )
    expect(records.map((r) => r.skipped)).toEqual([
      undefined,
      "step 1 (projects.create) didn't produce id",
      "step 1 (projects.create) didn't produce id",
      "step 2 (documents.upload) didn't produce id",
      "step 2 (documents.upload) didn't produce id",
    ])
    expect(records[0]!.classification).toEqual({ kind: 'success' })
  })

  test('the same plan runs against two builds, giving records to compare', async () => {
    const [plan] = sample(5)
    const execute = (build: ReturnType<typeof documentsApp>) => {
      const byName = new Map(Object.values(build).map((e) => [e.name, e]))
      return async (step: zz.PlannedStep, input: unknown): Promise<zz.Outcome> => {
        try {
          return {
            threw: false,
            value: await byName.get(step.endpoint)!.call(input, { name: step.as, context: actors[step.as] }),
          }
        } catch (error) {
          return { threw: true, error }
        }
      }
    }
    const before = await zz.runPlan(plan!, execute(documentsApp()))
    const after = await zz.runPlan(plan!, execute(documentsApp({ leaky: true })))
    const kinds = (records: zz.StepRecord[]) => records.map((r) => r.classification?.kind)
    expect(kinds(before)).toEqual(['success', 'success', 'success', 'success', 'denied'])
    expect(kinds(after)).toEqual(['success', 'success', 'success', 'success', 'success'])
  })

  test('planToJson and planFromJson keep dates, BigInts, undefined, maps and sets', () => {
    const Event = z.object({
      at: z.date(),
      big: z.bigint(),
      note: z.string().optional(),
      tags: z.set(z.string()),
      counts: z.map(z.string(), z.number()),
      $date: z.string(),
    })
    const log = zz.endpoint('events.log', Event, () => 'ok')
    const flow = zz.flow('log', ({ step }) => {
      step(log, { note: undefined, tags: new Set(['a']), counts: new Map([['x', 1]]), $date: 'not a date' })
    })
    const plans = fc.sample(zz.planFlow(flow), { seed: 9, numRuns: 5 })
    const text = zz.planToJson(plans)
    const back = zz.planFromJson(text) as zz.FlowPlan[]
    expect(back).toEqual(plans)
    const input = back[0]!.steps[0]!.input as Record<string, unknown>
    expect(input.at).toBeInstanceOf(Date)
    expect(typeof input.big).toBe('bigint')
    expect(Object.hasOwn(input, 'note')).toBe(true)
    expect(input.$date).toBe('not a date')
  })

  test("planFromJson says what's wrong with text that isn't a plan", () => {
    expect(() => zz.planFromJson('{"format":"something else"}')).toThrow(
      /planFromJson needs a plan, as planToJson writes it, with format 'zodzilla-flow-plan'/,
    )
  })
})

/** Projects that can be locked, where renaming a locked project crashes. With boom: true, only the name 'boom' does */
function lockingApp({ boom = false } = {}) {
  const projects = new Map<string, { name: string; locked: boolean }>()
  const Id = z.object({ projectId: z.uuid() })
  const ping = zz.endpoint('noise.ping', z.object({ text: z.string() }), () => 'pong')
  const create = zz.endpoint('projects.create', z.object({ name: z.string() }), (input) => {
    const id = crypto.randomUUID()
    projects.set(id, { name: input.name, locked: false })
    return { id }
  })
  const lock = zz.endpoint('projects.lock', Id, (input) => {
    const project = projects.get(input.projectId)
    if (!project) throw new HttpError(404)
    project.locked = true
    return { locked: true }
  })
  const rename = zz.endpoint('projects.rename', Id.extend({ name: z.string() }), (input) => {
    const project = projects.get(input.projectId)
    if (!project) throw new HttpError(404)
    const locked = boom ? input.name === 'boom' : project.locked
    // Planted: a locked project has no editor
    const editor = locked ? undefined : { name: input.name }
    return { name: editor!.name }
  })
  const get = zz.endpoint(
    'projects.get',
    Id,
    (input) => projects.get(input.projectId) ?? Promise.reject(new HttpError(404)),
  )
  return zz.flow('rename a locked project', ({ step }) => {
    step(ping, {})
    const project = step(create, {})
    step(lock, { projectId: project.id })
    step(ping, {})
    step(rename, { projectId: project.id })
    step(get, { projectId: project.id })
  })
}

describe('shrinking and replay', () => {
  test('a failing plan loses every step the failure doesn’t need, keeping the ones it depends on, even through state', async () => {
    const error = await failure(zz.checkFlow(lockingApp(), { seed: 1 }))
    expect(error.message).toMatch(/^rename a locked project step 5 \(projects\.rename\) crashed on valid input\n/)
    const plan = error.input as zz.FlowPlan
    // Step 3 is only linked to step 5 by what it does to the project, so it stays because without it nothing fails
    expect(plan.steps.map((s) => s.step)).toEqual([2, 3, 5])
    // Generated fields simplify too
    expect(plan.steps[0]!.input).toEqual({ name: '' })
  })

  test('simplifying keeps to plans that fail the same way, not ones a missing step breaks some other way', async () => {
    const shared = new Set<string>()
    const Id = z.object({ id: z.uuid() })
    const create = zz.endpoint('items.create', z.object({}), () => ({ id: crypto.randomUUID() }))
    const share = zz.endpoint('items.share', Id, (input) => void shared.add(input.id))
    const open = zz.endpoint('items.open', Id, (input) => {
      if (!shared.has(input.id)) throw new HttpError(403)
      throw new TypeError('planted')
    })
    const flow = zz.flow('open a shared item', ({ step }) => {
      const item = step(create)
      step(share, { id: item.id })
      step(open, { id: item.id }, { expect: 'success' })
    })
    const error = await failure(zz.checkFlow(flow))
    // Without step 2, step 3 would be denied, which isn't the failure that was found
    expect(error.message).toMatch(/^open a shared item step 3 \(items\.open\) crashed on valid input\n/)
    expect((error.input as zz.FlowPlan).steps.map((s) => s.step)).toEqual([1, 2, 3])
  })

  test('the replay token reruns the whole plan', async () => {
    const flow = lockingApp()
    const error = await failure(zz.checkFlow(flow))
    expect(error.replay).toMatch(/^flow:-?\d+:/)
    const again = await failure(zz.checkFlow(flow, { replay: error.replay }))
    expect(again.message.split('\n')[0]).toBe(error.message.split('\n')[0])
    expect(again.input).toEqual(error.input)
  })

  test('a pinned plan in examples runs first, and can still lose steps', async () => {
    const flow = lockingApp({ boom: true })
    const [plan] = fc.sample(zz.planFlow(flow), { seed: 2, numRuns: 1 })
    const pinned = structuredClone(plan!)
    ;(pinned.steps[4]!.input as { name: string }).name = 'boom'
    const error = await failure(zz.checkFlow(flow, { examples: [pinned] }))
    expect(error.message).toMatch(/\n {2}found +on run 1, then simplified/)
    // Fields of a pinned plan stay as they are
    expect((error.input as zz.FlowPlan).steps.map((s) => s.step)).toEqual([2, 5])
    expect((error.input as zz.FlowPlan).steps[1]!.input).toMatchObject({ name: 'boom' })
  })

  test('the report gives the plan to pin, as examples take it', async () => {
    const flow = lockingApp()
    const error = await failure(zz.checkFlow(flow))
    const line = error.message.split('\n').find((l) => l.includes('always test it'))!
    const pinned = JSON.parse(line.replace(/^ +always test it +examples: \[(.*)\]$/, '$1')) as zz.FlowPlan
    expect(pinned).toEqual(JSON.parse(zz.planToJson(error.input as zz.FlowPlan)))
    const again = await failure(zz.checkFlow(flow, { examples: [pinned], numRuns: 1 }))
    expect(again.message).toMatch(/\n {2}found +on run 1\n/)
  })

  test("a pinned plan that doesn't fit the flow gets a clear error", async () => {
    const [plan] = fc.sample(zz.planFlow(lockingApp()), { seed: 3, numRuns: 1 })
    const app = documentsApp()
    await expect(zz.checkFlow(shareDocument(app), { actors, examples: [plan!] })).rejects.toThrow(
      /examples\[0\] is a plan for 'rename a locked project', not 'share a document'/,
    )
    const wrong = { ...plan!, flow: 'share a document' }
    await expect(zz.checkFlow(shareDocument(app), { actors, examples: [wrong] })).rejects.toThrow(
      /examples\[0\]: step 1 is noise\.ping in the plan, but projects\.create in the flow/,
    )
  })
})

/** The line in this file that `text` is on, counting from 1 */
/** The first frame of a failure's stack, after its message */
const firstFrame = (error: CheckFailure) =>
  error.stack!.slice(`${error.name}: ${error.message}\n`.length).split('\n')[0]

const lineOf = (text: string) =>
  readFileSync(fileURLToPath(import.meta.url), 'utf8')
    .split('\n')
    .findIndex((line) => line.includes(text)) + 1

describe('reports', () => {
  test('a numbered trace of the steps, the failing one marked, with what each sent, made up, and got back', async () => {
    const error = await failure(zz.checkFlow(shareDocument(documentsApp({ leaky: true })), { actors }))
    const lines = error.message.split('\n')
    expect(lines[0]).toBe(
      'share a document step 5 (documents.get as otherTenant) succeeded, but was expected to be denied',
    )
    // Steps 3 and 4 aren't needed for the failure, so they're simplified away
    expect(lines.slice(1, 9).join('\n')).toMatch(
      new RegExp(
        [
          '',
          '  1\\. projects\\.create   as owner        \\{"name":"Deal room","plan":"free"\\}   made up: plan',
          ' {39}success  \\{"id":"[0-9a-f-]{36}","name":"Deal room"\\}',
          '  2\\. documents\\.upload  as owner        \\{"projectId":"[0-9a-f-]{36}","title":""\\}   made up: title',
          ' {39}success  \\{"id":"[0-9a-f-]{36}","items":\\[\\{"id":"[0-9a-f-]{36}"\\}\\]\\}',
          '✗ 5\\. documents\\.get     as otherTenant  \\{"documentId":"[0-9a-f-]{36}"\\}',
          ' {39}success  \\{"id":"[0-9a-f-]{36}","projectId":"[0-9a-f-]{36}","title":""\\}, expected denied',
          '',
        ].join('\n'),
      ),
    )
    expect(lines[9]).toMatch(/^ {2}found +on run \d+, then simplified \d+ times?$/)
  })

  test('skipped steps are listed with why', async () => {
    const app = documentsApp()
    const Rename = z.object({ id: z.uuid(), name: z.string() })
    const rename = zz.endpoint('projects.rename', Rename, (input) => input.name.split(' ')[1]!.trim())
    const flow = zz.flow('upload elsewhere', ({ step }) => {
      const project = step(app.createProject, {})
      const doc = step(app.uploadDocument, { projectId: project.id }, { as: 'otherTenant' })
      step(app.getDocument, { documentId: doc.id })
      step(rename, { id: project.id, name: 'x' })
    })
    // Without simplifying, the skipped step stays in
    const error = await failure(zz.checkFlow(flow, { actors, maxShrinks: 0 }))
    expect(error.message).toMatch(
      /\n {2}2\. documents\.upload +as otherTenant +\{.*\n +not-found  HttpError: HTTP 404\n {2}3\. documents\.get +as owner +skipped: step 2 \(documents\.upload\) didn't produce id\n✗ 4\. projects\.rename/,
    )
  })

  test('a failure with nothing thrown points at the step in the flow', async () => {
    const error = await failure(zz.checkFlow(shareDocument(documentsApp({ leaky: true })), { actors }))
    const line = lineOf("{ as: 'otherTenant', expect: 'denied' })")
    expect(firstFrame(error)).toContain(`flow.test.ts:${line}:`)
  })

  test('a thrown error is shown with its causes, and the stack points at where it was thrown', async () => {
    const Load = z.object({ id: z.string() })
    const load = zz.endpoint('reports.load', Load, () => {
      throw Object.assign(new Error('Forbidden', { cause: new Error('no policy for reports') }), { status: 403 })
    })
    const flow = zz.flow('load', ({ step }) => {
      step(load, {}, { expect: 'success' })
    })
    const error = await failure(zz.checkFlow(flow))
    expect(error.message).toMatch(/^load step 1 \(reports\.load\) was denied, but was expected to succeed\n/)
    expect(error.message).toMatch(/\n\nThrown by reports\.load: Error: Forbidden <- Error: no policy for reports$/)
    expect(firstFrame(error)).toContain(`flow.test.ts:${lineOf("throw Object.assign(new Error('Forbidden'")}:`)
  })
})

const Upload = z.object({ title: z.string().min(1).max(40) })
const Rename = z.object({ documentId: z.uuid(), title: z.string().min(1).max(40) })

/** Documents to upload and rename. Unless strict, renaming trusts its input once the document exists */
function renaming({ strict = false } = {}) {
  const documents = new Map<string, { title: string }>()
  const received: unknown[] = []
  const upload = zz.endpoint('documents.upload', Upload, (input) => {
    const id = crypto.randomUUID()
    documents.set(id, { title: Upload.parse(input).title })
    return { id }
  })
  const rename = zz.endpoint('documents.rename', Rename, (input) => {
    received.push(input)
    if (strict) Rename.parse(input)
    const { documentId, title } = (input ?? {}) as { documentId?: string; title?: unknown }
    if (typeof documentId !== 'string') throw new HttpError(404)
    const document = documents.get(documentId)
    if (!document) throw new HttpError(404)
    document.title = String(title)
    return { id: documentId, title: document.title }
  })
  const flow = zz.flow('rename', ({ step }) => {
    const doc = step(upload, {})
    step(rename, { documentId: doc.id })
  })
  return { flow, received, documents }
}

describe('bad input mid-flow', () => {
  test("with invalidAt: 'last', the last step also gets bad input once what it needs exists, and must turn it away", async () => {
    const error = await failure(zz.checkFlow(renaming().flow, { invalidAt: 'last' }))
    expect(error.message).toMatch(
      /^rename step 2 \(documents\.rename\) took bad input, and (succeeded|came back not found)\n/,
    )
    expect(error.message).toMatch(/\n✗ 2\. documents\.rename +bad input: .+ +breaks .+\n/)
  })

  test('bad input keeps the references to earlier steps, so it reaches the code behind the lookup', async () => {
    const { flow, received, documents } = renaming({ strict: true })
    const stats = await zz.checkFlow(flow, { invalidAt: 'last', numRuns: 40, seed: 1 })
    const bad = received.filter((input) => !Rename.safeParse(input).success)
    expect(bad).toHaveLength(40)
    // Most bad inputs break the title, and keep the id of the document step 1 uploaded
    const kept = bad.filter((input) => documents.has((input as { documentId?: string } | null)?.documentId ?? ''))
    expect(kept.length).toBeGreaterThan(10)
    expect(stats.steps[1]!.badInput!.invalid).toBe(40)
    expect(stats.steps[0]!.badInput).toBeUndefined()
  })

  test("with invalidAt: 'each', every step gets bad input", async () => {
    const stats = await zz.checkFlow(renaming({ strict: true }).flow, { invalidAt: 'each', numRuns: 20 })
    expect(stats.steps.map((step) => step.badInput?.invalid)).toEqual([20, 20])
  })

  test('the plan carries each bad input, with references in it, and where it breaks the rules', () => {
    const [plan] = fc.sample(zz.planFlow(renaming().flow, { invalidAt: 'last' }), { seed: 5, numRuns: 1 })
    expect(plan!.steps[0]!.bad).toBeUndefined()
    const bad = plan!.steps[1]!.bad!
    expect(Array.isArray(bad.path)).toBe(true)
    if (bad.path[0] !== 'documentId') {
      expect(bad.input).toMatchObject({ documentId: { $ref: { step: 1, path: ['id'] } } })
    }
  })

  test('without invalidAt, no step gets bad input', async () => {
    const { flow, received } = renaming()
    await zz.checkFlow(flow, { numRuns: 20 })
    expect(received.every((input) => Rename.safeParse(input).success)).toBe(true)
  })
})
