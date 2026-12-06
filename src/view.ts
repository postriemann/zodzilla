import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { type ChainsOptions, checkChains } from './chains.js'
import { type Flow, type FlowEvent, type FlowOptions, checkFlow, flow as defineFlow, shapeOf, specOf } from './flow.js'
import { type FlowSpec, flowFromSpec, flowSpecToCode } from './flow-spec.js'
import { type Schema, accepts, defOf, describeSchema, ZodzillaError } from './internal.js'
import { idLike } from './isolation.js'
import { kindOfKey, linksOf, resourceOf } from './links.js'
import { PAGE } from './view-page.js'
import { Summary } from './view-summary.js'
import { CheckFailure } from './runner.js'
import type { Endpoint } from './suite.js'

export interface ViewOptions {
  /** Default: any free port */
  port?: number
  /** Where to listen: loopback only, like 127.0.0.1 or ::1. Default 127.0.0.1 */
  host?: string
  /**
   * Keep the process running once checks finish, so the page stays live until you stop it. Default false: the
   * page keeps what it's shown, and the view doesn't hold the process open
   */
  keepOpen?: boolean
  /** Checks the page lists, to pick from and run */
  checks?: ViewChecks
}

/** What the page can run: flows, and endpoints to check one at a time or as chains */
export interface ViewChecks {
  flows?: readonly Flow[]
  endpoints?: readonly Endpoint[]
  /** Options for every check the page starts, like actors */
  options?: Omit<FlowOptions & ChainsOptions, 'onEvent' | 'name'>
  /** A JSON file to keep flows made in the page in, read when the view starts and written as they change */
  flowsFile?: string
}

/** A page that shows checks live as they run, and with `checks`, starts them */
export interface View {
  /** Where the page is */
  url: string
  /** Pass as a check's onEvent */
  onEvent: (event: FlowEvent) => void
  close: () => Promise<void>
  /** Resolves once the view closes, from close() or the page's Finish button */
  closed: Promise<void>
}

/** What the page is told about the checks it started, besides the checks' own events */
type JobEvent =
  | { type: 'job'; state: 'running'; check: string; index: number; total: number }
  | { type: 'job'; state: 'idle'; error?: string }

// Enough history for a page opened late to catch up on a long check, without keeping every call in memory
const MAX_EVENTS = 20_000
// Far more than any choice of checks needs
const MAX_BODY = 1_000_000

/**
 * Starts a page that shows checks as they run: each flow as a graph of its steps, with how each step's calls were
 * sorted and how long they took, the latest calls, and what failed. Given `checks`, the page lists them, to pick
 * from and run. It listens on loopback only, since what it shows can include your app's data, and only runs
 * checks for a request that carries the page's token
 */
export async function view({
  port = 0,
  host = '127.0.0.1',
  keepOpen = false,
  checks,
}: ViewOptions = {}): Promise<View> {
  if (!['127.0.0.1', '::1', 'localhost'].includes(host)) {
    throw new ZodzillaError(
      `zodzilla/view only listens on loopback, like 127.0.0.1, since what it shows can include your app's data, not on ${host}`,
    )
  }
  const flows = byName(checks?.flows ?? [], 'flows')
  const endpoints = byName(checks?.endpoints ?? [], 'endpoints')
  const actors = Object.keys(checks?.options?.actors ?? { anyone: undefined })
  // Flows made in the page, by name, as their specs, alongside the flows from code
  const specs = new Map<string, FlowSpec>()
  const make = (spec: FlowSpec): Flow => {
    const made = flowFromSpec(spec, [...endpoints.values()])
    for (const [i, step] of spec.steps.entries()) {
      if (step.as !== undefined && !actors.includes(step.as)) {
        throw new ZodzillaError(
          `${made.name}: step ${i + 1} is as '${step.as}', which isn't one of the actors: ${actors.join(', ')}`,
        )
      }
    }
    return made
  }
  const { flowsFile } = checks ?? {}
  if (flowsFile) {
    for (const spec of await readSpecs(flowsFile)) {
      try {
        flows.set(spec.name, make(spec))
        specs.set(spec.name, spec)
      } catch (error) {
        console.warn(
          `zodzilla/view: skipped a flow in ${flowsFile}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
  }
  const saveSpecs = async () => {
    if (!flowsFile) return
    const { writeFile } = await import('node:fs/promises')
    const file = { format: 'zodzilla-flow-specs', version: 1, flows: [...specs.values()] }
    await writeFile(flowsFile, `${JSON.stringify(file, null, 2)}\n`)
  }
  const token = crypto.randomUUID()
  const history: (FlowEvent | JobEvent)[] = []
  const clients = new Set<ServerResponse>()
  let running = false
  let stopping = false
  const summary = new Summary((name) =>
    flows.has(name) ? 'flow' : endpoints.has(name) ? 'endpoint' : name.startsWith('chains of ') ? 'chains' : 'flow',
  )

  const publish = (event: FlowEvent | JobEvent) => {
    if (event.type !== 'job') summary.add(event)
    history.push(event)
    // Past the cap, the oldest calls go, but never a flow's shape, which the page needs to draw it
    if (history.length > MAX_EVENTS) {
      const drop = history.findIndex((old) => old.type !== 'flow')
      if (drop !== -1) history.splice(drop, 1)
    }
    const text = frame(event)
    for (const client of clients) client.write(text)
  }

  /** Runs the checks picked in the page, one after another, telling the page how far it's got */
  const start = async (picked: Picked) => {
    const options = { ...checks?.options, ...(picked.numRuns === undefined ? {} : { numRuns: picked.numRuns }) }
    const queue: [string, () => Promise<unknown>][] = picked.flows.map((name) => [
      name,
      () => checkFlow(flows.get(name)!, { ...options, onEvent: publish }),
    ])
    const chosen = picked.endpoints.map((name) => endpoints.get(name)!)
    if (chosen.length && picked.mode === 'chains') {
      const name = `chains of ${chosen.length} endpoint${chosen.length === 1 ? '' : 's'}`
      queue.push([name, () => checkChains(chosen, { ...options, onEvent: publish, name })])
    } else {
      for (const endpoint of chosen) {
        const single = defineFlow(endpoint.name, ({ step }) => void step(endpoint))
        queue.push([endpoint.name, () => checkFlow(single, { ...options, invalidAt: 'last', onEvent: publish })])
      }
    }
    running = true
    stopping = false
    let error: string | undefined
    for (const [index, [check, run]] of queue.entries()) {
      if (stopping) break
      publish({ type: 'job', state: 'running', check, index: index + 1, total: queue.length })
      try {
        await run()
      } catch (thrown) {
        // A failure is what the page shows; anything else stopped the check from running at all
        if (!(thrown instanceof CheckFailure))
          error = `${check}: ${thrown instanceof Error ? thrown.message : String(thrown)}`
      }
    }
    running = false
    publish({ type: 'job', state: 'idle', ...(error === undefined ? {} : { error }) })
  }

  let resolveClosed!: () => void
  const closed = new Promise<void>((resolve) => (resolveClosed = resolve))
  // A request must name the view by its own address. A site that points its own name at loopback, to get round the
  // browser keeping sites apart, still sends that name, so gets nothing: not the page, its token, or the results
  let ownHosts: string[] = []
  const server = createServer((request, response) => {
    if (!ownHosts.includes(request.headers.host ?? '')) {
      response
        .writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
        .end('This view only answers to its own address')
      return
    }
    const path = new URL(request.url ?? '/', 'http://localhost').pathname
    if (request.method === 'GET' && path === '/') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      response.end(PAGE.replace('<body>', `<body data-token="${token}">`))
      return
    }
    if (request.method === 'GET' && path === '/events') {
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      })
      response.write('retry: 1000\n\n')
      for (const event of history) response.write(frame(event))
      if (!keepOpen) response.socket?.unref()
      clients.add(response)
      request.on('close', () => clients.delete(response))
      return
    }
    if (request.method === 'GET' && path === '/export.json') {
      const only = new URL(request.url ?? '/', 'http://localhost').searchParams.get('check') ?? undefined
      json(response, 200, summary.export(only))
      return
    }
    if (request.method === 'GET' && path === '/catalog') {
      json(response, 200, {
        flows: [...flows.values()].map((flow) => ({
          name: flow.name,
          source: specs.has(flow.name) ? 'page' : 'code',
          editable: specs.has(flow.name),
          steps: shapeOf(flow, actors[0]!),
          spec: specs.get(flow.name) ?? specOf(flow),
        })),
        endpoints: [...endpoints.values()].map((endpoint) => {
          const { produces, consumes } = linksOf(endpoint)
          const takes = Object.entries(consumes).map(([field, kind]) => ({ field, kind }))
          return {
            name: endpoint.name,
            resource: resourceOf(endpoint.name),
            kind: endpoint.kind ?? 'write',
            // What it makes for other calls: kinds it gives without taking them itself
            makes: Object.keys(produces).filter((kind) => !takes.some((take) => take.kind === kind)),
            takes,
            fields: fieldsOf(endpoint),
          }
        }),
        actors,
        running,
      })
      return
    }
    if (
      request.method === 'POST' &&
      ['/run', '/stop', '/finish', '/flows', '/flows/delete', '/flows/code'].includes(path)
    ) {
      // Only the page itself may start checks: other sites can't send its token, or a custom header without asking
      const origin = request.headers.origin
      const own = origin === undefined || hostOf(origin) === request.headers.host
      if (!own || request.headers['x-zodzilla-token'] !== token)
        return json(response, 403, { error: "Only this view's own page can do that" })
      if (path === '/stop') {
        stopping = true
        return json(response, 200, { stopping: running })
      }
      if (path === '/finish') {
        json(response, 200, { finished: true })
        void close()
        return
      }
      if (path === '/flows' || path === '/flows/delete' || path === '/flows/code') {
        void readJson(request).then(
          async (body) => {
            if (path === '/flows/code') {
              const { spec } = (body ?? {}) as { spec?: FlowSpec }
              try {
                return json(response, 200, { code: flowSpecToCode(spec as FlowSpec) })
              } catch {
                return json(response, 400, { error: "That isn't a flow spec zodzilla can write as code" })
              }
            }
            if (path === '/flows/delete') {
              const { name } = (body ?? {}) as { name?: unknown }
              if (typeof name !== 'string' || !specs.has(name)) {
                return json(response, 400, { error: `There's no flow made in the page called ${JSON.stringify(name)}` })
              }
              specs.delete(name)
              flows.delete(name)
              await saveSpecs()
              return json(response, 200, { deleted: name })
            }
            const { spec, replaces } = (body ?? {}) as { spec?: FlowSpec; replaces?: unknown }
            try {
              const made = make(spec as FlowSpec)
              if (flows.has(made.name) && !specs.has(made.name)) {
                return json(response, 400, {
                  error: `A flow in your code is already called ${JSON.stringify(made.name)}`,
                })
              }
              // Renaming a flow made in the page replaces it
              if (typeof replaces === 'string' && replaces !== made.name && specs.has(replaces)) {
                specs.delete(replaces)
                flows.delete(replaces)
              }
              flows.set(made.name, made)
              specs.set(made.name, { ...(spec as FlowSpec), name: made.name })
              await saveSpecs()
              json(response, 200, { saved: made.name })
            } catch (error) {
              if (!(error instanceof ZodzillaError)) throw error
              json(response, 400, { error: error.message })
            }
          },
          (error: unknown) => json(response, 400, { error: String(error instanceof Error ? error.message : error) }),
        )
        return
      }
      void readJson(request).then(
        (body) => {
          const picked = pick(body, flows, endpoints)
          if (typeof picked === 'string') return json(response, 400, { error: picked })
          if (running) return json(response, 409, { error: 'Checks are already running. Stop them first' })
          json(response, 202, { started: true })
          void start(picked)
        },
        (error: unknown) => json(response, 400, { error: String(error instanceof Error ? error.message : error) }),
      )
      return
    }
    response.writeHead(404).end()
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  if (!keepOpen) server.unref()
  const { port: bound } = server.address() as AddressInfo
  ownHosts = ['127.0.0.1', 'localhost', '[::1]'].map((name) => `${name}:${bound}`)
  const close = async () => {
    for (const client of clients) client.end()
    clients.clear()
    // A page's event stream reconnects by itself, and would otherwise hold the server open
    const closing = new Promise<void>((resolve) => server.close(() => resolve()))
    server.closeAllConnections()
    await closing
    resolveClosed()
  }
  return { url: `http://${host.includes(':') ? `[${host}]` : host}:${bound}/`, onEvent: publish, close, closed }
}

/** What the page asked to run */
interface Picked {
  flows: string[]
  endpoints: string[]
  mode: 'single' | 'chains'
  numRuns: number | undefined
}

/** The checks a request picked, or what's wrong with it */
function pick(
  body: unknown,
  flows: ReadonlyMap<string, Flow>,
  endpoints: ReadonlyMap<string, Endpoint>,
): Picked | string {
  const { flows: f = [], endpoints: e = [], mode = 'single', numRuns } = (body ?? {}) as Record<string, unknown>
  const names = (value: unknown) => Array.isArray(value) && value.every((name) => typeof name === 'string')
  if (!names(f) || !names(e)) return 'flows and endpoints should be lists of names'
  const missingFlow = (f as string[]).find((name) => !flows.has(name))
  if (missingFlow !== undefined) return `No flow called ${JSON.stringify(missingFlow)}`
  const missingEndpoint = (e as string[]).find((name) => !endpoints.has(name))
  if (missingEndpoint !== undefined) return `No endpoint called ${JSON.stringify(missingEndpoint)}`
  if (!(f as string[]).length && !(e as string[]).length) return 'Pick at least one flow or endpoint'
  if (mode !== 'single' && mode !== 'chains') return "mode should be 'single' or 'chains'"
  if (
    numRuns !== undefined &&
    !(Number.isInteger(numRuns) && (numRuns as number) >= 1 && (numRuns as number) <= 100_000)
  ) {
    return 'numRuns should be a whole number from 1 to 100000'
  }
  return { flows: f as string[], endpoints: e as string[], mode, numRuns: numRuns as number | undefined }
}

/** What the page's editor needs to know of an endpoint's input: its fields, when it's an object */
function fieldsOf(endpoint: Endpoint) {
  let schema: Schema = endpoint.input
  for (let depth = 0; depth < 10; depth++) {
    const def = defOf(schema)
    if (def.type === 'object') {
      const resource = resourceOf(endpoint.name)
      return Object.entries(def.shape).map(([name, field]) => {
        const type = describeSchema(field)
        const kind = kindOfKey(name, resource)
        const isId = idLike(field, name, { description: type })
        return { name, type, optional: accepts(field, undefined), idLike: isId, ...(isId && kind ? { kind } : {}) }
      })
    }
    if (def.type === 'pipe') schema = def.in
    else if ('innerType' in def) schema = def.innerType as Schema
    else return []
  }
  return []
}

async function readSpecs(file: string): Promise<FlowSpec[]> {
  const { readFile } = await import('node:fs/promises')
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return []
  }
  const parsed = JSON.parse(text) as { format?: unknown; flows?: unknown }
  if (parsed.format !== 'zodzilla-flow-specs' || !Array.isArray(parsed.flows)) {
    throw new ZodzillaError(`${file} isn't a file of flows zodzilla/view saved`)
  }
  return parsed.flows as FlowSpec[]
}

function byName<T extends { name: string }>(items: readonly T[], what: string): Map<string, T> {
  const out = new Map<string, T>()
  for (const item of items) {
    if (out.has(item.name)) throw new ZodzillaError(`Two of the view's ${what} are called ${JSON.stringify(item.name)}`)
    out.set(item.name, item)
  }
  return out
}

/** An origin's host, or nothing for one that isn't a URL, like the null a sandboxed frame sends */
function hostOf(origin: string): string | undefined {
  try {
    return new URL(origin).host
  } catch {
    return undefined
  }
}

function readJson(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('The request is too big'))
        request.destroy()
      } else chunks.push(chunk)
    })
    request.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch {
        reject(new Error("The request isn't JSON"))
      }
    })
    request.on('error', reject)
  })
}

function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  response.end(JSON.stringify(body))
}

const frame = (event: FlowEvent | JobEvent) => `data: ${JSON.stringify(event)}\n\n`
