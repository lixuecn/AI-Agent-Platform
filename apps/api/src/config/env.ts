import { z } from 'zod';
import {
  AGENT_LIMITS,
  ASYNC_TIMEOUT_HARD_MAX_SECONDS,
  REVIEW_LIMITS,
} from '@agent-studio/contracts';
import { credentials } from '@agent-studio/database';
import { imageProviderEnvSchema } from '@agent-studio/tools';

/** 启动时校验的环境变量（01 REQ-002.06）。 */
export const envSchema = z.object({
  METRICS_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  STORAGE_LOCAL_DIR: z.string().default('./storage-data'),
  S3_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().optional(),
  S3_BUCKET: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  // 02 邮件与前端地址（重置密码链接）
  MAIL_TRANSPORT: z.enum(['log', 'smtp']).default('log'),
  SMTP_URL: z.string().url().optional(),
  MAIL_FROM: z.string().default('Agent Studio <no-reply@localhost>'),
  WEB_BASE_URL: z.string().url().default('http://localhost:5173'),
  /** 20：外部 Agent 访问平台 API 的地址（回调地址 = 本值 + /webhooks/agent/:agentId），与 Worker 同名配置一致 */
  PUBLIC_API_BASE_URL: z.string().url().default('http://localhost:3000/api/v1'),
  /** Express trust proxy：默认不信任（直连时客户端可伪造 X-Forwarded-For 绕过 IP 限流）；部署在反向代理后设为代理层数，如 1。 */
  TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(0),
  // 03 积分：注册赠送额（0 表示不赠送）与管理员单次调整上限
  CREDITS_SIGNUP_GRANT: z.coerce.number().int().min(0).max(1_000_000).default(1000),
  CREDITS_ADMIN_ADJUST_MAX: z.coerce.number().int().min(1).max(100_000_000).default(100_000),
  // 04 图片供应商：mock 生成带水印的占位图；openai-compatible 需配置地址、密钥与模型
  IMAGE_PROVIDER: z.enum(['mock', 'openai-compatible']).default('mock'),
  IMAGE_API_BASE_URL: z.string().url().optional(),
  IMAGE_API_KEY: z.string().min(1).optional(),
  IMAGE_MODEL: z.string().min(1).optional(),
  IMAGE_DOWNLOAD_HOSTS: z.string().optional(),
  // 07：本地/测试模式允许注册 http 与非默认端口的 Agent 地址；生产环境禁止开启
  AGENT_ALLOW_INSECURE_ENDPOINTS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  // 08：服务凭据信封加密的主密钥（32 字节 base64）。生产必填；开发未配置时凭据接口返回 503
  CREDENTIALS_MASTER_KEY: z.string().min(1).optional(),
  // 08：非生产环境的归属验证桩（JSON 文件：{"dns": {记录名: [值]}, "http": {地址: 内容}}），供 E2E 与本地联调使用
  VERIFICATION_STUB_FILE: z.string().min(1).optional(),
  // 15 REQ-004.05：工作流整次 Run 总期限上限（毫秒），实际期限 = min(关键路径超时之和, 本值)
  WORKFLOW_MAX_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(60_000)
    .max(6 * 60 * 60_000)
    .default(30 * 60_000),
  // 07 长任务支持：异步服务允许声明的最长超时（秒），默认 3600，最高 24 小时
  AGENT_ASYNC_TIMEOUT_MAX_SECONDS: z.coerce
    .number()
    .int()
    .min(AGENT_LIMITS.syncTimeoutSeconds)
    .max(ASYNC_TIMEOUT_HARD_MAX_SECONDS)
    .default(AGENT_LIMITS.asyncTimeoutSeconds),
  // 16 REQ-003.02：每个任务的重做次数上限
  JOB_MAX_REDO: z.coerce.number().int().min(0).max(10).default(REVIEW_LIMITS.maxRedo),
});

/** 跨字段约束：生产环境禁止 log 邮件（会把重置链接写进日志），smtp 必须配置 SMTP_URL。 */
const refinedEnvSchema = envSchema.superRefine((env, ctx) => {
  const image = imageProviderEnvSchema.safeParse(env);
  if (!image.success)
    for (const issue of image.error.issues) ctx.addIssue({ ...issue, code: 'custom' });
  if (env.NODE_ENV === 'production' && env.MAIL_TRANSPORT === 'log') {
    ctx.addIssue({ code: 'custom', path: ['MAIL_TRANSPORT'], message: 'production requires smtp' });
  }
  if (env.NODE_ENV === 'production' && env.AGENT_ALLOW_INSECURE_ENDPOINTS) {
    ctx.addIssue({
      code: 'custom',
      path: ['AGENT_ALLOW_INSECURE_ENDPOINTS'],
      message: 'must not be enabled in production',
    });
  }
  if (env.NODE_ENV === 'production' && !env.PUBLIC_API_BASE_URL.startsWith('https://')) {
    ctx.addIssue({
      code: 'custom',
      path: ['PUBLIC_API_BASE_URL'],
      message: 'must use https in production',
    });
  }
  if (env.NODE_ENV === 'production' && !env.CREDENTIALS_MASTER_KEY) {
    ctx.addIssue({
      code: 'custom',
      path: ['CREDENTIALS_MASTER_KEY'],
      message: 'required in production',
    });
  }
  if (env.CREDENTIALS_MASTER_KEY) {
    try {
      credentials.parseMasterKey(env.CREDENTIALS_MASTER_KEY);
    } catch {
      ctx.addIssue({
        code: 'custom',
        path: ['CREDENTIALS_MASTER_KEY'],
        message: 'must be base64 of 32 bytes',
      });
    }
  }
  if (env.NODE_ENV === 'production' && env.VERIFICATION_STUB_FILE) {
    ctx.addIssue({
      code: 'custom',
      path: ['VERIFICATION_STUB_FILE'],
      message: 'must not be set in production',
    });
  }
  if (env.MAIL_TRANSPORT === 'smtp' && !env.SMTP_URL) {
    ctx.addIssue({
      code: 'custom',
      path: ['SMTP_URL'],
      message: 'required when MAIL_TRANSPORT=smtp',
    });
  }
});

export type Env = z.infer<typeof envSchema>;

export class ConfigError extends Error {
  constructor(public readonly variables: string[]) {
    super(`环境变量缺失或格式错误：${variables.join(', ')}`);
    this.name = 'ConfigError';
  }
}

/** 校验失败时只报告变量名，不输出变量值（避免泄露密钥）。 */
export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const result = refinedEnvSchema.safeParse(source);
  if (!result.success) {
    const names = [...new Set(result.error.issues.map((i) => i.path.join('.') || '(root)'))];
    throw new ConfigError(names);
  }
  return result.data;
}

export const ENV = Symbol('ENV');
