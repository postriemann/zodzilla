# Examples

Small apps in different frameworks, each with tests that use zodzilla. Every example has an endpoint that passes its check, and one with a bug on purpose that zodzilla finds.

| Example                | What it shows                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [hono](hono)           | `zz.checkRoute` on a Hono app that validates bodies and query strings with `zValidator`. The buggy endpoint reads its body without checking it                                                                                                                                                                                                                                                      |
| [elysia](elysia)       | `zz.checkRoute` on an Elysia app that validates with Zod. The buggy endpoint crashes on a coupon code nobody's set up                                                                                                                                                                                                                                                                               |
| [express](express)     | `zz.serve` and `zz.checkRoute` on an Express app, with an error handler that logs crashes. The buggy endpoint crashes on a coupon code nobody's set up                                                                                                                                                                                                                                              |
| [fastify](fastify)     | `zz.serve` and `zz.checkRoute` on a Fastify app, with an error handler that logs crashes. The buggy endpoint crashes on a coupon code nobody's set up                                                                                                                                                                                                                                               |
| [nextjs](nextjs)       | `zz.checkRoute` on App Router route handlers, called directly without starting Next. The buggy handler crashes on a body that isn't JSON                                                                                                                                                                                                                                                            |
| [trpc](trpc)           | `zz.trpc` on procedures through a caller, `zz.checkRoute` over HTTP through the fetch adapter, and `zz.suite` over every procedure with `zodzilla/trpc`. The buggy procedure crashes on a coupon code nobody's set up                                                                                                                                                                               |
| [auth](auth)           | `zz.checkRoute` with `auth` on a Hono app behind JWT auth: requests with missing or broken tokens must be turned away. The buggy endpoint forgot its auth middleware                                                                                                                                                                                                                                |
| [tenants](tenants)     | `zz.suite` over a whole app shared by two tenants, with actors, access rules, an isolation check and runs of calls. The planted app lets one tenant attach a note to another's order and read it back, lets viewers write, and crashes renaming an order, which only a run that creates one first reaches                                                                                           |
| [flows](flows)         | `zz.flow`, `zz.checkFlow` and `zz.checkChains` on an app shared by two tenants: a journey of calls, where later ones use what earlier ones made, and random chains of calls worked out from names. The planted app crashes opening a project shared with a viewer, which only creating then sharing a project reaches, lets another tenant read a document, and crashes updating a deleted document |
| [functions](functions) | `zz.check` on plain functions: errors that are part of how they work, a pinned example, parsed input and an output schema. The buggy function divides by zero                                                                                                                                                                                                                                       |

## Running them

From the root of the repo:

```sh
pnpm install
pnpm examples
```

That builds zodzilla, then typechecks and tests every example. To run just one, run `pnpm build` at the root, then `pnpm test` in the example's folder.

The buggy checks use `test.fails`, because zodzilla finding the bug is what they show. Change `test.fails` to `test` to see the report.

Each example is a package of its own, with zodzilla as a `workspace:*` dependency so it runs against the code in this repo. To use one outside the repo, copy its folder and change that dependency to the version on npm, like `"zodzilla": "^0.6.0"`.
