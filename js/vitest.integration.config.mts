import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Needs CELESTA_CHECKOUT: a Celesta checkout after
    // `pnpm install && pnpm run build:runtime`.
    include: ['test-integration/**/*.test.mts'],
    environment: 'node',
    // Building the plugin and starting Celesta's CLI take a while.
    testTimeout: 180_000,
    hookTimeout: 180_000,
    fileParallelism: false,
  },
});
