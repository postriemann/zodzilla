import { initTRPC, TRPCError } from '@trpc/server'
import { fetchRequestHandler } from '@trpc/server/adapters/fetch'
import { describe, expect, onTestFinished, test, vi } from 'vitest'
import * as z from 'zod'
import { CheckFailure, zz } from '../src/index.js'

const t = initTRPC.create()

const CreateOrder = z.object({
  items: z
    .array(z.object({ sku: z.string(), qty: z.int().min(1) }))
    .min(1)
    .max(20),
  coupon: z.string().optional(),
})
const FindOrder = z.object({ id: z.string() })

const appRouter = t.router({
  orders: t.router({
    create: t.procedure.input(CreateOrder).mutation(({ input }) => ({ units: input.items.length })),
    // A crash on any order without a coupon
    createWithCoupon: t.procedure.input(CreateOrder).mutation(({ input }) => ({ code: input.coupon!.toUpperCase() })),
    find: t.procedure.input(FindOrder).query(({ input }) => {
      if (input.id !== 'ord_1') throw new TRPCError({ code: 'NOT_FOUND' })
      return { id: input.id }
    }),
  }),
})

const caller = t.createCallerFactory(appRouter)({})

// Lets procedures throw their own errors on good input, but not crashes, which tRPC hands back as INTERNAL_SERVER_ERROR
const procedureErrors = (e: unknown) => e instanceof TRPCError && e.code !== 'INTERNAL_SERVER_ERROR'

/** The CheckFailure a check run ends with */
async function failure(run: Promise<unknown>): Promise<CheckFailure> {
  const error = await run.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(CheckFailure)
  return error as CheckFailure
}

describe('tRPC through a caller', () => {
  test('a procedure that handles every order passes, with bad input rejected by tRPC', async () => {
    // tRPC rejects bad input with a BAD_REQUEST caused by the ZodError, which check expects by default
    await zz.check(caller.orders.create, { input: CreateOrder })
  })

  test('queries work too, with their own errors allowed', async () => {
    const error = await failure(zz.check(caller.orders.find, { input: FindOrder }))
    expect(error.message).toMatch(/^orders\.find threw on valid input\n/)
    await zz.check(caller.orders.find, { input: FindOrder, allowErrors: procedureErrors })
  })

  test('a crash is still reported when procedure errors are allowed', async () => {
    const error = await failure(
      zz.check(caller.orders.createWithCoupon, { input: CreateOrder, allowErrors: procedureErrors }),
    )
    // Named after the procedure, not tRPC's proxy
    expect(error.message).toMatch(/^orders\.createWithCoupon threw on valid input\n/)
    // tRPC wraps the crash, so the report shows both
    expect(error.message).toMatch(
      /Thrown by orders\.createWithCoupon: TRPCError \[INTERNAL_SERVER_ERROR\] <- TypeError: Cannot read properties of undefined/,
    )
    expect((error.thrown as TRPCError).code).toBe('INTERNAL_SERVER_ERROR')
    // tRPC copies the crash's stack onto its error, so the report points at the procedure
    const firstFrame = error.stack?.split('\n').find((line) => /^\s+at /.test(line))
    expect(firstFrame).toMatch(/trpc\.test\.ts/)
  })
})

describe('zz.trpc', () => {
  const r = initTRPC.create()
  const Rename = z.object({ id: z.string(), name: z.string().max(40) })
  const router = r.router({
    orders: r.router({
      create: r.procedure.input(CreateOrder).mutation(({ input }) => ({ units: input.items.length })),
      // Its own errors on some valid input, which zz.trpc allows without being told
      reserve: r.procedure.input(CreateOrder).mutation(({ input }) => {
        if (input.coupon !== undefined) throw new TRPCError({ code: 'CONFLICT', message: 'coupons are sold out' })
        return { units: input.items.length }
      }),
      createWithCoupon: r.procedure.input(CreateOrder).mutation(({ input }) => ({ code: input.coupon!.toUpperCase() })),
      // A role check that reads the raw input before tRPC validates it
      rename: r.procedure
        .use(async ({ getRawInput, next }) => {
          const raw = (await getRawInput()) as { id?: unknown }
          if (typeof raw?.id !== 'string') throw new TRPCError({ code: 'FORBIDDEN' })
          return next()
        })
        .input(Rename)
        .mutation(({ input }) => input),
      // The same, but it crashes on input that isn't an object
      renameCrashing: r.procedure
        .use(async ({ getRawInput, next }) => {
          const raw = (await getRawInput()) as { id: string }
          if (raw.id.length > 100) throw new TRPCError({ code: 'FORBIDDEN' })
          return next()
        })
        .input(Rename)
        .mutation(({ input }) => input),
    }),
  })
  const call = r.createCallerFactory(router)({})

  test("allows a procedure's own errors, and expects tRPC's BAD_REQUEST for bad input", async () => {
    await zz.trpc(call.orders.create, { input: CreateOrder })
    const stats = await zz.trpc(call.orders.reserve, { input: CreateOrder })
    expect(stats.valid.refused['TRPCError [CONFLICT]']).toBeGreaterThan(0)
    expect(stats.invalid.rejected).toEqual({ 'TRPCError [BAD_REQUEST]': stats.invalid.runs })
  })

  test('reports a crash, named after the procedure', async () => {
    const error = await failure(zz.trpc(call.orders.createWithCoupon, { input: CreateOrder }))
    expect(error.message).toMatch(/^orders\.createWithCoupon threw on valid input\n/)
  })

  test("a middleware that turns bad input away first needs rejects: 'throws'", async () => {
    const error = await failure(zz.trpc(call.orders.rename, { input: Rename }))
    expect(error.message).toMatch(/^orders\.rename threw on invalid input, but not a ZodError\. .*rejects: 'throws'/)
    await zz.trpc(call.orders.rename, { input: Rename, rejects: 'throws' })
  })

  test("but a crash in one is still a crash under rejects: 'throws'", async () => {
    const error = await failure(zz.trpc(call.orders.renameCrashing, { input: Rename, rejects: 'throws' }))
    expect(error.message).toMatch(/^orders\.renameCrashing crashed on invalid input instead of rejecting it\n/)
  })

  test('takes the usual check options', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    onTestFinished(() => warn.mockRestore())
    const conflict = (e: unknown) => e instanceof TRPCError && e.code === 'CONFLICT'
    const examples = [{ items: [{ sku: 'a', qty: 1 }], coupon: 'SPRING' }]
    const stats = await zz.trpc(call.orders.reserve, {
      input: CreateOrder,
      allowErrors: conflict,
      examples,
      numRuns: 5,
    })
    // fast-check counts examples among the runs. This one has a coupon, so it's refused
    expect(stats.valid.runs).toBe(5)
    expect(stats.valid.refused['TRPCError [CONFLICT]']).toBeGreaterThanOrEqual(1)
  })
})

describe('tRPC over HTTP', () => {
  const handler = (req: Request) =>
    fetchRequestHandler({
      endpoint: '/trpc',
      req,
      router: appRouter,
      createContext: () => ({}),
      onError: ({ error }) => console.error(error),
    })

  test('a mutation that handles every order passes, including broken JSON', async () => {
    const Created = z.object({ result: z.object({ data: z.object({ units: z.int() }) }) })
    await zz.checkRoute(handler, { method: 'POST', path: '/trpc/orders.create', body: CreateOrder, response: Created })
  })

  test('a crash is reported with the line it happened on, via onError', async () => {
    const error = await failure(
      zz.checkRoute(handler, { method: 'POST', path: '/trpc/orders.createWithCoupon', body: CreateOrder }),
    )
    expect(error.message).toMatch(/^POST \/trpc\/orders\.createWithCoupon returned 500 for a valid body\n/)
    expect(error.message).toMatch(
      /\n\nLogged while handling it: TRPCError \[INTERNAL_SERVER_ERROR\] <- TypeError: Cannot read properties of undefined/,
    )
    const firstFrame = error.stack?.split('\n').find((line) => /^\s+at /.test(line))
    expect(firstFrame).toMatch(/trpc\.test\.ts/)
  })
})

describe('tRPC auth over HTTP', () => {
  interface Context {
    user: string | undefined
  }
  const a = initTRPC.context<Context>().create()
  const signedIn = a.procedure.use(({ ctx, next }) => {
    if (!ctx.user) throw new TRPCError({ code: 'UNAUTHORIZED' })
    return next({ ctx: { user: ctx.user } })
  })
  const router = a.router({
    orders: a.router({
      create: signedIn.input(CreateOrder).mutation(({ input }) => ({ units: input.items.length })),
      // Forgot the auth check
      createAnyway: a.procedure.input(CreateOrder).mutation(({ input }) => ({ units: input.items.length })),
    }),
  })
  const handler = (req: Request) =>
    fetchRequestHandler({
      endpoint: '/trpc',
      req,
      router,
      // Only this exact token signs anyone in
      createContext: () => ({ user: req.headers.get('authorization') === 'Bearer test-token' ? 'u1' : undefined }),
    })
  const auth = { headers: { authorization: 'Bearer test-token' } }

  test('a mutation that checks who is calling turns away missing and broken credentials', async () => {
    await zz.checkRoute(handler, { method: 'POST', path: '/trpc/orders.create', body: CreateOrder, auth })
  })

  test('one that forgot to check lets them in', async () => {
    const error = await failure(
      zz.checkRoute(handler, { method: 'POST', path: '/trpc/orders.createAnyway', body: CreateOrder, auth }),
    )
    expect(error.message).toMatch(/^POST \/trpc\/orders\.createAnyway let in a request with no credentials\n/)
  })
})
