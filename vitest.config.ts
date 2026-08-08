import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Real proof generation goes against the local devnet and is slow; never
    // run the same file's tests in parallel.
    fileParallelism: false,
    pool: 'forks',
    testTimeout: 1_200_000,
    hookTimeout: 1_200_000,
    // The chain-backed suite needs a wallet + a deployed contract; that setup
    // is scoped to the main describe block. Pure unit tests stay fast.
    maxWorkers: 1,
    minWorkers: 1,
  },
});