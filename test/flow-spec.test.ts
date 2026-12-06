import { describe, expect, test } from 'vitest'
import * as z from 'zod'
import fc from 'fast-check'
import { specOf } from '../src/flow.js'
import { zz } from '../src/index.js'

const Create = z.object({ name: z.string(), plan: z.enum(['free', 'pro']) })
const Get = z.object({ projectId: z.uuid() })
const Share = z.object({ projectId: z.uuid(), user: z.object({ id: z.string() }) })

function projects() {
  const store = new Map<string, { shared: string[] }>()
  return [
    zz.endpoint('projects.create', Create, () => {
      const id = crypto.randomUUID()
      store.set(id, { shared: [] })
      return { project: { id } }
    }),
    zz.endpoint('projects.share', Share, (input) => {
      const project = store.get(Share.parse(input).projectId)
      if (!project) throw Object.assign(new Error('Not found'), { status: 404 })
      project.shared.push(input.user.id)
      return { shared: project.shared }
    }),
    zz.endpoint('projects.get', Get, (input, actor) => {
      const project = store.get(Get.parse(input).projectId)
      if (!project) throw Object.assign(new Error('Not found'), { status: 404 })
      if (actor.name === 'stranger' && !project.shared.includes('stranger')) {
        throw Object.assign(new Error('Forbidden'), { status: 403 })
      }
      return { id: input.projectId }
    }),
  ] as const
}

const spec: zz.FlowSpec = {
  name: 'share a project',
  steps: [
    { endpoint: 'projects.create', input: { plan: 'pro' } },
    {
      endpoint: 'projects.get',
      as: 'stranger',
      expect: 'denied',
      input: { projectId: { $ref: { step: 1, path: ['project', 'id'] } } },
    },
    {
      endpoint: 'projects.share',
      input: { projectId: { $ref: { step: 1, path: ['project', 'id'] } }, user: { id: 'stranger' } },
    },
    {
      endpoint: 'projects.get',
      as: 'stranger',
      expect: 'success',
      input: { projectId: { $ref: { step: 1, path: ['project', 'id'] } } },
    },
  ],
}

describe('flows from a spec', () => {
  test('a spec makes a flow like one written in code: fixed fields, references, actors and expectations', async () => {
    const flow = zz.flowFromSpec(spec, projects())
    expect(flow.name).toBe('share a project')
    const stats = await zz.checkFlow(flow, { actors: { owner: {}, stranger: {} }, numRuns: 20 })
    expect(stats.steps.map((s) => [s.endpoint, s.as, s.outcomes.success, s.outcomes.denied])).toEqual([
      ['projects.create', 'owner', 20, 0],
      ['projects.get', 'stranger', 0, 20],
      ['projects.share', 'owner', 20, 0],
      ['projects.get', 'stranger', 20, 0],
    ])
  })

  test('a flow from code reads back as a spec, leaving out fields zz.gen makes up, and runs the same', async () => {
    const [create, share, get] = projects()
    const flow = zz.flow('share a project', ({ step }) => {
      const made = step(create, { name: zz.gen(fc.constant('x')), plan: 'pro' })
      step(get, { projectId: made.project.id }, { as: 'stranger', expect: 'denied' })
      step(share, { projectId: made.project.id, user: { id: 'stranger' } })
      step(get, { projectId: made.project.id }, { as: 'stranger', expect: 'success' })
    })
    expect(specOf(flow)).toEqual(spec)
    const stats = await zz.checkFlow(zz.flowFromSpec(specOf(flow), projects()), {
      actors: { owner: {}, stranger: {} },
      numRuns: 5,
    })
    expect(stats.steps.map((s) => s.outcomes.success + s.outcomes.denied)).toEqual([5, 5, 5, 5])
  })

  test('says what is wrong with a spec, naming the step', () => {
    const endpoints = projects()
    expect(() => zz.flowFromSpec({ name: '', steps: [] }, endpoints)).toThrow(/A flow needs a name/)
    expect(() => zz.flowFromSpec({ name: 'x', steps: [] }, endpoints)).toThrow(/x has no steps/)
    expect(() => zz.flowFromSpec({ name: 'x', steps: [{ endpoint: 'nope' }] }, endpoints)).toThrow(
      /x: step 1 calls nope, which isn't one of the endpoints/,
    )
    const later = {
      name: 'x',
      steps: [
        { endpoint: 'projects.get', input: { projectId: { $ref: { step: 2, path: ['id'] } } } },
        { endpoint: 'projects.create' },
      ],
    }
    expect(() => zz.flowFromSpec(later, endpoints)).toThrow(/x: step 1 refers to step 2, which doesn't come before it/)
    expect(() =>
      zz.flowFromSpec({ name: 'x', steps: [{ endpoint: 'projects.get', expect: 'maybe' as never }] }, endpoints),
    ).toThrow(/expects 'maybe'/)
  })

  test('writes a spec as code, to keep in a test', () => {
    expect(zz.flowSpecToCode(spec)).toBe(
      [
        "const shareAProject = zz.flow('share a project', ({ step }) => {",
        "  const step1 = step(endpoint('projects.create'), { plan: 'pro' })",
        "  step(endpoint('projects.get'), { projectId: step1.project.id }, { as: 'stranger', expect: 'denied' })",
        "  step(endpoint('projects.share'), { projectId: step1.project.id, user: { id: 'stranger' } })",
        "  step(endpoint('projects.get'), { projectId: step1.project.id }, { as: 'stranger', expect: 'success' })",
        '})',
      ].join('\n'),
    )
  })
})
