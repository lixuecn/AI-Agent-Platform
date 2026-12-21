import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.{spec,int-spec}.ts'],
    testTimeout: 30_000,
  },
});
