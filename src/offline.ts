/** Thrown, in place of making a request, for a host the check may not reach */
export class OfflineError extends Error {
  override name = 'OfflineError'

  constructor(readonly host: string) {
    super(`zodzilla stopped a request to ${host}: checks run offline. To let it through, add it to allowHosts`)
  }
}

const isLoopback = (host: string) =>
  host === 'localhost' ||
  host.endsWith('.localhost') ||
  /^127\.\d+\.\d+\.\d+$/.test(host) ||
  host === '::1' ||
  host === '[::1]' ||
  host === '0.0.0.0'

/** The host a fetch is for, if it can tell */
function fetchHost(input: unknown): string | undefined {
  try {
    const url = input instanceof Request ? input.url : String(input instanceof URL ? input.href : input)
    return new URL(url).hostname
  } catch {
    return undefined
  }
}

/** The host an http.request or https.request call is for: from its URL, or its options, or localhost */
function requestHost(args: unknown[]): string {
  const [first, second] = args
  const options = (typeof second === 'object' && second !== null ? second : first) as {
    hostname?: unknown
    host?: unknown
  }
  if (typeof first === 'string' || first instanceof URL) {
    const overridden = typeof second === 'object' && second !== null && (options.hostname || options.host)
    if (!overridden) return new URL(String(first)).hostname
  }
  if (typeof options?.hostname === 'string') return options.hostname
  if (typeof options?.host === 'string') return options.host.replace(/:\d+$/, '')
  return 'localhost'
}

type Patched = { target: Record<string, unknown>; key: string; original: unknown }

// Guards in force, innermost last. The functions are patched while there's at least one
const guards: Offline[] = []
let patched: Patched[] = []

/**
 * Stops fetch, http.request, http.get, https.request and https.get reaching any host but loopback and
 * allowHosts while it's in force, and keeps a list of the hosts code tried. It can't see raw sockets, child
 * processes, or clients that kept their own reference to those functions from before it started
 */
export class Offline {
  private tried: string[] = []
  private paused = 0

  private constructor(private readonly allowHosts: readonly string[]) {}

  static async start(allowHosts: readonly string[] = []): Promise<Offline> {
    const guard = new Offline(allowHosts)
    if (!guards.length) await patch()
    guards.push(guard)
    return guard
  }

  async stop() {
    const at = guards.indexOf(this)
    if (at !== -1) guards.splice(at, 1)
    if (!guards.length) await unpatch()
  }

  /** The hosts code tried to reach since the last time this was asked */
  take(): string[] {
    const tried = [...new Set(this.tried)]
    this.tried = []
    return tried
  }

  /** Runs `fn` with nothing stopped, for setup that isn't the code under test, like seeding a database */
  async outside<T>(fn: () => T | Promise<T>): Promise<T> {
    this.paused++
    try {
      return await fn()
    } finally {
      this.paused--
    }
  }

  /** Whether a request may go to `host`, noting it down if not */
  allows(host: string): boolean {
    if (this.paused || isLoopback(host) || this.allowHosts.includes(host)) return true
    this.tried.push(host)
    return false
  }
}

const current = () => guards.at(-1)

async function patch() {
  const [{ default: http }, { default: https }, { syncBuiltinESMExports }] = await Promise.all([
    import('node:http'),
    import('node:https'),
    import('node:module'),
  ])
  const swap = (target: object, key: string, make: (original: never) => unknown) => {
    const original = (target as Record<string, unknown>)[key]
    if (typeof original !== 'function') return
    patched.push({ target: target as Record<string, unknown>, key, original })
    ;(target as Record<string, unknown>)[key] = make(original as never)
  }
  swap(globalThis, 'fetch', (original: typeof fetch) => (input: RequestInfo | URL, init?: RequestInit) => {
    const host = fetchHost(input)
    if (host !== undefined && !current()?.allows(host)) return Promise.reject(new OfflineError(host))
    return original(input, init)
  })
  for (const module of [http, https]) {
    for (const key of ['request', 'get']) {
      swap(
        module,
        key,
        (original: (...args: unknown[]) => unknown) =>
          function (this: unknown, ...args: unknown[]) {
            const host = requestHost(args)
            if (!current()?.allows(host)) throw new OfflineError(host)
            return original.apply(this, args)
          },
      )
    }
  }
  // Named imports of node:http and node:https are bindings of their own, which this brings up to date
  syncBuiltinESMExports()
}

async function unpatch() {
  for (const { target, key, original } of patched.reverse()) target[key] = original
  patched = []
  const { syncBuiltinESMExports } = await import('node:module')
  syncBuiltinESMExports()
}
