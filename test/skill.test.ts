import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import * as api from '../src/api.js'
import * as openapi from '../src/adapters/openapi.js'
import * as trpc from '../src/adapters/trpc.js'

const skill = readFileSync(new URL('../skills/zodzilla-flows/SKILL.md', import.meta.url), 'utf8')

test('the skill has the name and description agents look for', () => {
  const front = /^---\nname: ([a-z0-9-]+)\ndescription: (.+)\n---\n/.exec(skill)
  expect(front?.[1]).toBe('zodzilla-flows')
  expect(front?.[2]!.length).toBeLessThan(1024)
})

test('every function the skill names exists', () => {
  const named = new Set([...skill.matchAll(/\bzz\.(\w+)/g)].map((match) => match[1]!))
  expect(named.size).toBeGreaterThanOrEqual(5)
  for (const name of named) expect(api, name).toHaveProperty(name)
  expect(trpc).toHaveProperty('fromTrpc')
  expect(openapi).toHaveProperty('fromOpenApi')
})

test('every option the skill gives a flow or chains exists', () => {
  const options = ['actors', 'invalidAt', 'idPool', 'budgetMs', 'numRuns', 'examples', 'allowHosts']
  for (const option of options) expect(skill).toContain(option)
  // Checked against the option types at compile time
  const flow: Required<Pick<api.FlowOptions, 'actors' | 'invalidAt' | 'idPool' | 'budgetMs' | 'numRuns'>> = {
    actors: {},
    invalidAt: 'last',
    idPool: false,
    budgetMs: 1,
    numRuns: 1,
  }
  expect(flow).toBeDefined()
})
