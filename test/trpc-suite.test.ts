import { initTRPC, TRPCError } from '@trpc/server'
import { describe, expect, onTestFinished, test, vi } from 'vitest'
import * as z from 'zod'
import { fromTrpc } from '../src/adapters/trpc.js'
import { CheckFailure, zz } from '../src/index.js'

/** The CheckFailure a suite run ends with */
async function failure(run: Promise<unknown>): Promise<CheckFailure> {
  const error = await run.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(CheckFailure)
  return error as CheckFailure
}

const warnings = () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  onTestFinished(() => warn.mockRestore())
  return warn
}

interface Context {
  user?: { id: string; role: 'admin' | 'member' }
}

function shop() {
  const t = initTRPC.context<Context>().create()
  const signedIn = t.procedure.use(({ ctx, next }) => {
    if (!ctx.user) throw new TRPCError({ code: 'UNAUTHORIZED' })
    return next({ ctx: { user: ctx.user } })
  })
  const admin = signedIn.use(({ ctx, next }) => {
    if (ctx.user.role !== 'admin') throw new TRPCError({ code: 'FORBIDDEN' })
    return next()
  })
  // Every order procedure takes the shop it's for, merged with its own input
  const inShop = signedIn.input(z.object({ shopId: z.string().min(1) }))
  const orders = new Map<string, { qty: number }>()
  const router = t.router({
    orders: t.router({
      create: inShop.input(z.object({ qty: z.int().min(1).max(10) })).mutation(({ input }) => {
        const id = `ord_${orders.size + 1}`
        orders.set(id, { qty: input.qty })
        return { id }
      }),
      get: inShop.input(z.object({ id: z.string() })).query(({ input }) => {
        const order = orders.get(input.id)
        if (!order) throw new TRPCError({ code: 'NOT_FOUND' })
        return order
      }),
      // A planted crash: any note at all
      note: inShop
        .input(z.object({ id: z.string(), note: z.string().optional() }))
        .mutation(({ input }) => ({ note: input.note!.trim() })),
      purge: admin.mutation(() => orders.clear()),
      watch: signedIn.subscription(async function* () {}),
      // Not a Zod schema, so zodzilla can't make input for it
      legacy: signedIn.input((raw: unknown) => raw as { anything: true }).mutation(() => 'ok'),
    }),
    health: t.procedure.query(() => 'ok'),
  })
  return { router, orders }
}

const actors: Record<string, Context> = {
  admin: { user: { id: 'u1', role: 'admin' } },
  member: { user: { id: 'u2', role: 'member' } },
  anonymous: {},
}

describe('fromTrpc', () => {
  test('finds every Zod procedure, merges chained inputs, and skips the rest with a warning', () => {
    const warn = warnings()
    const endpoints = fromTrpc(shop().router)
    expect(endpoints.map((e) => [e.name, e.kind])).toEqual([
      ['orders.create', 'write'],
      ['orders.get', 'read'],
      ['orders.note', 'write'],
      ['orders.purge', 'write'],
      ['health', 'read'],
    ])
    const create = endpoints[0]!
    expect(z.safeParse(create.input, { shopId: 's', qty: 2 }).success).toBe(true)
    expect(z.safeParse(create.input, { qty: 2 }).success).toBe(false)
    expect(String(warn.mock.calls[0]?.[0])).toMatch(
      /fromTrpc skipped 2 procedures: orders\.watch \(a subscription\), orders\.legacy \(its input isn't a Zod schema\)/,
    )
  })

  test('calls each procedure as the actor, with its context, and reads tRPC errors', async () => {
    warnings()
    const endpoints = fromTrpc(shop().router).filter((e) => e.name !== 'orders.note')
    const report = await zz.suite(endpoints, {
      actors,
      access: (endpoint, actor) =>
        actor === 'anonymous' && endpoint.name !== 'health'
          ? 'denied'
          : endpoint.name === 'orders.purge'
            ? actor === 'admin'
              ? 'allowed'
              : 'denied'
            : 'any',
      numRuns: 30,
    })
    const get = report.endpoints.find((e) => e.name === 'orders.get')!
    expect(get.outcomes.admin!.notFound).toBe(30)
    expect(get.outcomes.anonymous!.denied).toBe(30)
    const purge = report.endpoints.find((e) => e.name === 'orders.purge')!
    expect(purge.outcomes.member!.denied).toBe(30)
  })

  test('finds a crash, named by its path', async () => {
    warnings()
    const error = await failure(zz.suite(fromTrpc(shop().router), { actors }))
    expect(error.message).toMatch(/\norders\.note crashed on valid input, as (admin|member)\n/)
    expect(error.message).toMatch(/TRPCError \[INTERNAL_SERVER_ERROR\] <- TypeError/)
  })

  test('takes a call of your own, and a filter', async () => {
    warnings()
    const { router } = shop()
    const seen: string[] = []
    const endpoints = fromTrpc(router, {
      include: (path) => path === 'health',
      call: (path, input, actor) => {
        seen.push(`${actor.name} ${path}`)
        return 'ok'
      },
    })
    await zz.suite(endpoints, { numRuns: 1 })
    expect(endpoints.map((e) => e.name)).toEqual(['health'])
    expect(seen).toEqual(['anyone health'])
  })

  test('says what it needs from something that isn’t a tRPC router', () => {
    expect(() => fromTrpc({} as never)).toThrow(/fromTrpc needs a tRPC router: one with _def\.procedures/)
  })
})
