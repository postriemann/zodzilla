import { it } from '@fast-check/vitest'
import fc from 'fast-check'
import { describe, expect, test } from 'vitest'
import * as z from 'zod'
import { override, parsed, valid, ZodzillaError } from '../src/index.js'
import { schemas } from './schemas.js'

describe('valid', () => {
  for (const [name, schema] of Object.entries(schemas)) {
    it.prop([valid(schema)])(`${name}: every value parses`, (value) => {
      expect(schema.safeParse(value).error?.issues).toBeUndefined()
    })
  }
})

describe('parsed', () => {
  it.prop([parsed(z.string().transform((s) => s.length))])('applies transforms', (value) => {
    expect(typeof value).toBe('number')
  })

  it.prop([parsed(z.object({ n: z.number().default(7) }))])('applies defaults', (value) => {
    expect(typeof value.n).toBe('number')
  })

  it.prop([parsed(z.strictObject({ a: z.string() }).or(z.object({ b: z.number() })))])(
    'strips unknown keys',
    (value) => {
      expect(Object.keys(value).every((key) => key === 'a' || key === 'b')).toBe(true)
    },
  )
})

describe('extra keys', () => {
  const Obj = z.object({ a: z.string() })
  const hasExtras = (o: object) => Object.keys(o).some((key) => key !== 'a')

  test('appear on some objects, not most', () => {
    const share = fc.sample(valid(Obj), 2000).filter(hasExtras).length / 2000
    expect(share).toBeGreaterThan(0.1)
    expect(share).toBeLessThan(0.5)
  })

  test('can be turned off', () => {
    expect(fc.sample(valid(Obj, { extraKeys: false }), 500).some(hasExtras)).toBe(false)
  })
})

describe('overrides', () => {
  const Id = z.custom<`usr_${string}`>((v) => typeof v === 'string' && v.startsWith('usr_'))
  const User = z.object({ id: Id, name: z.string() })

  test('unsupported schemas name the path and suggest an override', () => {
    expect(() => valid(User)).toThrow(ZodzillaError)
    expect(() => valid(User)).toThrow(/id \(custom\).*override/)
  })

  it.prop([
    valid(User, {
      overrides: [
        override(
          Id,
          fc.string().map((s) => `usr_${s}` as const),
        ),
      ],
    }),
  ])('replace generation for that exact schema', (user) => {
    expect(User.safeParse(user).success).toBe(true)
  })

  // Random fields rarely satisfy a cross-field refinement, so it needs an override
  const Signup = z.object({ password: z.string().min(8), confirm: z.string() }).refine((o) => o.password === o.confirm)
  const matching = fc.string({ minLength: 8 }).map((password) => ({ password, confirm: password }))

  it.prop([valid(Signup, { overrides: [override(Signup, matching)] })])('cover cross-field refinements', (signup) => {
    expect(Signup.safeParse(signup).success).toBe(true)
  })
})

describe('errors', () => {
  test('contradictory bounds fail when the arbitrary is built', () => {
    expect(() => valid(z.string().min(5).max(2))).toThrow(/No value fits \(root\)/)
    expect(() => valid(z.object({ n: z.int().gt(1).lt(2) }))).toThrow(/No value fits n/)
  })

  test('a refinement nothing passes gives up with a useful error', () => {
    const Impossible = z.object({ code: z.string().refine(() => false) })
    expect(() => fc.sample(valid(Impossible, { maxRejections: 50 }), 1)).toThrow(
      /code: 50 attempts in a row failed its schema/,
    )
  })

  test('z.never() is reported, not generated', () => {
    expect(() => valid(z.object({ nope: z.never() }))).toThrow(/nope is z.never\(\)/)
  })
})

describe('recursion', () => {
  interface Node {
    children: Node[]
  }
  const Tree: z.ZodType<Node, Node> = z.lazy(() => z.object({ children: z.array(Tree) }))
  const depth = (node: Node): number => 1 + Math.max(0, ...node.children.map(depth))

  test('stays within maxDepth (plus the leaf level)', () => {
    for (const tree of fc.sample(valid(Tree, { maxDepth: 3 }), 200)) expect(depth(tree)).toBeLessThanOrEqual(5)
  })

  test('still produces some nesting', () => {
    expect(fc.sample(valid(Tree), 200).some((tree) => depth(tree) > 2)).toBe(true)
  })
})
