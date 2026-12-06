import { initTRPC, TRPCError } from '@trpc/server'
import { AddNote, type createApp, CreateOrder, GetNote, GetOrder, HttpError, UpdateOrder, type User } from './app'

// The same app as a tRPC router, as a tRPC app would usually be written: the signed-in user in the context, and
// the app's errors as tRPC's

const t = initTRPC.context<{ user: User }>().create()

// The app's 403 and 404 become tRPC's FORBIDDEN and NOT_FOUND
const asTrpcErrors = t.middleware(async ({ next }) => {
  const result = await next()
  if (!result.ok && result.error.cause instanceof HttpError) {
    const { status, message } = result.error.cause
    throw new TRPCError({ code: status === 403 ? 'FORBIDDEN' : 'NOT_FOUND', message, cause: result.error.cause })
  }
  return result
})
const procedure = t.procedure.use(asTrpcErrors)

export function routerFor(app: ReturnType<typeof createApp>) {
  return t.router({
    orders: t.router({
      create: procedure.input(CreateOrder).mutation(({ input, ctx }) => app.api.createOrder(input, ctx.user)),
      get: procedure.input(GetOrder).query(({ input, ctx }) => app.api.getOrder(input, ctx.user)),
      update: procedure.input(UpdateOrder).mutation(({ input, ctx }) => app.api.updateOrder(input, ctx.user)),
    }),
    notes: t.router({
      add: procedure.input(AddNote).mutation(({ input, ctx }) => app.api.addNote(input, ctx.user)),
      get: procedure.input(GetNote).query(({ input, ctx }) => app.api.getNote(input, ctx.user)),
    }),
  })
}
