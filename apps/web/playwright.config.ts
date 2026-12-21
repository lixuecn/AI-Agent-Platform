import { randomBytes } from 'node:crypto';
import { defineConfig, devices } from '@playwright/test';
import { rootEnv } from '../../vitest.env.mjs';
import { VERIFICATION_STUB_FILE } from './e2e/verification-stub';

const env = rootEnv();
const API_PORT = 3100;
const WEB_PORT = 4173;
/** 09 接口测试：另起一组允许本地 http 地址的 API/web（AGENT_ALLOW_INSECURE_ENDPOINTS），其余用例仍按生产规则。 */
export const INSECURE_API_PORT = 3101;
export const INSECURE_WEB_PORT = 4174;
/** 05 示例服务（mock 模式），供接口测试真实调用。 */
export const PROVIDER_PORT = 3105;
export const PROVIDER_TOKEN = 'e2e-provider-token-0123456789';
// 每次运行随机生成测试主密钥（不是真实密钥，也不写入仓库）
process.env.E2E_CREDENTIALS_MASTER_KEY ??= randomBytes(32).toString('base64');

/** E2E：API 使用测试库监听 3100，web 以 vite preview 运行并把 /api 代理到 3100（01 DES-008）。 */
export default defineConfig({
  testDir: 'e2e',
  globalSetup: './e2e/global-setup.ts',
  fullyParallel: false,
  retries: process.env.CI ? 1 : 0,
  reporter: [['list']],
  use: { baseURL: `http://localhost:${WEB_PORT}`, trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: 'node dist/main.js',
      cwd: '../api',
      url: `http://localhost:${API_PORT}/api/v1/health`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        ...env,
        NODE_ENV: 'test',
        PORT: String(API_PORT),
        LOG_LEVEL: 'warn',
        DATABASE_URL: env.DATABASE_URL_TEST ?? '',
        STORAGE_LOCAL_DIR: '../../.local/e2e-storage',
        MAIL_TRANSPORT: 'log',
        REDIS_URL: env.REDIS_URL_TEST ?? '',
        CREDENTIALS_MASTER_KEY: process.env.E2E_CREDENTIALS_MASTER_KEY,
        VERIFICATION_STUB_FILE,
      },
    },
    {
      command: 'node dist/main.js',
      cwd: '../api',
      url: `http://localhost:${INSECURE_API_PORT}/api/v1/health`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        ...env,
        NODE_ENV: 'test',
        PORT: String(INSECURE_API_PORT),
        LOG_LEVEL: 'warn',
        DATABASE_URL: env.DATABASE_URL_TEST ?? '',
        STORAGE_LOCAL_DIR: '../../.local/e2e-storage',
        MAIL_TRANSPORT: 'log',
        REDIS_URL: env.REDIS_URL_TEST ?? '',
        CREDENTIALS_MASTER_KEY: process.env.E2E_CREDENTIALS_MASTER_KEY,
        VERIFICATION_STUB_FILE,
        AGENT_ALLOW_INSECURE_ENDPOINTS: 'true',
      },
    },
    {
      command: `pnpm exec vite preview --port ${WEB_PORT} --strictPort`,
      url: `http://localhost:${WEB_PORT}`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: { VITE_API_PROXY_TARGET: `http://localhost:${API_PORT}` },
    },
    {
      command: `pnpm exec vite preview --port ${INSECURE_WEB_PORT} --strictPort --bypass-lock`,
      url: `http://localhost:${INSECURE_WEB_PORT}`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: { VITE_API_PROXY_TARGET: `http://localhost:${INSECURE_API_PORT}` },
    },
    {
      command:
        'node --disable-warning=ExperimentalWarning ../../agent-provider-service/src/server.mjs',
      url: `http://127.0.0.1:${PROVIDER_PORT}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: {
        AGENT_SERVICE_TOKEN: PROVIDER_TOKEN,
        PORT: String(PROVIDER_PORT),
        HOST: '127.0.0.1',
        DATA_DIR: '../../.local/e2e-provider',
        MOCK_IMAGE_DELAY_MS: '200',
      },
    },
  ],
});
