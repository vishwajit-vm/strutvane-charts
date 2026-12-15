import { defineConfig } from 'vitest/config'

// Integration tests against real MySQL 8.4 and PostgreSQL 18 servers in throwaway containers
// (started and removed by each test file; no Docker files are written, ADR-0006). Run with
// `npm run test:integration`; CI runs it in the `integration` job on Linux.
export default defineConfig({
  test: {
    include: ['test/integration/**/*.test.ts'],
    environment: 'node',
    testTimeout: 60_000,
    hookTimeout: 240_000,
    passWithNoTests: false,
    allowOnly: false,
    fileParallelism: false,
  },
})
