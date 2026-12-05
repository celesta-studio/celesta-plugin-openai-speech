import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // `pnpm test` type-checks the tests first (test/tsconfig.json).
    include: ['test/**/*.test.mts'],
    environment: 'node',
  },
});
