import * as z from 'zod'
import { type Schema, ZodzillaError } from '../internal.js'
import type { ActorRef, Endpoint } from '../suite.js'

/**
 * The parts of a tRPC v11 router fromTrpc reads. Matched by shape, so zodzilla doesn't depend on @trpc/server,
 * and any router from initTRPC fits
 */
export interface TrpcRouter {
  // A flat record of procedures by path at runtime, though tRPC types it as the router's nested shape
  _def: { procedures: object }
  createCaller?: (context: never) => unknown
}

interface TrpcProcedure {
  _def: { type: 'query' | 'mutation' | 'subscription'; inputs?: unknown[] }
}

export interface FromTrpcOptions {
  /**
   * The tRPC context to call procedures with, for each actor. Default: the actor's own context, so a suite's
   * `actors` can be tRPC contexts. Procedures are called through router.createCaller
   */
  context?: (actor: ActorRef) => unknown
  /** How to call a procedure as an actor, instead of through router.createCaller: by its path, like 'orders.create' */
  call?: (path: string, input: unknown, actor: ActorRef) => unknown
  /** Which procedures to check. Default: all of them, but subscriptions */
  include?: (path: string, type: 'query' | 'mutation') => boolean
}

const isZod = (value: unknown): value is Schema => typeof value === 'object' && value !== null && '_zod' in value

/**
 * An endpoint for every procedure of a tRPC router, for zz.suite. Queries are reads and mutations writes, and
 * tRPC's errors are read by their codes: UNAUTHORIZED and FORBIDDEN are denied, NOT_FOUND not found, a
 * BAD_REQUEST caused by a ZodError invalid, and INTERNAL_SERVER_ERROR a crash. Subscriptions, and procedures
 * whose input isn't a Zod schema, are left out with a warning that names them
 */
export function fromTrpc(router: TrpcRouter, options: FromTrpcOptions = {}): Endpoint[] {
  const procedures = (router as Partial<TrpcRouter>)?._def?.procedures
  if (!procedures) throw new ZodzillaError('fromTrpc needs a tRPC router: one with _def.procedures, as tRPC v11 makes')
  const call = options.call ?? callerFor(router, options.context ?? ((actor) => actor.context))
  const endpoints: Endpoint[] = []
  const skipped: string[] = []
  for (const [path, procedure] of Object.entries(procedures as Record<string, TrpcProcedure>)) {
    const { type, inputs = [] } = procedure._def
    if (type === 'subscription') {
      skipped.push(`${path} (a subscription)`)
      continue
    }
    if (options.include && !options.include(path, type)) continue
    if (!inputs.every(isZod)) {
      skipped.push(`${path} (its input isn't a Zod schema)`)
      continue
    }
    endpoints.push({
      name: path,
      input: merged(inputs),
      kind: type === 'query' ? 'read' : 'write',
      call: (input, actor) => call(path, input, actor),
    })
  }
  if (skipped.length) {
    console.warn(
      `zodzilla: fromTrpc skipped ${skipped.length} procedure${skipped.length === 1 ? '' : 's'}: ${skipped.join(', ')}`,
    )
  }
  return endpoints
}

/**
 * A procedure's inputs as one schema. Chained .input() calls each parse the same input, and tRPC merges what
 * they give, so objects merge into one. A procedure with no input takes anything, and ignores it
 */
function merged(inputs: Schema[]): Schema {
  if (!inputs.length) return z.unknown()
  const objects = inputs.every((input) => input instanceof z.ZodObject)
  if (objects) return (inputs as z.ZodObject[]).reduce((all, input) => all.extend(input.shape))
  return (inputs as z.ZodType[]).reduce((all, input) => z.intersection(all, input))
}

/** Calls a procedure by its path through router.createCaller, with the actor's tRPC context */
function callerFor(router: TrpcRouter, context: (actor: ActorRef) => unknown) {
  if (typeof router.createCaller !== 'function') {
    throw new ZodzillaError(
      "fromTrpc calls procedures through router.createCaller, which this router doesn't have. Pass call: " +
        '(path, input, actor) => … to call them your own way',
    )
  }
  const createCaller = router.createCaller.bind(router) as (context: unknown) => unknown
  return async (path: string, input: unknown, actor: ActorRef) => {
    let at = createCaller(await context(actor)) as Record<string, unknown>
    for (const key of path.split('.')) at = at[key] as Record<string, unknown>
    return (at as unknown as (input: unknown) => unknown)(input)
  }
}
