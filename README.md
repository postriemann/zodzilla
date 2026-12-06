![zodzilla: API fuzz testing with Zod](.github/banner.jpg)

Finds the requests that break your API. Give it an endpoint and the Zod schemas for its body, query or path, and it sends a few hundred made-up requests: good ones your endpoint should handle, and bad ones it should turn away. When one breaks it, you get the simplest request that does, and the line of your code that crashed.

This is called fuzzing. You don't need to know anything about it to use zodzilla.

```ts
test('POST /orders', () => zz.checkRoute(app.fetch, { method: 'POST', path: '/orders', body: CreateOrder }))
```

It works with Zod 4, any test runner, tRPC, any framework whose handlers take a `Request` and return a `Response`, like Hono, Elysia and Next.js route handlers, and Node servers like Express and Fastify. There's also `zz.check` for plain functions, `zz.suite` to check every endpoint of an app at once, as different users and tenants, and `zz.flow` to check a journey through it, like creating a project, sharing it, and opening it as the colleague it was shared with.

## What it finds

- Good requests that crash your endpoint, or get a 4xx you didn't mean
- Bad requests your endpoint lets through when it should send back a 400
- Broken JSON that crashes your endpoint instead of getting a 400
- Responses that don't match the shape you said they'd have

The good requests aren't polite. They use empty strings, missing optional fields, accented, non-Latin and control characters, numbers right on their limits, strings and lists at their maximum length, and the odd field you didn't ask for. Each bad request breaks one rule: a number one past its limit, a missing field, a field of the wrong type, text that isn't an email, JSON cut off half way.

Good requests also carry values that pass a schema but trip up what's behind it, a database most often:

- NUL bytes, which Postgres won't store in text, and lone surrogates, which `encodeURIComponent` throws on
- A single space, where an id should be
- `0`, `0000-00-00` and `+275760-09-13T00:00:00Z`, which `Date.parse` or a loose date regex lets through and a date column doesn't
- `2147483648`, one past the largest Postgres `integer`, `2**53`, past what a JavaScript number counts exactly, and `5e-324` and `1.0000000000000002`, which aren't whole numbers, for a `LIMIT` or `OFFSET` say

Each one goes only where the schema accepts it, and turns up about once in 20 values, so a check of 100 requests is likely to try them all.

## Quick start

```sh
pnpm add -D zodzilla zod fast-check vitest
```

zodzilla is built on [fast-check](https://fast-check.dev), so that goes in too. You won't need to use it directly.

Say you have this Hono app. It has a bug: a coupon code nobody's set up crashes it.

```ts
// app.ts
import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import * as z from 'zod'

const COUPONS: Record<string, { percent: number }> = { VIP10: { percent: 10 } }

export const CreateOrder = z.object({
  items: z.array(z.object({ sku: z.string(), qty: z.int().min(1) })).min(1),
  coupon: z.string().optional(),
})

export const app = new Hono()

app.post('/orders', zValidator('json', CreateOrder), (c) => {
  const order = c.req.valid('json')
  const discount = order.coupon ? COUPONS[order.coupon].percent : 0
  return c.json({ id: crypto.randomUUID(), discount }, 201)
})
```

Add a test next to it:

```ts
// app.test.ts
import { test } from 'vitest'
import { zz } from 'zodzilla'
import { app, CreateOrder } from './app'

test('POST /orders', () => zz.checkRoute(app.fetch, { method: 'POST', path: '/orders', body: CreateOrder }))
```

and run it with `pnpm vitest`. Each check sends 200 requests, 100 good and 100 bad. Against an app like this one that takes a fraction of a second.

## Reading a report

```
CheckFailure: POST /orders returned 500 for a valid body

  body             {"items":[{"sku":"","qty":1}],"coupon":" "}
  status           500
  response         Internal Server Error
  found            on run 2, then simplified 6 times
  rerun just this  replay: 'valid:1:1:0*4:3:1'
  always test it   examples: [{"items":[{"sku":"","qty":1}],"coupon":" "}]

Logged while handling it: TypeError: Cannot read properties of undefined (reading 'percent')
 ❯ app.ts:16:57
     15|   const order = c.req.valid('json')
     16|   const discount = order.coupon ? COUPONS[order.coupon].percent : 0
       |                                                         ^
```

- **body** is the request that broke it. zodzilla found a failing request on its second try, then cut it down six times to the simplest one that still fails: one item, and a coupon code of a single space.
- **status** and **response** are what your endpoint sent back.
- **Logged while handling it** is the error your server logged, and the code below it is the line that crashed. Hono turned the crash into a plain 500, but zodzilla caught the log on the way.

Errors often wrap the one that matters, so when an error has a `cause`, the report follows it, up to six deep:

```
Thrown by orders.list: Error: Something went wrong <- Error: Query failed <- DatabaseError [22008]: date/time field value out of range: "0"
```

An error's `code`, like a Postgres error code, goes in square brackets. The code under the line comes from the deepest error thrown in your own code, not in `node_modules`.

## Fixing a bug

The last two lines of the report are there to copy.

While you fix it, add the `rerun just this` line to the options. The test then sends just that one request, so it's quick to rerun as you go, and it passes once the bug's gone:

```ts
zz.checkRoute(app.fetch, {
  method: 'POST',
  path: '/orders',
  body: CreateOrder,
  replay: 'valid:1:1:0*4:3:1',
})
```

Once it's fixed, swap `replay` for the `always test it` line. That request then gets sent first on every run, so the bug can't quietly come back:

```ts
  examples: [{"items":[{"sku":"","qty":1}],"coupon":" "}],
```

To rerun a failure without editing the test, say one from CI, put it in `ZODZILLA_REPLAY` instead, as the check's name from the report, `=`, and the token:

```sh
ZODZILLA_REPLAY='POST /orders=valid:1:1:0*4:3:1' pnpm vitest
```

Separate several with `;`. A check named there reruns just that request, whatever its own `replay` option says, and every other check runs as usual.

## GET requests, query strings and paths

Give `query` a schema for the query string, and `params` one for the parameters in the path:

```ts
const Org = z.object({ org: z.uuid() })
const ListOrders = z.object({
  cursor: z.iso.datetime().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  status: z.array(z.enum(['open', 'paid'])).optional(),
})

app.get('/orgs/:org/orders', zValidator('param', Org), zValidator('query', ListOrders), (c) => ...)

test('GET /orgs/:org/orders', () =>
  zz.checkRoute(app.fetch, { method: 'GET', path: '/orgs/:org/orders', params: Org, query: ListOrders }))
```

Each field of the query goes as `name=value`, a list as the name repeated (`status=open&status=paid`), and fields that are `undefined` are left out. That's how most frameworks read a query back: a name given once is a string, and one given more than once is a list. Each `:name` in the path is filled in from `params`.

A query string and a path carry only text, so a good value has to stay good once it's text. A `z.number()` never does, so zodzilla stops and says so: use `z.coerce.number()`, `z.stringbool()` and `z.coerce.date()` for numbers, true or false, and dates. A list of one is sent as a plain string, so a field that takes a list gets at least two, or none.

Bad requests break one rule in one place: the path, the query or the body. On top of values the schema turns down, a query gets a field given twice, which code expecting one value often crashes on, and both get broken percent-encoding, like a lone `%`. Broken encoding only has to be handled, since a lenient decoder may make sense of it, so any status below 500 will do. A bad path parameter may get a 404 as well as `rejectStatus`, since it may not match a route at all.

Reports show the whole request, and the `always test it` line has each part:

```
CheckFailure: GET /orgs/:org/orders returned 500 for a valid request

  request          GET /orgs/00000000-0000-1000-8000-000000000000/orders?status=open&status=open
  status           500
  response         Internal Server Error
  ...
  always test it   examples: [{ params: {"org":"00000000-0000-1000-8000-000000000000"}, query: {"status":["open","open"]} }]
```

For a query that isn't one field per name, pass `encodeQuery`, which writes the text after the `?` for a value, and `decodeQuery`, which reads it back as the endpoint does. `zz.jsonQuery(name)` gives both for a query that's JSON in one field, like tRPC's `?input=`. Header functions get the path with its query string, and a body of `''` for a request without one.

## Finding more than one bug

A check stops at its first failure, so a second bug stays hidden until the first is fixed. Set `maxFailures` to keep it going:

```ts
zz.check(listOrders, { input: ListOrders, maxFailures: 10 })
```

It then carries on after a failure, and sorts what fails by how: the pass (good input, bad input or auth), the status or what was wrong with the result, and for an error, its class and code, its message with numbers, quoted text and ids taken out, and the line that threw it. Each different failure gets simplified on its own, and keeps to its own kind of failure as it does, so it gets its own simplest input and replay:

```
CheckFailure: listOrders failed in 2 different ways

1 of 2, on 13 runs: listOrders threw on valid input

  input            {"cursor":"\u0000"}
  found            on run 7, then simplified 2 times
  rerun just this  replay: 'valid:1:6:1:1'
  always test it   examples: [{"cursor":"\u0000"}]

Thrown by listOrders: RangeError: bug 2 at 0

2 of 2, on 18 runs: listOrders threw on valid input

  input            {"cursor":""}
  found            on run 20
  rerun just this  replay: 'valid:1:19'
  always test it   examples: [{"cursor":""}]

Thrown by listOrders: TypeError: bug 1
```

The check stops once it has found `maxFailures` different failures, or used up its runs. `failures` on the `CheckFailure` lists one `CheckFailure` for each, and its other fields and code frame are the first one's.

## Bad requests

An endpoint should turn a bad request away with a 400 (or a 422). This one reads the body without checking it:

```ts
app.post('/signup', async (c) => {
  const { email } = await c.req.json()
  return c.json({ welcome: email.toLowerCase() }, 201)
})
```

```
CheckFailure: POST /signup returned 500 for an invalid body, instead of rejecting it with 400 or 422

  body             "1970-01-01T00:00:00.000Z"
  why bad          body: Invalid input: expected object, received string
  status           500
  response         Internal Server Error
```

**why bad** says which rule the request broke. Here the body is a string rather than an object, so there's no email to read. The fix is to check the body before using it: `zValidator('json', Signup)` in Hono, or `Signup.safeParse(body)` anywhere else.

## Your framework

`checkRoute` takes any function that gets a `Request` and returns a `Response`, or a promise of one.

| Framework             | Pass                                                                     |
| --------------------- | ------------------------------------------------------------------------ |
| Hono                  | `app.fetch`                                                              |
| Elysia                | `app.handle`                                                             |
| Next.js (app router)  | The `GET`, `POST`, `PUT`, `PATCH` or `DELETE` exported from a `route.ts` |
| tRPC                  | A caller, or the fetch adapter. See [tRPC](#trpc)                        |
| Express               | `(await zz.serve(app)).handler`. See below                               |
| Fastify               | `(await zz.serve(app.server)).handler`, after `app.ready()`              |
| Any other Node server | Its request listener or `http.Server`, through `zz.serve`                |

Next.js handlers that use `cookies()` or `headers()` from `next/headers` need Next's request context, so they won't run here.

Express and Fastify handlers take Node's own request and response objects rather than a `Request`, so `zz.serve` starts your app on a free port and gives you a handler that sends each request to it:

```ts
import { afterAll, test } from 'vitest'
import { zz } from 'zodzilla'
import { app, CreateOrder } from './app'

const server = await zz.serve(app) // for Fastify: await app.ready(), then zz.serve(app.server)
afterAll(() => server.close())

test('POST /orders', () => zz.checkRoute(server.handler, { method: 'POST', path: '/orders', body: CreateOrder }))
```

Your app runs in the same process, so zodzilla still catches what it logs. But neither framework logs a crash by default under Vitest: Express stays quiet when `NODE_ENV` is `test`, which Vitest sets, and Fastify only logs if you give it a logger. Log errors in an error handler, and reports can show the line that crashed:

```ts
// Express, after your routes
app.use((err, req, res, next) => {
  if (!err.status || err.status >= 500) console.error(err)
  res.status(err.status ?? 500).json({ error: 'something went wrong' })
})

// Fastify
app.setErrorHandler((error, request, reply) => {
  if (!error.statusCode || error.statusCode >= 500) console.error(error)
  return reply.status(error.statusCode ?? 500).send({ error: 'something went wrong' })
})
```

Errors with a status of their own, like broken JSON, keep it, so they still get a 400.

Fastify also turns away JSON with a `__proto__` key with a 400, since that key is how prototype poisoning attacks get in. zodzilla sometimes adds one as an extra field, and counts turning it away as fine.

There's a small working app for each, with tests, in [examples](examples).

## tRPC

The simplest way is to check a procedure through a caller, with `zz.trpc`. It needs no server, and covers queries as well as mutations:

```ts
import { zz } from 'zodzilla'

const caller = createCaller({}) // your context goes here

test('orders.create', () => zz.trpc(caller.orders.create, { input: CreateOrder }))
```

`zz.trpc` is `zz.check` set up for tRPC. On good input, the procedure may throw its own errors, like `NOT_FOUND`, but not `INTERNAL_SERVER_ERROR`, because that's how tRPC hands back a crash, and crashes are what you want to hear about:

```
CheckFailure: orders.create threw on valid input

  input            {"items":[{"sku":"","qty":1}],"coupon":" "}
  ...

Thrown by orders.create: TRPCError [INTERNAL_SERVER_ERROR] <- TypeError: Cannot read properties of undefined (reading 'percent')
 ❯ router.ts:16:61
     16|       const discount = input.coupon ? COUPONS[input.coupon].percent : 0
       |                                                             ^
```

Bad input must get the `BAD_REQUEST` that tRPC sends when the `ZodError` turns it away. If a middleware turns some bad input away before tRPC checks it, like a role check that reads the raw input, set `rejects: 'throws'`, and then any tRPC error but `INTERNAL_SERVER_ERROR` counts.

`zz.trpc` takes all of `zz.check`'s options. Setting `allowErrors` replaces its default. Reports name the procedure by its path, like `orders.create`.

To check every procedure at once, see [A whole tRPC app](#a-whole-trpc-app). To check over HTTP instead, go through tRPC's fetch adapter:

```ts
import { fetchRequestHandler } from '@trpc/server/adapters/fetch'

const handler = (req: Request) =>
  fetchRequestHandler({
    endpoint: '/trpc',
    req,
    router: appRouter,
    createContext: () => ({}),
    // tRPC doesn't log crashes itself. Logging them here lets the report show the line that crashed
    onError: ({ error }) => console.error(error),
  })

test('POST /trpc/orders.create', () =>
  zz.checkRoute(handler, { method: 'POST', path: '/trpc/orders.create', body: CreateOrder }))

// Queries are GET requests, with the input as JSON in ?input=
test('GET /trpc/orders.find', () =>
  zz.checkRoute(handler, { method: 'GET', path: '/trpc/orders.find', query: FindOrder, ...zz.jsonQuery('input') }))
```

tRPC wraps a successful result as `{ "result": { "data": ... } }`, so a `response` schema needs the same wrapping.

## Endpoints behind auth

Give zodzilla the endpoint's credentials with `auth`, and it sends them with every request. A function is called for each request, so tokens that expire or requests you sign work too:

```ts
zz.checkRoute(app.fetch, {
  method: 'POST',
  path: '/refunds',
  body: Refund,
  auth: { headers: async () => ({ authorization: `Bearer ${await testToken()}` }) },
})
```

It then also sends good bodies with the credentials missing or broken: empty, cut short, changed by one character, 10,000 characters too long, under the wrong scheme, or swapped for random text. Those must be turned away with a 4xx. A 2xx means the endpoint let in someone it shouldn't have, and a 5xx means broken credentials crash it:

```
CheckFailure: POST /refunds let in a request with no credentials

  body             {"orderId":" ","amount":5e-324}
  credentials      none
  status           201
  response         {"refunded":5e-324}
```

This one forgot its auth middleware. A changed character getting in usually means the signature isn't being checked. Reports say how the credentials were broken, never what they were.

Any 4xx counts as turned away, since auth middleware differs: Hono's `bearerAuth` answers a malformed header with a 400 and a bad token with a 401. To insist on particular statuses, set `auth.rejectStatus`, like `[401]`.

A 4xx other than 401 or 403 might come from your handler rather than your auth, after it let the request in: a 404 for an order that doesn't exist, say. So when broken credentials get one, zodzilla sends the same body again with the good credentials. If that gets the same status, the broken credentials made no difference, and the check fails:

```
CheckFailure: POST /orders/find let in a request with its authorization header using "Basic" instead of "Bearer", which got 404 just as good credentials do. ...
```

This one read the token after the space and never looked at the scheme. If your endpoint deliberately answers bad credentials with the same status as a good request can get, a 404 so as not to give away what exists say, set `auth.rejectStatus` to include it.

For tRPC, check over HTTP through the fetch adapter, with `createContext` reading the credentials from the request. A caller has no credentials to break.

### Signed requests

A header function gets the request's `method`, `path` and `body`, with the body exactly as it's sent. So webhooks signed with an HMAC of the body, the way GitHub, Slack, Stripe and Intercom sign theirs, can be checked too:

```ts
import { createHmac } from 'node:crypto'

const sign = (body: string) => `sha256=${createHmac('sha256', 'test-secret').update(body).digest('hex')}`

zz.checkRoute(app.fetch, {
  method: 'POST',
  path: '/webhooks/github',
  body: PushEvent,
  auth: { headers: ({ body }) => ({ 'x-hub-signature-256': sign(body) }) },
})
```

As `auth`, the signature gets broken too, so a webhook that doesn't check it fails. Pass the function as `headers` instead to send it without the auth checks.

## When good requests get turned away

`allowStatus` and `allowErrors` let a good request fail in ways that are part of how your code works, like a 404 for an order that doesn't exist. But if every good request fails that way, the check passes without testing anything past that point. zodzilla warns when none got through:

```
zodzilla: None of the 100 valid bodies sent to POST /orders/find succeeded: all 100 got 404, which allowStatus lets through. ...
```

Set `minSuccesses` to make that a failure instead, like `minSuccesses: 10`, or to `0` to turn the warning off. To get further, mix values your code knows about into the field that decides it, like an id that exists: `overrides: [zz.mixIn(GetOrder.shape.id, ['ord_1'])]`. See [Custom values](#custom-values), and for ids that earlier calls create, [sequences](#getting-past-not-found-with-sequences).

A check resolves to counts of what happened, if you want to look yourself:

```ts
const stats = await zz.checkRoute(app.fetch, {
  method: 'POST',
  path: '/orders/find',
  body: FindOrder,
  allowStatus: [404],
})
// {
//   valid: { runs: 100, succeeded: 37, refused: { '404': 63 } },
//   invalid: { runs: 100, rejected: { '400': 100 } },
// }
```

For `zz.check` the counts are by error class instead of status, like `{ NotFoundError: 63 }`, with the error's `code` in square brackets when it has one, like `TRPCError [NOT_FOUND]`.

## Options

Only `method`, `path`, and a schema for at least one of `body`, `query` and `params` are needed.

| Option                       | What it's for                                                                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `method`                     | `GET`, `HEAD`, `POST`, `PUT`, `PATCH` or `DELETE`                                                                                                |
| `path`                       | Where the requests go, like `/orders`, or `/orders/:id` with `params`                                                                            |
| `body`                       | The Zod schema for the JSON body                                                                                                                 |
| `query`                      | The Zod schema for the query string. See [GET requests, query strings and paths](#get-requests-query-strings-and-paths)                          |
| `params`                     | The Zod schema for the path parameters, a `z.object()` with a field for each `:name` in `path`                                                   |
| `encodeQuery`, `decodeQuery` | How to write a query string, and read it back, when it isn't one field per name, like `...zz.jsonQuery('input')`                                 |
| `response`                   | A schema the JSON response must match, when a good request succeeds                                                                              |
| `mustNotContain`             | Text that must never come back, like another tenant's. See [Catching data leaks](#catching-data-leaks-between-tenants)                           |
| `allowStatus`                | Statuses a good request may get besides 2xx and 3xx, like `[404, 409]`. Anything else is a failure                                               |
| `minSuccesses`               | How many good requests must get a 2xx or 3xx. Without it, zodzilla warns when none do                                                            |
| `rejectStatus`               | The statuses a bad request must get. Default `[400, 422]`                                                                                        |
| `headers`                    | Headers to send with every request. A function is called for each request, with its `method`, `path` and `body`                                  |
| `around`                     | Wraps every request. See [Wrapping each call](#wrapping-each-call)                                                                               |
| `captureLogs`                | Hooks up a logger that writes to stdout itself. See [Logs from other loggers](#logs-from-other-loggers)                                          |
| `offline`, `allowHosts`      | `offline: true` stops the handler reaching any host but loopback and `allowHosts`. See [Staying offline](#staying-offline)                       |
| `auth`                       | The credentials the endpoint needs, also sent missing and broken. See [Endpoints behind auth](#endpoints-behind-auth)                            |
| `examples`                   | Requests to send first, every time: bodies, or `{ params, query, body }` once a route has `params` or `query`. See [Fixing a bug](#fixing-a-bug) |
| `replay`                     | Rerun just one earlier failure                                                                                                                   |
| `numRuns`                    | How many good and how many bad requests to send. Default 100 each                                                                                |
| `seed`                       | Send the same requests on every run                                                                                                              |
| `maxShrinks`                 | How many simpler requests to try once one fails, before reporting the simplest so far. Default 1,000                                             |
| `maxFailures`                | How many different failures to look for. Default 1. See [Finding more than one bug](#finding-more-than-one-bug)                                  |

## Good to know

- **Bodies are JSON.** A schema using `z.date()`, `z.bigint()` or `z.map()` can't arrive as JSON, and zodzilla will say so. Use `z.coerce.date()` or `z.iso.datetime()` for dates.
- **Your server's error logs are held back.** While a check runs, anything logged with `console.error` or `console.warn` is caught rather than printed, so one bug doesn't fill your terminal. The log from the failing request goes in the report. For a logger that writes to stdout itself, see [Logs from other loggers](#logs-from-other-loggers).
- **Requests are real.** An endpoint that writes to a database writes a row per request, so point checks at a test database.
- **Some rules random data won't hit.** A `.refine()` that compares two fields, like a password and its confirmation, almost never holds for made-up values. zodzilla tells you which field, and you can show it how to make good ones. See [Custom values](#custom-values).
- **In a union, one option zodzilla can't generate doesn't stop the rest.** Whether a strict `.refine()` makes it impossible or it's a `z.custom()` with no override, zodzilla warns once, naming the option, and generates from the other options, so that one goes untested until you give it an override. It only fails when none of the options can be generated.
- **Regexes are matched.** Strings for a `.regex()` match it, and a case-insensitive one (`i`) gets letters in mixed case. fast-check can't generate from lookaheads, lookbehinds, backreferences, `\b` or the `v` flag, so for those zodzilla tries random text and keeps what matches. If none does, it stops and says which field and why, and you can give that schema an override.
- **A schema that accepts anything can't tell good input from bad.** A `.catch()` or `z.unknown()` makes every value valid, so zodzilla warns once, skips the bad-input pass, and the good inputs it sends may look nothing like real ones. If the schema wraps a stricter one, point zodzilla at that.
- **Lengths reach their limits.** Strings up to 1,000 characters, and arrays and sets up to 100 items, now and then come out at exactly their max length, one under it, or their min, so a limit that spans fields (a full name of at most 70 characters, say) gets tested. Longer limits are left alone, since values that big get slow to build on every run.
- **Simplifying a failure is capped.** Once a request fails, zodzilla tries up to 1,000 simpler ones to find the simplest that still fails, taking out half a list at a time before it looks at single items. Against an endpoint that queries a database that can take a few seconds. Set `maxShrinks` to try fewer, and the report says when it stopped there: `found on run 3, then simplified 40 times, stopping at maxShrinks (100 tries)`.
- **Runs are repeatable.** Pass `seed` to send the same requests every time, and raise `numRuns` for a deeper search, say in a nightly job. `ZODZILLA_SEED` and `ZODZILLA_NUM_RUNS` in the environment do the same for every check that doesn't set its own, so a nightly job can run `ZODZILLA_NUM_RUNS=5000 pnpm vitest` without changing any tests.
- **Deep runs need more time.** Nested schemas can run at only a few hundred checks a second, so `numRuns` in the thousands can outlast Vitest's default 5 second timeout. Give that test a timeout of its own, as the third argument to `test` (`60_000`, say), or raise `testTimeout` in your Vitest config.

## Fuzz a whole app

`zz.check` and `zz.checkRoute` check one thing at a time. `zz.suite` checks a list of endpoints in one go, and keeps going when one fails, so adding an endpoint is one line:

```ts
import { type Endpoint, zz } from 'zodzilla'

const endpoints: Endpoint[] = [
  { name: 'orders.create', input: CreateOrder, call: (input) => orders.create(input) },
  { name: 'orders.get', input: GetOrder, call: (input) => orders.get(input), kind: 'read' },
  { name: 'notes.add', input: AddNote, call: (input) => notes.add(input) },
]

test('the whole app', () => zz.suite(endpoints), 120_000)
```

An endpoint is a name, a schema for its input, and a `call` that takes an input and makes the call. `kind: 'read'` marks one that can't change data, which only matters with [isolation](#tenants-and-isolation). If an input travels through something its schema doesn't model on its way, like JSON, give the endpoint `received: (input) => …`, which returns the input as it arrives: good inputs are then only sent if they're still good once there, and bad ones only if they're still bad. The adapters below set it for you.

Every call is sorted into one of six kinds, the same for every endpoint:

| What happened                                                          | Kind                      |
| ---------------------------------------------------------------------- | ------------------------- |
| Threw a `ZodError`, or an error caused by one                          | `invalid`                 |
| Threw a `TypeError`, `RangeError`, `ReferenceError` or `SyntaxError`   | `crash`                   |
| Threw an error with a `status` or `statusCode`, or returned a response | by status, below          |
| Threw a tRPC error                                                     | by code, below            |
| Threw anything else                                                    | `refused`, with its class |
| Returned anything else                                                 | `success`                 |

A status of 2xx or 3xx is `success`, 401 and 403 `denied`, 404 `not-found`, 400 and 422 `invalid`, 5xx `crash`, and any other 4xx `refused`. tRPC's `UNAUTHORIZED` and `FORBIDDEN` are `denied`, `NOT_FOUND` is `not-found`, a `BAD_REQUEST` caused by a `ZodError` is `invalid`, `INTERNAL_SERVER_ERROR` is a `crash`, and any other code is `refused`. To sort an endpoint's calls your own way, give it `classify: (outcome) => ({ kind: … })`. `zz.classify` is the default, to build on.

Good input must never crash. Bad input must be `invalid`, or `denied`, since an endpoint may check who's asking before it looks at the input. Anything else, `success` included, fails:

```
CheckFailure: 3 of 4 endpoints failed

1 of 2, in orders.note and orders.update (37 runs):
orders.note crashed on valid input

  input            {"id":"00000000-0000-1000-8000-000000000000","qty":1,"note":""}
  found            on run 1, then simplified 3 times
  rerun just this  ZODZILLA_REPLAY='orders.note=valid:1:0*4'
  ...

2 of 2, in orders.echo (100 runs):
orders.echo took invalid input: it classified as success
...
```

Each endpoint keeps going after a failure, up to 10 different ones, so you see them all at once. `collect: false` stops each at its first. The same problem in several endpoints is reported once, with each endpoint it turned up in and one simplest input: a crash with the same error thrown from the same line, say, or the same actor let in. `ZODZILLA_REPLAY` with an endpoint's name reruns just that endpoint's failure, and runs no other endpoint.

### The JSON report

`report: { json: 'zodzilla-report.json' }` writes what the suite found to a file, whether it passes or fails, and `report: { json: (report) => … }` hands it to a function instead, to send to a dashboard, open issues, or post to chat. A suite that passes also resolves to it:

```jsonc
{
  "format": "zodzilla-suite-report",
  "version": 1,
  "passed": false,
  "durationMs": 1840,
  "groups": [
    {
      "class": "leak", // crash, let-in, turned-away, leak, changed-victim, invalid-accepted or offline
      "title": "notes.add returned the victim's secret \"Ha••••••••••\" to acme-admin",
      "endpoints": ["notes.add"],
      "runs": 14,
      "repro": {
        "endpoint": "notes.add",
        "actor": "acme-admin",
        "input": { "orderId": "9a2a…", "text": "" },
        "replay": "attacker:-563307887:1*3",
      },
    },
    {
      "class": "crash",
      "title": "orders.note crashed on valid input",
      "endpoints": ["orders.note", "orders.update"],
      "runs": 37,
      // the error's classes, its message with numbers, ids and quoted text taken out, and where it was thrown
      "error": {
        "name": "TypeError",
        "message": "Cannot read properties of undefined (reading \"…\")",
        "frame": "at notesOf (src/orders.ts:42:17)",
      },
      "repro": {
        "endpoint": "orders.note",
        "actor": "anyone",
        "input": { "id": "…", "qty": 1, "note": "" },
        "replay": "valid:1:0*4",
      },
    },
  ],
  "endpoints": [
    {
      "name": "notes.add",
      "kind": "write",
      "runs": {
        "valid": { "ran": 100, "planned": 100 },
        "invalid": { "ran": 100, "planned": 100 },
        "attacker": { "ran": 100, "planned": 100 },
      },
      // what each actor's calls were sorted into
      "outcomes": {
        "acme-admin": { "success": 31, "denied": 0, "notFound": 69, "invalid": 100, "refused": {}, "crash": 0 },
      },
      "neverSucceeded": false,
      // the share of good calls that didn't stop at "not found"
      "pastNotFound": { "singleCalls": 0.31, "sequences": 0.86 },
      // "partial": "ran 41 of 100 good inputs … before running out of time", when it did
      // "skipped": "Can't generate values for …", when it couldn't run at all
    },
  ],
  "sequences": { "runs": { "ran": 100, "planned": 100 }, "attacker": { "ran": 100, "planned": 100 } },
  "pastNotFound": { "singleCalls": 0.2, "sequences": 0.82 },
}
```

To rerun a group's example, set `ZODZILLA_REPLAY` to `<repro.endpoint>=<repro.replay>`. Secrets are masked in the JSON as they are in the text. `version` changes only when a field's meaning changes or one goes, and new fields may appear in any release.

| Option                                       | What it's for                                                                                                                          |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `actors`, `access`                           | Who calls are made as, and what each may do. See [Actors and access](#actors-and-access)                                               |
| `isolation`                                  | One tenant attacking another. See [Tenants and isolation](#tenants-and-isolation)                                                      |
| `sequences`                                  | `false` turns off runs of calls, and `{ maxSteps }` caps their length. See [Getting past "not found"](#getting-past-not-found)         |
| `budgetMs`                                   | Caps the whole suite. Each endpoint gets an even share of the time that's left, so one that finishes early leaves its time to the rest |
| `offline`, `allowHosts`                      | `offline: false` lets calls reach other hosts. `allowHosts` lists the ones that may. See [Staying offline](#staying-offline)           |
| `report`                                     | `{ json: path }` or `{ json: (report) => … }`. See [The JSON report](#the-json-report)                                                 |
| `collect`                                    | `false` stops each endpoint at its first failure. Default `true`                                                                       |
| `numRuns`, `seed`, `maxShrinks`, `overrides` | As for `zz.check`, for every endpoint                                                                                                  |

An endpoint's own `options` take `numRuns`, `seed`, `overrides`, `extraKeys`, `maxRejections`, `maxDepth`, `maxShrinks`, `maxFailures` and `examples`, over the suite's.

The suite resolves to a report: for each endpoint, how many runs it made of how many planned, what each call was sorted into, whether it ran short of time (`partial`), and whether no call ever succeeded (`neverSucceeded`), which usually means every call stopped at "not found". An endpoint zodzilla can't make input for, like one that takes a `z.custom()`, is `skipped`, with the reason, and the rest still run.

### A whole tRPC app

`zodzilla/trpc` finds every procedure in a router and makes an endpoint of each, so a tRPC app needs no list:

```ts
import { zz } from 'zodzilla'
import { fromTrpc } from 'zodzilla/trpc'
import { appRouter } from './router'

test('every procedure', () =>
  zz.suite(fromTrpc(appRouter), {
    // Each actor's context is the tRPC context its calls get
    actors: { admin: await contextFor(admin), member: await contextFor(member), anonymous: {} },
  }))
```

Queries are reads and mutations writes. Procedures are called through `appRouter.createCaller`, with each actor's context. Chained `.input()` schemas are merged, as tRPC merges what they parse. tRPC's errors are read by their codes: `UNAUTHORIZED` and `FORBIDDEN` are `denied`, `NOT_FOUND` is `not-found`, a `BAD_REQUEST` caused by a `ZodError` is `invalid`, and `INTERNAL_SERVER_ERROR` is a crash. Subscriptions, and procedures whose input isn't a Zod schema, are left out, with a warning that names them.

| Option    | What it's for                                                                                           |
| --------- | ------------------------------------------------------------------------------------------------------- |
| `context` | The tRPC context for each actor, `(actor) => …`, when an actor's context in the suite isn't one already |
| `call`    | `(path, input, actor) => …`, to call procedures your own way instead of through `createCaller`          |
| `include` | `(path, type) => boolean`, to check only some procedures                                                |

zodzilla reads the router by its shape, so it doesn't need `@trpc/server` itself, and works with any tRPC 11 router.

### An app with an OpenAPI document

`zodzilla/openapi` makes an endpoint of every operation in an OpenAPI 3.0 or 3.1 document, from the JSON Schemas for its path parameters, query and JSON body:

```ts
import { fromOpenApi } from 'zodzilla/openapi'
import spec from './openapi.json' with { type: 'json' }

test('every operation', () =>
  zz.suite(
    fromOpenApi(spec, {
      fetch: app.fetch, // or a zz.serve handler, or fetch itself with baseUrl
      headers: (actor) => ({ authorization: `Bearer ${tokens[actor.name]}` }),
    }),
    { actors: { admin: null, member: null } },
  ))
```

Each endpoint's input is `{ params, query, body }`, and its name is the method and path, like `GET /orders/{id}`. GET and HEAD are reads, and the rest writes. Responses are read by status, and a bad path parameter may get a 404 as well as a 400, since it may not match a route at all. An input only counts as good if it's still good once it's arrived: after its body has been through JSON, and its path and query through text, read back by the types the document gives them, as a server following the document would.

| Option    | What it's for                                                                                      |
| --------- | -------------------------------------------------------------------------------------------------- |
| `fetch`   | Sends a `Request`: `app.fetch`, a [`zz.serve`](#your-framework) handler, or `fetch` with `baseUrl` |
| `baseUrl` | Where requests go. Default `http://localhost`, for a handler that only looks at the path           |
| `headers` | `(actor) => headers`, like each actor's credentials                                                |
| `include` | `(method, path) => boolean`, to check only some operations                                         |

Operations whose body isn't JSON, like a file upload, are left out with a warning that names them. Header and cookie parameters aren't generated: pass what's needed through `headers`. A query parameter goes as `name=value`, and a list as the name repeated, which is OpenAPI's default; other styles aren't supported yet.

The JSON Schemas become Zod through `z.fromJSONSchema` when your Zod has it, as recent Zod 4 releases do. Without it, zodzilla uses its own converter, which knows types, `enum` and `const`, the string, number, array and object constraints, the `uuid`, `email`, `date-time`, `date` and `uri` formats, `oneOf`, `anyOf` and `allOf`, and `$ref`s, recursive ones included. It doesn't know `if`/`then`/`else`, `not`, `patternProperties`, `dependentSchemas` or `unevaluatedProperties`, and puts no rule on a field that uses them.

### Actors and access

Calls are made as an actor: whoever's asking. Give the suite your actors by name, with whatever your code needs to act as them, like a tRPC context, a token or a user. zodzilla hands it to `call` untouched, as `actor.context`:

```ts
zz.suite(endpoints, {
  actors: { admin: { user: admins[0] }, viewer: { user: viewers[0] } },
  // Viewers may read, but not write
  access: (endpoint, actor) => (endpoint.kind === 'read' || actor === 'admin' ? 'allowed' : 'denied'),
})

// with each endpoint calling as the actor
{ name: 'orders.delete', input: DeleteOrder, call: (input, actor) => createCaller(actor.context).orders.delete(input) }
```

Every good input goes to every actor, so the suite makes as many inputs as `zz.check` would, and each runs once per actor. `access` says what each actor may do with each endpoint:

- `'denied'`: must never get `success`. If one does, that's a permission gap: `viewer was let in to orders.delete`.
- `'allowed'`: must never get `denied`: `admin was turned away from orders.delete`.
- `'any'`, the default: either is fine. Use it where permission depends on the input, like who owns the record.

Bad input goes to one actor, the first that's `'allowed'`, since turning bad input away rarely depends on who's asking.

### Getting past "not found"

Made-up ids never match anything, so most calls about one thing, like getting, updating or deleting an order, stop at "not found", and the code after the lookup never runs. So after checking each endpoint on its own, a suite makes random runs of calls in which the ids earlier calls gave go into later ones: create an order, then get it, rename it, and add a note to it.

zodzilla works out which ids go where from names. A call that succeeds gives the `id` in what it returns, or in each item of a list it returns, as the kind of thing its name is about: `orders.create` and `POST /orders` give an `order`. A field called `id` takes the kind its own endpoint is about, and one called `orderId` or `order_id`, or a list called `orderIds`, takes an `order`. Each endpoint that takes ids gets runs of its own, as each gets single calls of its own, and each run ends in a chain that makes what it takes: `notes.get` after `notes.add`, after `orders.create`. Before that, a run makes a few other calls or chains, so state builds up. Four times in five, a field that takes an id gets one from earlier in the run, and the fifth keeps its made-up value.

Where names don't say, tell it on the endpoint:

```ts
{ name: 'billing.raise', input: Raise, call: raise, produces: { invoice: (out) => [out.reference] } },
{ name: 'billing.pay', input: Pay, call: pay, consumes: { invoiceRef: 'invoice' } },
```

Runs check each call as a single call would be checked, and a failure shows the whole run, simplified down to the calls it needs:

```
orders.update crashed on valid input, at step 2

  1. orders.create  {"customer":"a","total":0}   gave "0b0e2c3a-…"
  2. orders.update  {"id":"0b0e2c3a-…","customer":"  "}
  rerun just this  ZODZILLA_REPLAY='orders.update=sequence:…'
```

That's the third bug in the [tenants example](examples/tenants), which no single call reaches. With `isolation`, the victim first makes a couple of each thing it can, and the attacker's runs get those ids too, by kind, along with `foreignIds`, in a pass of their own between snapshots of the victim's data.

The report says how far calls got: `pastNotFound` is the share of good calls that didn't stop at "not found", as single calls and in runs, for each endpoint and for the suite, leaving out the attacker, which means to miss. On the tenants example with two admins, 20% of calls got past "not found" as single calls, and about 82% in runs, with reads going from none to about 70%.

Runs use the same [id pool](#ids-with-no-setup) as flows, so a field no name links to anything, but that holds an id, also gets ids earlier calls made. `idPool: false` turns off every way ids pass from one call to the next. Runs are on when some endpoint makes a kind of id without taking one, like `orders.create`, and another takes it. `sequences: false` turns them off, and `sequences: { maxSteps }` caps a run's length, 10 by default. For hand-picked steps, see [sequences](#getting-past-not-found-with-sequences) with `zz.sequence`.

### Tenants and isolation

The bug that matters most in a multi-tenant app is one tenant reading or changing another's data. `isolation` hunts for it: zodzilla calls your endpoints as one tenant, the attacker, with the other tenant's ids mixed into its input, and checks the other tenant, the victim, comes out untouched:

```ts
let globex = await seedBothTenants() // your test data

zz.suite(endpoints, {
  actors: { 'acme-admin': acmeAdmin, 'globex-admin': globexAdmin },
  isolation: {
    attacker: 'acme-admin',
    victim: 'globex-admin',
    seed: async () => void (globex = await seedBothTenants()),
    snapshot: () => db.query('select * from orders join notes using (order_id) where tenant = $1', ['globex']),
    secrets: () => globex.customerNames,
    foreignIds: () => [...globex.orderIds, ...globex.noteIds],
  },
})
```

It checks three things:

- **Their ids.** `foreignIds` go into the attacker's id-like fields a quarter of the time: a field called `id`, or ending in `Id` or `_id`, or a string in an id format like a UUID or a CUID. `idLike` takes a function, like an override's, to pick them yourself. A quarter finds a bug that needs the right kind of id in one field in about 20 runs, even with a handful of ids to choose from.
- **Their secrets.** Everything the attacker gets back, whether returned, thrown or in a response, must not contain any of `secrets`, like the victim's customer names, unless the attacker sent it itself. Reports never show a secret: every one is masked, everywhere.
- **Their data.** The attacker gets a pass of its own on every endpoint, with the same inputs as the other actors but for the victim's ids, which only it gets. On every endpoint that isn't `kind: 'read'`, that pass runs between two snapshots of the victim's data. If they differ, zodzilla replays the pass one call at a time, running `seed` before each, to find the first call that changes it, and simplifies that.

```
notes.add returned the victim's secret "Ha••••••••••" to acme-admin

  input            {"orderId":"9a2a271c-7e19-45d5-b337-20580c61cd4d","text":""}
  returned         {"id":"2b043577-…","tenant":"acme","orderId":"9a2a271c-…","text":"","customer":"Ha••••••••••"}

acme-admin's call to notes.add changed globex-admin's data

  input            {"orderId":"ca7cf939-55c8-4f64-990b-09d02af0ce87","text":""}
  changed          [1].notes: added {"text":"","by":"acme"}
```

That's the bug in the [tenants example](examples/tenants): adding a note finds the order by its id alone, without checking whose it is, so one tenant can attach a note to another's order and read the order back.

`seed` puts both tenants' data back as it was. zodzilla runs it before the suite, before each attacker pass, and before each call while it looks for the one that changed the victim's data, and reads `foreignIds` and `secrets` again each time, in case the ids change. Without it, zodzilla can still tell the attacker's calls changed something, but not always which one. `snapshot` should return the victim's data as the victim sees it, in a stable order.

### Staying offline

While a suite runs, `fetch`, `http.request`, `http.get`, `https.request` and `https.get` can only reach loopback: `localhost`, `127.0.0.1` and `::1`. A call that tries to reach anywhere else gets an error instead, the request never goes out, and the attempt is a failure:

```
CheckFailure: 1 of 1 endpoint failed

orders.enrich tried to reach api.vendor.com

  input            {"id":""}
```

That stops a suite of hundreds of made-up requests charging cards or sending email, and shows you which endpoints call out. Pass the hosts that are fine, like a test service, as `allowHosts: ['stripe.test']`, or turn it off with `offline: false`. `zz.check` and `zz.checkRoute` take `offline: true` and `allowHosts` too, with it off by default. Your own setup, like `seed` and `snapshot`, isn't held to it.

It works by swapping those functions for ones that check the host, and putting them back afterwards. It can't stop:

- raw sockets (`net`, `tls`, `dgram`), which is how database drivers connect, so your test database still works
- child processes and worker threads
- a client that kept its own copy of `fetch` or `http.request` from before the check started
- requests made by other code at the same time in the same process, like a test running alongside, which it stops too

## Flows

Some code only runs at the end of a journey. Opening a project someone shared with you needs the project to exist and the share to have happened first, and a made-up project id never gets past "not found". A suite's runs of calls get there by chance. A flow spells out the journey, and checks each step does what it should:

```ts
import { zz } from 'zodzilla'

const createProject = zz.endpoint('projects.create', CreateProject, (input, actor) =>
  api.createProject(input, actor.context),
)
// …and the same for the others

const collaborate = zz.flow('collaborate on a project', ({ step }) => {
  const project = step(createProject, {})
  const doc = step(uploadDocument, { projectId: project.id })
  step(shareProject, { projectId: project.id, userId: 'cai' })
  step(getProject, { projectId: project.id }, { as: 'colleague', expect: 'success' })
  step(getDocument, { documentId: doc.id }, { as: 'colleague', expect: 'success' })
  step(getDocument, { documentId: doc.id }, { as: 'otherTenant', expect: 'denied' })
})

test('collaborating on a project', () => zz.checkFlow(collaborate, { actors }))
```

`zz.endpoint(name, schema, call)` makes an endpoint, the same `{ name, input, call }` a [suite](#fuzz-a-whole-app) takes, that also knows what `call` returns. Then each `step(endpoint, input, { as, expect })` adds a call:

- **It returns a reference** to what the call returns. `project.id` or `doc.items[0].id` is filled in when the flow runs, from what that step actually returned. A response's body is read as JSON.
- **`input` fixes part of the input.** A value is sent as it is, a reference is filled in, `zz.gen(arbitrary)` makes that field with a fast-check arbitrary, and anything left out is made up from the schema, as `zz.valid` makes it. A plain object merges into what's made up, field by field, so `{ address: { city: 'Leeds' } }` fixes the city and makes up the rest. Anything else, arrays included, replaces it.
- **`as`** names one of `actors`, whose value goes to `call` untouched. Without it, a step runs as the first actor.
- **`expect`** is `'success'`, `'denied'`, `'not-found'`, `'invalid'` or `'any'`, the default, judged as a suite [sorts calls](#fuzz-a-whole-app). Whatever a step expects, valid input must never crash it.

The function runs once, when the flow is defined, and steps run in the order you write them. A reference can only point back, to an earlier step.

If the fields you fix can't fit the schema, say they break a `.refine()` that compares two fields, `checkFlow` says which step. If a step refers to a step that didn't succeed, or to a field it didn't return, it's skipped with the reason, and the flow carries on. Skipping isn't a failure, but a step with an `expect` that never ran, in any run, gets a warning, since nothing checked it.

`zz.checkFlow` takes `actors`, `numRuns`, `seed`, `budgetMs`, `examples`, `replay`, `maxShrinks`, `maxFailures`, `offline` and `allowHosts`, as the other checks do, and `idPool` and `invalidAt`, below. It [stays offline](#staying-offline) by default, as suites do. It resolves to counts for each step: how its calls were sorted, and how often it was skipped, and why.

### Reading a flow's report

```
CheckFailure: collaborate on a project step 4 (projects.get as colleague) crashed on valid input

  1. projects.create  as owner      {"name":" "}   made up: name
                                    success  {"id":"5f16c2e2-…","name":" "}
  3. projects.share   as owner      {"projectId":"5f16c2e2-…","userId":"cai","role":"viewer"}   made up: role
                                    success  {"shared":true}
✗ 4. projects.get     as colleague  {"projectId":"5f16c2e2-…"}
                                    crash  TypeError: Cannot read properties of undefined (reading 'since')

  found            on run 2, then simplified 15 times
  rerun just this  replay: 'flow:1298010093:1:0:0:2:2:0*7:1:0*3'
  always test it   examples: [{"format":"zodzilla-flow-plan",…}]

Thrown by projects.get: TypeError: Cannot read properties of undefined (reading 'since')
```

Each step shows who it ran as, what it sent and which fields of that were made up, then how it was sorted and the start of what it gave back. ✗ marks the step that failed, and a skipped step says why. The stack points at the line that threw or, when nothing did, at the `step(…)` that expected something else.

A failing run simplifies in two stages. First, steps come out, latest first, each with any steps that refer to it, and each removal that still fails the same way stays. What's left is the failing step and the steps it needs, whether it needs them for what they returned or for what they did, like the share above, which step 4 doesn't refer to. Then the made-up fields simplify, a step at a time. Taking a step out can make a later step fail some other way, like coming back "not found" without the step that made the thing. Those don't count, so the report is always about the failure that was found.

`replay` reruns the whole run. `examples` takes plans like the one on the `always test it` line, and runs them first. A pinned plan can still lose steps, but its fields stay as they are.

That's the first bug in the [flows example](examples/flows). The second lets another tenant read a document, which the last step catches.

### Ids with no setup

A field the flow leaves to the schema, that looks like it holds an id, gets one an earlier step returned. So `step(getDocument, {})` usually reads a document the flow made, with no reference written:

- **What goes in the pool.** Every id in what a step returned: a string shaped like a UUID or GUID, or a string or number at a key like `id`, `projectId` or `project_id`. Its kind comes from its key: `projectId` is a project, and `id` is what the endpoint is about, or the object it's in.
- **Which fields draw from it.** Fields `zz.idLike` picks: ones called `id`, or ending in `Id` or `_id`, or in an id format like a UUID. A field whose kind the pool has, like `documentId` once a document's been made, takes one 4 times in 5. Any other id-like field takes a guess, any id of the same type, half the time. The rest of the time it keeps its made-up value, so "not found" still gets tested.
- **Reports.** The trace says where an id came from: `documentId from step 2`.

`idPool: { share }` changes how often a guess is made, `idPool: { isId: (key, value) => … }` which values are ids, and `idPool: { idLike }` which fields take them. `idPool: false` turns it off. The pool starts empty each run, and what it draws is decided by the plan, so a seed always draws the same way.

A suite's [runs of calls](#getting-past-not-found) use the same pool, so a field no name links to anything, like `target: z.uuid()`, also gets ids earlier calls made.

### Chains

`zz.checkChains(endpoints, options)` makes random chains of calls with no flow written. It works out which endpoints make ids and which take them from their names, as a suite's runs of calls do: `projects.create` returning `{ id }` makes a project, and `projectId` takes one. Each endpoint that takes ids gets runs of its own, ending in a chain that makes what it takes, and every call gets the checks a good one does in a suite. Where names don't say, give endpoints `produces` and `consumes` (see [Getting past "not found"](#getting-past-not-found)).

```ts
const report = await zz.checkChains(Object.values(endpoints), { actors })
report.pastNotFound // { singleCalls: 0, chains: 0.705 }
```

It resolves to how far calls got past "not found", from 0 to 1: for each endpoint, and across the endpoints that take ids, as single calls with made-up ids and in chains. On the [flows example](examples/flows), about 70% of calls that take an id get past "not found" in chains, against none as single calls, or in chains with `idPool: false`. That's how chains find the third bug in the example, a crash in updating a deleted document:

```
documents.update crashed on valid input, as owner, at step 4

  1. projects.create {"name":" "}   gave "1ca1a526-…"
  2. documents.upload {"projectId":"1ca1a526-…","title":"","body":""}   gave "9363aaa5-…"
  3. documents.delete {"documentId":"9363aaa5-…"}
  4. documents.update {"documentId":"9363aaa5-…","title":""}
  found            on run 31, then simplified 37 times

Thrown by documents.update: TypeError: Cannot read properties of null (reading 'split')
```

A chain that fails loses the calls it doesn't need, and tries again once its ids have simplified, since a call that made an id another call drew can only go once that draw has moved on. It takes `actors`, `access`, `maxSteps` (10 by default), `idPool`, `numRuns` (runs for each endpoint that takes ids), `seed`, `budgetMs`, `collect`, `maxShrinks`, `offline` and `allowHosts`.

### Bad input mid-flow

`invalidAt: 'last'` also sends the flow's last step bad input, once the steps before it have run, and `invalidAt: 'each'` does so for every step. It must come back `invalid` or `denied`, even with real state behind it. The bad input breaks one of the schema's rules, as a check's bad input does, and keeps the flow's references wherever they don't touch that rule, so it gets past the lookup to the code that should check the rest:

```
rename step 2 (documents.rename) took bad input, and succeeded

  1. documents.upload  {"title":" "}   made up: title
                       success  {"id":"25e65371-…"}
✗ 2. documents.rename  bad input: {"documentId":"25e65371-…","title":""}   breaks title
                       success  {"id":"25e65371-…","title":""}, expected invalid or denied
                       {"documentId":"25e65371-…","title":" "}   made up: title
                       success  {"id":"25e65371-…","title":" "}
```

It goes before the step's own input, so it meets the state the steps before it left. The counts give how each step's bad input was sorted, in `badInput`.

### Plans

A plan is one run of a flow, decided before it starts: each step's input, with the made-up values in it, and references written as `{ "$ref": { "step": 1, "path": ["id"] } }`. It's plain data, so it can be saved, and run against something else:

```ts
const [plan] = fc.sample(zz.planFlow(collaborate, { actors }), { seed: 42, numRuns: 1 })

const records = await zz.runPlan(plan, async (step, input) => {
  try {
    return { threw: false, value: await client.call(step.endpoint, input, step.as) }
  } catch (error) {
    return { threw: true, error }
  }
})
```

`zz.planFlow` gives plans as a fast-check arbitrary, and the same seed always gives the same plans. A field that may take an id from the pool is written as `{ "$pool": { "pick": 734, "kind": "project", "otherwise": "…" } }`, and with `invalidAt`, a step has its bad input in `bad`. `zz.runPlan` runs one with your own `execute(step, input, which)`, where `which` is `'good'`, or `'bad'` for bad input, filling in references and draws from the pool from earlier steps, and resolves to a record of each step: what it sent, how it was sorted (by `zz.classify`, or your own `classify: (outcome, step) => …`), what it gave back, and how long it took in `ms`, or why it was skipped. Run the same plan against two builds and compare the records. `zz.planToJson` and `zz.planFromJson` write and read plans as JSON, keeping the dates, BigInts, maps, sets and `undefined` that JSON can't carry on its own.

### Watching flows live

`zodzilla/view` starts a page that shows checks as they run, and lets you pick and run them:

- **An overview** of every check run: how many passed and failed, how many calls got past "not found", each problem found, and a table of results you can sort, with each check's mix of outcomes.
- **Failures, grouped:** the same error from the same place is one problem, wherever it turned up. Each opens to a **trace** of the smallest run that fails: every step, with what it sent and got back as JSON to unfold, which fields were made up or taken from an earlier step, and the error with its causes and the line that threw. **Copy for agent** gives the whole failure as markdown, with the report, the trace, how to rerun it and the plan to pin; **Copy as test** writes a test that pins the run; **Copy replay command** gives the `ZODZILLA_REPLAY=…` line to rerun just it; and **Rerun** runs the check again.
- **A page for each check:** its steps as a graph, each card with how its calls were sorted and their p95, an inspector for the step you click, with its times as a histogram, and every call, which you can filter by how it was sorted and open to see what it sent and got back. **Run again** reruns it. Calls made while simplifying a failure are counted apart, so they don't swamp the rest, and a check whose calls never succeeded says why.
- **Everything from the keyboard.** <kbd>⌘K</kbd> (<kbd>Ctrl K</kbd> elsewhere) finds any check or action: <kbd>↵</kbd> opens it and <kbd>⌘↵</kbd> runs it. <kbd>/</kbd> filters the checks; <kbd>r</kbd> runs what's picked; <kbd>n</kbd> starts a flow; <kbd>g</kbd> then <kbd>o</kbd>, <kbd>l</kbd>, <kbd>e</kbd> or <kbd>f</kbd> goes to the overview, the flows, the endpoints or the failures; <kbd>j</kbd> and <kbd>k</kbd> move through a list; and <kbd>?</kbd> lists them all.
- **Light and dark,** following the system unless you choose. The tab's title shows what's running and how many failures there are, and what you picked, how, and the theme are kept for next time.

```ts
import { view } from 'zodzilla/view'

const live = await view()
console.log(live.url) // http://127.0.0.1:53121/

test('collaborating on a project', () => zz.checkFlow(collaborate, { actors, onEvent: live.onEvent }))
```

It listens on loopback only, since what it shows can include your app's data. A page opened late catches up on what's happened so far, a check's page has its own address to link to, and `/` jumps to search. Once the checks finish, the page keeps what it's shown. `view({ keepOpen: true })` keeps the process running so the page stays live, and `view({ port })` picks the port.

**Export JSON** downloads everything the view has seen, and **Copy JSON** copies it, to hand to a coding agent to debug from. It's also at `/export.json`, or `/export.json?check=<name>` for one check, for an agent to fetch itself. It has each check's steps, how their calls were sorted, their times and latest calls, and each failure's full report, replay token and plan, with a note on how to rerun one and keep it as a regression test.

To pick what to check from the page, give `view` the checks it may run:

```ts
const live = await view({
  checks: { flows: [collaborate, shareDocument], endpoints: fromTrpc(appRouter), options: { actors } },
  keepOpen: true,
})
console.log(live.url)
await live.closed // until you press Finish in the page
```

The page lists them in a sidebar: the flows, and the endpoints by the first part of their names, with a search and filters for what failed, passed or hasn't run, and a dot by each saying which. Click one to open it, tick the ones you want, or a whole group, choose how many runs each gets, and press Run. Flows run as they are. Endpoints run one at a time, each as a flow of one step, with bad input too, or together as [chains](#chains), drawn as a graph of which endpoints make the ids others take. The overview fills in as each check finishes, and Stop stops after the one running. Only the page itself can start checks: it carries a token that other sites can't read, and the view only runs checks it was given.

**Flows** and **Endpoints** have pages of their own, to see what there is before running it. Flows shows each flow as its chain of steps, with who each runs as, what it expects and which earlier steps it uses, whether it's from code or made in the page, and how its last run went. Endpoints is a table of every endpoint by group, with its input fields, the kinds of id it takes and makes, and its last result. Filter it by name, field or kind of id, by reads and writes, and by what failed, passed or hasn't run, and run the ones you tick one at a time or as chains.

A check opens before it has run, too. A flow shows its graph, and each step the input it gives: a fixed value, what an earlier step returned, or made up. An endpoint shows its fields, the ids it takes and the endpoints that make them, and the endpoints that take what it makes. **New flow from here** starts a flow that reaches it: a step for each id it takes, from the endpoint most likely to make one, then the endpoint, with the ids passed along. A flow from code can't be changed in the page, so **Edit a copy** opens a copy in the editor.

**Failures** have a page of their own: every failure across the checks, and the one you pick in full, with the check, step, actor and replay token beside the report, and buttons to copy the report, the replay and the plan, or export the check as JSON.

**New flow**, in the sidebar, opens an editor for making flows from the endpoints, without writing code. Drag endpoints from the list onto the canvas, or double-click one, and each becomes a step. Drag from a step's ● onto a field of another step to pass it what the first returned, its id unless you say otherwise. A field that takes an id starts out taking it from the latest step before it that makes that kind of thing, so `projectId` comes from the step that made a project. Steps run in the order those links need, and otherwise left to right, and their numbers show it. A link that would make a loop is refused. Click a step to choose who it runs as, what it must do, and whether each field is made up from the schema, a value you give, or what an earlier step returned. **Arrange** lays the steps out in the order they run, and **As code** writes the flow as a `zz.flow` call, to copy into a test. Save keeps it for the session, and `checks: { flowsFile: 'zodzilla-flows.json' }` keeps it in a file for next time, which flows you edit are read back from. A flow made this way is plain data, a spec, which `zz.flowFromSpec(spec, endpoints)` turns into a flow in code and `zz.flowSpecToCode(spec)` writes out.

`onEvent` works on its own, too: it's told about the flow, each run, each step and each failure, as plain data, to send wherever you like. `zz.checkChains` takes it as well.

### Setting flows up with an agent

zodzilla comes with a skill for coding agents like Claude Code, in `skills/zodzilla-flows/SKILL.md`. It walks an agent through setting flows up for your app: finding its endpoints and who calls them, running chains, writing the journeys that matter as flows, and reading what they find, without pointing anything at real data or changing what a step expects to make it pass. To use it with Claude Code, copy it into your project:

```sh
mkdir -p .claude/skills
cp -r node_modules/zodzilla/skills/zodzilla-flows .claude/skills/
```

Then ask, say, "set up zodzilla flows for the projects API". Other agents can read the same file as a guide.

### Limits

- Steps run one at a time, in the order they're written. Flows don't try other orders, or calls at the same time, so they won't find a race.
- The flow's function runs once, so a flow can't branch on what a step returned. Write two flows instead.
- References are typed from what `zz.endpoint`'s call returns, as far as objects go. Inside an array, or for an endpoint that doesn't say, like those from the adapters, they're untyped.
- In a plan, a reference is an object with one key, `$ref`, and a draw from the pool one with one key, `$pool`. An input of your own with just one of those keys would be read as one.
- The pool draws by position, so taking a step out can change which id a later step draws. Simplifying allows for this, but a replay token is only good for the code it was made against.
- Chains get past "not found" when names, or `produces` and `consumes`, say which ids go where. They don't know that a project has to be shared before a colleague can open it, say: write a flow for that.

## Testing functions

Not everything is an endpoint. `zz.check` does the same for any function that takes input you check with Zod:

```ts
test('createOrder', () => zz.check(createOrder, { input: CreateOrder }))
```

Good input must not make it throw. Bad input must make it throw a `ZodError`, or an error with one as its `cause`. Reports look the same as for endpoints.

| Option                                                               | What it's for                                                                                                                                                              |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `input`                                                              | The Zod schema for the function's argument                                                                                                                                 |
| `name`                                                               | What reports call the function, when you pass a wrapper around the one you're testing                                                                                      |
| `around`                                                             | Wraps every call. See [Wrapping each call](#wrapping-each-call)                                                                                                            |
| `offline`, `allowHosts`                                              | `offline: true` stops the function reaching any host but loopback and `allowHosts`. See [Staying offline](#staying-offline)                                                |
| `output`                                                             | A schema for what it returns                                                                                                                                               |
| `mustNotContain`                                                     | Text that must never come back, in what it returns or an error it throws. See [Catching data leaks](#catching-data-leaks-between-tenants)                                  |
| `allowErrors`                                                        | Errors it may throw on good input, like `[NotFoundError]`, or a function that decides                                                                                      |
| `minSuccesses`                                                       | How many good inputs must not throw. Without it, zodzilla warns when every one throws an error from `allowErrors`                                                          |
| `given: 'parsed'`                                                    | For functions that take already-parsed data, typed with `z.infer`. They get what `schema.parse` returns, and no bad input                                                  |
| `rejects`                                                            | How it turns bad input away, if not with a `ZodError`: `'throws'` (any error that isn't a crash like a `TypeError`), a function that decides, or `false` to skip bad input |
| `examples`, `replay`, `numRuns`, `seed`, `maxShrinks`, `maxFailures` | As for `checkRoute`                                                                                                                                                        |

## Logs from other loggers

Structured loggers like pino write straight to stdout, so zodzilla can't catch what they log, and a report of a 500 can't say what crashed. Hook yours up with `captureLogs`. zodzilla calls it before each request with a `record` function to hand log entries to, and calls the function it returns afterwards to unhook:

```ts
import { logger } from './logger' // your pino logger

zz.checkRoute(app.fetch, {
  method: 'POST',
  path: '/orders',
  body: CreateOrder,
  captureLogs: (record) => {
    const { error } = logger
    logger.error = ((entry: unknown) => record(entry)) as typeof logger.error
    return () => {
      logger.error = error
    }
  },
})
```

An entry that is an `Error`, or has one in an `err` or `error` field, like pino's `logger.error({ err }, 'request failed')`, goes in the report. So does one that's a line of JSON with an `err` or `error` field, if you record what the logger writes rather than what it's called with.

## Getting past "not found" with sequences

With made-up ids, most calls about one thing, like getting it, updating it or deleting it, stop at "not found", so the code after the lookup never runs. `zz.sequence` makes calls in a random order, and feeds the ids that earlier calls gave back into later ones:

```ts
test('orders', () =>
  zz.sequence({
    steps: [
      zz.step(caller.orders.create, { input: CreateOrder }),
      zz.step(caller.orders.get, { input: GetOrder }),
      zz.step(caller.orders.update, { input: UpdateOrder }),
      zz.step(caller.orders.delete, { input: DeleteOrder }),
    ],
    beforeEach: () => db.query('TRUNCATE orders'),
  }))
```

Each run is a list of up to 10 steps (`maxSteps`). A step's input comes from its schema, but a field called `id`, or ending in `Id` or `_id`, gets an id that an earlier step in the run gave, four times in five. An id comes from the `id` field of what a step returns. `beforeEach` runs before every run, to put the database back as it was.

Each step must not throw, beyond its `allowErrors`. A tRPC procedure is allowed any tRPC error but `INTERNAL_SERVER_ERROR`, as with `zz.trpc`, and a plain function is allowed none. Bad input isn't sent: `zz.check` covers that. When one fails, the report shows the run, simplified down to the steps it needs:

```
CheckFailure: orders.update threw on valid input, at step 2 of 2

  1. orders.create  {"items":[{"sku":"","qty":1}]}   gave "ord_1"
  2. orders.update  {"id":"ord_1","coupon":" "}
  found            on run 13, then simplified 13 times
  rerun just this  replay: 'sequence:-198888060:12:3:2:1:0*5:3*5'

Thrown by orders.update: TRPCError [INTERNAL_SERVER_ERROR] <- TypeError: Cannot read properties of undefined (reading 'toUpperCase')
```

Simplifying takes steps out first, half a run at a time, then simplifies inputs. An input that used an id from a step that's been taken out gets another, or its made-up one if there's none.

For endpoints, `zz.request(handler, { method, path, params, query, body })` is a step, with the same options as `zz.checkRoute` for good requests, like `allowStatus`. Ids go into path parameters too:

```ts
zz.sequence({
  steps: [
    zz.request(app.fetch, { method: 'POST', path: '/orders', body: CreateOrder }),
    zz.request(app.fetch, { method: 'GET', path: '/orders/:id', params: OrderId, allowStatus: [404] }),
  ],
})
```

To say where ids come from and go, pass `gives` on a step, which takes what it returned (or the response's JSON) and returns an id or a list of them, and `takes` on the sequence, a function like an override's that picks the fields:

```ts
zz.step(addPerson, { input: NewPerson, gives: (person) => person.handle })
// ...
takes: (schema, path) => path === 'who' || path.endsWith('.handle'),
```

`zz.sequence` resolves to counts for each step. If a step never succeeds, zodzilla warns, since then nothing after it was tested: usually `takes` doesn't pick its id fields, or `gives` can't find the ids. It also takes `numRuns`, `seed`, `replay`, `maxShrinks`, `maxFailures`, `name` and `overrides`.

## Wrapping each call

To time calls, count them, or run each one inside a database transaction that's rolled back afterwards, pass `around` rather than wrapping your function or handler. That keeps its name in reports. zodzilla calls `around` with a function that makes the call, and the input (for `zz.check`) or the `Request` (for `zz.checkRoute`):

```ts
zz.check(createOrder, {
  input: CreateOrder,
  around: async (call, input) => {
    await db.query('BEGIN')
    try {
      return await call()
    } finally {
      await db.query('ROLLBACK')
    }
  },
})
```

Whatever `around` returns or throws counts as the call's result, so return what `call()` gives you.

## Custom values

`z.custom()` and `z.instanceof()` can't be looked inside, and some `.refine()`s are too strict for random values. When zodzilla meets one it says which field. Show it how to make values for that schema with `zz.override` and a [fast-check arbitrary](https://fast-check.dev/docs/core-blocks/arbitraries/):

```ts
import { fc, zz } from 'zodzilla'

const Signup = z.object({ password: z.string().min(8), confirm: z.string() }).refine((s) => s.password === s.confirm)

const matching = fc.string({ minLength: 8 }).map((password) => ({ password, confirm: password }))

zz.checkRoute(app.fetch, {
  method: 'POST',
  path: '/signup',
  body: Signup,
  overrides: [zz.override(Signup, matching)],
})
```

The override is keyed by the schema object itself, so it applies wherever that schema is used.

To keep what zodzilla makes and add some values of your own, like ids that exist, use `zz.mixIn` instead. They go in half the time, or `{ share: 0.2 }` of it, and only where the schema accepts them:

```ts
overrides: [zz.mixIn(GetOrder.shape.id, ['ord_1', 'ord_2'])]
```

When you can't import the schema, because it's built inside a library's union say, pass a function instead. zodzilla calls it with each schema, its path and some `info`, and uses the arbitrary wherever it returns true. Match on the path, a `.describe()` or `.meta()` description, or what `info` says:

```ts
overrides: [
  zz.override((schema, path) => path === 'owner.id', fc.uuid()),
  zz.override((schema) => schema.description === 'resource id', resourceIds),
  // The options of a union share a path, so tell them apart by what they are, or by position
  zz.override((schema, path, info) => info.description.startsWith('string matching /^b:'), bIds),
  zz.override((schema, path, info) => path === 'ids[]' && info.option?.position === 2, bIds),
]
```

Paths read the way they do in zodzilla's messages: `user.email`, `ids[]` for any item in `ids`, and `''` for the whole input. `info.description` is zodzilla's few words on the schema, the same as its messages use, and `zz.describeSchema(schema)` gives you it for any schema. `info.option` says which option of a union the schema is. Overrides for an exact schema win, then functions in the order given.

## Catching data leaks between tenants

Give `mustNotContain` text that must never come back, like another tenant's names and ids, and a check fails if any of it turns up: in what a function returns or the message of an error it throws, or in a response's body or headers. That's for every request, good, bad, and with broken credentials, since error messages leak too. A string is matched exactly, and a regex, like `/globex/i`, as it says. Text that was in the request too doesn't count, since handing back what you were sent, like `No order 5b0e…`, gives nothing away.

Random ids almost never belong to the other tenant, so the leak needs feeding. Put a second tenant in the test database, and mix its ids into id fields with `zz.mixIn`:

```ts
const other = await seedTenant('globex') // your test data
const asAcme = createCaller({ tenant: 'acme' })

test('orders.get keeps tenants apart', () =>
  zz.trpc(asAcme.orders.get, {
    input: GetOrder,
    // Their ids, half the time, in any field called id
    overrides: [zz.mixIn((schema, path) => path === 'id', other.orderIds)],
    mustNotContain: [other.name, ...other.orderIds],
    minSuccesses: 0, // acme finding nothing is the point
  }))
```

```
CheckFailure: orders.get returned text from mustNotContain: "Globex Ltd"

  input            {"id":"3f9d2c1b-7a6e-4d5c-8b4a-9e8f7d6c5b4a"}
  returned         {"tenant":"globex","customer":"Globex Ltd","total":900}
```

For an endpoint, the report says where it turned up: `found in  its x-customer header`, or `the body`. Sequences take `mustNotContain` too.

## Seeing what it sends

```ts
import { fc, zz } from 'zodzilla'

console.log(fc.sample(zz.valid(CreateOrder), 5)) // good bodies
console.log(fc.sample(zz.invalid(CreateOrder), 5).map((bad) => bad.value)) // bad ones
```

`zz.valid`, `zz.parsed` and `zz.invalid` are fast-check arbitraries, so if you already write property tests, for example with [@fast-check/vitest](https://www.npmjs.com/package/@fast-check/vitest), you can use them directly. If you do use `@fast-check/vitest`, set `numRuns` per check rather than globally with `fc.configureGlobal`, which makes its plain `test()` run every test body that many times.

## Speed

Measured with `pnpm bench` on an Apple M5 Max with Node 24. All figures are per second.

| Schema | What's in it                                                             | Good values | Bad values |
| ------ | ------------------------------------------------------------------------ | ----------- | ---------- |
| User   | A UUID, an email, a name, an age and up to 5 tags                        | 128k        | 91k        |
| Order  | Up to 20 line items, each a price and a quantity, and an optional coupon | 166k        | 95k        |
| Event  | A v4 UUID, an ISO datetime, an IPv4 address and an enum                  | 191k        | 132k       |
| Tree   | A name and child trees, nested up to 5 deep                              | 117k        | 107k       |

| Check                                                                         | Per second   |
| ----------------------------------------------------------------------------- | ------------ |
| `zz.checkRoute` on a Hono endpoint that uses `zValidator`, with an Order body | 37k requests |
| `zz.check` on a function that parses an Order                                 | 89k calls    |

A check makes 200 values, which takes about 2 milliseconds, so how long one takes comes down to your own code. The endpoint figure includes Hono's routing, `zValidator`, and building each `Request` and `Response`.

GitHub's CI runners come in at roughly a third to two thirds of these figures, and vary from run to run. Every CI run prints its own in the Benchmark step.

## Reference

|                                                               |                                                                                                                                                            |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `zz.checkRoute(handler, options)`                             | Check an endpoint                                                                                                                                          |
| `zz.check(fn, options)`                                       | Check a function                                                                                                                                           |
| `zz.trpc(procedure, options)`                                 | Check a tRPC procedure through a caller                                                                                                                    |
| `zz.suite(endpoints, options)`                                | Check every endpoint of an app. See [Fuzz a whole app](#fuzz-a-whole-app)                                                                                  |
| `zz.flow(name, define)`                                       | A journey of calls, where later ones use what earlier ones returned. See [Flows](#flows)                                                                   |
| `zz.checkFlow(flow, options)`                                 | Check a flow                                                                                                                                               |
| `zz.checkChains(endpoints, options)`                          | Check random chains of calls, worked out from names. See [Chains](#chains)                                                                                 |
| `zz.isId(key, value)`                                         | The default rule for which values in what a call returns are ids, for the [id pool](#ids-with-no-setup)                                                    |
| `view(options)`                                               | From `zodzilla/view`: a page that shows flows live as they're checked. See [Watching flows live](#watching-flows-live)                                     |
| `zz.endpoint(name, input, call)`                              | An endpoint for a flow or a suite, that knows what `call` returns                                                                                          |
| `zz.gen(arbitrary)`                                           | A field of a step's input, made by a fast-check arbitrary                                                                                                  |
| `zz.flowFromSpec(spec, endpoints)`, `zz.flowSpecToCode(spec)` | A flow from plain data, as `zodzilla/view`'s editor makes it, and the same as code                                                                         |
| `zz.planFlow(flow, options)`                                  | Plans for runs of a flow, as plain data, from a fast-check arbitrary                                                                                       |
| `zz.runPlan(plan, execute)`                                   | Run a plan with your own `execute`, and get a record of each step                                                                                          |
| `zz.planToJson(plans)`, `zz.planFromJson(text)`               | Write and read plans as JSON                                                                                                                               |
| `fromTrpc(router, options)`                                   | From `zodzilla/trpc`: an endpoint for every procedure of a tRPC router. See [A whole tRPC app](#a-whole-trpc-app)                                          |
| `fromOpenApi(document, options)`                              | From `zodzilla/openapi`: an endpoint for every operation in an OpenAPI 3 document. See [An app with an OpenAPI document](#an-app-with-an-openapi-document) |
| `zz.classify(outcome)`                                        | The default way a suite sorts a call: `success`, `denied`, `not-found`, `invalid`, `refused` or `crash`                                                    |
| `zz.idLike`                                                   | The default rule for which fields take the victim's ids, to build on                                                                                       |
| `zz.sequence(options)`                                        | Check random runs of calls, with ids from earlier calls fed into later ones                                                                                |
| `zz.step(fn, options)`                                        | A step for `zz.sequence` that calls a function or tRPC procedure                                                                                           |
| `zz.request(handler, options)`                                | A step for `zz.sequence` that sends a request to an endpoint                                                                                               |
| `zz.valid(schema)`                                            | Generates values the schema accepts                                                                                                                        |
| `zz.parsed(schema)`                                           | Generates what `schema.parse` returns for them                                                                                                             |
| `zz.invalid(schema)`                                          | Generates `{ value, path, issues }`: values that break one rule, where, and what Zod says                                                                  |
| `zz.override(schema, arbitrary)`                              | An entry for `overrides`. `schema` can also be a function `(schema, path) => boolean`                                                                      |
| `zz.mixIn(schema, values)`                                    | An entry for `overrides` that mixes `values` into what zodzilla makes, half the time or `{ share }`                                                        |
| `zz.rawBody(text)`                                            | A request body that isn't JSON, for `examples`                                                                                                             |
| `zz.jsonQuery(name)`                                          | `encodeQuery` and `decodeQuery` for a query that's JSON in one field, like tRPC's `?input=`                                                                |
| `zz.serve(app)`                                               | Starts a Node server, like an Express app, and gives `{ handler, url, close }`                                                                             |
| `zz.describeSchema(schema)`                                   | A few words on what a schema is, as zodzilla's messages put it                                                                                             |
| `fc`                                                          | fast-check                                                                                                                                                 |

A check that passes resolves to its counts (see [When good requests get turned away](#when-good-requests-get-turned-away)). A failed check throws a `CheckFailure`, with `pass` (like `'valid'`, `'invalid'`, `'auth'` or `'flow'`), `input`, `replay`, `thrown` and `failures` alongside the report. Every name is also exported on its own (`import { checkRoute } from 'zodzilla'`), but `zz` stops names like `check` clashing with yours.

Every check and generator also takes `overrides`, `extraKeys` (add unknown fields to some objects, default `true`), `maxRejections` (how many made-up values a strict rule can turn down in a row before zodzilla gives up, default 1000) and `maxDepth` (how deep `z.lazy` schemas nest, default 5).

## Development

```sh
nix develop      # or direnv allow
pnpm install
pnpm test
pnpm typecheck
pnpm bench       # values generated, checks run and Zod parses per second
pnpm test:e2e    # zodzilla/view in Chrome: end-to-end, and snapshots of every page
```

`pnpm test:e2e` drives the installed Google Chrome, or the one `ZODZILLA_CHROME` points to. Its snapshot tests feed the page the same events every time, and check each page's structure, as its accessibility tree has it, and how it looks, against a screenshot for your platform. When a change to the page is meant, `pnpm test:e2e:update` writes new snapshots and screenshots. Look at them before checking them in. A failing screenshot leaves the new one and a diff in `test/e2e/__screenshots__/failed/`.

To release a new version, see [RELEASING.md](RELEASING.md).
