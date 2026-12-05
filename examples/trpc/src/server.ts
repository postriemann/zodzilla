import { fetchRequestHandler } from '@trpc/server/adapters/fetch'
import { appRouter } from './router'

export const handler = (req: Request) =>
  fetchRequestHandler({
    endpoint: '/trpc',
    req,
    router: appRouter,
    createContext: () => ({}),
    // tRPC doesn't log crashes itself. Logging them lets zodzilla's report show the line that crashed
    onError: ({ error }) => console.error(error),
  })
