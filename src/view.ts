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
@media (max-width: 900px) {
  html, body { height: auto; }
  body { display: block; }
  .grid { display: block; }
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

  function handle(event) {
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
setInterval(function () { document.getElementById('clock').textContent = new Date().toISOString().slice(11, 19) + 'Z'; Live.tick() }, 300)
</script>
</body>
</html>
`
