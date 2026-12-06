import http from 'node:http'
import { request as httpsRequest } from 'node:https'
import { Hono } from 'hono'
import { afterEach, describe, expect, test, vi } from 'vitest'
import * as z from 'zod'
import { CheckFailure, type Endpoint, zz } from '../src/index.js'

/** The CheckFailure a run ends with */
async function failure(run: Promise<unknown>): Promise<CheckFailure> {
  const error = await run.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(CheckFailure)
  return error as CheckFailure
}

const Lookup = z.object({ id: z.string() })

// Stands in for the network, so a test can tell whether a request got out
const sent: string[] = []
afterEach(() => {
  sent.length = 0
  vi.unstubAllGlobals()
})
const network = () =>
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    sent.push(String(input instanceof Request ? input.url : input))
    return new Response('{}')
  })

/** An endpoint that looks the id up with a vendor's API, with whichever client */
const vendor = (call: (id: string) => unknown): Endpoint => ({
  name: 'orders.enrich',
  input: Lookup,
  call: async (input) => {
    const { id } = Lookup.parse(input)
    try {
      await call(id)
    } catch {
      // A client that swallows its errors still gets caught
    }
    return id
  },
})

describe('the offline guard', () => {
  test('in a suite, stops fetch reaching another host, and reports the attempt', async () => {
    network()
    const error = await failure(zz.suite([vendor((id) => fetch(`https://api.vendor.com/orders/${id}`))]))
    expect(error.message).toMatch(/\norders\.enrich tried to reach api\.vendor\.com\n\n {2}input +\{"id":""\}\n/)
    expect(sent).toEqual([])
  })

  test('stops http.request and https.request, imported either way', async () => {
    const viaModule = await failure(
      zz.suite([vendor(() => http.request({ host: 'api.vendor.com', path: '/' }).end())], { numRuns: 5 }),
    )
    expect(viaModule.message).toMatch(/tried to reach api\.vendor\.com/)
    const viaNamed = await failure(
      zz.suite([vendor(() => httpsRequest('https://payments.example.org/charge').end())], { numRuns: 5 }),
    )
    expect(viaNamed.message).toMatch(/tried to reach payments\.example\.org/)
  })

  test('lets loopback and allowHosts through', async () => {
    network()
    await zz.suite(
      [
        vendor(async (id) => {
          await fetch(`http://127.0.0.1:9/${id}`)
          await fetch(`http://localhost:9/${id}`)
          await fetch(`https://api.vendor.com/${id}`)
        }),
      ],
      { numRuns: 5, allowHosts: ['api.vendor.com'] },
    )
    expect(sent.some((url) => url.startsWith('https://api.vendor.com/'))).toBe(true)
  })

  test('puts everything back afterwards, even when the suite fails', async () => {
    network()
    const before = { fetch: globalThis.fetch, request: http.request }
    await failure(zz.suite([vendor((id) => fetch(`https://api.vendor.com/${id}`))], { numRuns: 5 }))
    expect(globalThis.fetch).toBe(before.fetch)
    expect(http.request).toBe(before.request)
  })

  test('is off unless asked for in zz.check, and on with offline: true', async () => {
    network()
    const enrich = async (raw: unknown) => {
      const { id } = Lookup.parse(raw)
      await fetch(`https://api.vendor.com/orders/${id}`)
      return id
    }
    await zz.check(enrich, { input: Lookup, numRuns: 5 })
    expect(sent.length).toBeGreaterThan(0)
    sent.length = 0
    const error = await failure(zz.check(enrich, { input: Lookup, offline: true }))
    expect(error.message).toMatch(/^enrich tried to reach api\.vendor\.com\n/)
    expect(sent).toEqual([])
  })

  test('works in zz.checkRoute with offline: true', async () => {
    network()
    const app = new Hono().post('/orders', async (c) => {
      await fetch('https://hooks.example.net/new-order').catch(() => undefined)
      return c.json({}, 201)
    })
    const error = await failure(
      zz.checkRoute(app.fetch, { method: 'POST', path: '/orders', body: Lookup, offline: true, rejectStatus: [201] }),
    )
    expect(error.message).toMatch(/^POST \/orders tried to reach hooks\.example\.net\n/)
  })
})
