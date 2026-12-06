# Suite design

`zz.suite` makes zodzilla worth running on every endpoint of an app. That takes three things:

1. Adding an endpoint costs nothing.
2. It finds the bugs that matter, like one tenant reading or changing another's data, or a permission gap, as well as crashes.
3. It gets past "not found".

This document covers the suite runner, actors, the isolation check, the offline guard and the report, then the discovery adapters (`zodzilla/trpc`, `zodzilla/openapi`) and call sequences. It says where the design moves away from the brief, and why.

zodzilla stays framework-agnostic. The suite knows nothing about any framework. It recognises errors and responses by their shape, and adapters can supply their own rules.

## What's already there

The suite builds on what earlier releases added:

| Needed                                         | Where it comes from                                        |
| ---------------------------------------------- | ---------------------------------------------------------- |
| Reports with the cause chain                   | `runner.ts`: `describeThrown`, `whereThrown`               |
| Outcome counts, and a warning on no success    | `CheckStats`, `requireSuccesses`                           |
| Keep going after a failure, and group failures | `maxFailures`, `Failures` and `signatureOf` in `runner.ts` |
| Header functions get `{ method, path, body }`  | `HeaderSource` in `route.ts`                               |
| Auth compared against good credentials         | the auth pass in `checkRoute`                              |
| GET, query strings and path parameters         | `requests.ts`                                              |
| `zz.serve` for Node servers                    | `serve.ts`                                                 |
| Mixing values into generation, where they fit  | `zz.mixIn`, and `withShare` in `internal.ts`               |
| Finding text that mustn't come back            | `leaks.ts`, which also ignores text that was in the input  |

## Endpoints

```ts
interface Endpoint {
  name: string
  input: Schema
  call: (input: unknown, actor: ActorRef) => unknown
  classify?: (outcome: Outcome) => Classification
  kind?: 'read' | 'write'
  options?: EndpointOptions
}

interface ActorRef {
  name: string
  context: unknown
}
```

- **`ActorRef`** is `{ name, context }`. `context` is whatever the suite's `actors` map gives for that name, untouched: a tRPC context, a token, a user row. zodzilla never looks inside it.
- **`kind` defaults to `'write'`.** Only a read is safe to skip when looking for changes to the victim's data, so the default errs that way. Marking reads as `'read'` makes the suite faster, and that's all it changes.
- **`options`** takes the options of `zz.check` that make sense per endpoint: `numRuns`, `seed`, `overrides`, `extraKeys`, `maxRejections`, `maxDepth`, `maxShrinks`, `maxFailures` and `examples`. `allowErrors` and `rejects` don't apply, since classification replaces them.

### Classification

```ts
type Classification =
  | { kind: 'success' }
  | { kind: 'denied' }
  | { kind: 'not-found' }
  | { kind: 'invalid' }
  | { kind: 'refused'; code: string }
  | { kind: 'crash' }
```

The default classifier takes an `Outcome` (`{ threw, error }` or `{ threw: false, value }`):

| What happened                                                         | Classification                    |
| --------------------------------------------------------------------- | --------------------------------- |
| Threw a ZodError, or an error with one in its cause chain             | `invalid`                         |
| Threw a TypeError, RangeError, ReferenceError or SyntaxError          | `crash`                           |
| Threw an error with a `status` or `statusCode`                        | by status, as for a response      |
| Threw an error named `TRPCError`, with a string `code`                | by code, as for tRPC              |
| Threw anything else                                                   | `refused`, with the error's class |
| Returned a response (anything with a numeric `status` and a `text()`) | by status                         |
| Returned anything else                                                | `success`                         |

By status: 2xx and 3xx `success`, 401 and 403 `denied`, 404 `not-found`, 400 and 422 `invalid`, 5xx `crash`, any other 4xx `refused`. By tRPC code: `UNAUTHORIZED` and `FORBIDDEN` `denied`, `NOT_FOUND` `not-found`, `BAD_REQUEST` caused by a ZodError `invalid`, `INTERNAL_SERVER_ERROR` `crash`, anything else `refused`.

**Change from the brief:** the brief's default classifier only knows ZodErrors and crashes. Then a plain function has no way to say "denied" or "not found", and the access and isolation checks don't work without an adapter. Errors with an HTTP status are how most Node code says those things (`http-errors`, Fastify, NestJS, Express middleware), and tRPC's errors are easy to tell by shape. Recognising both costs a few lines and no dependencies. Adapters can still pass their own `classify`.

## Running a suite

```ts
await zz.suite(endpoints, { actors, access, isolation, budgetMs, collect, offline, allowHosts, report, numRuns, seed })
```

Endpoints run one after another, each in up to three passes:

1. **Good input.** Each generated input runs as every actor, in order. Sharing inputs keeps the number of runs the same as `zz.check`'s. An input fails if any actor's call crashes, or breaks what `access` expects.
2. **Bad input.** Each bad input runs as one actor: the first that `access` allows, or else the first that isn't denied. It must classify as `invalid`, or `denied`, since an endpoint may check permissions before it validates input. Anything else, `success` included, fails.
3. **The attacker,** with `isolation`. See below. The good-input pass leaves the attacker out.

Bad input runs as one actor, not each, because running it as every actor would multiply the runs for little gain: rejecting bad input rarely depends on who's asking.

**Collecting is the default.** Each endpoint keeps going after a failure, up to 10 different failures (`collect: false` stops each endpoint at its first). A failing endpoint never stops the others.

**`budgetMs`** caps the whole suite. Each endpoint gets an even share of what's left: the remaining time divided by the remaining endpoints. So an endpoint that finishes early leaves its time to the rest, and the split is still even when every endpoint uses its share. Within an endpoint, the passes share its time, and fast-check's `interruptAfterTimeLimit` stops a pass when it runs out. The report lists every endpoint that ran fewer runs than planned, and why.

## Actors and access

```ts
actors?: Record<string, unknown>
access?: (endpoint: Endpoint, actor: string) => 'allowed' | 'denied' | 'any'
```

Without `actors`, there's one actor, called `anyone`, whose context is `undefined`.

- **`'denied'`:** the actor must never get `success`. If it does: "acme-viewer was let in to orders.delete", with the simplest input that got in.
- **`'allowed'`:** the actor must never get `denied`. If it does: "acme-admin was turned away from orders.delete".
- **`'any'`**, the default: no expectation.

**Change from the brief:** the brief only gives `'denied'` a rule, which leaves `'allowed'` meaning the same as `'any'`. Turning away an actor who should be allowed is the other half of a permission gap, and checking it costs nothing. If permission depends on the input, say the record's owner, use `'any'`.

## Isolation

```ts
isolation?: {
  attacker: string
  victim: string
  snapshot: () => unknown
  seed?: () => unknown
  secrets?: () => string[] | Promise<string[]>
  foreignIds?: () => string[] | Promise<string[]>
  idLike?: Matcher
}
```

### Foreign ids

`foreignIds` are mixed into the attacker's good inputs, at id-like fields, a quarter of the time each, and only where the schema accepts them. Only the attacker gets them: given to the victim, they'd let its own calls reach its own records, which proves nothing, and would let single calls reach code that only sequences should. A field is id-like if its name is `id`, or ends in `Id` or `_id`, or it's a string in an id format: UUID, GUID, CUID, CUID2, ULID, nanoid, XID or KSUID. `idLike` replaces that rule.

A quarter is the share that finds a cross-tenant bug within about 20 runs when the victim has a handful of ids of different kinds. A bug usually needs the right kind of id in one field, so with five foreign ids, each run has about a one in 20 chance of the one that matters. More than a quarter would crowd out the made-up ids that the rest of the checks need.

### Secrets

Every output the attacker gets is scanned for `secrets`: a returned value, the message of an error it threw, or a response's body. A hit is "notes.add returned the victim's secret "Gl••••••••" to acme". Text that was in the attacker's own input doesn't count, since echoing what you were sent leaks nothing.

Reports never print a secret. Every secret is masked everywhere in a suite's report, in the text and in the JSON: inputs, outputs, error messages and diffs.

### Snapshots

`snapshot` returns the victim's observable state, compared deep-equal.

**Change from the brief:** the brief takes the victim's snapshot once before the suite, and compares after each write. But actors other than the attacker change things too: the victim's own calls change the victim's data, and are meant to. So:

- **The attacker gets its own pass** on every endpoint, with the same inputs as the good-input pass (the same seed) but for the victim's ids, and the other actors' pass leaves it out. The attacker's crash, access and secret checks happen there too, so its calls aren't made twice. On reads, there's no snapshot to compare.
- **`seed`**, which the brief doesn't have, puts both tenants' data back as it was. zodzilla runs it before the suite, and before each attacker pass, so the victim's data is there to attack even after the victim's own calls have deleted some of it. The "Done when" setup already lists a seed as one of the three things a user writes.
- **The snapshot is taken right before the attacker's pass,** and again after it. If they differ, zodzilla replays the pass with the same seed, call by call. Before each call it runs `seed` and takes a snapshot, and after it, takes another. The first call that changes the snapshot is the culprit. That replay is an ordinary property for fast-check, so it gets simplified like any failure, with `seed` run before each try, and gets its own replay token. The report shows the paths that changed:

```
acme's call to notes.add changed globex's data

  input            {"orderId":"3f9d…","text":""}
  changed          [1].notes: added {"text":"","by":"acme"}
```

Without `seed`, the replay can't put things back, so it compares each call's snapshot with the one before it. A call that makes the same change again goes unnoticed, so the batch is still reported, without a simplified input.

`foreignIds` and `secrets` are read again after every `seed`, since seeding may make new ids.

## The offline guard

While a suite runs, `fetch`, `http.request`, `http.get`, `https.request` and `https.get` throw for any host that isn't loopback (`localhost`, `127.0.0.0/8`, `::1`), unless `allowHosts` lists it. Each attempt is a finding, "notes.add tried to reach api.vendor.com", and the request never goes out. It's on by default for `zz.suite`, and `offline: true` turns it on for `zz.check` and `zz.checkRoute`.

It works by replacing those functions on `globalThis` and on the `node:http` and `node:https` modules, then syncing ES module imports of them with `syncBuiltinESMExports`, for the length of the check. A blocked request gets an `OfflineError`, and the hosts tried during a call fail that call, simplified like any failure. The suite's own `seed`, `snapshot`, `secrets` and `foreignIds` run outside it, since they're setup, not the code under test. It can't see:

- raw sockets (`net`, `tls`, `dgram`), which is how database drivers connect
- child processes and worker threads
- clients that kept their own reference to `fetch` or `http.request` from before the check started
- other code running at the same time in the same process, like a concurrent test, which it blocks too

## The report

### Grouping

Failures across all endpoints are grouped by:

- the class: `crash`, `let-in`, `turned-away`, `leak`, `changed-victim`, `invalid-accepted` or `offline`
- for an error, its classes and codes, its message with numbers, ids and quoted text replaced, and the first stack frame outside `node_modules`
- for `let-in` and `turned-away`, the actor, and for `offline`, the host

Endpoints aren't part of a group, so one bug behind ten endpoints is one group that lists all ten. Each group is printed once, with one simplest input and its replay line, `ZODZILLA_REPLAY='orders.update=valid:…'`. Naming an endpoint in `ZODZILLA_REPLAY` runs only the endpoints it names.

### JSON

`report: { json: 'zodzilla-report.json' }` writes the report to a file, and `report: { json: (report) => … }` hands it to a function. It's written whether the suite passes or fails, and `zz.suite` also resolves to it when it passes.

```ts
interface SuiteReport {
  format: 'zodzilla-suite-report'
  version: 1
  passed: boolean
  durationMs: number
  groups: {
    class: string
    title: string
    endpoints: string[]
    runs: number
    error?: { name: string; message: string; frame?: string }
    repro: { endpoint: string; actor?: string; input: unknown; replay: string }
  }[]
  endpoints: {
    name: string
    kind: 'read' | 'write'
    runs: { valid: Count; invalid: Count; attacker?: Count } // attacker only with isolation, on writes
    outcomes: Record<
      string,
      {
        success: number
        denied: number
        notFound: number
        invalid: number
        refused: Record<string, number>
        crash: number
      }
    >
    partial?: string
    skipped?: string
    neverSucceeded: boolean
  }[]
}
```

`outcomes` is by actor. `neverSucceeded` flags an endpoint where no actor ever got `success`, which usually means every call stopped at "not found". `version` changes only when a field's meaning changes or one is removed.

## Discovery adapters

Both live under their own subpath exports, so the core never loads them, and neither imports its framework at runtime.

### `zodzilla/trpc`

`fromTrpc(router, { context?, call?, include? })` reads `router._def.procedures`, a flat record of procedures by path in tRPC v11. Queries are reads and mutations writes. Chained `.input()` objects merge with `.extend`, and anything else with `z.intersection`, which is how tRPC combines what they parse. A procedure without an input gets `z.unknown()`, so it gets no bad input. Subscriptions and non-Zod parsers are left out with one warning that names them.

**Change from the brief:** `call` is optional. By default, an actor's context is its tRPC context, and procedures are called through `router.createCaller`, so the setup is `zz.suite(fromTrpc(router), { actors })`. The tRPC classifier the brief describes is the core's default, which already knows tRPC errors by shape, so the adapter adds none of its own.

### `zodzilla/openapi`

`fromOpenApi(document, { fetch, baseUrl?, headers?, include? })` makes one endpoint per operation, with input `{ params, query, body }`. JSON Schemas go through `z.fromJSONSchema` where Zod has it, after OpenAPI's `nullable` and `#/components/schemas` refs are rewritten as plain JSON Schema. Where it doesn't, zodzilla's own converter handles the common subset, and the README lists its gaps.

**Addition:** endpoints gain `received`, the input as it arrives. Without it, a `Date` in a body, which JSON turns into a valid string, or an empty list in a query, which disappears, counts as bad input the server let through. The suite keeps good inputs only if they're still good on arrival, and bad ones only if they're still bad. The OpenAPI adapter reads query and path text back by the types the document gives them, as a server following the document would. A request whose path parameter breaks its schema may get a 404, since it may not match a route.

## Call sequences

```ts
interface Endpoint {
  produces?: Record<string, (output: unknown) => readonly unknown[]> // kind → ids from a successful result
  consumes?: Record<string, string> // input path → kind
}
```

**Inference.** Without them, a call gives the `id` in what it returns, or in a list's items, as the kind its name is about (`orders.create`, `POST /orders` → `order`), and fields called `id`, `orderId`, `order_id` or `orderIds` take ids. That makes sequences work with no setup for conventional tRPC routers and REST paths.

**Runs.** Each endpoint that takes ids gets runs of its own, as each endpoint gets single calls of its own: random runs over every endpoint at once gave an update about 33 tries on orders that existed per suite, and per-endpoint runs give it about 80. Each run is made as one actor, and is a few groups (a single step, or a chain that makes the ids its last step takes, recursively), then a chain ending in that endpoint. Random steps alone rarely put a create before a get: on the tenants example they lifted calls past "not found" from 33% to 38%, and chains to about 80%. A field that takes an id gets one from earlier in the run four times in five, and a failure already reported doesn't end a run. Runs go three times in four to actors allowed to make things, and the attacker's own ids alternate with the victim's.

**Change from the brief:** runs are zodzilla's own arrays rather than `fc.commands`. There's no model of the app's state to check against, which is what `fc.commands` is for, and zodzilla's arrays already shrink by taking out halves, so a failing run simplifies to the calls it needs.

**On by default** when some endpoint makes a kind of id without taking one, a creator or a list, and another endpoint takes that kind. Otherwise the runs would only repeat the single calls.

**Isolation.** Before the attacker's runs, the victim runs a seeding sequence: each endpoint that can write, twice, feeding each its own ids. The ids it makes become the attacker's, by kind, along with `foreignIds`. The attacker's runs get their own pass between snapshots of the victim's data, and a change is found and simplified run by run, as for single calls.

**Reach.** `pastNotFound` is the share of good calls that didn't stop at "not found", per endpoint and for the suite, as single calls and in runs. The attacker's calls are left out, since it means to miss with the victim's ids.
