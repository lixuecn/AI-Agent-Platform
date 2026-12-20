import { createHmac } from 'node:crypto';
import path from 'node:path';

/** 配置错误：启动时直接退出，信息不含密钥值。 */
export class ConfigError extends Error {}

const int = (v, def, min, max, name) => {
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max)
    throw new ConfigError(`${name} 必须是 ${min}–${max} 的整数`);
  return n;
};

const httpUrl = (v, name) => {
  let u;
  try {
    u = new URL(v);
  } catch {
    throw new ConfigError(`${name} 不是合法地址`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:')
    throw new ConfigError(`${name} 必须是 http(s) 地址`);
  if (u.username || u.password) throw new ConfigError(`${name} 不能包含用户名或密码`);
  return u.href.replace(/\/$/, '');
};

/**
 * 从环境变量读取配置。所有密钥只来自服务端环境（PRD §9.2），不写入日志。
 * @param {Record<string, string | undefined>} env
 */
export function loadConfig(env = process.env) {
  const token = env.AGENT_SERVICE_TOKEN ?? '';
  if (token.length < 16) throw new ConfigError('AGENT_SERVICE_TOKEN 未配置或少于 16 个字符');

  const mode = env.MODEL_MODE || 'mock';
  if (mode !== 'mock' && mode !== 'live') throw new ConfigError('MODEL_MODE 只能是 mock 或 live');

  const port = int(env.PORT, 3005, 0, 65535, 'PORT');
  const config = {
    host: env.HOST || '0.0.0.0',
    port,
    token,
    mode,
    dataDir: path.resolve(env.DATA_DIR || './data'),
    // 产物下载地址的外部前缀：生产环境为服务方的 https 域名（如 https://agent.example.com）；
    // 未配置时启动后取 http://localhost:<实际端口>（仅本地测试）
    publicBaseUrl: env.PUBLIC_BASE_URL ? httpUrl(env.PUBLIC_BASE_URL, 'PUBLIC_BASE_URL') : null,
    // 产物签名密钥：未单独配置时由服务 Token 派生（不同用途使用不同密钥）
    artifactSecret:
      env.ARTIFACT_SIGNING_SECRET ||
      createHmac('sha256', token).update('artifact-url-signing').digest('hex'),
    artifactUrlTtlSeconds: int(
      env.ARTIFACT_URL_TTL_SECONDS,
      3600,
      60,
      7 * 86400,
      'ARTIFACT_URL_TTL_SECONDS',
    ),
    retentionDays: int(env.RETENTION_DAYS, 7, 1, 365, 'RETENTION_DAYS'),
    imageConcurrency: int(env.IMAGE_CONCURRENCY, 2, 1, 32, 'IMAGE_CONCURRENCY'),
    // 本地测试时平台可能发送 http 附件地址（09 本地测试模式）；生产保持 false
    allowInsecureAttachmentUrls: env.ALLOW_INSECURE_ATTACHMENT_URLS === 'true',
    mockImageDelayMs: int(env.MOCK_IMAGE_DELAY_MS, 1500, 0, 600_000, 'MOCK_IMAGE_DELAY_MS'),
    model: null,
  };

  if (mode === 'live') {
    const provider = env.MODEL_PROVIDER || 'openai-compatible';
    if (provider !== 'openai-compatible' && provider !== 'openai')
      throw new ConfigError('MODEL_PROVIDER 目前支持 openai-compatible（含 openai）');
    for (const key of ['MODEL_API_KEY', 'MODEL_ID', 'IMAGE_MODEL_ID'])
      if (!env[key]) throw new ConfigError(`MODEL_MODE=live 时必须配置 ${key}`);
    config.model = {
      provider: 'openai-compatible',
      baseUrl: httpUrl(env.MODEL_BASE_URL || 'https://api.openai.com/v1', 'MODEL_BASE_URL'),
      apiKey: env.MODEL_API_KEY,
      textModel: env.MODEL_ID,
      imageModel: env.IMAGE_MODEL_ID,
      // 模型返回图片 URL 时允许下载的主机（逗号分隔，".example.com" 匹配子域名）；为空只接受 b64_json
      imageDownloadHosts: (env.IMAGE_DOWNLOAD_HOSTS ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      timeoutMs: int(env.MODEL_TIMEOUT_MS, 90_000, 1000, 600_000, 'MODEL_TIMEOUT_MS'),
    };
  }
  return config;
}
