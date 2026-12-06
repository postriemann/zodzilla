import { it } from '@fast-check/vitest'
import fc from 'fast-check'
import { describe, expect, onTestFinished, test, vi } from 'vitest'
import * as z from 'zod'
import {
  CheckFailure,
  check,
  describeSchema,
  type Matcher,
  override,
  parsed,
  valid,
  zz,
  ZodzillaError,
} from '../src/index.js'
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

describe('unions', () => {
  // The second option's refine almost never agrees with its regex, so it can't be generated
  const unionWithADeadOption = () =>
    z.union([
      z.string().regex(/^a:[^:]+$/),
      z
        .string()
        .regex(/^b:[^:]+$/)
        .refine((s) => /^b:[0-9a-f]{8}-[0-9a-f]{4}$/.test(s)),
    ])
  const quietly = <T>(run: () => T): T => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      return run()
    } finally {
      warn.mockRestore()
    }
  }

  test("generate from the other options when one can't be generated", () => {
    const Id = unionWithADeadOption()
    const ids = quietly(() => fc.sample(valid(Id), { numRuns: 200, seed: 1 }))
    expect(ids.every((id) => Id.safeParse(id).success)).toBe(true)
  })

  test('do so inside arrays and objects', () => {
    const Selection = z.object({ ids: z.array(unionWithADeadOption()).min(1) })
    const selections = quietly(() => fc.sample(valid(Selection), { numRuns: 200, seed: 1 }))
    expect(selections.every((s) => Selection.safeParse(s).success)).toBe(true)
  })

  test('do so for unions of unions', () => {
    const Nested = z.union([z.union([unionWithADeadOption(), z.int()]), z.boolean()])
    const values = quietly(() => fc.sample(valid(Nested), { numRuns: 300, seed: 1 }))
    expect(values.every((v) => Nested.safeParse(v).success)).toBe(true)
    // A nested union whose every option is dead counts as a dead option of the outer one
    const Outer = z.union([z.union([z.string().refine(() => false), z.number().refine(() => false)]), z.boolean()])
    expect(quietly(() => fc.sample(valid(Outer, { maxRejections: 20 }), 50)).every((v) => typeof v === 'boolean')).toBe(
      true,
    )
  })

  test('skip an option that fails to build, like a z.custom() with no override', () => {
    const Id = z.union([z.string().regex(/^a:/), z.custom((v) => typeof v === 'string')])
    const ids = quietly(() => fc.sample(valid(Id), { numRuns: 50, seed: 1 }))
    expect(ids.every((id) => typeof id === 'string' && id.startsWith('a:'))).toBe(true)
  })

  test('throw only when no option can be built or generated', () => {
    const Unbuildable = z.object({
      id: z.union([z.custom((v) => typeof v === 'string'), z.instanceof(Date).refine(() => false)]),
    })
    expect(() => quietly(() => valid(Unbuildable))).toThrow(
      /id: none of its options could be generated \(union option 1 of 2: custom; union option 2 of 2: custom with a \.refine\(\)\)/,
    )
  })

  test('find out once per option whether it can be generated, not on every check', () => {
    let calls = 0
    const Id = z.union([
      z.string().regex(/^a:[^:]+$/),
      z
        .string()
        .regex(/^b:[^:]+$/)
        .refine((s) => {
          calls++
          return /^b:[0-9a-f]{8}-[0-9a-f]{4}$/.test(s)
        }),
    ])
    quietly(() => fc.sample(valid(Id), { numRuns: 50, seed: 1 }))
    expect(calls).toBeGreaterThan(0)
    calls = 0
    // A second check builds everything afresh, but knows the option can't be generated
    quietly(() => fc.sample(valid(Id), { numRuns: 50, seed: 2 }))
    expect(calls).toBe(0)
    // Overrides can change the answer, so with any, it finds out again
    const unrelated = override((_, path) => path === 'nothing', fc.constant('x'))
    quietly(() => fc.sample(valid(Id, { overrides: [unrelated] }), { numRuns: 50, seed: 3 }))
    expect(calls).toBeGreaterThan(0)
  })

  test('throw only when no option can be generated', () => {
    const Impossible = z.union([z.string().refine(() => false), z.number().refine(() => false)])
    expect(() => quietly(() => fc.sample(valid(Impossible, { maxRejections: 20 }), 5))).toThrow(
      /none of its options could be generated/,
    )
  })

  test('warn once about an option that goes untested', () => {
    const Id = unionWithADeadOption()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      fc.sample(valid(Id), { numRuns: 100, seed: 1 })
      fc.sample(valid(Id), { numRuns: 100, seed: 2 })
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0]?.[0])).toMatch(/option 2 of 2.*untested/s)
    } finally {
      warn.mockRestore()
    }
  })

  test('stay deterministic for a seed, including replays', async () => {
    const Id = unionWithADeadOption()
    const sample = () => quietly(() => fc.sample(valid(Id), { numRuns: 100, seed: 5 }))
    expect(sample()).toEqual(sample())
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    onTestFinished(() => warn.mockRestore())
    const tooLong = (id: unknown) => {
      if (String(id).length > 4) throw new Error('too long')
    }
    const failure = async (options: { replay?: string }) =>
      (await check(tooLong, { input: Id, rejects: false, seed: 3, ...options }).then(
        () => undefined,
        (e: unknown) => e,
      )) as CheckFailure
    const first = await failure({})
    expect(first).toBeInstanceOf(CheckFailure)
    expect((await failure({ replay: first.replay })).input).toEqual(first.input)
  })
})

describe('messages about union options', () => {
  const warnings = (run: () => unknown) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      run()
      return warn.mock.calls.map((call) => String(call[0]))
    } finally {
      warn.mockRestore()
    }
  }

  test('name the option by position, with a short description', () => {
    const Selection = z.object({
      selection: z
        .array(
          z.union([
            z.int(),
            z
              .string()
              .regex(/^b:[^:]+$/)
              .refine(() => false),
          ]),
        )
        .min(1),
    })
    const [warning] = warnings(() => fc.sample(valid(Selection), { numRuns: 20, seed: 1 }))
    expect(warning).toContain('selection[] (union option 2 of 2: string matching /^b:[^:]+$/ with a .refine())')
  })

  test('name the option for a z.custom() nested in a union', () => {
    const Doc = z.object({ id: z.union([z.string(), z.custom<string>((v) => typeof v === 'string')]) })
    const [warning] = warnings(() => fc.sample(valid(Doc), { numRuns: 20, seed: 1 }))
    expect(warning).toMatch(/Can't generate values for id \(union option 2 of 2: custom\)/)
  })

  test('put what a schema is first, then the union option it sits in', () => {
    const Doc = z.union([z.string(), z.object({ id: z.custom<string>((v) => typeof v === 'string') })])
    const [warning] = warnings(() => fc.sample(valid(Doc), { numRuns: 20, seed: 1 }))
    expect(warning).toContain("Can't generate values for id (custom; in union option 2 of 2: object (id))")
  })

  test("say a regex fast-check can't generate from once, when the option already shows it", () => {
    // A lookahead, and digits that random text almost never lines up to match
    const Code = z.object({ code: z.union([z.int(), z.string().regex(/^(?=\d{6}$)\d+$/)]) })
    const [warning] = warnings(() => fc.sample(valid(Code, { maxRejections: 50 }), { numRuns: 20, seed: 1 }))
    expect(warning).toMatch(
      /^zodzilla: Can't generate strings for code \(union option 2 of 2: string matching \/\^\(\?=\\d\{6\}\$\)\\d\+\$\/\): fast-check can't generate from lookaheads/,
    )
    expect(warning?.match(/matching/g)).toHaveLength(1)
  })

  test('list every option when none can be generated', () => {
    const Impossible = z.object({
      pick: z.union([z.email().refine(() => false), z.object({ a: z.string(), b: z.int() }).refine(() => false)]),
    })
    let error: unknown
    warnings(() => {
      try {
        fc.sample(valid(Impossible, { maxRejections: 20 }), 1)
      } catch (e) {
        error = e
      }
    })
    expect(error).toBeInstanceOf(ZodzillaError)
    expect((error as Error).message).toMatch(/pick: none of its options could be generated/)
    expect((error as Error).message).toContain('union option 1 of 2: email string with a .refine()')
    expect((error as Error).message).toContain('union option 2 of 2: object (a, b) with a .refine()')
  })
})

describe('lengths', () => {
  const lengthsOf = (values: { length: number }[]) => new Set(values.map((v) => v.length))
  const many = { numRuns: 5000, seed: 1 }

  test('strings reach their max, one under it, and their min', () => {
    const lengths = lengthsOf(fc.sample(valid(z.string().min(3).max(70)), many))
    expect([70, 69, 3].every((n) => lengths.has(n))).toBe(true)
    expect(Math.max(...fc.sample(valid(z.string().max(70)), many).map((s) => s.length))).toBe(70)
  })

  test('so do strings with a required prefix', () => {
    const lengths = lengthsOf(fc.sample(valid(z.string().startsWith('id_').max(20)), many))
    expect(lengths.has(20) && lengths.has(19)).toBe(true)
  })

  test('arrays reach their max, one under it, and their min', () => {
    const lengths = lengthsOf(fc.sample(valid(z.array(z.int()).min(2).max(50)), many))
    expect([50, 49, 2].every((n) => lengths.has(n))).toBe(true)
  })

  test('sets get up to their max', () => {
    const sizes = fc.sample(valid(z.set(z.int()).max(30)), many).map((s) => s.size)
    expect(Math.max(...sizes)).toBe(30)
  })

  test('so a limit across fields gets exercised', () => {
    const Name = z
      .object({ given: z.string().max(70), family: z.string().max(70) })
      .refine((n) => `${n.given} ${n.family}`.length <= 70)
    const names = fc.sample(valid(Name), many)
    expect(names.some((n) => `${n.given} ${n.family}`.length > 50)).toBe(true)
  })

  test('very large maximums are left alone, rather than building huge values', () => {
    const longest = (values: { length: number }[]) => Math.max(...values.map((v) => v.length))
    expect(longest(fc.sample(valid(z.array(z.int()).max(10_000)), many))).toBeLessThan(1000)
    expect(longest(fc.sample(valid(z.string().max(1_000_000)), many))).toBeLessThan(1000)
  })
})

describe('values that databases choke on', () => {
  // The share of 4,000 values that match
  const share = <T>(arb: fc.Arbitrary<T>, match: (value: T) => boolean) =>
    fc.sample(arb, { numRuns: 4000, seed: 1 }).filter(match).length / 4000
  const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/
  const DATE_LIKE = ['0', '0000-00-00', '+275760-09-13T00:00:00Z']

  test('free text gets NUL bytes, lone surrogates, a lone space and date-like strings', () => {
    const text = valid(z.string())
    expect(share(text, (s) => s.includes('\0'))).toBeGreaterThan(0.04)
    expect(share(text, (s) => lone.test(s))).toBeGreaterThan(0.04)
    for (const value of [' ', ...DATE_LIKE]) expect(share(text, (s) => s === value)).toBeGreaterThan(0.03)
  })

  test('so do strings checked by a refine or a regex, where it accepts them', () => {
    const parses = valid(z.string().refine((s) => !Number.isNaN(Date.parse(s))))
    expect(share(parses, (s) => s === '0')).toBeGreaterThan(0.03)
    expect(share(parses, (s) => s === '+275760-09-13T00:00:00Z')).toBeGreaterThan(0.03)
    expect(share(valid(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)), (s) => s === '0000-00-00')).toBeGreaterThan(0.03)
  })

  test('numbers get values just past an integer column, and ones that are barely not whole', () => {
    for (const value of [1.0000000000000002, 5e-324, 2147483648, 2 ** 53]) {
      expect(share(valid(z.number()), (n) => n === value)).toBeGreaterThan(0.03)
    }
    expect(share(valid(z.int()), (n) => n === 2147483648)).toBeGreaterThan(0.03)
  })

  test('within their bounds', () => {
    const small = fc.sample(valid(z.object({ n: z.number().max(1000), s: z.string().max(5) })), 4000)
    expect(small.every(({ n, s }) => n <= 1000 && s.length <= 5)).toBe(true)
  })

  test('a NUL in one free-text field is found within 20 runs, for most seeds', async () => {
    const Search = z.object({ q: z.string(), page: z.int().min(1).max(100) })
    const search = (raw: unknown) => {
      if (Search.parse(raw).q.includes('\0')) throw new Error('invalid byte sequence for encoding "UTF8": 0x00')
    }
    // About seven seeds in ten find it, with a median of 12 runs
    let found = 0
    for (let seed = 1; seed <= 60; seed++) {
      await check(search, { input: Search, numRuns: 20, seed, rejects: false }).catch(() => found++)
    }
    expect(found).toBeGreaterThan(30)
  })
})

describe('regexes', () => {
  test('case-insensitive ones match, with letters in mixed case', () => {
    const Code = z.string().regex(/^ab-[0-9]{3}$/i)
    const codes = fc.sample(valid(Code), { numRuns: 200, seed: 1 })
    expect(codes.every((code) => Code.safeParse(code).success)).toBe(true)
    expect(codes.some((code) => /[A-Z]/.test(code))).toBe(true)
    expect(codes.some((code) => /[a-z]/.test(code))).toBe(true)
  })

  test('sticky ones match', () => {
    const Code = z.string().regex(/ab-[0-9]{3}/y)
    expect(fc.sample(valid(Code), { numRuns: 200, seed: 1 }).every((code) => Code.safeParse(code).success)).toBe(true)
  })

  test("a loose pattern fast-check can't generate from still works, from random text", () => {
    const Code = z.string().regex(/^(?=.*\d).{3,}$/)
    const codes = fc.sample(valid(Code), { numRuns: 200, seed: 1 })
    expect(codes).toHaveLength(200)
    expect(codes.every((code) => Code.safeParse(code).success)).toBe(true)
  })

  test("a strict one gives the reason fast-check couldn't help, once random text runs out", () => {
    const Signup = z.object({ password: z.string().regex(/^(?=.*[A-Z]{4})[A-Za-z]{30}$/) })
    expect(() => fc.sample(valid(Signup, { maxRejections: 50 }), 1)).toThrow(
      "Can't generate strings for password matching /^(?=.*[A-Z]{4})[A-Za-z]{30}$/: fast-check can't generate " +
        "from lookaheads, and 50 random strings in a row didn't match it either. Pass an override",
    )
  })

  test("so does one with a flag fast-check can't generate from", () => {
    const Letters = z.string().regex(new RegExp(String.raw`^[\p{L}--[a-z]]{30}$`, 'v'))
    expect(() => fc.sample(valid(Letters, { maxRejections: 50 }), 1)).toThrow(
      /fast-check can't generate from the v flag, and 50 random strings/,
    )
  })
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

  // Stands in for a library that builds its schemas inside a function and doesn't export the pieces
  const libraryId = () =>
    z
      .string()
      .regex(/^b:[^:]+$/)
      .refine((s) => /^b:[0-9a-f]{8}$/.test(s))
      .describe('b-id')
  const Doc = z.object({ owner: libraryId(), ids: z.array(z.union([z.int(), libraryId()])) })
  const ids = (doc: z.output<typeof Doc>) => [doc.owner, ...doc.ids.filter((id) => typeof id === 'string')]

  test("can match by path, for schemas the caller can't import", () => {
    const docs = fc.sample(
      valid(Doc, { overrides: [override((_, path) => path === 'owner', fc.constant('b:0000abcd'))] }),
      {
        numRuns: 100,
        seed: 1,
      },
    )
    expect(docs.every((doc) => doc.owner === 'b:0000abcd')).toBe(true)
  })

  test('can match by description', () => {
    const bIds = fc.stringMatching(/^b:[0-9a-f]{8}$/)
    const docs = fc.sample(valid(Doc, { overrides: [override((schema) => schema.description === 'b-id', bIds)] }), {
      numRuns: 100,
      seed: 1,
    })
    expect(docs.every((doc) => ids(doc).every((id) => /^b:[0-9a-f]{8}$/.test(id)))).toBe(true)
    expect(docs.every((doc) => Doc.safeParse(doc).success)).toBe(true)
  })

  test('can match by regex source', () => {
    const matchesB = (schema: { _zod: { def: { checks?: { _zod: { def: unknown } }[] } } }) =>
      (schema._zod.def.checks ?? []).some(
        (check) => (check._zod.def as { pattern?: RegExp }).pattern?.source === '^b:[^:]+$',
      )
    const docs = fc.sample(valid(Doc, { overrides: [override(matchesB, fc.constant('b:12345678'))] }), {
      numRuns: 100,
      seed: 1,
    })
    expect(docs.every((doc) => ids(doc).every((id) => id === 'b:12345678'))).toBe(true)
  })

  test('can tell union options apart, by description or position', () => {
    const Id = z.union([z.string().regex(/^a:[^:]+$/), z.string().regex(/^b:[^:]+$/)])
    const run = (match: Matcher, stand: string) =>
      fc.sample(valid(Id, { overrides: [override(match, fc.constant(stand))] }), { numRuns: 200, seed: 1 })
    const byDescription = run((_, __, info) => info.description.startsWith('string matching /^b:'), 'b:override')
    expect(byDescription.some((id) => id === 'b:override')).toBe(true)
    expect(byDescription.every((id) => id === 'b:override' || /^a:[^:]+$/.test(id))).toBe(true)
    const byPosition = run((_, __, info) => info.option?.position === 2 && info.option.of === 2, 'b:second')
    expect(byPosition.some((id) => id === 'b:second')).toBe(true)
    expect(byPosition.every((id) => id === 'b:second' || /^a:[^:]+$/.test(id))).toBe(true)
  })

  test('describeSchema gives the description predicates and messages use', () => {
    expect(
      describeSchema(
        z
          .string()
          .regex(/^b:/)
          .refine(() => true),
      ),
    ).toBe('string matching /^b:/ with a .refine()')
    expect(describeSchema(z.object({ a: z.int(), b: z.email() }))).toBe('object (a, b)')
    expect(zz.describeSchema).toBe(describeSchema)
  })

  test('the instance form still checks the arbitrary fits the schema', () => {
    // Never called: this only checks the types
    // @ts-expect-error an arbitrary of numbers doesn't fit a string schema
    const typesOnly = () => override(z.string(), fc.integer())
    expect(typesOnly).toBeTypeOf('function')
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
