# Flows design

A flow is a journey through an app: create a project, upload a document to it, share it, then read the document as someone it was shared with, and as someone it wasn't. Later calls use what earlier calls returned, so they get past "not found" and reach the code behind it. Flows are also the base for a planned tool that runs the same flow against two builds and compares them, so planning a flow is kept apart from running it.

This covers the first four items: explicit flows, plans, shrinking and replay, and reports. The id pool, chains from conventions, and bad input mid-flow come after review, and the last section says how they'd build on what zodzilla already does.

zodzilla stays general-purpose: flows know nothing about frameworks or databases. They call endpoints, the same `{ name, input, call, classify? }` descriptors `zz.suite` takes.

## Endpoints

The endpoint descriptor from suites is used as it is. `zz.endpoint(name, input, call, more?)` makes one, for flows written next to the code they call:

```ts
const createProject = zz.endpoint('projects.create', CreateProject, (input, actor) =>
  api.createProject(input, actor.context),
)
```

## Defining a flow

```ts
const shareDocument = zz.flow('share a document', ({ step }) => {
  const project = step(createProject, { name: 'Deal room' })
  const doc = step(uploadDocument, { projectId: project.id })
  step(shareProject, { projectId: project.id, userId: 'colleague-1' })
  step(getDocument, { documentId: doc.id }, { as: 'colleague', expect: 'success' })
  step(getDocument, { documentId: doc.id }, { as: 'otherTenant', expect: 'denied' })
})
```

`zz.flow` runs the function once, when the flow is defined, and records the steps. It's not run again for each run: what changes from run to run is the generated input, not the shape of the flow.

### References

`step()` returns a reference to its output. Reading a property of one, `project.id` or `doc.items[0].id`, gives a reference to that path in the output. References are resolved when the flow runs, from what the step actually returned, and they're the only thing that makes one step depend on another.

A step that refers to a step that didn't succeed, or to a path that isn't in its output, is skipped with the reason, "step 1 (projects.create) didn't produce id". Skipping isn't a failure. But a step with an `expect` that's skipped in every run gets a warning, since then the flow checked nothing there.

### Order

A reference can only point back, to a step defined before it, since that's the only way to get one. So the order steps are defined in is already one the references allow, and steps run in it, one at a time. Running steps in other orders isn't in scope.

### Partial inputs

The second argument fixes some of a step's input, and the schema makes up the rest:

- A literal, like `'Deal room'`, is sent as it is.
- A reference is filled in from an earlier step's output.
- `zz.gen(arbitrary)`, like `zz.gen(fc.constantFrom('a4', 'letter'))`, is generated from the arbitrary.
- Anything not given is generated from the endpoint's schema, as `zz.valid` makes it.

A plain object merges into what's generated, field by field, so `{ address: { city: 'Leeds' } }` fixes the city and makes up the rest of the address. Anything else, arrays included, replaces what's generated.

Fixed fields can break a rule across fields, like a `.refine()` that compares two. So zodzilla checks each merged input against the schema, with each reference standing in as a value the schema would make there, and makes another until one fits, giving up after `maxRejections` with an error that names the step. Once the references are filled in, if the input no longer fits its schema, because a step returned an id of a type the next step's schema doesn't take, say, the step is skipped and says so.

### Expectations

`expect` is `'success'`, `'denied'`, `'not-found'`, `'invalid'` or `'any'`, the default, judged by the endpoint's `classify`, or `zz.classify`. Whatever a step expects, a valid input must never crash it.

### Actors

`as` names one of `options.actors`, whose value goes to `call(input, actor)` untouched. Without `as`, a step runs as the first actor. Without `actors`, there's one, `anyone`, as in suites.

## Plans and running them

```ts
const plans: fc.Arbitrary<FlowPlan> = zz.planFlow(flow, options)
const records: StepRecord[] = await zz.runPlan(plan, (step, input) => execute(step, input))
```

A plan is everything about one run that can be decided before it starts: the steps, their order, each step's input with the generated values in it, and references as paths. It's plain data, with references written as `{ "$ref": { "step": 1, "path": ["id"] } }`, and nothing in it depends on a particular run, so the same plan can run against two builds and give comparable records. `zz.planToJson` and `zz.planFromJson` write and read it as JSON, keeping dates, BigInts and `undefined` that JSON can't carry on its own.

`runPlan` runs the steps in order with `execute(step, input)`, which returns an `Outcome`, after filling in references from earlier records. It reads a returned `Response`'s body as JSON for references to use. Each record has the step, the input it was sent, its classification and output, and how long the call took in `ms`, or that it was skipped and why. `runPlan` takes `classify`, to classify a step's outcome, by default with `zz.classify`.

`zz.checkFlow(flow, options)` is `planFlow`, an executor that calls each step's endpoint as its actor, and the checks: no crash on a valid input, and every `expect` met. It takes `actors`, `seed`, `numRuns`, `budgetMs`, `examples`, `replay`, `maxShrinks`, `maxFailures`, `offline` and `allowHosts`, and the generation options, as `zz.check` does, and resolves to counts for each step.

## Shrinking and replay

When a run fails at step k, the plan simplifies in two stages:

1. **Steps come out.** zodzilla tries the plan without each step, along with any steps that refer to it, latest first. A step after step k, or one step k doesn't depend on, comes out and the run still fails. Step k's ancestors don't, since without them it would be skipped. So the plan comes down to step k and the steps it depends on.
2. **Generated fields simplify,** a step at a time, as zodzilla simplifies any value.

Both stages only keep a simpler plan if it fails the same way, at the same step: taking a step out can make a later one fail some other way, like coming back "not found" without the step that made the thing, and that's not the failure that was found. zz.check only holds to this when collecting failures, but for flows it's always on.

**Change from the brief:** the brief cuts to step k and its ancestors directly. fast-check's shrinker only sees whether a smaller plan still fails, not which step failed, so zodzilla gets there by taking steps out instead. It reaches the same plan, takes a few more tries, and also handles a failure that needs two branches of the flow.

Replay tokens cover the whole plan, in the usual compact form. `examples` takes pinned plans, as the report's `always test it` line gives them, and runs them first on every run. A pinned plan can still lose steps, though its fields can't simplify.

## Reports

```
CheckFailure: share a document step 5 (documents.get as otherTenant) succeeded, but was expected to be denied

  1. projects.create      as owner        {"name":"Deal room","plan":"free"}   made up: plan
                                          success  {"id":"p_1","name":"Deal room"}
  2. documents.upload     as owner        {"projectId":"p_1","title":""}       made up: title
                                          success  {"id":"d_1"}
✗ 3. documents.get        as otherTenant  {"documentId":"d_1"}
                                          success  {"id":"d_1","title":""}, expected denied
  found            on run 1, then simplified 4 times
  rerun just this  replay: 'flow:…'
  always test it   examples: [{ "format": "zodzilla-flow-plan", … }]
```

- Each step shows its endpoint, actor and input, which fields were made up, its classification, and the start of its output.
- The failing step is marked with ✗, and skipped steps are listed with their reasons.
- The headline names the flow, the step number, the endpoint and the actor.
- A thrown error shows its cause chain, and the code frame is from the failing step's error.

## After review

These come after review, building on what suites already do:

- **Id pool (item 5).** Suites already pass ids along by kind, from what endpoints produce to what they consume. An untyped pool would join it: every id-like value in an output, a UUID-shaped string or the value at a key like `id` or `projectId`, tagged with the endpoint that made it, and drawn on by id-like input fields half the time. It'd use zz.idLike's rule, which a user can replace, and reset every run.
- **Chains (item 6).** `zz.checkChains(endpoints)` is the suite's runs of calls on their own: each endpoint that takes ids gets runs ending in chains that make what it takes, with `produces` and `consumes` inferred from names as they are now, and reach reported with and without chains. The brief asks for `fc.commands`. The suite's runs use zodzilla's own arrays, which shrink by taking steps out by halves, and only offer a step once what it takes has been made, which is what `fc.commands`' model would be for. I'd keep them, unless the diff tool needs fast-check's command format.
- **Bad input mid-flow (item 7).** `invalidAt: 'last' | 'each'`: once a step's ancestors have run, send it bad input too, which must come back `invalid` or `denied`.

## Ideas from review

Three ideas came up while this was being built. They're not in the brief, so they're here for review rather than built. Each builds on plans and records being plain data.

- **A skill for setting flows up.** A `SKILL.md`, in the repo and the package, that tells a coding agent how to write flows for an app: list its endpoints (with `fromTrpc`, `fromOpenApi` or `zz.endpoint`), propose journeys from their names (make a thing, then read, change and delete it; share it, then open it as the person it was shared with; read it as another tenant, expecting `denied`), write them as a test, run it, and read the trace to fix the flow or report the bug. It's documentation, with no code behind it. Open question: whether it ships as a Claude Code skill, an `AGENTS.md` section, or both.
- **A live view.** `checkFlow` and `zz.suite` would take `onEvent`, called as each run starts, each step's record comes in, and each failure is found and simplified. On that, a `zodzilla/view` subpath export: a local server, on loopback only, serving one page that draws the flow as a graph, with steps as nodes and references as edges, coloured as calls come in by how they were sorted, with the current run's trace beside it. It would use `node:http` and server-sent events, and draw its own SVG, so it adds no dependencies. Steps are already in an order the edges allow, so laying out the graph is one row per step.
- **Load testing.** Fuzzing wants inputs that break code, and load testing wants timings under load, so it would be its own call: `zz.loadFlow(flow, { actors, concurrency, durationMs })` running many plans at once, each plan's steps in order, and reporting each step's p50, p95 and p99 times, throughput, and calls by how they were sorted. Records already have `ms`. In-process calls time the handler, not the network, so this is for finding slow steps and how they scale, not a replacement for a load test against a deployed environment, and it stays offline like the rest. A smaller first step: `checkFlow`'s counts could give each step's slowest times from the runs it already makes.

## Limits

Steps run one at a time, in the order they're defined. Flows don't try other orders, or calls at the same time, so they won't find a race.
