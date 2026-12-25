import { credentials } from '@agent-studio/database';
import { z } from 'zod';
import { REVIEW_LIMITS } from '@agent-studio/contracts';

const schema = z.object({
  METRICS_PORT: z.coerce.number().int().min(1).max(65535).optional(),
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
  /** 13 调用执行并发（每个 Worker 进程）；0 表示不消费该队列 */
  AGENT_DISPATCH_CONCURRENCY: z.coerce.number().int().min(0).default(5),
  AGENT_STATUS_CONCURRENCY: z.coerce.number().int().min(0).default(5),
  /** 14 产物下载入库并发 */
  ARTIFACT_INGEST_CONCURRENCY: z.coerce.number().int().min(0).default(2),
  /** 15 工作流推进并发 */
  WORKFLOW_CONTROL_CONCURRENCY: z.coerce.number().int().min(0).default(2),
  /** 16 验收后对账并发；0 表示不消费该队列 */
  SETTLEMENT_CONCURRENCY: z.coerce.number().int().min(0).default(1),
  /** 16 待验收提醒（小时）与超期转人工（天）；0 表示不运行该定时任务 */
  REVIEW_REMIND_HOURS: z.coerce.number().int().min(0).default(REVIEW_LIMITS.remindHours),
  REVIEW_ESCALATE_DAYS: z.coerce.number().int().min(1).default(REVIEW_LIMITS.escalateDays),
  /** 16 评分统计开关（测试环境可关闭） */
  RATING_ROLLUP_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  /** 08 凭据主密钥（与 API 相同）：调用时解密服务凭据；同时派生附件签名密钥 */
  CREDENTIALS_MASTER_KEY: z.string().min(1).optional(),
  /** 外部 Agent 可访问的平台 API 地址（附件短期读取地址的前缀） */
  PUBLIC_API_BASE_URL: z.string().url().default('http://localhost:3000/api/v1'),
  /** 对象存储（与 API 相同；本地驱动请使用绝对路径，保证 API 与 Worker 指向同一目录） */
  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  STORAGE_LOCAL_DIR: z.string().default('./storage-data'),
  S3_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().optional(),
  S3_BUCKET: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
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
  if (result.data.NODE_ENV === 'production') {
    if (result.data.AGENT_ALLOW_INSECURE_ENDPOINTS || source.VERIFICATION_STUB_FILE)
      throw Error('生产禁止 AGENT_ALLOW_INSECURE_ENDPOINTS 和 VERIFICATION_STUB_FILE');
    if (!result.data.PUBLIC_API_BASE_URL.startsWith('https://'))
      throw Error('生产 PUBLIC_API_BASE_URL 必须使用 HTTPS');
    if (!result.data.CREDENTIALS_MASTER_KEY) throw Error('生产需要 CREDENTIALS_MASTER_KEY');
    credentials.parseMasterKey(result.data.CREDENTIALS_MASTER_KEY);
  }
  return result.data;
}
