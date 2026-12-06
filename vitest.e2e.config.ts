import { defineConfig } from 'vitest/config'

// The view's end-to-end and snapshot tests, in Chrome: `pnpm test:e2e`. They're slower than the rest, so they
// run on their own, one file at a time, sharing nothing
export default defineConfig({
  test: {
    include: ['test/e2e/**/*.e2e.ts'],
    testTimeout: 90_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
})
