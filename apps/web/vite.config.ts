import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { rootEnv } from '../../vitest.env.mjs';

// 读取仓库根目录 .env；进程环境变量优先（Playwright 通过它把代理指向测试 API）
const apiTarget = rootEnv().VITE_API_PROXY_TARGET ?? 'http://localhost:3000';

export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy: { '/api': { target: apiTarget, changeOrigin: false } } },
  preview: { port: 4173, proxy: { '/api': { target: apiTarget, changeOrigin: false } } },
});
