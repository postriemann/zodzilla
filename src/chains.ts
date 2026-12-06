import fc from 'fast-check'
import { ZodzillaError } from './internal.js'
import { Redactor } from './isolation.js'
import { type Links, linksOf } from './links.js'
import { Offline } from './offline.js'
import type { Options } from './options.js'
import type { IdPoolOptions } from './pool.js'
import { frames, fromEnvironment } from './runner.js'
import {
  type ActorRef,
  type Count,
  type Endpoint,
  type SuiteOptions,
  type Tally,
  callAs,
  checkSequences,
  goodFor,
  linked,
  mergeGroups,
  ratio,
  suiteFailure,
} from './suite.js'
import { valid } from './valid.js'

export interface ChainsOptions extends Options {
  /** Who calls are made as, by name. Each context goes to call() untouched. Default: one actor, 'anyone' */
  actors?: Record<string, unknown>
  /** What each actor may do with each endpoint, as for zz.suite */
  access?: SuiteOptions['access']
  /** How long a chain may get. Default 10 */
  maxSteps?: number
  /** Ids earlier calls returned go into later calls. Default on; false turns it off, to compare */
  idPool?: boolean | IdPoolOptions
  /** Stops requests to any host but loopback and allowHosts, and fails each. Default true */
  offline?: boolean
  allowHosts?: readonly string[]
  /** Caps the whole check */
  budgetMs?: number
  /** Keep going after a failure, up to 10 different ones per endpoint. Default true */
  collect?: boolean
  /** Runs for each endpoint that takes ids */
  numRuns?: number
  seed?: number
  maxShrinks?: number
}

/** What checkChains did, as it resolves to */
export interface ChainsReport {
  /** Runs made, and planned */
  runs: Count
  /** Why it made fewer runs than planned, if it did */
  partial?: string
  /** For each endpoint, the share of good calls past "not found", from 0 to 1, as single calls and in chains */
  endpoints: { name: string; pastNotFound: ChainReach }[]
  /** The same, across the endpoints that take ids */
  pastNotFound: ChainReach
}

export interface ChainReach {
  singleCalls?: number
  chains?: number
}

// Enough single calls to see how far they get, which for an endpoint that takes ids is rarely far
const SINGLE_CALLS = 20

/**
 * Checks random chains of calls, worked out from names: each endpoint that takes ids gets runs ending in a chain
 * that makes what it takes, so its calls get past "not found". Every call gets the checks a good input does in
 * zz.suite. Resolves to how far calls got, as single calls and in chains, or throws what it found
 */
export async function checkChains(endpoints: readonly Endpoint[], options: ChainsOptions = {}): Promise<ChainsReport> {
  const callSite = frames(new Error())
  const actors: ActorRef[] = Object.entries(options.actors ?? { anyone: undefined }).map(([name, context]) => ({
    name,
    context,
  }))
  if (!actors.length) throw new ZodzillaError('actors needs at least one actor')
  const links = new Map(endpoints.map((endpoint) => [endpoint, linksOf(endpoint)]))
  if (!linked(links)) {
    throw new ZodzillaError(
      'checkChains needs an endpoint that makes ids and another that takes them, like items.create, which ' +
        'returns { id }, and items.get, which takes { id }. Give endpoints produces and consumes where names ' +
        `don't say: ${endpoints.map((endpoint) => endpoint.name).join(', ')}`,
    )
  }
  const guard = options.offline === false ? undefined : await Offline.start(options.allowHosts)
  try {
    const started = Date.now()
    const deadline = options.budgetMs === undefined ? undefined : started + options.budgetMs
    const single = await singleCalls(endpoints, options, actors[0]!, guard)
    const suiteOptions: SuiteOptions = { ...options, sequences: { maxSteps: options.maxSteps ?? 10 } }
    const run = { actors, callSite, deadline, isolation: undefined, guard }
    const checked = await checkSequences(endpoints, links, suiteOptions, run, undefined)
    const takes = takers(links)
    const total = (tallies: ReadonlyMap<string, Tally>) =>
      ratio(
        [...tallies]
          .filter(([name]) => takes.has(name))
          .reduce((all, [, t]) => ({ calls: all.calls + t.calls, notFound: all.notFound + t.notFound }), {
            calls: 0,
            notFound: 0,
          }),
      )
    const report: ChainsReport = {
      runs: checked.report.runs,
      ...(checked.report.partial ? { partial: checked.report.partial } : {}),
      endpoints: endpoints.map(({ name }) => ({
        name,
        pastNotFound: defined({ singleCalls: ratio(single.get(name)), chains: ratio(checked.reach.get(name)) }),
      })),
      pastNotFound: defined({ singleCalls: total(single), chains: total(checked.reach) }),
    }
    const merged = mergeGroups(
      checked.groups.length ? [{ endpoint: { name: 'chains' }, groups: checked.groups }] : [],
      new Redactor(),
    )
    if (merged.length) throw suiteFailure(merged, endpoints.length, [], checked.report)
    return report
  } finally {
    await guard?.stop()
  }
}

/** Endpoints that take a kind of id that another endpoint makes */
function takers(links: ReadonlyMap<Endpoint, Links>): Set<string> {
  const made = new Set([...links.values()].flatMap((link) => Object.keys(link.produces)))
  return new Set(
    [...links]
      .filter(([, link]) => Object.values(link.consumes).some((kind) => made.has(kind)))
      .map(([endpoint]) => endpoint.name),
  )
}

/** How far a few good single calls to each endpoint get, as the first actor, to compare chains with */
async function singleCalls(
  endpoints: readonly Endpoint[],
  options: ChainsOptions,
  actor: ActorRef,
  guard: Offline | undefined,
): Promise<Map<string, Tally>> {
  const tallies = new Map<string, Tally>()
  for (const endpoint of endpoints) {
    const merged = { ...options, ...endpoint.options }
    let inputs: unknown[]
    try {
      const arb = goodFor(endpoint, valid(endpoint.input, merged), merged.maxRejections ?? 1000)
      const { seed } = fromEnvironment(endpoint.name, options)
      inputs = fc.sample(arb, { numRuns: SINGLE_CALLS, ...(seed === undefined ? {} : { seed }) })
    } catch (error) {
      if (error instanceof ZodzillaError) continue
      throw error
    }
    const tally: Tally = { calls: 0, notFound: 0 }
    for (const input of inputs) {
      const called = await callAs(endpoint, input, actor, guard)
      tally.calls++
      if (called.classification.kind === 'not-found') tally.notFound++
    }
    tallies.set(endpoint.name, tally)
  }
  return tallies
}

const defined = (reach: ChainReach): ChainReach =>
  Object.fromEntries(Object.entries(reach).filter(([, value]) => value !== undefined)) as ChainReach
