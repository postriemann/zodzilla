import fc from 'fast-check'

// `pnpm test:deep` sets NUM_RUNS to run every property far more times than the default 100, to shake out rare failures
if (process.env.NUM_RUNS) fc.configureGlobal({ numRuns: Number(process.env.NUM_RUNS) })
