---
name: zodzilla-flows
description: Set up zodzilla flows and chains for a TypeScript app whose endpoints take Zod-validated input. Finds the endpoints and who calls them, writes the journeys through the app as flows, runs them, and reads what they find. Use when asked to fuzz an app's API, test multi-step journeys, or check permissions and tenant isolation with zodzilla.
---

# Setting up zodzilla flows

zodzilla fuzzes code that takes Zod-validated input. Two of its tools check an app as a whole:

- **Chains** (`zz.checkChains`) make random runs of calls, working out from names which calls make ids and which take them. No setup beyond a list of endpoints.
- **Flows** (`zz.flow` and `zz.checkFlow`) spell out a journey: create a project, share it, then open it as the colleague it was shared with, and as someone from another tenant, who must be denied. Later steps use what earlier ones returned.

Both make up every input from the endpoints' schemas, check that no valid input crashes, and simplify any failure down to the calls it needs.

## Ground rules

- Run only against code in the test process, or a local test database. Never against production, a shared staging environment, or any service holding real data. zodzilla blocks outgoing requests by default. Don't turn that off, or add `allowHosts`, to make a check pass.
- Use the schemas the app already has. If an endpoint has no Zod schema for its input, say so, rather than writing one that guesses what it accepts.
- When a check fails, the app may have a bug, or the flow may be wrong. Never change what a step expects just to make it pass. Say which you think it is, and why.
- Don't fix the app unless asked. Report what was found.

## 1. Find the endpoints

An endpoint is `{ name, input, call }`: a name for reports, the Zod schema for its input, and `call(input, actor)`, which makes the call as an actor.

- **tRPC:** `fromTrpc(appRouter)`, from `zodzilla/trpc`, gives one for every procedure. Each actor's context goes to `router.createCaller`, or pass `context: (actor) => …` to build one.
- **OpenAPI:** `fromOpenApi(document, { fetch: app.fetch, headers: (actor) => … })`, from `zodzilla/openapi`, gives one for every operation.
- **Anything else:** write one with `zz.endpoint` for each handler or service function, calling it in the process, not over the network where you can avoid it:

```ts
const createProject = zz.endpoint('projects.create', CreateProject, (input, actor) =>
  projects.create(input, actor.context as User),
)
```

Name endpoints like `projects.create`, `projects.get` or `POST /projects`. Chains read the names: `projects.create` returning `{ id }` makes a project, and an input field `projectId` takes one. Where names don't say, give an endpoint `produces: { invoice: (out) => [out.reference] }` or `consumes: { invoiceRef: 'invoice' }`.

## 2. Find the actors

Read the auth or session code to see what the signed-in user looks like in a call, then make actors for the people whose access differs. At least:

- an **owner**, who makes things
- a **colleague** in the same tenant, who can see what's shared with them
- someone from **another tenant**, who must see none of it

Add roles that change what's allowed, like an admin and a viewer. Each actor's value goes to `call` as `actor.context`, untouched. If the code looks users up, seed them in the test database first.

```ts
const actors = {
  owner: { id: 'u_owner', tenant: 'acme', role: 'admin' },
  colleague: { id: 'u_colleague', tenant: 'acme', role: 'viewer' },
  otherTenant: { id: 'u_other', tenant: 'globex', role: 'admin' },
}
```

## 3. Run chains first

```ts
test('chains of calls', async () => {
  const report = await zz.checkChains(endpoints, { actors })
  console.log(report.pastNotFound)
}, 120_000)
```

It fails if a chain crashes the app, and otherwise resolves to how far calls got past "not found", from 0 to 1, as single calls and in chains, for each endpoint in `report.endpoints`. An endpoint that takes ids and stays low in chains, under about half, isn't getting ids it can use: check its name and its fields' names, or give it `produces` and `consumes`.

## 4. Write flows for the journeys that matter

Look for:

- **What happens to each kind of thing:** create it, read it, change it, delete it, then try to read or change it again.
- **Who may do what:** share something, then open it as the person it was shared with, and as someone it wasn't. Read another tenant's things by their ids.
- **Workflows:** draft, submit, approve, and the steps out of order.

```ts
const collaborate = zz.flow('collaborate on a project', ({ step }) => {
  const project = step(createProject, {})
  const doc = step(uploadDocument, { projectId: project.id })
  step(shareProject, { projectId: project.id, userId: 'u_colleague' })
  step(getDocument, { documentId: doc.id }, { as: 'colleague', expect: 'success' })
  step(getDocument, { documentId: doc.id }, { as: 'otherTenant', expect: 'denied' })
})

test('collaborating on a project', () => zz.checkFlow(collaborate, { actors, invalidAt: 'last' }), 60_000)
```

- `step` returns a reference to what the call returns. Pass `project.id` or `doc.items[0].id` to later steps.
- Fix only the fields the journey needs. The schema makes up the rest, which is how zodzilla finds the inputs nobody thought of. `zz.gen(arbitrary)` makes a field with a fast-check arbitrary.
- `expect` is `'success'`, `'denied'`, `'not-found'`, `'invalid'` or `'any'`, the default. Set it from what the app should do: its docs, its tests, how it treats similar cases. Whether another tenant should get `'denied'` or `'not-found'` is the app's choice. If you can't tell, ask.
- `invalidAt: 'last'` also sends the last step bad input once the steps before it have run, which must be turned away as invalid or denied.
- Ids the flow doesn't pass by reference still flow: an id-like field left to the schema takes an id an earlier step returned, most of the time.

## 5. Read what it finds

A failure starts with a headline naming the flow, the step and the actor, then a trace:

```
collaborate on a project step 5 (documents.get as otherTenant) succeeded, but was expected to be denied

  1. projects.create   as owner        {"name":" "}   made up: name
                                       success  {"id":"…","name":" "}
  2. documents.upload  as owner        {"projectId":"…","title":""}   made up: title
                                       success  {"id":"…"}
✗ 5. documents.get     as otherTenant  {"documentId":"…"}
                                       success  {"id":"…","title":""}, expected denied
```

- It's already simplified: steps the failure doesn't need are gone, and made-up values are as simple as they get.
- `made up` lists fields the schema made, and `documentId from step 2` an id taken from an earlier step.
- A skipped step says why: an earlier step didn't produce what it refers to. Skipping isn't a failure, but zodzilla warns about a step with an `expect` that never ran.
- A thrown error is shown with its causes, and the stack points at the line that threw, or at the `step(…)` that expected something else.

Then decide. If the app is wrong, report the headline, the trace and the error to the user. If the flow is wrong, like a step missing before another can work, or an expectation the app never promised, fix the flow and say so.

Once a bug is fixed, keep its plan as a regression test: copy the report's `always test it` line into the check's options, as `examples: [ … ]`.

## 6. Keep it running

- Flows and chains make many calls. Give tests a timeout, and cap a check with `budgetMs` or `numRuns`.
- `ZODZILLA_REPLAY='<flow name>=<token>'`, from a report's `rerun just this` line, reruns one failure. `ZODZILLA_SEED` fixes the seed.
- `idPool: false` turns off passing ids between calls, to see how far calls get without it.
