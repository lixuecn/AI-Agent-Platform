import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';
import { rootEnv } from '../../vitest.env.mjs';

const env = rootEnv();

// Nest 依赖 emitDecoratorMetadata，esbuild 不支持，改用 swc 转译
const plugins = [swc.vite({ module: { type: 'es6' } })];

export default defineConfig({
  test: {
    projects: [
      { plugins, test: { env, name: 'unit', include: ['test/**/*.spec.ts'] } },
      {
        plugins,
        test: {
          env,
          name: 'integration',
          include: ['test/**/*.int-spec.ts'],
          globalSetup: ['test/global-setup.ts'],
          fileParallelism: false,
          testTimeout: 20_000,
          hookTimeout: 30_000,
        },
      },
    ],
  },
});
