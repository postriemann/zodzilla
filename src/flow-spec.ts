import { type Expectation, type Flow, flow } from './flow.js'
import { ZodzillaError } from './internal.js'
import type { Endpoint } from './suite.js'

/**
 * A flow as plain data, as zodzilla/view's editor makes it: each step names an endpoint, and its input fixes some
 * fields, as values or as references to what an earlier step returned, written { $ref: { step, path } }
 */
export interface FlowSpec {
  name: string
  steps: FlowSpecStep[]
}

export interface FlowSpecStep {
  /** An endpoint's name, as the endpoints given to flowFromSpec have it */
  endpoint: string
  as?: string
  expect?: Expectation
  /** The fields this step fixes. The rest are made up from the endpoint's schema */
  input?: Record<string, unknown>
  /** Where the step sits in the view's flow editor. Running the flow ignores it */
  at?: { x: number; y: number }
}

const EXPECTATIONS: readonly Expectation[] = ['success', 'denied', 'not-found', 'invalid', 'any']

/** A reference in a spec: to step `step`, counting from 1, at `path` in what it returned */
function refIn(value: unknown): { step: number; path: (string | number)[] } | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const keys = Object.keys(value)
  if (keys.length !== 1 || keys[0] !== '$ref') return undefined
  const ref = (value as { $ref?: { step?: unknown; path?: unknown } }).$ref
  return typeof ref?.step === 'number' && Array.isArray(ref.path)
    ? (ref as { step: number; path: (string | number)[] })
    : undefined
}

/** Makes a flow from a spec, calling the endpoints it names */
export function flowFromSpec(spec: FlowSpec, endpoints: readonly Endpoint[]): Flow {
  const name = typeof spec?.name === 'string' ? spec.name.trim() : ''
  if (!name) throw new ZodzillaError('A flow needs a name')
  if (!Array.isArray(spec.steps) || !spec.steps.length) throw new ZodzillaError(`${name} has no steps`)
  const byName = new Map(endpoints.map((endpoint) => [endpoint.name, endpoint]))
  // Checked first, so a mistake is reported as the spec has it, not from inside zz.flow
  spec.steps.forEach((step, i) => {
    const where = `${name}: step ${i + 1}`
    if (!byName.has(step?.endpoint)) {
      throw new ZodzillaError(`${where} calls ${String(step?.endpoint)}, which isn't one of the endpoints`)
    }
    if (step.expect !== undefined && !EXPECTATIONS.includes(step.expect)) {
      throw new ZodzillaError(
        `${where} expects '${String(step.expect)}', which should be one of ${EXPECTATIONS.map((e) => `'${e}'`).join(', ')}`,
      )
    }
    if (
      step.input !== undefined &&
      (typeof step.input !== 'object' || step.input === null || Array.isArray(step.input))
    ) {
      throw new ZodzillaError(`${where}'s input should be an object of the fields it fixes`)
    }
    walk(step.input, (ref) => {
      if (!Number.isInteger(ref.step) || ref.step < 1 || ref.step > i) {
        throw new ZodzillaError(`${where} refers to step ${ref.step}, which doesn't come before it`)
      }
    })
  })
  return flow(name, ({ step }) => {
    const refs: unknown[] = []
    for (const s of spec.steps) {
      const input = s.input === undefined ? undefined : fill(s.input, refs)
      refs.push(
        step(byName.get(s.endpoint)!, input as never, {
          ...(s.as === undefined ? {} : { as: s.as }),
          ...(s.expect === undefined ? {} : { expect: s.expect }),
        }),
      )
    }
  })
}

/** Calls `visit` with each reference in a spec's input */
function walk(value: unknown, visit: (ref: { step: number; path: (string | number)[] }) => void) {
  const ref = refIn(value)
  if (ref) return visit(ref)
  if (Array.isArray(value)) value.forEach((item) => walk(item, visit))
  else if (typeof value === 'object' && value !== null) Object.values(value).forEach((field) => walk(field, visit))
}

/** A spec's input with each reference made a real one, from the steps defined so far */
function fill(value: unknown, refs: readonly unknown[]): unknown {
  const ref = refIn(value)
  if (ref)
    return ref.path.reduce<unknown>((at, key) => (at as Record<string | number, unknown>)[key], refs[ref.step - 1])
  if (Array.isArray(value)) return value.map((item) => fill(item, refs))
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, fill(field, refs)]))
  }
  return value
}

/**
 * The spec as TypeScript, to keep in a test: a zz.flow call, with `endpoint(name)` standing for however the test
 * finds its endpoints
 */
export function flowSpecToCode(spec: FlowSpec): string {
  const referred = new Set<number>()
  spec.steps.forEach((step) => walk(step.input, (ref) => referred.add(ref.step)))
  const lines = [`const ${camel(spec.name)} = zz.flow(${quote(spec.name)}, ({ step }) => {`]
  spec.steps.forEach((step, i) => {
    const options = [
      ...(step.as === undefined ? [] : [`as: ${quote(step.as)}`]),
      ...(step.expect === undefined || step.expect === 'any' ? [] : [`expect: ${quote(step.expect)}`]),
    ]
    const args = [`endpoint(${quote(step.endpoint)})`]
    if (step.input !== undefined || options.length) args.push(step.input === undefined ? '{}' : code(step.input))
    if (options.length) args.push(`{ ${options.join(', ')} }`)
    const call = `step(${args.join(', ')})`
    lines.push(`  ${referred.has(i + 1) ? `const step${i + 1} = ${call}` : call}`)
  })
  lines.push('})')
  return lines.join('\n')
}

function code(value: unknown): string {
  const ref = refIn(value)
  if (ref)
    return `step${ref.step}${ref.path.map((key) => (typeof key === 'number' ? `[${key}]` : identifier(key) ? `.${key}` : `[${quote(key)}]`)).join('')}`
  if (Array.isArray(value)) return `[${value.map(code).join(', ')}]`
  if (typeof value === 'object' && value !== null) {
    const fields = Object.entries(value).map(([key, field]) => `${identifier(key) ? key : quote(key)}: ${code(field)}`)
    return fields.length ? `{ ${fields.join(', ')} }` : '{}'
  }
  if (typeof value === 'string') return quote(value)
  return value === undefined ? 'undefined' : JSON.stringify(value)
}

const identifier = (key: string) => /^[A-Za-z_$][\w$]*$/.test(key)
const quote = (text: string) => `'${text.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`

/** A flow's name as a variable, like shareAProject */
function camel(name: string): string {
  const words = name.split(/[^A-Za-z0-9]+/).filter(Boolean)
  const joined = words
    .map((word, i) => (i ? word[0]!.toUpperCase() + word.slice(1).toLowerCase() : word.toLowerCase()))
    .join('')
  return /^[A-Za-z_$]/.test(joined) ? joined : `flow${joined}`
}
