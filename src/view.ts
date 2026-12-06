import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { type ChainsOptions, checkChains } from './chains.js'
import { type Flow, type FlowEvent, type FlowOptions, checkFlow, flow as defineFlow } from './flow.js'
import { ZodzillaError } from './internal.js'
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
  const token = crypto.randomUUID()
  const history: (FlowEvent | JobEvent)[] = []
  const clients = new Set<ServerResponse>()
  let running = false
  let stopping = false

  const publish = (event: FlowEvent | JobEvent) => {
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
  const server = createServer((request, response) => {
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
    if (request.method === 'GET' && path === '/catalog') {
      json(response, 200, {
        flows: [...flows.values()].map((flow) => ({
          name: flow.name,
          steps: flow.steps.map((step, i) => ({ step: i + 1, endpoint: step.endpoint.name })),
        })),
        endpoints: [...endpoints.keys()].map((name) => ({ name })),
        running,
      })
      return
    }
    if (request.method === 'POST' && ['/run', '/stop', '/finish'].includes(path)) {
      // Only the page itself may start checks: other sites can't send its token, or a custom header without asking
      const origin = request.headers.origin
      const own = origin === undefined || new URL(origin).host === request.headers.host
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
  const close = async () => {
    for (const client of clients) client.end()
    clients.clear()
    await new Promise<void>((resolve) => server.close(() => resolve()))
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

function byName<T extends { name: string }>(items: readonly T[], what: string): Map<string, T> {
  const out = new Map<string, T>()
  for (const item of items) {
    if (out.has(item.name)) throw new ZodzillaError(`Two of the view's ${what} are called ${JSON.stringify(item.name)}`)
    out.set(item.name, item)
  }
  return out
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

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>zodzilla live</title>
<style>
:root {
  --bg: #0e1217; --panel: #151b23; --panel-2: #1a222c; --line: #26303c; --line-2: #313d4b; --text: #d9dee5; --muted: #7d8898;
  --accent: #2d72d2; --accent-2: #4c90f0; --success: #32a467; --denied: #ec9a3c; --not-found: #8f99a8; --invalid: #4c90f0;
  --refused: #9d6ff0; --crash: #e76a6e; --skipped: #404854;
  --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
}
* { box-sizing: border-box; }
html, body { height: 100%; }
body { margin: 0; background: var(--bg); color: var(--text); font: 13px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; display: grid; grid-template-rows: auto 1fr auto; }
header { display: flex; align-items: center; gap: 18px; padding: 0 14px; height: 44px; background: var(--panel); border-bottom: 1px solid var(--line); }
.mark { font-weight: 700; letter-spacing: .14em; font-size: 12px; display: flex; align-items: center; gap: 8px; }
.mark i { width: 14px; height: 14px; border: 2px solid var(--accent-2); transform: rotate(45deg); display: inline-block; }
.mark span { color: var(--muted); font-weight: 500; }
#tabs { display: flex; gap: 2px; height: 100%; }
#tabs button { font: inherit; color: var(--muted); background: none; border: 0; border-bottom: 2px solid transparent; padding: 0 12px; cursor: pointer; height: 100%; }
#tabs button[aria-selected="true"] { color: var(--text); border-bottom-color: var(--accent-2); }
#tabs button .dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; margin-right: 6px; background: var(--success); }
#tabs button.failed .dot { background: var(--crash); }
.stats { margin-left: auto; display: flex; gap: 18px; font-family: var(--mono); font-size: 12px; color: var(--muted); }
.stats b { color: var(--text); font-weight: 600; }
.live { display: inline-flex; align-items: center; gap: 6px; }
.live::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: var(--success); box-shadow: 0 0 0 0 rgba(50,164,103,.6); animation: ping 1.6s infinite; }
.live.off::before { background: var(--muted); animation: none; }
@keyframes ping { 0% { box-shadow: 0 0 0 0 rgba(50,164,103,.6) } 100% { box-shadow: 0 0 0 8px rgba(50,164,103,0) } }
.grid { display: grid; grid-template-columns: minmax(0, 1fr) 360px; min-height: 0; }
.left { display: grid; grid-template-rows: minmax(0, 1fr) 260px; grid-template-columns: minmax(0, 1fr); min-height: 0; border-right: 1px solid var(--line); }
.panel-title { font-size: 11px; font-weight: 600; letter-spacing: .1em; text-transform: uppercase; color: var(--muted); padding: 10px 14px; border-bottom: 1px solid var(--line); display: flex; justify-content: space-between; }
#graph { overflow: auto; background:
  radial-gradient(circle, #1c2430 1px, transparent 1px) 0 0 / 22px 22px, var(--bg); }
#graph svg { display: block; }
.node rect.card { fill: var(--panel); stroke: var(--line-2); stroke-width: 1; }
.node.selected rect.card { stroke: var(--accent-2); stroke-width: 1.5; }
.node.hit rect.card { stroke: #8ab8ff; }
.node.failed rect.stripe { fill: var(--crash); }
.node rect.stripe { fill: var(--accent); }
.node text { fill: var(--text); }
.node .badge { font: 600 10px var(--mono); fill: var(--muted); }
.node .name { font: 600 13px var(--mono); }
.node .meta { font-size: 11px; fill: var(--muted); }
.node .chip { font: 600 9.5px var(--mono); letter-spacing: .06em; }
.edge { fill: none; stroke: #3a4757; stroke-width: 1.4; }
.edge.hot { stroke: var(--accent-2); }
.log { overflow: hidden; border-top: 1px solid var(--line); display: grid; grid-template-rows: auto minmax(0, 1fr); grid-template-columns: minmax(0, 1fr); }
table { width: 100%; border-collapse: collapse; font-family: var(--mono); font-size: 11.5px; }
th { text-align: left; font-weight: 600; color: var(--muted); padding: 6px 14px; border-bottom: 1px solid var(--line); font-size: 10.5px; letter-spacing: .06em; background: var(--panel); position: sticky; top: 0; }
td { padding: 4px 14px; border-bottom: 1px solid #1a212b; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 260px; }
tr.bad td { background: rgba(231,106,110,.08); }
.k { display: inline-block; padding: 0 6px; border-radius: 2px; font-weight: 600; }
.log-body { overflow: auto; }
aside { background: var(--panel); overflow: auto; min-height: 0; }
.insp { padding: 14px; border-bottom: 1px solid var(--line); }
.insp h2 { margin: 0; font: 600 15px var(--mono); }
.insp .sub { color: var(--muted); margin-top: 2px; }
.tiles { display: grid; grid-template-columns: repeat(3, 1fr); gap: 1px; background: var(--line); border-bottom: 1px solid var(--line); }
.tile { background: var(--panel); padding: 10px 14px; }
.tile .v { font: 600 20px var(--mono); }
.tile .l { font-size: 10.5px; color: var(--muted); letter-spacing: .08em; text-transform: uppercase; }
.section { padding: 12px 14px; border-bottom: 1px solid var(--line); }
.section h3 { margin: 0 0 8px; font-size: 10.5px; letter-spacing: .1em; text-transform: uppercase; color: var(--muted); font-weight: 600; }
.row { display: grid; grid-template-columns: 76px 1fr 44px; align-items: center; gap: 8px; font-family: var(--mono); font-size: 11.5px; margin: 4px 0; }
.bar { height: 6px; background: var(--panel-2); border-radius: 1px; overflow: hidden; }
.bar i { display: block; height: 100%; }
.calls div { font-family: var(--mono); font-size: 11px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.calls .c { padding: 6px 0; border-top: 1px solid #1f2731; }
footer { background: #2a1416; color: #ffb3b5; border-top: 1px solid #5c2326; font-family: var(--mono); font-size: 12px; padding: 7px 14px; display: none; }
footer.on { display: block; }
footer b { color: #fff; margin-right: 8px; }
.empty { color: var(--muted); padding: 24px 14px; font-size: 13px; }
.grid.with-checks { grid-template-columns: 280px minmax(0, 1fr) 360px; }
nav { background: var(--panel); border-right: 1px solid var(--line); display: grid; grid-template-rows: auto minmax(0, 1fr) auto; min-height: 0; }
nav[hidden] { display: none; }
.picks { overflow: auto; min-height: 0; }
.group-head { display: flex; align-items: center; gap: 8px; padding: 8px 14px 4px; font-size: 10.5px; letter-spacing: .1em; text-transform: uppercase; color: var(--muted); font-weight: 600; }
.group-head .n { margin-left: auto; font-family: var(--mono); font-weight: 400; }
label.pick { display: flex; align-items: center; gap: 8px; padding: 4px 14px 4px 22px; cursor: pointer; font-family: var(--mono); font-size: 12px; color: var(--text); }
label.pick:hover { background: var(--panel-2); }
label.pick .n { margin-left: auto; color: var(--muted); font-size: 11px; white-space: nowrap; flex: none; }
label.pick span.name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
input[type="checkbox"] { accent-color: var(--accent-2); margin: 0; }
.search { margin: 10px 14px 4px; width: calc(100% - 28px); background: var(--bg); border: 1px solid var(--line-2); color: var(--text); font: 12px var(--mono); padding: 6px 8px; border-radius: 3px; }
.search:focus { outline: 1px solid var(--accent-2); }
.controls { border-top: 1px solid var(--line); padding: 12px 14px; display: grid; gap: 10px; }
.seg { display: grid; grid-template-columns: 1fr 1fr; border: 1px solid var(--line-2); border-radius: 3px; overflow: hidden; }
.seg button { font: 11px var(--mono); background: none; color: var(--muted); border: 0; padding: 6px 0; cursor: pointer; }
.seg button[aria-pressed="true"] { background: var(--accent); color: #fff; }
.runs { display: flex; align-items: center; gap: 8px; font-size: 11px; color: var(--muted); letter-spacing: .06em; }
.runs input { width: 80px; background: var(--bg); border: 1px solid var(--line-2); color: var(--text); font: 12px var(--mono); padding: 5px 6px; border-radius: 3px; }
.buttons { display: flex; gap: 8px; }
.buttons button { font: 600 12px system-ui, sans-serif; border-radius: 3px; padding: 7px 12px; cursor: pointer; border: 1px solid var(--line-2); background: var(--panel-2); color: var(--text); }
.buttons button.primary { background: var(--accent); border-color: var(--accent); color: #fff; flex: 1; }
.buttons button:disabled { opacity: .45; cursor: default; }
#jobstatus { font: 11px var(--mono); color: var(--muted); min-height: 16px; }
#jobstatus.error { color: var(--crash); }
@media (max-width: 900px) {
  html, body { height: auto; }
  body { display: block; }
  .grid, .grid.with-checks { display: block; }
  nav { border-right: 0; border-bottom: 1px solid var(--line); }
  .picks { max-height: 320px; }
  .left { grid-template-rows: 420px 300px; border-right: 0; }
  aside { border-top: 1px solid var(--line); }
  header { height: auto; flex-wrap: wrap; padding: 10px 16px; gap: 8px 14px; }
  .mark span { display: none; }
  #tabs { order: 3; width: 100%; overflow-x: auto; height: 34px; }
  #tabs button { white-space: nowrap; }
  .stats { margin-left: auto; gap: 12px; }
  .stats span:nth-child(n + 4) { display: none; }
  footer { position: sticky; bottom: 0; }
}
</style>
</head>
<body>
<header>
  <div class="mark"><i></i>ZODZILLA <span>/ FLOW OPERATIONS</span></div>
  <div id="tabs"></div>
  <div class="stats"><span id="live" class="live off">LIVE</span><span>RUNS <b id="runs">0</b></span><span>CALLS <b id="calls">0</b></span><span>STATE <b id="state">—</b></span><span id="clock"></span></div>
</header>
<div class="grid">
  <nav id="checks" hidden>
    <div class="panel-title"><span>Checks</span><span id="picked">0 picked</span></div>
    <div class="picks" id="picks"></div>
    <div class="controls">
      <div class="seg" id="mode" title="How to check the endpoints you pick">
        <button type="button" data-mode="single" aria-pressed="true">One at a time</button>
        <button type="button" data-mode="chains" aria-pressed="false">As chains</button>
      </div>
      <label class="runs">RUNS EACH <input id="numruns" type="number" min="1" max="100000" value="50"></label>
      <div class="buttons"><button type="button" class="primary" id="run">Run</button><button type="button" id="stop">Stop</button><button type="button" id="finish" title="Close this view">Finish</button></div>
      <div id="jobstatus"></div>
    </div>
  </nav>
  <div class="left">
    <div style="display:grid;grid-template-rows:auto 1fr;min-height:0">
      <div class="panel-title"><span>Flow graph</span><span id="flowname"></span></div>
      <div id="graph"></div>
    </div>
    <div class="log">
      <div class="panel-title"><span>Event log</span><span id="logcount"></span></div>
      <div class="log-body"><table><thead><tr><th>TIME</th><th>RUN</th><th>STEP</th><th>ENDPOINT</th><th>ACTOR</th><th>RESULT</th><th>MS</th><th>SENT</th></tr></thead><tbody id="log"></tbody></table></div>
    </div>
  </div>
  <aside id="inspector"></aside>
</div>
<footer id="fail"></footer>
<script>
// Shared by every design: reads the event stream and keeps what each design draws
window.Live = (function () {
  var KINDS = ['success', 'denied', 'not-found', 'invalid', 'refused', 'crash', 'skipped']
  var flows = {}
  var order = []
  var listeners = []
  var shown = null
  var pending = false
  var connected = false

  function flowFor(name) {
    if (!flows[name]) {
      flows[name] = {
        name: name, steps: [], depth: {}, counts: {}, ms: {}, hits: {}, calls: 0, runs: 0, shrinking: false,
        latest: [], log: [], runLog: [], packets: [], failures: [], done: null, rate: [], started: Date.now(),
      }
      order.push(name)
    }
    return flows[name]
  }

  function layout(flow) {
    flow.depth = {}
    flow.steps.forEach(function (step) {
      var d = 0
      step.after.forEach(function (from) { d = Math.max(d, (flow.depth[from] || 0) + 1) })
      flow.depth[step.step] = d
    })
  }

  var job = null

  function handle(event) {
    if (event.type === 'job') {
      job = event
      // Show each check as it starts
      if (event.state === 'running') shown = event.check
      schedule()
      return
    }
    var flow = flowFor(event.flow)
    var now = performance.now()
    if (event.type === 'flow') {
      flow.steps = event.steps; flow.counts = {}; flow.ms = {}; flow.calls = 0; flow.runs = 0; flow.latest = []
      flow.log = []; flow.runLog = []; flow.packets = []; flow.failures = []; flow.done = null; flow.rate = []
      flow.started = Date.now()
      layout(flow)
      if (!shown) shown = event.flow
    } else if (event.type === 'run') {
      if (flow.latest.length) flow.runLog.push({ run: flow.runs, shrinking: flow.shrinking, failed: flow.latest.some(function (e) { return e.failed }) })
      if (flow.runLog.length > 400) flow.runLog.shift()
      flow.runs = event.run; flow.shrinking = event.shrinking; flow.latest = []
    } else if (event.type === 'step') {
      var counts = flow.counts[event.step] || (flow.counts[event.step] = {})
      counts[event.kind] = (counts[event.kind] || 0) + 1
      flow.calls++
      if (typeof event.ms === 'number') {
        var ms = flow.ms[event.step] || (flow.ms[event.step] = [])
        ms.push(event.ms)
        if (ms.length > 2000) ms.shift()
      }
      flow.hits[event.step] = now
      var prev = flow.latest[flow.latest.length - 1]
      var step = flow.steps[event.step - 1]
      var from = prev ? prev.step : step && step.after.length ? step.after[step.after.length - 1] : null
      flow.packets.push({ from: from, to: event.step, kind: event.kind, t: now })
      if (flow.packets.length > 300) flow.packets.shift()
      event.at = Date.now()
      flow.latest.push(event)
      flow.log.push(event)
      if (flow.log.length > 300) flow.log.shift()
      var second = Math.floor((Date.now() - flow.started) / 1000)
      var last = flow.rate[flow.rate.length - 1]
      if (last && last.second === second) last.calls++
      else flow.rate.push({ second: second, calls: 1 })
      if (flow.rate.length > 120) flow.rate.shift()
    } else if (event.type === 'failure') {
      flow.failures.push(event)
      var hit = flow.latest.filter(function (e) { return e.step === event.step })[0]
      if (hit) hit.failed = true
    } else if (event.type === 'done') {
      flow.done = event
    }
    schedule()
  }

  function schedule() {
    if (pending) return
    pending = true
    requestAnimationFrame(function () {
      pending = false
      listeners.forEach(function (fn) { fn() })
    })
  }

  function percentile(values, p) {
    if (!values || !values.length) return null
    var sorted = values.slice().sort(function (a, b) { return a - b })
    return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]
  }

  var source = new EventSource('/events')
  source.onopen = function () { connected = true; schedule() }
  source.onerror = function () { connected = false; schedule() }
  source.onmessage = function (message) { handle(JSON.parse(message.data)) }

  return {
    KINDS: KINDS,
    flows: function () { return order.map(function (name) { return flows[name] }) },
    current: function () { return shown ? flows[shown] : null },
    select: function (name) { shown = name; schedule() },
    subscribe: function (fn) { listeners.push(fn); schedule() },
    tick: schedule,
    connected: function () { return connected },
    job: function () { return job },
    percentile: percentile,
    ms: function (value) { return value === null || value === undefined ? '—' : value < 10 ? value.toFixed(1) : String(Math.round(value)) },
  }
})()
</script>
<script>
var selected = {}
var COLORS = { success: '#32a467', denied: '#ec9a3c', 'not-found': '#8f99a8', invalid: '#4c90f0', refused: '#9d6ff0', crash: '#e76a6e', skipped: '#404854' }
var SHORT = { success: 'OK', denied: 'DENIED', 'not-found': 'NOT FOUND', invalid: 'INVALID', refused: 'REFUSED', crash: 'CRASH', skipped: 'SKIPPED' }
var W = 230, H = 86, GX = 70, GY = 26

function el(tag, attrs, text) {
  var svg = ['svg','g','rect','text','path','line','circle','tspan'].indexOf(tag) !== -1
  var node = svg ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag)
  for (var k in attrs) node.setAttribute(k, attrs[k])
  if (text !== undefined) node.textContent = text
  return node
}
function failedSteps(flow) { var s = {}; flow.failures.forEach(function (f) { s[f.step] = true }); return s }

function positions(flow) {
  var cols = {}, pos = {}
  flow.steps.forEach(function (step) {
    var d = flow.depth[step.step] || 0
    cols[d] = (cols[d] || 0) + 1
    pos[step.step] = { x: 30 + d * (W + GX), y: 24 + (cols[d] - 1) * (H + GY) }
  })
  return pos
}

function renderGraph(flow) {
  var pos = positions(flow), maxX = 0, maxY = 0
  for (var k in pos) { maxX = Math.max(maxX, pos[k].x + W); maxY = Math.max(maxY, pos[k].y + H) }
  var svg = el('svg', { width: maxX + 40, height: maxY + 30 })
  var now = performance.now(), failed = failedSteps(flow)
  flow.steps.forEach(function (step) {
    step.after.forEach(function (from) {
      var a = pos[from], b = pos[step.step]
      var x1 = a.x + W, y1 = a.y + H / 2, x2 = b.x, y2 = b.y + H / 2, mx = (x1 + x2) / 2
      var hot = now - (flow.hits[step.step] || 0) < 400
      svg.appendChild(el('path', { class: 'edge' + (hot ? ' hot' : ''), d: 'M' + x1 + ',' + y1 + ' C' + mx + ',' + y1 + ' ' + mx + ',' + y2 + ' ' + x2 + ',' + y2 }))
    })
  })
  flow.steps.forEach(function (step) {
    var p = pos[step.step], counts = flow.counts[step.step] || {}
    var total = Live.KINDS.reduce(function (s, k) { return s + (counts[k] || 0) }, 0)
    var cls = 'node' + (selected[flow.name] === step.step ? ' selected' : '') + (now - (flow.hits[step.step] || 0) < 250 ? ' hit' : '') + (failed[step.step] ? ' failed' : '')
    var g = el('g', { class: cls, transform: 'translate(' + p.x + ',' + p.y + ')', style: 'cursor:pointer' })
    g.appendChild(el('rect', { class: 'card', width: W, height: H, rx: 3 }))
    g.appendChild(el('rect', { class: 'stripe', width: 3, height: H, rx: 1 }))
    g.appendChild(el('text', { class: 'badge', x: 14, y: 18 }, 'STEP ' + String(step.step).padStart(2, '0')))
    var chipText = step.expect === 'any' ? 'ANY' : 'EXPECT ' + step.expect.toUpperCase()
    g.appendChild(el('text', { class: 'chip', x: W - 12, y: 18, 'text-anchor': 'end', fill: step.expect === 'any' ? '#7d8898' : '#8ab8ff' }, chipText))
    g.appendChild(el('text', { class: 'name', x: 14, y: 37 }, step.endpoint))
    var p95 = Live.percentile(flow.ms[step.step], 0.95)
    g.appendChild(el('text', { class: 'meta', x: 14, y: 54 }, 'as ' + step.as + '  ·  ' + total + ' calls  ·  p95 ' + Live.ms(p95) + ' ms'))
    var x = 14, bw = W - 28
    g.appendChild(el('rect', { x: 14, y: 66, width: bw, height: 6, fill: '#1a222c' }))
    Live.KINDS.forEach(function (k) { if (!counts[k]) return; var w = bw * counts[k] / total; g.appendChild(el('rect', { x: x, y: 66, width: w, height: 6, fill: COLORS[k] })); x += w })
    g.addEventListener('click', function () { selected[flow.name] = step.step; Live.tick() })
    svg.appendChild(g)
  })
  var host = document.getElementById('graph')
  host.textContent = ''
  host.appendChild(svg)
}

function histogram(values) {
  var svg = el('svg', { viewBox: '0 0 330 90', width: '100%' })
  if (!values || !values.length) { svg.appendChild(el('text', { x: 0, y: 50, fill: '#7d8898', 'font-size': 11 }, 'No calls yet')); return svg }
  var max = Math.max.apply(null, values), bins = 30, counts = new Array(bins).fill(0)
  values.forEach(function (v) { counts[Math.min(bins - 1, Math.floor(v / (max || 1) * bins))]++ })
  var top = Math.max.apply(null, counts)
  counts.forEach(function (c, i) { var h = c / top * 66; svg.appendChild(el('rect', { x: i * 11, y: 70 - h, width: 9, height: h, fill: '#2d72d2' })) })
  svg.appendChild(el('line', { x1: 0, x2: 330, y1: 70.5, y2: 70.5, stroke: '#313d4b' }))
  svg.appendChild(el('text', { x: 0, y: 86, fill: '#7d8898', 'font-size': 10, 'font-family': 'monospace' }, '0 ms'))
  svg.appendChild(el('text', { x: 330, y: 86, fill: '#7d8898', 'font-size': 10, 'font-family': 'monospace', 'text-anchor': 'end' }, Live.ms(max) + ' ms'))
  return svg
}

function renderInspector(flow) {
  var n = selected[flow.name] || (flow.failures[0] && flow.failures[0].step) || 1
  selected[flow.name] = n
  var step = flow.steps[n - 1]
  if (!step) return
  var counts = flow.counts[n] || {}, total = Live.KINDS.reduce(function (s, k) { return s + (counts[k] || 0) }, 0)
  var times = flow.ms[n]
  var aside = document.getElementById('inspector')
  aside.textContent = ''
  var head = el('div', { class: 'insp' })
  head.appendChild(el('div', { class: 'sub' }, 'STEP ' + String(n).padStart(2, '0') + (step.after.length ? '  ·  after ' + step.after.join(', ') : '')))
  head.appendChild(el('h2', {}, step.endpoint))
  head.appendChild(el('div', { class: 'sub' }, 'as ' + step.as + '  ·  expects ' + step.expect))
  aside.appendChild(head)
  var tiles = el('div', { class: 'tiles' })
  ;[[total, 'Calls'], [total ? Math.round((counts.success || 0) / total * 100) + '%' : '—', 'Success'], [(counts.crash || 0), 'Crashes'],
    [Live.ms(Live.percentile(times, 0.5)), 'p50 ms'], [Live.ms(Live.percentile(times, 0.95)), 'p95 ms'], [Live.ms(Live.percentile(times, 0.99)), 'p99 ms']]
    .forEach(function (t) { var d = el('div', { class: 'tile' }); d.appendChild(el('div', { class: 'v' }, String(t[0]))); d.appendChild(el('div', { class: 'l' }, t[1])); tiles.appendChild(d) })
  aside.appendChild(tiles)
  var hist = el('div', { class: 'section' }); hist.appendChild(el('h3', {}, 'Latency')); hist.appendChild(histogram(times)); aside.appendChild(hist)
  var out = el('div', { class: 'section' }); out.appendChild(el('h3', {}, 'Outcomes'))
  Live.KINDS.forEach(function (k) {
    var row = el('div', { class: 'row' }); row.appendChild(el('span', { style: 'color:' + COLORS[k] }, k))
    var bar = el('div', { class: 'bar' }); bar.appendChild(el('i', { style: 'width:' + (total ? (counts[k] || 0) / total * 100 : 0) + '%;background:' + COLORS[k] })); row.appendChild(bar)
    row.appendChild(el('span', { style: 'text-align:right' }, String(counts[k] || 0))); out.appendChild(row)
  })
  aside.appendChild(out)
  var recent = el('div', { class: 'section calls' }); recent.appendChild(el('h3', {}, 'Recent calls'))
  flow.log.filter(function (e) { return e.step === n }).slice(-6).reverse().forEach(function (e) {
    var c = el('div', { class: 'c' })
    c.appendChild(el('div', { style: 'color:' + COLORS[e.kind] }, SHORT[e.kind] + (typeof e.ms === 'number' ? '  ' + Live.ms(e.ms) + ' ms' : '') + '  ·  run ' + e.run))
    if (e.sent) c.appendChild(el('div', {}, '→ ' + e.sent))
    if (e.got) c.appendChild(el('div', {}, '← ' + e.got))
    if (e.reason) c.appendChild(el('div', {}, e.reason))
    recent.appendChild(c)
  })
  aside.appendChild(recent)
}

function renderLog(flow) {
  var body = document.getElementById('log')
  body.textContent = ''
  flow.log.slice(-40).reverse().forEach(function (e) {
    var step = flow.steps[e.step - 1] || {}
    var tr = el('tr', { class: e.kind === 'crash' || e.failed ? 'bad' : '' })
    var t = new Date(e.at)
    ;[t.toLocaleTimeString([], { hour12: false }) + '.' + String(t.getMilliseconds()).padStart(3, '0'), e.run, String(e.step).padStart(2, '0'), step.endpoint, step.as].forEach(function (v) { tr.appendChild(el('td', {}, String(v))) })
    var res = el('td'); res.appendChild(el('span', { class: 'k', style: 'color:' + COLORS[e.kind] + ';background:' + COLORS[e.kind] + '22' }, SHORT[e.kind])); tr.appendChild(res)
    tr.appendChild(el('td', {}, typeof e.ms === 'number' ? Live.ms(e.ms) : ''))
    tr.appendChild(el('td', { title: e.sent || '' }, e.sent || e.reason || ''))
    body.appendChild(tr)
  })
  document.getElementById('logcount').textContent = flow.calls + ' events'
}

Live.subscribe(function () {
  var tabs = document.getElementById('tabs'), flow = Live.current()
  tabs.textContent = ''
  Live.flows().forEach(function (f) {
    var b = el('button', { 'aria-selected': String(flow && f.name === flow.name), class: f.failures.length ? 'failed' : '' })
    b.appendChild(el('span', { class: 'dot' })); b.appendChild(document.createTextNode(f.name))
    b.onclick = function () { Live.select(f.name) }
    tabs.appendChild(b)
  })
  document.getElementById('live').className = 'live' + (Live.connected() ? '' : ' off')
  if (!flow || !flow.steps.length) {
    var graph = document.getElementById('graph')
    graph.textContent = ''
    graph.appendChild(el('div', { class: 'empty' }, 'Waiting for a check to start. Pass this view’s onEvent to zz.checkFlow.'))
    return
  }
  document.getElementById('runs').textContent = flow.runs
  document.getElementById('calls').textContent = flow.calls
  document.getElementById('state').textContent = flow.done ? (flow.done.passed ? 'PASSED' : 'FAILED') : flow.shrinking ? 'SHRINKING' : 'RUNNING'
  document.getElementById('flowname').textContent = flow.name
  renderGraph(flow); renderInspector(flow); renderLog(flow)
  var fail = document.getElementById('fail')
  fail.className = flow.failures.length ? 'on' : ''
  fail.textContent = ''
  flow.failures.forEach(function (f) { var d = el('div'); d.appendChild(el('b', {}, 'FAILURE')); d.appendChild(document.createTextNode(f.headline)); fail.appendChild(d) })
})
// The checks this view can run, to pick from
var token = document.body.getAttribute('data-token')
var mode = 'single'
function post(path, body) {
  return fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-zodzilla-token': token }, body: JSON.stringify(body || {}) })
    .then(function (response) { return response.json().then(function (json) { if (!response.ok) throw new Error(json.error || response.statusText); return json }) })
}
function groupOf(name) {
  var path = /^[A-Z]+ \\/([^/]+)/.exec(name)
  if (path) return path[1]
  var dot = name.indexOf('.')
  return dot > 0 ? name.slice(0, dot) : 'other'
}
function picked(kind) {
  return Array.prototype.slice.call(document.querySelectorAll('input[data-' + kind + ']:checked')).map(function (box) { return box.getAttribute('data-' + kind) })
}
function countPicked() {
  var n = picked('flow').length + picked('endpoint').length
  document.getElementById('picked').textContent = n + ' picked'
  document.getElementById('run').disabled = !n || !!(Live.job() && Live.job().state === 'running')
}
function buildChecks(catalog) {
  if (!catalog.flows.length && !catalog.endpoints.length) return
  document.getElementById('checks').hidden = false
  document.querySelector('.grid').classList.add('with-checks')
  var picks = document.getElementById('picks')
  if (catalog.flows.length) {
    var head = el('div', { class: 'group-head' }, 'Flows'); head.appendChild(el('span', { class: 'n' }, String(catalog.flows.length)))
    picks.appendChild(head)
    catalog.flows.forEach(function (flow) {
      var label = el('label', { class: 'pick' })
      label.appendChild(el('input', { type: 'checkbox', 'data-flow': flow.name }))
      label.appendChild(el('span', { class: 'name', title: flow.name }, flow.name))
      label.appendChild(el('span', { class: 'n' }, flow.steps.length + ' steps'))
      picks.appendChild(label)
    })
  }
  if (catalog.endpoints.length) {
    var search = el('input', { class: 'search', type: 'search', placeholder: 'Filter ' + catalog.endpoints.length + ' endpoints' })
    picks.appendChild(search)
    var groups = {}
    catalog.endpoints.forEach(function (endpoint) { (groups[groupOf(endpoint.name)] = groups[groupOf(endpoint.name)] || []).push(endpoint.name) })
    var rows = []
    Object.keys(groups).sort().forEach(function (group) {
      var head = el('label', { class: 'group-head', style: 'cursor:pointer' })
      var all = el('input', { type: 'checkbox' })
      head.appendChild(all); head.appendChild(document.createTextNode(group)); head.appendChild(el('span', { class: 'n' }, String(groups[group].length)))
      picks.appendChild(head)
      var boxes = []
      groups[group].forEach(function (name) {
        var label = el('label', { class: 'pick' })
        var box = el('input', { type: 'checkbox', 'data-endpoint': name })
        label.appendChild(box); label.appendChild(el('span', { class: 'name', title: name }, name))
        picks.appendChild(label)
        boxes.push(box); rows.push({ name: name, label: label, head: head })
      })
      // A group's box picks every endpoint in it that the filter shows
      all.addEventListener('change', function () { boxes.forEach(function (box) { if (box.parentNode.style.display !== 'none') box.checked = all.checked }); countPicked() })
    })
    search.addEventListener('input', function () {
      var q = search.value.toLowerCase(), shown = {}
      rows.forEach(function (row) { var on = row.name.toLowerCase().indexOf(q) !== -1; row.label.style.display = on ? '' : 'none'; if (on) shown[row.head.textContent] = true })
      rows.forEach(function (row) { row.head.style.display = shown[row.head.textContent] ? '' : 'none' })
    })
  }
  picks.addEventListener('change', countPicked)
  Array.prototype.forEach.call(document.querySelectorAll('#mode button'), function (button) {
    button.addEventListener('click', function () {
      mode = button.getAttribute('data-mode')
      Array.prototype.forEach.call(document.querySelectorAll('#mode button'), function (b) { b.setAttribute('aria-pressed', String(b === button)) })
    })
  })
  document.getElementById('run').addEventListener('click', function () {
    var numRuns = Number(document.getElementById('numruns').value) || undefined
    post('/run', { flows: picked('flow'), endpoints: picked('endpoint'), mode: mode, numRuns: numRuns }).catch(showError)
  })
  document.getElementById('stop').addEventListener('click', function () { post('/stop').catch(showError) })
  document.getElementById('finish').addEventListener('click', function () { post('/finish').catch(showError) })
  countPicked()
}
function showError(error) { var status = document.getElementById('jobstatus'); status.className = 'error'; status.textContent = error.message }
Live.subscribe(function () {
  var job = Live.job(), status = document.getElementById('jobstatus')
  if (!job) return
  status.className = job.error ? 'error' : ''
  status.textContent = job.state === 'running' ? 'Running ' + job.index + ' of ' + job.total + ': ' + job.check : job.error ? job.error : 'Done. Pick more, and run again'
  document.getElementById('stop').disabled = job.state !== 'running'
  countPicked()
})
fetch('/catalog').then(function (response) { return response.json() }).then(buildChecks)
setInterval(function () { document.getElementById('clock').textContent = new Date().toISOString().slice(11, 19) + 'Z'; Live.tick() }, 300)
</script>
</body>
</html>
`
