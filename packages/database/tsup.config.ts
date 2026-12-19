import { defineConfig } from 'tsup';

export default defineConfig((options) => ({
  entry: ['src/index.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  // watch 模式不清空 dist，避免依赖它的应用在重建瞬间找不到文件
  clean: !options.watch,
  sourcemap: true,
  target: 'node22',
  shims: true,
}));
