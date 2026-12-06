import type { RequestListener, Server } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface Served {
  /** A fetch-style handler for checkRoute: it sends each Request to the server, and returns what the server sends back */
  handler: (request: Request) => Promise<Response>
  /** Where the server listens, like http://127.0.0.1:53124 */
  url: string
  /** Stops the server */
  close: () => Promise<void>
}

/**
 * Starts a server on a free port on 127.0.0.1, for frameworks whose handlers don't take a Request, like Express
 * (pass the app) or Fastify (pass app.server, after app.ready()). The server runs in this process, so checkRoute
 * still catches what it logs
 */
export async function serve(app: RequestListener | Server): Promise<Served> {
  // Imported here, so zodzilla still loads where there's no node:http
  const server = typeof app === 'function' ? (await import('node:http')).createServer(app) : app
  if (!server.listening) {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
  }
  const { address, port } = server.address() as AddressInfo
  const url = `http://${address.includes(':') ? `[${address}]` : address}:${port}`
  return {
    url,
    handler: async (request) => {
      const { pathname, search } = new URL(request.url)
      const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.arrayBuffer()
      // Redirects come back as they are, for checkRoute to judge, rather than being followed
      return fetch(`${url}${pathname}${search}`, {
        method: request.method,
        headers: request.headers,
        body,
        redirect: 'manual',
      })
    },
    close: () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  }
}
