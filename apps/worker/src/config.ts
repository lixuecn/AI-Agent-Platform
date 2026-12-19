import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  WORKER_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  WORKER_STARTUP_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
});

export type WorkerConfig = z.infer<typeof schema>;

export function loadWorkerConfig(source: Record<string, string | undefined> = process.env): WorkerConfig {
  const result = schema.safeParse(source);
  if (!result.success) {
    const names = [...new Set(result.error.issues.map((i) => i.path.join('.')))];
    throw new Error(`环境变量缺失或格式错误：${names.join(', ')}`);
  }
  return result.data;
}
