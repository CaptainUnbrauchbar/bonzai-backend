import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Some tests replay whole printer recordings or build multi-megabyte archives; under the full parallel run
    // on a busy machine they need more than Vitest's 5 s default. A hang still fails, just later.
    testTimeout: 20_000,
  },
});
