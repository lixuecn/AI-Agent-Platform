import { defineConfig } from 'vitest/config';
import { rootEnv } from '../../vitest.env.mjs';

export default defineConfig({
  test: {
    env: rootEnv(),
    include: ['test/**/*.{spec,int-spec}.ts'],
    globalSetup: ['test/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
