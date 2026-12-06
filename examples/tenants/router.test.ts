import { test } from 'vitest'
import { zz } from 'zodzilla'
import { fromTrpc } from 'zodzilla/trpc'
import { createApp } from './src/app'
import { routerFor } from './src/router'

/**
 * Every procedure of the tRPC router, as three users, with acme attacking globex. The three things to write are
 * the users' contexts, a seed, and a snapshot of globex's data
 */
function check(planted: boolean) {
  const app = createApp({ planted })
  let globex = app.seed()
  return zz.suite(fromTrpc(routerFor(app)), {
    actors: {
      'acme-admin': { user: { tenant: 'acme', role: 'admin' } },
      'acme-viewer': { user: { tenant: 'acme', role: 'viewer' } },
      'globex-admin': { user: { tenant: 'globex', role: 'admin' } },
    },
    access: (endpoint, actor) => (endpoint.kind === 'read' || actor.endsWith('admin') ? 'allowed' : 'denied'),
    isolation: {
      attacker: 'acme-admin',
      victim: 'globex-admin',
      seed: () => void (globex = app.seed()),
      snapshot: () => app.snapshot('globex'),
      secrets: () => globex.customers,
      foreignIds: () => [...globex.orderIds, ...globex.noteIds],
    },
  })
}

test('the router keeps tenants apart, checks who may write, and handles every order', () => check(false))

// The planted bugs, found through tRPC. Change test.fails to test to see zodzilla's report.
test.fails('the planted router leaks between tenants, lets viewers write, and crashes renaming', () => check(true))
