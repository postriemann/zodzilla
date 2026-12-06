import type { Classification } from './suite.js'
import type { Expectation, FlowEvent, TraceStep } from './flow.js'

/** Everything a view has seen, as an agent or a person reading a file would want it */
export interface ViewExport {
  format: 'zodzilla-view-export'
  version: 1
  exportedAt: string
  /** How to read it, and how to act on a failure */
  about: string
  checks: CheckSummary[]
}

export interface CheckSummary {
  name: string
  /** A flow, an endpoint checked on its own, or chains of endpoints */
  kind: 'flow' | 'endpoint' | 'chains'
  status: 'running' | 'passed' | 'failed'
  runs: number
  calls: number
  /** Calls made while simplifying a failure, which aren't counted with the rest */
  simplifyingTries: number
  steps: StepSummary[]
  failures: {
    step: number
    headline: string
    report: string
    replay: string
    plan?: unknown
    error?: { name: string; message: string; frame?: string }
    /** The simplified run that fails, step by step, with what each step sent and got back */
    trace?: TraceStep[]
  }[]
}

export interface StepSummary {
  step: number
  endpoint: string
  as: string
  expect: Expectation
  after: number[]
  /** Calls by how they were sorted */
  outcomes: Partial<Record<Classification['kind'] | 'skipped', number>>
  ms: { p50: number | null; p95: number | null; p99: number | null; max: number | null }
  recentCalls: {
    run: number
    kind: string
    ms?: number
    sent?: string
    got?: string
    reason?: string
    badInput?: string
  }[]
}

const ABOUT =
  'Checks zodzilla ran against an app, and what they found. A check is a flow of steps, an endpoint checked on ' +
  'its own (made-up good input, then bad input), or chains of endpoints. steps[].outcomes counts calls by how ' +
  'they were sorted: success, denied, not-found, invalid, refused, crash, or skipped when an earlier step ' +
  "didn't produce what it needed. Calls made while simplifying a failure are counted in simplifyingTries " +
  'instead. For each failure, report is the full report: a trace of the steps, the failing one marked with ✗, ' +
  'and what was thrown, with its causes, and trace has the same run as data: what each step sent and got ' +
  'back. replay reruns just that failure: pass it as the replay option of the ' +
  'same check, or set ZODZILLA_REPLAY to "<check name>=<replay>". plan is the simplified run that fails, which ' +
  'zz.checkFlow takes in its examples option, to keep it as a regression test once fixed.'

// Enough timings for steady percentiles, and enough calls to see what a step sends and gets
const MAX_TIMES = 5_000
const RECENT = 5

interface Check {
  summary: CheckSummary
  times: Map<number, number[]>
  shrinking: boolean
}

/** Keeps a running summary of every check a view is told about, for exporting */
export class Summary {
  private readonly checks = new Map<string, Check>()

  constructor(private readonly kindOf: (name: string) => CheckSummary['kind']) {}

  add(event: FlowEvent) {
    if (event.type === 'flow') {
      this.checks.set(event.flow, {
        summary: {
          name: event.flow,
          kind: this.kindOf(event.flow),
          status: 'running',
          runs: 0,
          calls: 0,
          simplifyingTries: 0,
          steps: event.steps.map((step) => ({
            ...step,
            outcomes: {},
            ms: { p50: null, p95: null, p99: null, max: null },
            recentCalls: [],
          })),
          failures: [],
        },
        times: new Map(),
        shrinking: false,
      })
      return
    }
    const check = this.checks.get(event.flow)
    if (!check) return
    const { summary } = check
    switch (event.type) {
      case 'run':
        check.shrinking = event.shrinking
        if (!event.shrinking) summary.runs++
        return
      case 'step': {
        if (check.shrinking) {
          summary.simplifyingTries++
          return
        }
        const step = summary.steps[event.step - 1]
        if (!step) return
        summary.calls++
        step.outcomes[event.kind] = (step.outcomes[event.kind] ?? 0) + 1
        if (event.ms !== undefined) {
          const times = check.times.get(event.step) ?? []
          times.push(event.ms)
          if (times.length > MAX_TIMES) times.shift()
          check.times.set(event.step, times)
        }
        step.recentCalls.push({
          run: event.run,
          kind: event.kind,
          ...(event.ms === undefined ? {} : { ms: round(event.ms) }),
          ...(event.sent === undefined ? {} : { sent: event.sent }),
          ...(event.got === undefined ? {} : { got: event.got }),
          ...(event.reason === undefined ? {} : { reason: event.reason }),
          ...(event.bad === undefined ? {} : { badInput: event.bad }),
        })
        if (step.recentCalls.length > RECENT) step.recentCalls.shift()
        return
      }
      case 'failure':
        summary.failures.push({
          step: event.step,
          headline: event.headline,
          report: event.report,
          replay: event.replay,
          ...(event.plan === undefined ? {} : { plan: event.plan }),
          ...(event.error === undefined ? {} : { error: event.error }),
          ...(event.trace === undefined ? {} : { trace: event.trace }),
        })
        return
      case 'done':
        summary.status = event.passed ? 'passed' : 'failed'
        summary.runs = event.runs
        check.shrinking = false
        return
    }
  }

  /** Every check, or just the one called `only` */
  export(only?: string): ViewExport {
    const checks = [...this.checks.values()]
      .filter((check) => only === undefined || check.summary.name === only)
      .map(({ summary, times }) => ({
        ...summary,
        steps: summary.steps.map((step) => ({ ...step, ms: percentiles(times.get(step.step) ?? []) })),
      }))
    return { format: 'zodzilla-view-export', version: 1, exportedAt: new Date().toISOString(), about: ABOUT, checks }
  }
}

function percentiles(values: number[]): StepSummary['ms'] {
  if (!values.length) return { p50: null, p95: null, p99: null, max: null }
  const sorted = [...values].sort((a, b) => a - b)
  const at = (p: number) => round(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!)
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99), max: round(sorted.at(-1)!) }
}

const round = (ms: number) => Math.round(ms * 100) / 100
