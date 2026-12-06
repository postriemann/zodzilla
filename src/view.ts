import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { FlowEvent } from './flow.js'
import { ZodzillaError } from './internal.js'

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
}

/** A page that shows flows live as they're checked */
export interface View {
  /** Where the page is */
  url: string
  /** Pass as a check's onEvent */
  onEvent: (event: FlowEvent) => void
  close: () => Promise<void>
}

// Enough history for a page opened late to catch up on a long check, without keeping every call in memory
const MAX_EVENTS = 20_000

/**
 * Starts a page that shows flows as they're checked: each flow as a graph of its steps, with how each step's
 * calls were sorted and how long they took, the latest run, and what failed. It listens on loopback only, since
 * what it shows can include your app's data
 */
export async function view({ port = 0, host = '127.0.0.1', keepOpen = false }: ViewOptions = {}): Promise<View> {
  if (!['127.0.0.1', '::1', 'localhost'].includes(host)) {
    throw new ZodzillaError(
      `zodzilla/view only listens on loopback, like 127.0.0.1, since what it shows can include your app's data, not on ${host}`,
    )
  }
  const history: FlowEvent[] = []
  const clients = new Set<ServerResponse>()
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname
    if (path === '/') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      response.end(PAGE)
      return
    }
    if (path === '/events') {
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
    response.writeHead(404).end()
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  if (!keepOpen) server.unref()
  const { port: bound } = server.address() as AddressInfo
  const onEvent = (event: FlowEvent) => {
    history.push(event)
    // Past the cap, the oldest calls go, but never a flow's shape, which the page needs to draw it
    if (history.length > MAX_EVENTS) {
      const drop = history.findIndex((old) => old.type !== 'flow')
      if (drop !== -1) history.splice(drop, 1)
    }
    const text = frame(event)
    for (const client of clients) client.write(text)
  }
  const close = async () => {
    for (const client of clients) client.end()
    clients.clear()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  return { url: `http://${host.includes(':') ? `[${host}]` : host}:${bound}/`, onEvent, close }
}

const frame = (event: FlowEvent) => `data: ${JSON.stringify(event)}\n\n`

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>zodzilla live</title>
<style>
:root {
  --bg: #f7f7f5; --panel: #ffffff; --text: #1d1f23; --muted: #6b7079; --line: #e3e4e8; --edge: #b7bac2;
  --success: #2e9e5b; --denied: #d08a1d; --not-found: #8a8f98; --invalid: #3b7dd8; --refused: #8e5bd0;
  --crash: #d64545; --skipped: #cfd2d8; --hit: #1d1f23;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #15171b; --panel: #1d2026; --text: #e8e9ec; --muted: #9196a1; --line: #2c3038; --edge: #4a4f5a;
    --not-found: #7d838e; --skipped: #3a3f48; --hit: #e8e9ec;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.45 system-ui, -apple-system, sans-serif; }
header { display: flex; align-items: center; gap: 12px; padding: 12px 16px; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
header h1 { font-size: 15px; margin: 0; font-weight: 600; }
#status { color: var(--muted); font-size: 13px; }
#tabs { display: flex; gap: 6px; flex-wrap: wrap; }
#tabs button { font: inherit; padding: 4px 10px; border-radius: 999px; border: 1px solid var(--line); background: var(--panel); color: var(--text); cursor: pointer; }
#tabs button[aria-selected="true"] { border-color: var(--text); }
#tabs button.failed { color: var(--crash); }
main { display: grid; grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); gap: 16px; padding: 16px; }
@media (max-width: 860px) { main { grid-template-columns: 1fr; } }
section { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 14px; min-width: 0; }
h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); margin: 0 0 10px; font-weight: 600; }
#summary { color: var(--muted); margin-bottom: 8px; }
svg { width: 100%; height: auto; display: block; }
.node rect.box { fill: var(--panel); stroke: var(--line); stroke-width: 1.5; transition: stroke .4s; }
.node.hit rect.box { stroke: var(--hit); transition: none; }
.node .title { font-weight: 600; fill: var(--text); }
.node .sub, .node .ms { fill: var(--muted); font-size: 12px; }
.node .counts { fill: var(--muted); font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.edge { fill: none; stroke: var(--edge); stroke-width: 1.5; }
.legend { display: flex; gap: 12px; flex-wrap: wrap; color: var(--muted); font-size: 12px; margin-top: 10px; }
.legend span::before { content: ""; display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 5px; background: var(--c); vertical-align: -1px; }
ol { margin: 0; padding: 0; list-style: none; }
#trace li { padding: 6px 0; border-top: 1px solid var(--line); }
#trace li:first-child { border-top: 0; }
.kind { font-weight: 600; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: var(--muted); word-break: break-all; }
#failures li { color: var(--crash); padding: 4px 0; }
.empty { color: var(--muted); }
</style>
</head>
<body>
<header><h1>zodzilla live</h1><div id="tabs"></div><span id="status">Connecting…</span></header>
<main>
  <section>
    <h2>Steps</h2>
    <div id="summary" class="empty">Waiting for a check to start. Pass this view's onEvent to zz.checkFlow.</div>
    <div id="graph"></div>
    <div class="legend" id="legend"></div>
  </section>
  <section>
    <h2>Latest run</h2>
    <ol id="trace"><li class="empty">Nothing yet</li></ol>
    <h2 style="margin-top:16px">Failures</h2>
    <ol id="failures"><li class="empty">None yet</li></ol>
  </section>
</main>
<script>
var KINDS = ['success', 'denied', 'not-found', 'invalid', 'refused', 'crash', 'skipped']
var flows = {}
var order = []
var shown = null
var pending = false

function flowFor(name) {
  if (!flows[name]) { flows[name] = { name: name, steps: [], counts: {}, ms: {}, hits: {}, runs: 0, shrinking: false, latest: [], failures: [], done: null }; order.push(name) }
  return flows[name]
}

function handle(event) {
  var flow = flowFor(event.flow)
  if (event.type === 'flow') {
    flow.steps = event.steps; flow.counts = {}; flow.ms = {}; flow.runs = 0; flow.latest = []; flow.failures = []; flow.done = null
    shown = event.flow
  } else if (event.type === 'run') {
    flow.runs = event.run; flow.shrinking = event.shrinking; flow.latest = []
  } else if (event.type === 'step') {
    var counts = flow.counts[event.step] || (flow.counts[event.step] = {})
    counts[event.kind] = (counts[event.kind] || 0) + 1
    if (typeof event.ms === 'number') {
      var ms = flow.ms[event.step] || (flow.ms[event.step] = [])
      ms.push(event.ms)
      if (ms.length > 1000) ms.shift()
    }
    flow.hits[event.step] = Date.now()
    flow.latest.push(event)
  } else if (event.type === 'failure') {
    flow.failures.push(event)
  } else if (event.type === 'done') {
    flow.done = event
  }
  if (!pending) { pending = true; requestAnimationFrame(render) }
}

function el(tag, attrs, text) {
  var node = document.createElementNS(tag === 'svg' || attrs.svg ? 'http://www.w3.org/2000/svg' : 'http://www.w3.org/1999/xhtml', tag)
  for (var key in attrs) if (key !== 'svg') node.setAttribute(key, attrs[key])
  if (text !== undefined) node.textContent = text
  return node
}

function percentile(values, p) {
  if (!values || !values.length) return null
  var sorted = values.slice().sort(function (a, b) { return a - b })
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]
}

function ms(value) { return value === null ? '–' : value < 10 ? value.toFixed(1) + 'ms' : Math.round(value) + 'ms' }

function render() {
  pending = false
  var tabs = document.getElementById('tabs')
  tabs.textContent = ''
  order.forEach(function (name) {
    var flow = flows[name]
    var button = el('button', { type: 'button', 'aria-selected': String(name === shown) }, name)
    if (flow.failures.length) button.className = 'failed'
    button.onclick = function () { shown = name; render() }
    tabs.appendChild(button)
  })
  var flow = shown && flows[shown]
  if (!flow || !flow.steps.length) return
  var summary = document.getElementById('summary')
  summary.className = ''
  summary.textContent = flow.runs + ' run' + (flow.runs === 1 ? '' : 's') +
    (flow.done ? (flow.done.passed ? ', passed' : ', failed') : flow.shrinking ? ', simplifying a failure' : ', running')

  var rowHeight = 88, width = 640, left = 70, boxWidth = width - left - 10
  var svg = el('svg', { viewBox: '0 0 ' + width + ' ' + (flow.steps.length * rowHeight + 10), role: 'img', 'aria-label': 'Steps of ' + flow.name })
  var y = function (step) { return (step - 1) * rowHeight + 10 + 34 }
  flow.steps.forEach(function (step) {
    step.after.forEach(function (from, n) {
      var bend = 18 + 16 * (step.step - from) + 4 * n
      svg.appendChild(el('path', { svg: 1, class: 'edge', d: 'M ' + left + ' ' + y(from) + ' C ' + (left - bend) + ' ' + y(from) + ', ' + (left - bend) + ' ' + y(step.step) + ', ' + left + ' ' + y(step.step) }))
    })
  })
  var now = Date.now()
  flow.steps.forEach(function (step) {
    var top = (step.step - 1) * rowHeight + 10
    var group = el('g', { svg: 1, class: 'node' + (now - (flow.hits[step.step] || 0) < 300 ? ' hit' : '') })
    group.appendChild(el('rect', { svg: 1, class: 'box', x: left, y: top, width: boxWidth, height: rowHeight - 14, rx: 8 }))
    group.appendChild(el('text', { svg: 1, class: 'title', x: left + 12, y: top + 20 }, step.step + '. ' + step.endpoint))
    group.appendChild(el('text', { svg: 1, class: 'sub', x: left + 12, y: top + 37 }, 'as ' + step.as + (step.expect !== 'any' ? ', expects ' + step.expect : '')))
    var counts = flow.counts[step.step] || {}
    var total = KINDS.reduce(function (sum, kind) { return sum + (counts[kind] || 0) }, 0)
    var x = left + 12, barWidth = boxWidth - 200
    group.appendChild(el('rect', { svg: 1, x: x, y: top + 48, width: barWidth, height: 10, rx: 2, fill: 'var(--line)' }))
    KINDS.forEach(function (kind) {
      if (!counts[kind]) return
      var w = barWidth * counts[kind] / total
      group.appendChild(el('rect', { svg: 1, x: x, y: top + 48, width: w, height: 10, fill: 'var(--' + kind + ')' }))
      x += w
    })
    var listed = KINDS.filter(function (kind) { return counts[kind] }).map(function (kind) { return counts[kind] + ' ' + kind }).join(', ')
    group.appendChild(el('text', { svg: 1, class: 'counts', x: left + barWidth + 24, y: top + 57 }, listed || 'no calls yet'))
    var times = flow.ms[step.step]
    group.appendChild(el('text', { svg: 1, class: 'ms', x: left + boxWidth - 12, y: top + 20, 'text-anchor': 'end' }, 'p50 ' + ms(percentile(times, 0.5)) + '  p95 ' + ms(percentile(times, 0.95))))
    svg.appendChild(group)
  })
  var graph = document.getElementById('graph')
  graph.textContent = ''
  graph.appendChild(svg)

  var legend = document.getElementById('legend')
  legend.textContent = ''
  KINDS.forEach(function (kind) { var item = el('span', { style: '--c: var(--' + kind + ')' }, kind); legend.appendChild(item) })

  var trace = document.getElementById('trace')
  trace.textContent = ''
  if (!flow.latest.length) trace.appendChild(el('li', { class: 'empty' }, 'Nothing yet'))
  flow.latest.forEach(function (event) {
    var step = flow.steps[event.step - 1]
    var item = el('li', {})
    var head = el('div', {})
    head.appendChild(document.createTextNode(event.step + '. ' + (step ? step.endpoint : '') + '  '))
    head.appendChild(el('span', { class: 'kind', style: 'color: var(--' + event.kind + ')' }, event.kind))
    if (typeof event.ms === 'number') head.appendChild(document.createTextNode('  ' + ms(event.ms)))
    if (event.bad) head.appendChild(document.createTextNode('  (bad input: ' + event.bad + ')'))
    item.appendChild(head)
    if (event.reason) item.appendChild(el('div', { class: 'mono' }, event.reason))
    if (event.sent) item.appendChild(el('div', { class: 'mono' }, 'sent ' + event.sent))
    if (event.got) item.appendChild(el('div', { class: 'mono' }, 'got ' + event.got))
    trace.appendChild(item)
  })

  var failures = document.getElementById('failures')
  failures.textContent = ''
  if (!flow.failures.length) failures.appendChild(el('li', { class: 'empty' }, 'None yet'))
  flow.failures.forEach(function (failure) { failures.appendChild(el('li', {}, failure.headline)) })
  if (flow.hits && Object.keys(flow.hits).some(function (step) { return now - flow.hits[step] < 300 })) setTimeout(function () { if (!pending) { pending = true; requestAnimationFrame(render) } }, 320)
}

var source = new EventSource('/events')
var status = document.getElementById('status')
source.onopen = function () { status.textContent = 'Live' }
source.onerror = function () { status.textContent = 'Disconnected: the check has finished, or stopped' }
source.onmessage = function (message) { handle(JSON.parse(message.data)) }
</script>
</body>
</html>
`
