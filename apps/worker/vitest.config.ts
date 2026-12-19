import { defineConfig } from 'vitest/config';
import { rootEnv } from '../../vitest.env.mjs';

export default defineConfig({
  test: {
    env: rootEnv(),
    include: ['test/**/*.{spec,int-spec}.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    fileParallelism: false,
  },
});
