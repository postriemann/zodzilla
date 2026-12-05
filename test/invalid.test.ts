import { it } from '@fast-check/vitest'
import fc from 'fast-check'
import { describe, expect, test, vi } from 'vitest'
import * as z from 'zod'
import { type InvalidInput, invalid, ZodzillaError } from '../src/index.js'
import { schemas } from './schemas.js'

const acceptsAnything = new Set(['any', 'unknown', 'catch'])

const startsWith = (path: readonly PropertyKey[], prefix: readonly PropertyKey[]) =>
  prefix.every((key, i) => path[i] === key)

describe('invalid', () => {
  for (const [name, schema] of Object.entries(schemas)) {
    if (acceptsAnything.has(name)) continue
    it.prop([invalid(schema)])(`${name}: every value is rejected at its reported path`, (bad) => {
      const result = schema.safeParse(bad.value)
      expect(result.success).toBe(false)
      expect(bad.issues).toEqual(result.error?.issues)
      expect(bad.issues.some((issue) => startsWith(issue.path, bad.path))).toBe(true)
    })
  }

  test('schemas that accept anything have nothing to generate', () => {
    for (const name of acceptsAnything) expect(() => invalid(schemas[name]!)).toThrow(ZodzillaError)
  })
})

describe('unions', () => {
  test("an option that fails to build doesn't stop invalid values for the union", () => {
    const Doc = z.union([z.string(), z.object({ id: z.custom((v) => typeof v === 'string') })])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const samples = fc.sample(invalid(Doc), { numRuns: 100, seed: 1 })
      expect(samples.every((bad) => !Doc.safeParse(bad.value).success)).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })

  test("an option that can't be generated doesn't stop invalid values for the schema around it", () => {
    const Id = z.union([
      z.string().regex(/^a:[^:]+$/),
      z
        .string()
        .regex(/^b:[^:]+$/)
        .refine((s) => /^b:[0-9a-f]{8}-[0-9a-f]{4}$/.test(s)),
    ])
    const Selection = z.object({ ids: z.array(Id).min(1) })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const samples = fc.sample(invalid(Selection), { numRuns: 200, seed: 1 })
      expect(samples.every((bad) => !Selection.safeParse(bad.value).success)).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })
})

describe('strategies', () => {
  const sample = (schema: z.ZodType) => fc.sample(invalid(schema), 2000)
  const someValue = (samples: InvalidInput[], predicate: (value: unknown) => boolean) =>
    samples.some((bad) => predicate(bad.value))
  const somePath = (samples: InvalidInput[], path: PropertyKey[]) =>
    samples.some((bad) => JSON.stringify(bad.path) === JSON.stringify(path))

  test('numbers: just past each bound, non-integers, non-finite values and wrong types', () => {
    const samples = sample(z.int().min(0).max(10))
    const isNumber = (v: unknown): v is number => typeof v === 'number'
    expect(someValue(samples, (v) => isNumber(v) && v < 0 && v > -1000)).toBe(true)
    expect(someValue(samples, (v) => isNumber(v) && v > 10 && v < 1000)).toBe(true)
    expect(someValue(samples, (v) => isNumber(v) && v > 0 && v < 10 && !Number.isInteger(v))).toBe(true)
    expect(someValue(samples, (v) => Number.isNaN(v))).toBe(true)
    expect(someValue(samples, (v) => typeof v === 'string')).toBe(true)
  })

  test('strings: too short, too long and off-format', () => {
    const samples = sample(z.string().min(3).max(5))
    expect(someValue(samples, (v) => typeof v === 'string' && v.length < 3)).toBe(true)
    expect(someValue(samples, (v) => typeof v === 'string' && v.length > 5)).toBe(true)
    expect(someValue(sample(z.email()), (v) => typeof v === 'string')).toBe(true)
  })

  test('enums: near misses of real values', () => {
    const samples = sample(z.enum(['draft', 'live']))
    expect(someValue(samples, (v) => v === 'DRAFT' || v === 'LIVE')).toBe(true)
  })

  test('objects: missing keys, broken fields and unrecognised keys, each at the right path', () => {
    const Account = z.strictObject({ id: z.uuid(), profile: z.object({ age: z.int().min(13) }) })
    const samples = sample(Account)
    expect(samples.some((bad) => somePath([bad], ['id']) && !Object.hasOwn(bad.value as object, 'id'))).toBe(true)
    expect(somePath(samples, ['profile', 'age'])).toBe(true)
    expect(samples.some((bad) => bad.issues.some((issue) => issue.code === 'unrecognized_keys'))).toBe(true)
  })

  test('arrays: the broken element is reported by index', () => {
    const samples = sample(z.array(z.number()).min(1))
    expect(samples.some((bad) => typeof bad.path[0] === 'number')).toBe(true)
  })

  test('recursive schemas: broken values inside child nodes', () => {
    const Tree: z.ZodType<{ name: string; children: unknown[] }> = z.lazy(() =>
      z.object({ name: z.string(), children: z.array(Tree) }),
    )
    const samples = sample(Tree)
    expect(samples.some((bad) => bad.path.length >= 3 && bad.path[0] === 'children')).toBe(true)
  })
})
