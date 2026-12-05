import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    setupFiles: ['./test/setup.ts'],
    // Generous, for `pnpm test:deep` on a slow CI runner
    testTimeout: 60_000,
  },
})
