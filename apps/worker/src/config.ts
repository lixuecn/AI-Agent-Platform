import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  WORKER_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  WORKER_STARTUP_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  /** 与 API 相同：仅非生产环境可放行 http 与本地地址（09 SafeHttpClient 开发策略） */
  AGENT_ALLOW_INSECURE_ENDPOINTS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /** 0 表示不运行健康探测（单元测试等场景） */
  AGENT_HEALTH_CONCURRENCY: z.coerce.number().int().min(0).default(3),
});

export type WorkerConfig = z.infer<typeof schema>;

export function loadWorkerConfig(
  source: Record<string, string | undefined> = process.env,
): WorkerConfig {
  const result = schema.safeParse(source);
  if (!result.success) {
    const names = [...new Set(result.error.issues.map((i) => i.path.join('.')))];
    throw new Error(`环境变量缺失或格式错误：${names.join(', ')}`);
  }
  return result.data;
}
