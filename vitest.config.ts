import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // The examples are packages of their own, with their own test runs
    include: ['test/**/*.test.ts'],
    setupFiles: ['./test/setup.ts'],
    // Generous, for `pnpm test:deep` on a slow CI runner
    testTimeout: 60_000,
  },
})
