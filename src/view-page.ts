// The page zodzilla/view serves: one file, with nothing to fetch but the view's own events and catalog.
// Generated from a plain HTML file while it's worked on, so edit it with care for template-literal escapes
export const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>zodzilla live</title>
<style>
:root {
  --bg: #0e1217; --panel: #151b23; --panel-2: #1a222c; --panel-3: #202a36; --line: #26303c; --line-2: #313d4b;
  --text: #d9dee5; --muted: #7d8898; --faint: #566170; --accent: #2d72d2; --accent-2: #4c90f0;
  --success: #32a467; --denied: #ec9a3c; --not-found: #8f99a8; --invalid: #4c90f0; --refused: #9d6ff0;
  --crash: #e76a6e; --skipped: #404854; --running: #4c90f0;
  --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
}
* { box-sizing: border-box; }
html, body { height: 100%; }
body { margin: 0; background: var(--bg); color: var(--text); font: 13px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; display: grid; grid-template-rows: auto minmax(0, 1fr); }
button { font: inherit; color: inherit; }
[hidden] { display: none !important; }
:focus-visible { outline: 2px solid var(--accent-2); outline-offset: 1px; }
.mono { font-family: var(--mono); }
.muted { color: var(--muted); }

/* Header */
header { position: relative; display: flex; align-items: center; gap: 16px; padding: 0 14px; height: 48px; background: var(--panel); border-bottom: 1px solid var(--line); }
.mark { font-weight: 700; letter-spacing: .14em; font-size: 12px; display: flex; align-items: center; gap: 9px; white-space: nowrap; }
.mark i { width: 13px; height: 13px; border: 2px solid var(--accent-2); transform: rotate(45deg); display: inline-block; }
.mark span { color: var(--muted); font-weight: 500; }
#job { display: flex; align-items: center; gap: 8px; font-size: 12.5px; color: var(--muted); min-width: 0; }
#job b { color: var(--text); font-weight: 600; font-family: var(--mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.spinner { width: 12px; height: 12px; border-radius: 50%; border: 2px solid var(--line-2); border-top-color: var(--accent-2); animation: spin .8s linear infinite; flex: none; }
@keyframes spin { to { transform: rotate(360deg) } }
#progress { position: absolute; left: 0; bottom: -1px; height: 2px; background: var(--accent-2); width: 0; transition: width .3s; }
.head-right { margin-left: auto; display: flex; align-items: center; gap: 10px; }
.live { display: inline-flex; align-items: center; gap: 6px; font-size: 11.5px; color: var(--muted); letter-spacing: .06em; }
.live::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: var(--success); animation: ping 1.8s infinite; }
.live.off::before { background: var(--faint); animation: none; }
@keyframes ping { 0% { box-shadow: 0 0 0 0 rgba(50,164,103,.55) } 100% { box-shadow: 0 0 0 7px rgba(50,164,103,0) } }
.btn { display: inline-flex; align-items: center; gap: 6px; border: 1px solid var(--line-2); background: var(--panel-2); border-radius: 4px; padding: 5px 10px; cursor: pointer; font-size: 12px; font-weight: 500; white-space: nowrap; }
.btn:hover { background: var(--panel-3); border-color: #3d4b5c; }
.btn:disabled { opacity: .45; cursor: default; }
.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 600; }
.btn.primary:hover { background: #3a7fe0; }
.btn.danger { color: #ffb3b5; border-color: #5c2326; background: #2a1416; }
.btn.ghost { background: none; border-color: transparent; color: var(--muted); }
.btn.ghost:hover { color: var(--text); background: var(--panel-2); }
.btn.small { padding: 3px 8px; font-size: 11.5px; }
#toast { position: fixed; bottom: 18px; left: 50%; transform: translate(-50%, 20px); background: var(--panel-3); border: 1px solid var(--line-2); padding: 8px 14px; border-radius: 6px; font-size: 12.5px; opacity: 0; transition: opacity .2s, transform .2s; pointer-events: none; z-index: 10; }
#toast.on { opacity: 1; transform: translate(-50%, 0); }

/* Layout */
.app { display: grid; grid-template-columns: 300px minmax(0, 1fr); min-height: 0; }
.app.no-side { grid-template-columns: minmax(0, 1fr); }
.app.no-side nav { display: none; }

/* Sidebar */
nav { background: var(--panel); border-right: 1px solid var(--line); display: grid; grid-template-rows: auto auto minmax(0, 1fr) auto; min-height: 0; }
.search { position: relative; margin: 12px 12px 8px; }
.search input { width: 100%; background: var(--bg); border: 1px solid var(--line-2); color: var(--text); font: 12.5px var(--mono); padding: 7px 28px 7px 9px; border-radius: 4px; }
.search input:focus { outline: none; border-color: var(--accent-2); }
.search kbd { position: absolute; right: 8px; top: 7px; font: 11px var(--mono); color: var(--faint); border: 1px solid var(--line-2); border-radius: 3px; padding: 0 4px; }
.chips { display: flex; gap: 6px; padding: 0 12px 10px; flex-wrap: wrap; }
.chip { border: 1px solid var(--line-2); background: none; border-radius: 999px; padding: 2px 9px; font-size: 11.5px; color: var(--muted); cursor: pointer; }
.chip[aria-pressed="true"] { color: var(--text); border-color: var(--accent-2); background: rgba(76,144,240,.12); }
.chip .n { font-family: var(--mono); margin-left: 4px; opacity: .8; }
.selbar { display: flex; align-items: center; gap: 4px; padding: 6px 8px 6px 12px; border-top: 1px solid var(--line); border-bottom: 1px solid var(--line); font-size: 11.5px; color: var(--muted); }
.selbar .count { margin-right: auto; }
.selbar .count b { color: var(--text); }
.list { overflow: auto; min-height: 0; padding-bottom: 8px; }
.section { padding: 10px 12px 4px; font-size: 10.5px; letter-spacing: .1em; text-transform: uppercase; color: var(--muted); font-weight: 600; display: flex; justify-content: space-between; }
.group { display: flex; align-items: center; gap: 7px; padding: 5px 10px 5px 8px; cursor: pointer; user-select: none; }
.group:hover { background: var(--panel-2); }
.chev { width: 14px; color: var(--faint); font-size: 10px; text-align: center; transition: transform .15s; flex: none; }
.group.open .chev { transform: rotate(90deg); }
.group .name { font: 600 12px var(--mono); }
.group .meta { margin-left: auto; display: flex; gap: 8px; font: 11px var(--mono); color: var(--muted); align-items: center; }
.bad { color: var(--crash); }
.good { color: var(--success); }
.row { display: flex; align-items: center; gap: 8px; padding: 4px 10px 4px 30px; cursor: pointer; }
.row.flow { padding-left: 12px; }
.row:hover { background: var(--panel-2); }
.row.open { background: rgba(76,144,240,.14); box-shadow: inset 2px 0 var(--accent-2); }
.row .name { font: 12px var(--mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0; }
.row .meta { font: 11px var(--mono); color: var(--faint); white-space: nowrap; }
.row .go { color: var(--muted); border: 0; background: none; cursor: pointer; padding: 0 2px; font-size: 14px; line-height: 1; visibility: hidden; }
.row:hover .go, .row .go.has { visibility: visible; }
input[type="checkbox"] { accent-color: var(--accent-2); margin: 0; flex: none; width: 14px; height: 14px; cursor: pointer; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--line-2); flex: none; }
.dot.passed { background: var(--success); }
.dot.failed { background: var(--crash); box-shadow: 0 0 0 3px rgba(231,106,110,.18); }
.dot.running { background: var(--running); animation: pulse 1s infinite alternate; }
.dot.queued { background: none; border: 1.5px solid var(--running); }
@keyframes pulse { from { opacity: .45 } to { opacity: 1 } }
.controls { border-top: 1px solid var(--line); padding: 12px; display: grid; gap: 10px; background: var(--panel); }
.seg { display: grid; grid-template-columns: 1fr 1fr; border: 1px solid var(--line-2); border-radius: 4px; overflow: hidden; }
.seg button { background: none; border: 0; padding: 6px 0; cursor: pointer; font-size: 12px; color: var(--muted); }
.seg button[aria-pressed="true"] { background: var(--panel-3); color: var(--text); box-shadow: inset 0 -2px var(--accent-2); }
.help { font-size: 11.5px; color: var(--muted); min-height: 32px; }
.runs { display: flex; align-items: center; justify-content: space-between; font-size: 12px; color: var(--muted); }
.stepper { display: flex; align-items: center; border: 1px solid var(--line-2); border-radius: 4px; overflow: hidden; }
.stepper button { background: var(--panel-2); border: 0; width: 26px; height: 26px; cursor: pointer; color: var(--muted); }
.stepper input { width: 64px; text-align: center; background: var(--bg); border: 0; color: var(--text); font: 12px var(--mono); height: 26px; -moz-appearance: textfield; }
.stepper input::-webkit-inner-spin-button { -webkit-appearance: none; }
.actions { display: flex; gap: 8px; }
.actions .primary { flex: 1; justify-content: center; padding: 8px 10px; }
.finish { font-size: 11.5px; color: var(--faint); background: none; border: 0; cursor: pointer; justify-self: start; padding: 0; text-decoration: underline; text-underline-offset: 3px; }
.finish:hover { color: var(--muted); }

/* Main */
main { overflow: auto; min-height: 0; }
.page { padding: 20px 24px 32px; max-width: 1400px; }
h1 { font-size: 18px; font-weight: 600; margin: 0 0 4px; }
h2 { font-size: 11px; font-weight: 600; letter-spacing: .1em; text-transform: uppercase; color: var(--muted); margin: 26px 0 10px; }
.lede { color: var(--muted); margin: 0 0 18px; }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 1px; background: var(--line); border: 1px solid var(--line); border-radius: 6px; overflow: hidden; }
.tile { background: var(--panel); padding: 12px 14px; }
.tile .v { font: 600 22px var(--mono); }
.tile .l { font-size: 10.5px; color: var(--muted); letter-spacing: .08em; text-transform: uppercase; margin-top: 2px; }
.steps { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; margin-top: 14px; }
.how { background: var(--panel); border: 1px solid var(--line); border-radius: 6px; padding: 14px 16px; }
.how .n { font: 600 12px var(--mono); color: var(--accent-2); }
.how h3 { margin: 4px 0 4px; font-size: 14px; }
.how p { margin: 0; color: var(--muted); font-size: 12.5px; }
.fail { border: 1px solid #5c2326; background: linear-gradient(0deg, rgba(231,106,110,.06), rgba(231,106,110,.06)), var(--panel); border-radius: 6px; padding: 12px 14px; margin-bottom: 10px; }
.fail .top { display: flex; align-items: flex-start; gap: 10px; }
.fail .hl { font: 600 12.5px var(--mono); color: #ffc9ca; flex: 1; min-width: 0; overflow-wrap: anywhere; }
.fail .where { font-size: 11.5px; color: var(--muted); margin-top: 3px; }
.fail .tools { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 10px; }
pre.report { margin: 10px 0 0; padding: 12px; background: var(--bg); border: 1px solid var(--line); border-radius: 4px; font: 11.5px/1.5 var(--mono); color: #c6ccd4; overflow: auto; max-height: 420px; white-space: pre; }
table { width: 100%; border-collapse: collapse; }
.results { border: 1px solid var(--line); border-radius: 6px; overflow: hidden; }
.results th { text-align: left; font-weight: 600; color: var(--muted); padding: 8px 12px; border-bottom: 1px solid var(--line); font-size: 10.5px; letter-spacing: .07em; text-transform: uppercase; background: var(--panel); white-space: nowrap; }
.results td { padding: 7px 12px; border-bottom: 1px solid #1c242e; font: 12px var(--mono); white-space: nowrap; }
.results tr:last-child td { border-bottom: 0; }
.results tbody tr { cursor: pointer; }
.results tbody tr:hover td { background: var(--panel-2); }
.results td.name { overflow: hidden; text-overflow: ellipsis; max-width: 380px; }
.status { display: inline-flex; align-items: center; gap: 6px; font: 600 11px var(--mono); letter-spacing: .04em; }
.kind-chip { font: 10.5px var(--mono); color: var(--muted); border: 1px solid var(--line-2); border-radius: 3px; padding: 0 5px; }
.empty-note { color: var(--muted); padding: 30px 0; }
.notice { border: 1px solid #5a4318; background: rgba(236,154,60,.07); border-radius: 6px; padding: 10px 14px; margin-bottom: 12px; font-size: 12.5px; color: #f3c98e; }
.notice b { font-family: var(--mono); color: #ffd9a8; }
td.warn { color: var(--denied); }

/* A check's page */
.crumbs { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 14px; }
.crumbs .title { font: 600 16px var(--mono); }
.crumbs .facts { color: var(--muted); font-size: 12px; }
.simplifying { display: inline-flex; align-items: center; gap: 6px; color: var(--denied); font-size: 12px; }
.detail { display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 16px; align-items: start; }
.box { background: var(--panel); border: 1px solid var(--line); border-radius: 6px; overflow: hidden; }
.box-title { font-size: 10.5px; font-weight: 600; letter-spacing: .1em; text-transform: uppercase; color: var(--muted); padding: 9px 12px; border-bottom: 1px solid var(--line); display: flex; justify-content: space-between; gap: 8px; }
#graph { overflow: auto; max-height: 560px; background: radial-gradient(circle, #1c2430 1px, transparent 1px) 0 0 / 22px 22px, var(--bg); }
#graph svg { display: block; }
.node rect.card { fill: var(--panel); stroke: var(--line-2); stroke-width: 1; }
.node.selected rect.card { stroke: var(--accent-2); stroke-width: 1.5; }
.node.hit rect.card { stroke: #8ab8ff; }
.node rect.stripe { fill: var(--accent); }
.node.failed rect.stripe, .node.failed rect.card { stroke: var(--crash); }
.node.failed rect.stripe { fill: var(--crash); }
.node text { fill: var(--text); }
.node .badge { font: 600 10px var(--mono); fill: var(--muted); }
.node .name { font: 600 12.5px var(--mono); }
.node .meta { font-size: 11px; fill: var(--muted); }
.node .chip { font: 600 9.5px var(--mono); letter-spacing: .05em; }
.edge { fill: none; stroke: #3a4757; stroke-width: 1.4; }
.edge.hot { stroke: var(--accent-2); }
.log { max-height: 320px; overflow: auto; }
.log table td, .log table th { padding: 4px 12px; font: 11.5px var(--mono); border-bottom: 1px solid #1a212b; white-space: nowrap; text-align: left; }
.log table th { color: var(--muted); font-size: 10.5px; position: sticky; top: 0; background: var(--panel); font-family: inherit; letter-spacing: .06em; }
.log td.sent { max-width: 340px; overflow: hidden; text-overflow: ellipsis; }
.k { display: inline-block; padding: 0 6px; border-radius: 2px; font-weight: 600; }
.insp { padding: 12px; border-bottom: 1px solid var(--line); }
.insp h3 { margin: 0; font: 600 14px var(--mono); overflow-wrap: anywhere; }
.insp .sub { color: var(--muted); font-size: 12px; margin-top: 2px; }
.itiles { display: grid; grid-template-columns: repeat(3, 1fr); gap: 1px; background: var(--line); border-bottom: 1px solid var(--line); }
.itile { background: var(--panel); padding: 9px 12px; }
.itile .v { font: 600 17px var(--mono); }
.itile .l { font-size: 10px; color: var(--muted); letter-spacing: .08em; text-transform: uppercase; }
.isec { padding: 10px 12px; border-bottom: 1px solid var(--line); }
.isec:last-child { border-bottom: 0; }
.isec h4 { margin: 0 0 8px; font-size: 10.5px; letter-spacing: .1em; text-transform: uppercase; color: var(--muted); font-weight: 600; }
.orow { display: grid; grid-template-columns: 72px 1fr 40px; align-items: center; gap: 8px; font: 11.5px var(--mono); margin: 3px 0; }
.bar { height: 6px; background: var(--panel-2); border-radius: 1px; overflow: hidden; }
.bar i { display: block; height: 100%; }
.call { padding: 6px 0; border-top: 1px solid #1f2731; font: 11px var(--mono); color: var(--muted); }
.call:first-of-type { border-top: 0; }
.call div { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.legend { display: flex; gap: 12px; flex-wrap: wrap; padding: 8px 12px; border-top: 1px solid var(--line); font-size: 11px; color: var(--muted); }
.legend span::before { content: ""; display: inline-block; width: 9px; height: 9px; border-radius: 2px; margin-right: 5px; background: var(--c); vertical-align: -1px; }

@media (max-width: 1100px) { .detail { grid-template-columns: 1fr; } }
@media (max-width: 760px) {
  html, body { height: auto; }
  body { display: block; }
  .app { display: block; }
  nav { border-right: 0; border-bottom: 1px solid var(--line); }
  .list { max-height: 360px; }
  header { height: auto; flex-wrap: wrap; padding: 10px 16px; gap: 8px 12px; }
  .mark span, .clock { display: none; }
  #job { order: 3; width: 100%; }
  .page { padding: 16px; }
}
</style>
</head>
<body>
<header>
  <div class="mark"><i></i>ZODZILLA <span>/ FLOW OPERATIONS</span></div>
  <div id="job"></div>
  <div class="head-right">
    <button class="btn small" id="copyjson" title="Copy every result as JSON, to give to an agent">Copy JSON</button>
    <button class="btn small" id="exportjson" title="Download every result as a JSON file">Export JSON</button>
    <span id="live" class="live off">LIVE</span>
  </div>
  <div id="progress"></div>
</header>
<div class="app no-side" id="app">
  <nav aria-label="Checks">
    <div class="search"><input id="q" type="search" placeholder="Search checks" aria-label="Search checks" autocomplete="off"><kbd>/</kbd></div>
    <div class="chips" id="chips"></div>
    <div class="list" id="list"></div>
    <div class="controls">
      <div class="seg" role="group" aria-label="How to check endpoints">
        <button type="button" data-mode="single" aria-pressed="true">One at a time</button>
        <button type="button" data-mode="chains" aria-pressed="false">As chains</button>
      </div>
      <div class="help" id="help"></div>
      <div class="runs"><span>Runs for each check</span><span class="stepper"><button type="button" id="less" aria-label="Fewer runs">−</button><input id="numruns" type="number" min="1" max="100000" value="50" aria-label="Runs for each check"><button type="button" id="more" aria-label="More runs">+</button></span></div>
      <div class="actions"><button class="btn primary" id="run" type="button">Run</button><button class="btn danger" id="stop" type="button" hidden>Stop</button></div>
      <button class="finish" id="finish" type="button">Finish the session</button>
    </div>
  </nav>
  <main id="main"></main>
</div>
<div id="toast" role="status" aria-live="polite"></div>
<script>
(function () {
  var KINDS = ['success', 'denied', 'not-found', 'invalid', 'refused', 'crash', 'skipped']
  var COLORS = { success: '#32a467', denied: '#ec9a3c', 'not-found': '#8f99a8', invalid: '#4c90f0', refused: '#9d6ff0', crash: '#e76a6e', skipped: '#404854' }
  var SHORT = { success: 'OK', denied: 'DENIED', 'not-found': 'NOT FOUND', invalid: 'INVALID', refused: 'REFUSED', crash: 'CRASH', skipped: 'SKIPPED' }
  var token = document.body.getAttribute('data-token')

  // What's known, from the catalog and the event stream
  var catalog = { flows: [], endpoints: [] }
  var checks = {}
  var order = []
  var job = null
  var connected = false

  // What the person has chosen
  var selected = {}
  var openName = null
  var openStep = {}
  var filter = 'all'
  var query = ''
  var mode = 'single'
  var expanded = {}
  var reportsOpen = {}
  var sideDirty = true
  var pending = false

  function checkFor(name) {
    if (!checks[name]) {
      checks[name] = { name: name, kind: kindOf(name), steps: [], depth: {}, counts: {}, ms: {}, hits: {}, calls: 0, runs: 0, tries: 0, simplifying: 0, shrinking: false, latest: [], log: [], failures: [], status: 'idle', started: null, finished: null }
      order.push(name)
    }
    return checks[name]
  }
  function kindOf(name) {
    if (catalog.flows.some(function (f) { return f.name === name })) return 'flow'
    if (catalog.endpoints.some(function (e) { return e.name === name })) return 'endpoint'
    return name.indexOf('chains of ') === 0 ? 'chains' : 'flow'
  }
  function layout(check) {
    check.depth = {}
    check.steps.forEach(function (step) {
      var d = 0
      step.after.forEach(function (from) { d = Math.max(d, (check.depth[from] || 0) + 1) })
      check.depth[step.step] = d
    })
  }

  function handle(event) {
    if (event.type === 'job') {
      job = event
      if (event.state === 'running' && event.total === 1) openName = event.check
      sideDirty = true
      return schedule()
    }
    var check = checkFor(event.flow)
    var now = performance.now()
    if (event.type === 'flow') {
      check.kind = kindOf(event.flow)
      check.steps = event.steps; check.counts = {}; check.ms = {}; check.hits = {}; check.calls = 0; check.runs = 0; check.tries = 0
      check.simplifying = 0; check.shrinking = false; check.latest = []; check.log = []; check.failures = []; check.status = 'running'
      check.started = Date.now(); check.finished = null
      layout(check)
      sideDirty = true
    } else if (event.type === 'run') {
      check.tries = event.run; check.shrinking = event.shrinking; check.latest = []
      if (!event.shrinking) check.runs++
    } else if (event.type === 'step') {
      check.hits[event.step] = now
      event.at = Date.now()
      check.latest.push(event)
      // Tries at simplifying a failure would swamp the counts, so they're counted apart
      if (check.shrinking) { check.simplifying++; return schedule() }
      var counts = check.counts[event.step] || (check.counts[event.step] = {})
      counts[event.kind] = (counts[event.kind] || 0) + 1
      check.calls++
      if (typeof event.ms === 'number') {
        var ms = check.ms[event.step] || (check.ms[event.step] = [])
        ms.push(event.ms)
        if (ms.length > 2000) ms.shift()
      }
      check.log.push(event)
      if (check.log.length > 400) check.log.shift()
    } else if (event.type === 'failure') {
      check.failures.push(event)
      sideDirty = true
    } else if (event.type === 'done') {
      check.status = event.passed ? 'passed' : 'failed'
      check.runs = event.runs
      check.shrinking = false
      check.finished = Date.now()
      sideDirty = true
    }
    schedule()
  }

  function schedule() {
    if (pending) return
    pending = true
    requestAnimationFrame(function () { pending = false; render() })
  }

  // Helpers
  function el(tag, attrs, text) {
    var svg = ['svg', 'g', 'rect', 'text', 'path', 'line'].indexOf(tag) !== -1
    var node = svg ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag)
    for (var k in attrs || {}) if (attrs[k] !== undefined && attrs[k] !== false) node.setAttribute(k, attrs[k] === true ? '' : attrs[k])
    if (text !== undefined) node.textContent = text
    return node
  }
  function add(parent) { for (var i = 1; i < arguments.length; i++) if (arguments[i]) parent.appendChild(arguments[i]); return parent }
  function num(n) { return n.toLocaleString('en-GB') }
  function ms(value) { return value === null || value === undefined ? '–' : value < 10 ? value.toFixed(1) : String(Math.round(value)) }
  function percentile(values, p) {
    if (!values || !values.length) return null
    var sorted = values.slice().sort(function (a, b) { return a - b })
    return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]
  }
  function allTimes(check) { var all = []; for (var s in check.ms) all = all.concat(check.ms[s]); return all }
  function totals(check) {
    var t = { calls: 0 }
    KINDS.forEach(function (k) { t[k] = 0 })
    for (var s in check.counts) for (var k in check.counts[s]) { t[k] += check.counts[s][k]; t.calls += check.counts[s][k] }
    return t
  }
  function statusOf(name) {
    var check = checks[name]
    if (check && check.status !== 'idle') return check.status
    if (job && job.state === 'running' && queued[name]) return 'queued'
    return 'not-run'
  }
  var queued = {}
  function toast(text) {
    var t = document.getElementById('toast')
    t.textContent = text
    t.className = 'on'
    clearTimeout(toast.timer)
    toast.timer = setTimeout(function () { t.className = '' }, 1800)
  }
  function copy(text, what) {
    navigator.clipboard.writeText(text).then(function () { toast(what + ' copied') }, function () { toast("Couldn't copy: the browser said no") })
  }
  function post(path, body) {
    return fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-zodzilla-token': token }, body: JSON.stringify(body || {}) })
      .then(function (r) { return r.json().then(function (json) { if (!r.ok) throw new Error(json.error || r.statusText); return json }) })
  }
  function groupOf(name) {
    var space = name.indexOf(' /')
    if (space > 0 && name.slice(0, space).toUpperCase() === name.slice(0, space)) return name.slice(space + 2).split('/')[0] || 'other'
    var dot = name.indexOf('.')
    return dot > 0 ? name.slice(0, dot) : 'other'
  }

  // Export, for an agent to debug from: the server keeps the whole summary, even past what the page holds
  function exported(name) {
    return fetch('/export.json' + (name ? '?check=' + encodeURIComponent(name) : '')).then(function (r) { return r.json() })
  }
  function download(data, name) {
    var blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
    var a = el('a', { href: URL.createObjectURL(blob), download: name })
    document.body.appendChild(a); a.click(); a.remove()
    toast('Downloaded ' + name)
  }
  function fileName(what) { return 'zodzilla-' + what.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase().slice(0, 60) + '-' + new Date().toISOString().slice(0, 16).replace(':', '') + '.json' }

  // Header
  function renderHeader() {
    var holder = document.getElementById('job')
    holder.textContent = ''
    var progress = document.getElementById('progress')
    if (job && job.state === 'running') {
      add(holder, el('span', { class: 'spinner' }), document.createTextNode(job.total > 1 ? 'Running ' + job.index + ' of ' + job.total : 'Running'), el('b', {}, job.check))
      var current = checks[job.check], within = current && current.runs ? Math.min(1, current.runs / (Number(document.getElementById('numruns').value) || 100)) : 0
      progress.style.width = ((job.index - 1 + within) / job.total * 100) + '%'
    } else {
      progress.style.width = '0'
      var ran = order.filter(function (n) { return checks[n].status !== 'idle' })
      var failed = ran.filter(function (n) { return checks[n].status === 'failed' }).length
      if (job && job.error) add(holder, el('span', { class: 'bad' }, job.error))
      else if (ran.length) add(holder, document.createTextNode(ran.length + (ran.length === 1 ? ' check' : ' checks') + ' run, '), el('span', { class: failed ? 'bad' : 'good' }, failed ? failed + ' failed' : 'all passed'))
      else add(holder, document.createTextNode(catalog.flows.length || catalog.endpoints.length ? 'Ready: pick checks, then run them' : 'Waiting for checks'))
    }
    document.getElementById('live').className = 'live' + (connected ? '' : ' off')
    var any = order.some(function (n) { return checks[n].status !== 'idle' })
    document.getElementById('copyjson').disabled = !any
    document.getElementById('exportjson').disabled = !any
  }

  // Sidebar
  function items() {
    var list = catalog.flows.map(function (f) { return { name: f.name, kind: 'flow', meta: f.steps.length + ' steps' } })
      .concat(catalog.endpoints.map(function (e) { return { name: e.name, kind: 'endpoint', group: groupOf(e.name) } }))
    // Checks that ran without being in the catalog, like chains, or flows checked elsewhere
    order.forEach(function (name) { if (!list.some(function (i) { return i.name === name })) list.push({ name: name, kind: 'other' }) })
    return list
  }
  function visible(item) {
    if (query && item.name.toLowerCase().indexOf(query) === -1) return false
    var s = statusOf(item.name)
    if (filter === 'failed') return s === 'failed'
    if (filter === 'passed') return s === 'passed'
    if (filter === 'not-run') return s === 'not-run'
    return true
  }
  function renderSide() {
    var all = items()
    document.getElementById('app').classList.toggle('no-side', !all.length)
    if (!all.length || !sideDirty) return
    sideDirty = false
    var counts = { all: all.length, failed: 0, passed: 0, 'not-run': 0 }
    all.forEach(function (i) { var s = statusOf(i.name); if (counts[s] !== undefined) counts[s]++ })
    var chips = document.getElementById('chips')
    chips.textContent = ''
    ;[['all', 'All'], ['failed', 'Failed'], ['passed', 'Passed'], ['not-run', 'Not run']].forEach(function (c) {
      if (c[0] !== 'all' && !counts[c[0]] && filter !== c[0]) return
      var b = add(el('button', { class: 'chip', type: 'button', 'aria-pressed': String(filter === c[0]) }, c[1]), el('span', { class: 'n' }, String(counts[c[0]])))
      b.onclick = function () { filter = c[0]; sideDirty = true; schedule() }
      chips.appendChild(b)
    })
    var list = document.getElementById('list')
    var scroll = list.scrollTop
    list.textContent = ''
    var shown = all.filter(visible)
    var nSelected = Object.keys(selected).filter(function (k) { return selected[k] }).length
    var bar = el('div', { class: 'selbar' })
    add(bar, add(el('span', { class: 'count' }), el('b', {}, String(nSelected)), document.createTextNode(' selected')))
    var pickShown = el('button', { class: 'btn ghost small', type: 'button' }, 'Select shown')
    pickShown.onclick = function () { shown.forEach(function (i) { if (i.kind !== 'other') selected[i.name] = true }); sideDirty = true; schedule() }
    var clear = el('button', { class: 'btn ghost small', type: 'button', disabled: !nSelected }, 'Clear')
    clear.onclick = function () { selected = {}; sideDirty = true; schedule() }
    add(bar, pickShown, clear)
    list.appendChild(bar)
    if (!shown.length) list.appendChild(el('div', { class: 'section', style: 'text-transform:none;letter-spacing:0;font-weight:400' }, 'Nothing matches'))
    var flows = shown.filter(function (i) { return i.kind === 'flow' })
    if (flows.length) {
      list.appendChild(add(el('div', { class: 'section' }, 'Flows'), el('span', {}, String(flows.length))))
      flows.forEach(function (i) { list.appendChild(row(i, 'flow')) })
    }
    var endpoints = shown.filter(function (i) { return i.kind === 'endpoint' })
    if (endpoints.length) {
      list.appendChild(add(el('div', { class: 'section' }, 'Endpoints'), el('span', {}, String(endpoints.length))))
      var groups = {}
      endpoints.forEach(function (i) { (groups[i.group] = groups[i.group] || []).push(i) })
      var many = catalog.endpoints.length > 40
      Object.keys(groups).sort().forEach(function (name) {
        var members = groups[name]
        var open = expanded[name] !== undefined ? expanded[name] : !many || !!query || filter !== 'all'
        var failed = members.filter(function (i) { return statusOf(i.name) === 'failed' }).length
        var passed = members.filter(function (i) { return statusOf(i.name) === 'passed' }).length
        var picked = members.filter(function (i) { return selected[i.name] }).length
        var head = el('div', { class: 'group' + (open ? ' open' : ''), role: 'button', 'aria-expanded': String(open), tabindex: '0' })
        var box = el('input', { type: 'checkbox', 'aria-label': 'Select every endpoint in ' + name })
        box.checked = picked === members.length
        box.indeterminate = picked > 0 && picked < members.length
        box.onclick = function (e) { e.stopPropagation(); members.forEach(function (i) { selected[i.name] = box.checked }); sideDirty = true; schedule() }
        var meta = el('span', { class: 'meta' })
        if (failed) meta.appendChild(el('span', { class: 'bad' }, failed + ' failed'))
        if (passed) meta.appendChild(el('span', { class: 'good' }, passed + ' passed'))
        meta.appendChild(el('span', {}, String(members.length)))
        add(head, el('span', { class: 'chev' }, '▶'), box, el('span', { class: 'name' }, name), meta)
        head.onclick = function () { expanded[name] = !open; sideDirty = true; schedule() }
        head.onkeydown = function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); head.onclick() } }
        list.appendChild(head)
        if (open) members.forEach(function (i) { list.appendChild(row(i, 'endpoint')) })
      })
    }
    var others = shown.filter(function (i) { return i.kind === 'other' })
    if (others.length) {
      list.appendChild(add(el('div', { class: 'section' }, 'Other runs'), el('span', {}, String(others.length))))
      others.forEach(function (i) { list.appendChild(row(i, 'flow')) })
    }
    list.scrollTop = scroll
    renderControls()
  }
  function row(item, kind) {
    var status = statusOf(item.name), ran = !!checks[item.name] && checks[item.name].status !== 'idle'
    var r = el('div', { class: 'row ' + kind + (openName === item.name ? ' open' : ''), title: item.name })
    var box = el('input', { type: 'checkbox', 'aria-label': 'Select ' + item.name, disabled: item.kind === 'other' })
    box.checked = !!selected[item.name]
    box.onclick = function (e) { e.stopPropagation(); selected[item.name] = box.checked; sideDirty = true; schedule() }
    var shortName = item.kind === 'endpoint' && item.name.indexOf(item.group + '.') === 0 ? item.name.slice(item.group.length + 1) : item.name
    var go = el('button', { class: 'go' + (ran ? ' has' : ''), type: 'button', 'aria-label': 'Show results for ' + item.name, title: ran ? 'Show results' : 'Not run yet' }, '›')
    add(r, box, el('span', { class: 'dot ' + status, title: status.replace('-', ' ') }), el('span', { class: 'name' }, shortName), item.meta ? el('span', { class: 'meta' }, item.meta) : null, go)
    // Clicking a check shows its results once it has some, and picks it before then
    r.onclick = function () {
      if (ran) { openName = item.name; sideDirty = true; schedule() }
      else if (item.kind !== 'other') { selected[item.name] = !selected[item.name]; sideDirty = true; schedule() }
    }
    go.onclick = function (e) { e.stopPropagation(); if (ran) { openName = item.name; sideDirty = true; schedule() } }
    return r
  }
  function renderControls() {
    var flows = catalog.flows.filter(function (f) { return selected[f.name] }).length
    var endpoints = catalog.endpoints.filter(function (e) { return selected[e.name] }).length
    var running = job && job.state === 'running'
    var run = document.getElementById('run')
    var label = 'Run'
    if (flows || endpoints) {
      var parts = []
      if (flows) parts.push(flows + (flows === 1 ? ' flow' : ' flows'))
      if (endpoints) parts.push(endpoints + (endpoints === 1 ? ' endpoint' : ' endpoints') + (mode === 'chains' ? ' as chains' : ''))
      label = 'Run ' + parts.join(' and ')
    } else label = 'Pick checks to run'
    run.textContent = running ? 'Running…' : label
    run.disabled = running || !(flows || endpoints)
    document.getElementById('stop').hidden = !running
    document.getElementById('help').textContent = mode === 'chains'
      ? 'The endpoints you pick run together, in random chains where each call can use ids earlier calls made.'
      : 'Each endpoint runs on its own: made-up good input that must not crash it, then bad input it must turn away.'
    Array.prototype.forEach.call(document.querySelectorAll('.seg button'), function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-mode') === mode)) })
  }

  // Main
  // The open check lives in the address, so a link opens it and Back goes back
  var shownInAddress = null
  function syncAddress() {
    if (openName === shownInAddress) return
    shownInAddress = openName
    var target = openName ? '#' + encodeURIComponent(openName) : location.pathname + location.search
    if (location.hash.slice(1) !== (openName ? encodeURIComponent(openName) : '')) history.pushState(null, '', target)
  }
  function fromAddress() {
    var hash = location.hash.slice(1)
    openName = hash ? decodeURIComponent(hash) : null
    shownInAddress = openName
    sideDirty = true
    schedule()
  }
  window.addEventListener('popstate', fromAddress)
  fromAddress()

  function render() {
    syncAddress()
    renderHeader()
    renderSide()
    renderControls()
    var main = document.getElementById('main')
    var keep = main.scrollTop
    var check = openName && checks[openName]
    if (check && check.steps.length) renderCheck(main, check)
    else renderOverview(main)
    main.scrollTop = keep
  }

  function renderOverview(main) {
    main.textContent = ''
    var page = el('div', { class: 'page' })
    main.appendChild(page)
    var ran = order.filter(function (n) { return checks[n].status !== 'idle' })
    if (!ran.length) {
      var hasCatalog = catalog.flows.length || catalog.endpoints.length
      add(page, el('h1', {}, hasCatalog ? 'Pick what to check' : 'Waiting for a check to start'))
      add(page, el('p', { class: 'lede' }, hasCatalog
        ? 'zodzilla makes up inputs from your schemas, calls your app with them as each actor, and simplifies whatever breaks down to the smallest case.'
        : 'Pass this view’s onEvent to zz.checkFlow or zz.checkChains, or give view() the checks to list here.'))
      if (hasCatalog) {
        var steps = el('div', { class: 'steps' })
        ;[['1', 'Pick', 'Tick flows or endpoints on the left. Search with /, or tick a whole group.'],
          ['2', 'Choose how', 'Endpoints run one at a time, or together as chains that pass ids between calls.'],
          ['3', 'Run, then read', 'Each check gets a page: its steps as a graph, every call, and any failure in full, to copy or export.']]
          .forEach(function (s) { steps.appendChild(add(el('div', { class: 'how' }), el('div', { class: 'n' }, s[0]), el('h3', {}, s[1]), el('p', {}, s[2]))) })
        page.appendChild(steps)
      }
      return
    }
    var passed = ran.filter(function (n) { return checks[n].status === 'passed' }).length
    var failed = ran.filter(function (n) { return checks[n].status === 'failed' }).length
    var calls = 0, times = []
    ran.forEach(function (n) { calls += totals(checks[n]).calls; times = times.concat(allTimes(checks[n])) })
    add(page, el('h1', {}, 'Overview'))
    var tiles = el('div', { class: 'tiles' })
    ;[[num(ran.length), 'Checks run'], [num(passed), 'Passed', 'good'], [num(failed), 'Failed', failed ? 'bad' : ''], [num(calls), 'Calls'], [ms(percentile(times, .95)), 'p95 ms']]
      .forEach(function (t) { tiles.appendChild(add(el('div', { class: 'tile' }), el('div', { class: 'v ' + (t[2] || '') }, t[0]), el('div', { class: 'l' }, t[1]))) })
    page.appendChild(tiles)
    var failures = []
    ran.forEach(function (n) { checks[n].failures.forEach(function (f) { failures.push(f) }) })
    if (failures.length) {
      page.appendChild(el('h2', {}, 'Failures'))
      failures.forEach(function (f) { page.appendChild(failureCard(f, true)) })
    }
    page.appendChild(el('h2', {}, 'Results'))
    var table = el('table')
    var head = el('tr')
    ;['Status', 'Check', 'Kind', 'Runs', 'Calls', 'Success', 'p95 ms'].forEach(function (h) { head.appendChild(el('th', {}, h)) })
    add(table, add(el('thead'), head))
    var body = el('tbody')
    ran.slice().sort(function (a, b) { return rank(checks[a]) - rank(checks[b]) }).forEach(function (n) {
      var c = checks[n], t = totals(c)
      var tr = el('tr', { tabindex: '0' })
      add(tr, add(el('td'), statusChip(c.status)), el('td', { class: 'name', title: n }, n), add(el('td'), el('span', { class: 'kind-chip' }, c.kind)),
        el('td', {}, num(c.runs)), el('td', {}, num(t.calls)), neverSucceeded(c, t) ? el('td', { class: 'warn', title: 'No call succeeded: see the check for why' }, '0% ⚠') : el('td', {}, t.calls ? Math.round(t.success / t.calls * 100) + '%' : '–'), el('td', {}, ms(percentile(allTimes(c), .95))))
      tr.onclick = function () { openName = n; sideDirty = true; schedule() }
      tr.onkeydown = function (e) { if (e.key === 'Enter') tr.onclick() }
      body.appendChild(tr)
    })
    table.appendChild(body)
    page.appendChild(add(el('div', { class: 'results' }), table))
  }
  function neverSucceeded(check, t) { return check.status !== 'running' && t.calls > 0 && !t.success && !check.failures.length }
  function rank(check) { return { failed: 0, running: 1, passed: 2 }[check.status] || 3 }
  function statusChip(status) {
    var colour = { passed: 'var(--success)', failed: 'var(--crash)', running: 'var(--running)' }[status] || 'var(--muted)'
    return add(el('span', { class: 'status', style: 'color:' + colour }), el('span', { class: 'dot ' + status }), document.createTextNode(status.toUpperCase()))
  }
  function failureCard(f, withLink) {
    var key = f.flow + '#' + f.step + '#' + f.replay
    var card = el('div', { class: 'fail' })
    var top = el('div', { class: 'top' })
    var text = add(el('div', { style: 'flex:1;min-width:0' }), el('div', { class: 'hl' }, f.headline), el('div', { class: 'where' }, 'in ' + f.flow + ', at step ' + f.step))
    add(top, text)
    if (withLink) {
      var open = el('button', { class: 'btn small', type: 'button' }, 'Open check ›')
      open.onclick = function () { openName = f.flow; sideDirty = true; schedule() }
      top.appendChild(open)
    }
    card.appendChild(top)
    var tools = el('div', { class: 'tools' })
    var toggle = el('button', { class: 'btn small', type: 'button', 'aria-expanded': String(!!reportsOpen[key]) }, reportsOpen[key] ? 'Hide report' : 'Show report')
    toggle.onclick = function () { reportsOpen[key] = !reportsOpen[key]; schedule() }
    var copyReport = el('button', { class: 'btn small', type: 'button' }, 'Copy report')
    copyReport.onclick = function () { copy(f.report, 'Report') }
    var copyReplay = el('button', { class: 'btn small', type: 'button', title: f.replay }, 'Copy replay')
    copyReplay.onclick = function () { copy(f.replay, 'Replay token') }
    add(tools, toggle, copyReport, copyReplay)
    if (f.plan) {
      var copyPlan = el('button', { class: 'btn small', type: 'button', title: 'The simplified run that fails, as zz.checkFlow takes in examples' }, 'Copy plan')
      copyPlan.onclick = function () { copy(JSON.stringify(f.plan, null, 2), 'Plan') }
      tools.appendChild(copyPlan)
    }
    card.appendChild(tools)
    if (reportsOpen[key]) card.appendChild(el('pre', { class: 'report' }, f.report))
    return card
  }

  var W = 232, H = 86, GX = 64, GY = 24
  function renderCheck(main, check) {
    main.textContent = ''
    var page = el('div', { class: 'page' })
    main.appendChild(page)
    var crumbs = el('div', { class: 'crumbs' })
    var back = el('button', { class: 'btn ghost small', type: 'button' }, '‹ Overview')
    back.onclick = function () { openName = null; sideDirty = true; schedule() }
    var t = totals(check)
    var facts = num(check.runs) + (check.runs === 1 ? ' run' : ' runs') + ' · ' + num(t.calls) + ' calls'
    add(crumbs, back, el('span', { class: 'title' }, check.name), el('span', { class: 'kind-chip' }, check.kind), statusChip(check.status), el('span', { class: 'facts' }, facts))
    if (check.simplifying) crumbs.appendChild(add(el('span', { class: 'simplifying', title: 'Tries at a smaller run that still fails, not counted above' }), check.shrinking ? el('span', { class: 'spinner' }) : null, document.createTextNode((check.shrinking ? 'simplifying a failure: ' : 'simplified in ') + num(check.simplifying) + ' calls')))
    var exp = el('button', { class: 'btn small', type: 'button', style: 'margin-left:auto' }, 'Export JSON')
    exp.onclick = function () { exported(check.name).then(function (data) { download(data, fileName(check.name)) }) }
    crumbs.appendChild(exp)
    page.appendChild(crumbs)
    check.failures.forEach(function (f) { page.appendChild(failureCard(f, false)) })
    if (neverSucceeded(check, t)) {
      var top = KINDS.filter(function (k) { return t[k] }).sort(function (a, b) { return t[b] - t[a] })[0]
      var why = top === 'not-found'
        ? 'Every call came back not found, so the code after the lookup never ran. Endpoints that take ids rarely get past that on their own: try them as chains, or in a flow that makes what they need first.'
        : 'Every call came back ' + top + ', so the check only tested ' + check.name + ' turning input away.'
      page.appendChild(add(el('div', { class: 'notice' }), el('b', {}, 'No call succeeded. '), document.createTextNode(why)))
    }
    var detail = el('div', { class: 'detail' })
    var left = el('div', { style: 'display:grid;gap:16px;min-width:0' })
    var graphBox = add(el('div', { class: 'box' }), add(el('div', { class: 'box-title' }), el('span', {}, check.kind === 'chains' ? 'Endpoints, linked by the ids one makes and another takes' : 'Steps, linked by what each refers to'), el('span', {}, 'Click a step to inspect it')))
    var graph = el('div', { id: 'graph' })
    graph.appendChild(drawGraph(check))
    graphBox.appendChild(graph)
    var legend = el('div', { class: 'legend' })
    KINDS.forEach(function (k) { legend.appendChild(el('span', { style: '--c:' + COLORS[k] }, k)) })
    graphBox.appendChild(legend)
    left.appendChild(graphBox)
    left.appendChild(logBox(check))
    add(detail, left, inspector(check))
    page.appendChild(detail)
  }
  function drawGraph(check) {
    var cols = {}, pos = {}
    check.steps.forEach(function (step) {
      var d = check.depth[step.step] || 0
      cols[d] = (cols[d] || 0) + 1
      pos[step.step] = { x: 24 + d * (W + GX), y: 20 + (cols[d] - 1) * (H + GY) }
    })
    var maxX = 0, maxY = 0
    for (var k in pos) { maxX = Math.max(maxX, pos[k].x + W); maxY = Math.max(maxY, pos[k].y + H) }
    var svg = el('svg', { width: maxX + 30, height: maxY + 24, role: 'img', 'aria-label': 'Steps of ' + check.name })
    var now = performance.now(), failed = {}
    check.failures.forEach(function (f) { failed[f.step] = true })
    check.steps.forEach(function (step) {
      step.after.forEach(function (from) {
        var a = pos[from], b = pos[step.step]
        if (!a || !b) return
        var x1 = a.x + W, y1 = a.y + H / 2, x2 = b.x, y2 = b.y + H / 2, mx = (x1 + x2) / 2
        var hot = now - (check.hits[step.step] || 0) < 400
        svg.appendChild(el('path', { class: 'edge' + (hot ? ' hot' : ''), d: 'M' + x1 + ',' + y1 + ' C' + mx + ',' + y1 + ' ' + mx + ',' + y2 + ' ' + x2 + ',' + y2 }))
      })
    })
    var chosen = openStep[check.name] || (check.failures[0] && check.failures[0].step) || 1
    check.steps.forEach(function (step) {
      var p = pos[step.step], counts = check.counts[step.step] || {}
      var total = KINDS.reduce(function (s, k) { return s + (counts[k] || 0) }, 0)
      var cls = 'node' + (chosen === step.step ? ' selected' : '') + (now - (check.hits[step.step] || 0) < 250 ? ' hit' : '') + (failed[step.step] ? ' failed' : '')
      var g = el('g', { class: cls, transform: 'translate(' + p.x + ',' + p.y + ')', style: 'cursor:pointer', tabindex: '0', role: 'button', 'aria-label': 'Step ' + step.step + ', ' + step.endpoint })
      add(g, el('rect', { class: 'card', width: W, height: H, rx: 4 }), el('rect', { class: 'stripe', width: 3, height: H, rx: 1 }))
      g.appendChild(el('text', { class: 'badge', x: 14, y: 18 }, 'STEP ' + String(step.step).padStart(2, '0')))
      g.appendChild(el('text', { class: 'chip', x: W - 12, y: 18, 'text-anchor': 'end', fill: step.expect === 'any' ? '#7d8898' : '#8ab8ff' }, step.expect === 'any' ? 'ANY' : 'EXPECT ' + step.expect.toUpperCase()))
      var name = step.endpoint.length > 28 ? step.endpoint.slice(0, 27) + '…' : step.endpoint
      g.appendChild(el('text', { class: 'name', x: 14, y: 37 }, name))
      g.appendChild(el('text', { class: 'meta', x: 14, y: 54 }, 'as ' + step.as + ' · ' + num(total) + ' calls · p95 ' + ms(percentile(check.ms[step.step], .95)) + ' ms'))
      var x = 14, bw = W - 28
      g.appendChild(el('rect', { x: 14, y: 66, width: bw, height: 6, fill: '#1a222c' }))
      KINDS.forEach(function (k) { if (!counts[k]) return; var w = bw * counts[k] / total; g.appendChild(el('rect', { x: x, y: 66, width: w, height: 6, fill: COLORS[k] })); x += w })
      var choose = function () { openStep[check.name] = step.step; schedule() }
      g.addEventListener('click', choose)
      g.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose() } })
      svg.appendChild(g)
    })
    return svg
  }
  function logBox(check) {
    var box = add(el('div', { class: 'box' }), add(el('div', { class: 'box-title' }), el('span', {}, 'Calls, latest first'), el('span', {}, num(totals(check).calls) + ' in all')))
    var table = el('table'), head = el('tr')
    ;['Run', 'Step', 'Endpoint', 'As', 'Result', 'ms', 'Sent'].forEach(function (h) { head.appendChild(el('th', {}, h)) })
    add(table, add(el('thead'), head))
    var body = el('tbody')
    check.log.slice(-60).reverse().forEach(function (e) {
      var step = check.steps[e.step - 1] || {}
      var tr = el('tr')
      add(tr, el('td', {}, String(e.run)), el('td', {}, String(e.step).padStart(2, '0')), el('td', {}, step.endpoint || ''), el('td', {}, step.as || ''))
      tr.appendChild(add(el('td'), el('span', { class: 'k', style: 'color:' + COLORS[e.kind] + ';background:' + COLORS[e.kind] + '22' }, SHORT[e.kind])))
      add(tr, el('td', {}, typeof e.ms === 'number' ? ms(e.ms) : ''), el('td', { class: 'sent', title: e.sent || e.reason || '' }, e.sent || e.reason || ''))
      body.appendChild(tr)
    })
    table.appendChild(body)
    box.appendChild(add(el('div', { class: 'log' }), table))
    return box
  }
  function inspector(check) {
    var n = openStep[check.name] || (check.failures[0] && check.failures[0].step) || 1
    var step = check.steps[n - 1] || check.steps[0]
    var counts = check.counts[step.step] || {}, total = KINDS.reduce(function (s, k) { return s + (counts[k] || 0) }, 0)
    var times = check.ms[step.step]
    var box = el('aside', { class: 'box' })
    box.appendChild(add(el('div', { class: 'insp' }),
      el('div', { class: 'sub' }, 'Step ' + step.step + (step.after.length ? ', after ' + step.after.join(', ') : '')),
      el('h3', {}, step.endpoint),
      el('div', { class: 'sub' }, 'as ' + step.as + ' · expects ' + step.expect)))
    var tiles = el('div', { class: 'itiles' })
    ;[[num(total), 'Calls'], [total ? Math.round((counts.success || 0) / total * 100) + '%' : '–', 'Success'], [num(counts.crash || 0), 'Crashes'],
      [ms(percentile(times, .5)), 'p50 ms'], [ms(percentile(times, .95)), 'p95 ms'], [ms(percentile(times, .99)), 'p99 ms']]
      .forEach(function (t) { tiles.appendChild(add(el('div', { class: 'itile' }), el('div', { class: 'v' }, t[0]), el('div', { class: 'l' }, t[1]))) })
    box.appendChild(tiles)
    box.appendChild(add(el('div', { class: 'isec' }), el('h4', {}, 'Times'), histogram(times)))
    var out = add(el('div', { class: 'isec' }), el('h4', {}, 'How its calls were sorted'))
    KINDS.forEach(function (k) {
      var r = add(el('div', { class: 'orow' }), el('span', { style: 'color:' + COLORS[k] }, k))
      r.appendChild(add(el('div', { class: 'bar' }), el('i', { style: 'width:' + (total ? (counts[k] || 0) / total * 100 : 0) + '%;background:' + COLORS[k] })))
      r.appendChild(el('span', { style: 'text-align:right' }, num(counts[k] || 0)))
      out.appendChild(r)
    })
    box.appendChild(out)
    var recent = add(el('div', { class: 'isec' }), el('h4', {}, 'Latest calls'))
    var calls = check.log.filter(function (e) { return e.step === step.step }).slice(-6).reverse()
    if (!calls.length) recent.appendChild(el('div', { class: 'muted', style: 'font-size:12px' }, 'None yet'))
    calls.forEach(function (e) {
      var c = add(el('div', { class: 'call' }), el('div', { style: 'color:' + COLORS[e.kind] }, SHORT[e.kind] + (typeof e.ms === 'number' ? ' · ' + ms(e.ms) + ' ms' : '') + ' · run ' + e.run + (e.bad ? ' · bad input ' + e.bad : '')))
      if (e.sent) c.appendChild(el('div', { title: e.sent }, '→ ' + e.sent))
      if (e.got) c.appendChild(el('div', { title: e.got }, '← ' + e.got))
      if (e.reason) c.appendChild(el('div', { title: e.reason }, e.reason))
      recent.appendChild(c)
    })
    box.appendChild(recent)
    return box
  }
  function histogram(values) {
    var svg = el('svg', { viewBox: '0 0 316 86', width: '100%' })
    if (!values || !values.length) { svg.appendChild(el('text', { x: 0, y: 44, fill: '#7d8898', 'font-size': 11 }, 'No calls yet')); return svg }
    var max = Math.max.apply(null, values), bins = 28, counts = new Array(bins).fill(0)
    values.forEach(function (v) { counts[Math.min(bins - 1, Math.floor(v / (max || 1) * bins))]++ })
    var top = Math.max.apply(null, counts)
    counts.forEach(function (c, i) { var h = c / top * 62; svg.appendChild(el('rect', { x: i * 11.3, y: 66 - h, width: 9, height: h, fill: '#2d72d2' })) })
    svg.appendChild(el('line', { x1: 0, x2: 316, y1: 66.5, y2: 66.5, stroke: '#313d4b' }))
    svg.appendChild(el('text', { x: 0, y: 82, fill: '#7d8898', 'font-size': 10, 'font-family': 'monospace' }, '0 ms'))
    svg.appendChild(el('text', { x: 316, y: 82, fill: '#7d8898', 'font-size': 10, 'font-family': 'monospace', 'text-anchor': 'end' }, ms(max) + ' ms'))
    return svg
  }

  // Wiring
  document.getElementById('q').addEventListener('input', function (e) { query = e.target.value.trim().toLowerCase(); sideDirty = true; schedule() })
  Array.prototype.forEach.call(document.querySelectorAll('.seg button'), function (b) { b.addEventListener('click', function () { mode = b.getAttribute('data-mode'); renderControls() }) })
  var numRuns = document.getElementById('numruns')
  function stepRuns(by) { numRuns.value = String(Math.max(1, Math.min(100000, (Number(numRuns.value) || 50) + by))) }
  document.getElementById('less').onclick = function () { stepRuns(Number(numRuns.value) > 100 ? -50 : -10) }
  document.getElementById('more').onclick = function () { stepRuns(Number(numRuns.value) >= 100 ? 50 : 10) }
  document.getElementById('run').addEventListener('click', function () {
    var flows = catalog.flows.filter(function (f) { return selected[f.name] }).map(function (f) { return f.name })
    var endpoints = catalog.endpoints.filter(function (e) { return selected[e.name] }).map(function (e) { return e.name })
    queued = {}
    flows.concat(mode === 'chains' ? [] : endpoints).forEach(function (n) { queued[n] = true })
    post('/run', { flows: flows, endpoints: endpoints, mode: mode, numRuns: Number(numRuns.value) || undefined })
      .then(function () { openName = null; sideDirty = true; toast('Started') }, function (error) { toast(error.message) })
  })
  document.getElementById('stop').addEventListener('click', function () { post('/stop').then(function () { toast('Stopping after the check that’s running') }, function (error) { toast(error.message) }) })
  document.getElementById('finish').addEventListener('click', function () {
    if (!confirm('Finish the session? This closes the view, and the checks you started stop.')) return
    post('/finish').then(function () { toast('Finished: you can close this tab') }, function (error) { toast(error.message) })
  })
  document.getElementById('copyjson').addEventListener('click', function () { exported().then(function (data) { copy(JSON.stringify(data, null, 2), 'Results as JSON') }) })
  document.getElementById('exportjson').addEventListener('click', function () { exported().then(function (data) { download(data, fileName('results')) }) })
  document.addEventListener('keydown', function (e) {
    var typing = /INPUT|TEXTAREA/.test(document.activeElement.tagName)
    if (e.key === '/' && !typing) { e.preventDefault(); document.getElementById('q').focus() }
    else if (e.key === 'Escape') { if (typing) document.activeElement.blur(); else if (openName) { openName = null; sideDirty = true; schedule() } }
  })

  fetch('/catalog').then(function (r) { return r.json() }).then(function (c) {
    catalog = c
    order.forEach(function (n) { checks[n].kind = kindOf(n) })
    document.getElementById('q').placeholder = 'Search ' + (c.flows.length + c.endpoints.length) + ' checks'
    sideDirty = true
    schedule()
  }).catch(function () { schedule() })
  var source = new EventSource('/events')
  source.onopen = function () { connected = true; schedule() }
  source.onerror = function () { connected = false; schedule() }
  source.onmessage = function (message) { handle(JSON.parse(message.data)) }
  // Keeps the graph's highlights fading after calls stop
  setInterval(schedule, 400)
})()
</script>
</body>
</html>
`
