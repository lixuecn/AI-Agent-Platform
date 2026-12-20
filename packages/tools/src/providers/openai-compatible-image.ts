import { ToolError, ToolErrorCode } from '../errors';
import { retryTransient } from '../retry';
import { safeHttpsGet } from './safe-download';
import type { GeneratedImage, ImageProvider, ImageRequest, ImageSize } from './image-provider';

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** b64_json 响应：base64 膨胀 4/3，另留 64 KB 给 JSON 外壳。 */
const MAX_JSON_BYTES = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 64 * 1024;

export interface OpenAICompatibleImageConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 供应商名，用于价格键 `name/model`，默认 openai。 */
  name?: string;
  fetchImpl?: typeof fetch;
  /**
   * 允许下载图片的主机白名单（04 CR，SSRF 防护）：精确匹配，或以 "." 开头时匹配其子域名。
   * 为空时拒绝所有 URL 形式的图片，只接受 b64_json。
   */
  downloadHosts?: string[];
  /**
   * 下载实现：默认 safeHttpsGet（校验解析地址并固定连接），与 fetchImpl 无关——
   * 注入生成请求的 fetchImpl 不会改变下载的安全路径（04 重开 R1）。仅测试替换。
   */
  downloadImpl?: (url: string, init: { signal: AbortSignal }) => Promise<Response>;
}

/** 主机是否在白名单中：精确匹配，或 ".example.com" 匹配其任意子域名（不含自身）。 */
export function isAllowedDownloadHost(hostname: string, allow: readonly string[]): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return allow.some((raw) => {
    const entry = raw.trim().toLowerCase();
    if (!entry) return false;
    return entry.startsWith('.')
      ? host.endsWith(entry) && host.length > entry.length
      : host === entry;
  });
}

type ModelFamily = 'gpt-image' | 'dall-e-3' | 'dall-e-2' | 'other';

function familyOf(model: string): ModelFamily {
  const m = model.toLowerCase();
  if (m.startsWith('gpt-image')) return 'gpt-image';
  if (m.startsWith('dall-e-3')) return 'dall-e-3';
  if (m.startsWith('dall-e-2')) return 'dall-e-2';
  return 'other';
}

/** 各模型支持的尺寸不同，映射到最接近的受支持尺寸。 */
const SIZE_MAP: Record<ModelFamily, Partial<Record<ImageSize, string>>> = {
  'gpt-image': { '512x512': '1024x1024', '1024x1792': '1024x1536', '1792x1024': '1536x1024' },
  'dall-e-3': { '512x512': '1024x1024' },
  'dall-e-2': { '1024x1792': '1024x1024', '1792x1024': '1024x1024' },
  other: {},
};

/**
 * 按模型生成请求体（CR）：GPT Image 系列默认返回 base64，且不接受 response_format；
 * DALL·E 与其他兼容实现显式要求 b64_json。
 */
export function imageRequestBody(
  model: string,
  req: Pick<ImageRequest, 'prompt' | 'size' | 'style'>,
) {
  const family = familyOf(model);
  const prompt = req.style ? `${req.prompt}\n\nStyle: ${req.style}` : req.prompt;
  const size = SIZE_MAP[family][req.size] ?? req.size;
  return {
    model,
    prompt,
    size,
    n: 1,
    ...(family === 'gpt-image' ? {} : { response_format: 'b64_json' }),
  };
}

/** 有上限地读取响应体：超过上限立即中止，不先缓冲全部内容。 */
async function readBounded(res: Response, max: number): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > max)
    throw new ToolError(ToolErrorCode.TOOL_PROVIDER_ERROR, '图片服务返回内容过大');
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new ToolError(ToolErrorCode.TOOL_PROVIDER_ERROR, '图片服务返回内容过大');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** 生成与下载统一的 HTTP 重试分类：限流与服务端错误可重试。 */
function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/** 运行时校验响应结构：JSON 错误与字段类型错误都是供应商格式错误（不可重试）。 */
function parseFirstItem(body: Buffer): { b64_json?: unknown; url?: unknown } {
  let json: unknown;
  try {
    json = JSON.parse(body.toString('utf8'));
  } catch {
    throw new ToolError(ToolErrorCode.TOOL_PROVIDER_ERROR, '图片服务返回格式不正确');
  }
  const data = (json as { data?: unknown } | null)?.data;
  const item: unknown = Array.isArray(data) ? data[0] : undefined;
  if (!item || typeof item !== 'object')
    throw new ToolError(ToolErrorCode.TOOL_PROVIDER_ERROR, '图片服务返回格式不正确');
  // 已提供的字段（非 null）必须是字符串，任何一个类型错误都按格式错误拒绝（R2 P3-02）
  const { b64_json, url } = item as { b64_json?: unknown; url?: unknown };
  for (const v of [b64_json, url])
    if (v !== undefined && v !== null && typeof v !== 'string')
      throw new ToolError(ToolErrorCode.TOOL_PROVIDER_ERROR, '图片服务返回格式不正确');
  return { b64_json, url };
}

/** OpenAI 兼容的 `/images/generations` 适配器。API Key 只在服务端读取，不进入日志与结果。 */
export class OpenAICompatibleImageProvider implements ImageProvider {
  readonly name: string;
  readonly model: string;
  private readonly fetchImpl: typeof fetch;
  private readonly downloadImpl: (url: string, init: { signal: AbortSignal }) => Promise<Response>;

  constructor(private readonly config: OpenAICompatibleImageConfig) {
    this.name = config.name ?? 'openai';
    this.model = config.model;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.downloadImpl = config.downloadImpl ?? ((url, init) => safeHttpsGet(url, init));
  }

  async generate(req: ImageRequest): Promise<GeneratedImage> {
    const url = `${this.config.baseUrl.replace(/\/$/, '')}/images/generations`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.config.apiKey}`,
        },
        body: JSON.stringify(imageRequestBody(this.model, req)),
        signal: req.signal,
      });
    } catch (err) {
      if (req.signal.aborted) throw err;
      throw new ToolError(ToolErrorCode.TOOL_PROVIDER_ERROR, '图片服务连接失败', true);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new ToolError(
        ToolErrorCode.TOOL_PROVIDER_ERROR,
        `图片服务返回错误（HTTP ${res.status}）`,
        isRetryableStatus(res.status),
      );
    }
    // 生成接口已返回成功：供应商已计费，后续读取或下载失败都不能靠重新生成恢复
    req.onPaid?.();
    let body: Buffer;
    try {
      body = await readBounded(res, MAX_JSON_BYTES);
    } catch (err) {
      // 响应体读取中断属于网络故障，可重试；超限等已归类的错误原样抛出
      if (err instanceof ToolError || req.signal.aborted) throw err;
      throw new ToolError(ToolErrorCode.TOOL_PROVIDER_ERROR, '图片服务响应读取中断', true);
    }
    const item = parseFirstItem(body);
    if (typeof item.b64_json === 'string' && item.b64_json.length > 0) {
      // 解码前按长度估算大小，避免超大图片进入内存与存储
      if (Math.floor((item.b64_json.length * 3) / 4) > MAX_IMAGE_BYTES)
        throw new ToolError(ToolErrorCode.TOOL_PROVIDER_ERROR, '图片过大');
      return { data: Buffer.from(item.b64_json, 'base64') };
    }
    if (typeof item.url === 'string' && item.url.length > 0) {
      const url = item.url;
      // 短暂故障在调用内重试；仍失败时由网关按“已付费不可复用”处理（不可自动重试并上报成本）
      return { data: await retryTransient(() => this.download(url, req.signal), req.signal) };
    }
    throw new ToolError(ToolErrorCode.TOOL_PROVIDER_ERROR, '图片服务返回格式不正确');
  }

  private async download(url: string, signal: AbortSignal): Promise<Buffer> {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new ToolError(ToolErrorCode.TOOL_PROVIDER_ERROR, '图片地址不安全');
    }
    if (
      u.protocol !== 'https:' ||
      u.username ||
      u.password ||
      !isAllowedDownloadHost(u.hostname, this.config.downloadHosts ?? [])
    )
      throw new ToolError(ToolErrorCode.TOOL_PROVIDER_ERROR, '图片地址不安全');
    try {
      const res = await this.downloadImpl(u.href, { signal });
      // 不跟随重定向：3xx（以及 fetch redirect:'manual' 下的 opaqueredirect）一律拒绝，不可重试
      if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
        await res.body?.cancel().catch(() => undefined);
        throw new ToolError(ToolErrorCode.TOOL_PROVIDER_ERROR, '图片地址发生重定向，已拒绝');
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        throw new ToolError(
          ToolErrorCode.TOOL_PROVIDER_ERROR,
          `图片下载失败（HTTP ${res.status}）`,
          isRetryableStatus(res.status),
        );
      }
      return await readBounded(res, MAX_IMAGE_BYTES);
    } catch (err) {
      // 网络中断等异常统一为可重试的供应商错误；取消由网关识别
      if (err instanceof ToolError || signal.aborted) throw err;
      throw new ToolError(ToolErrorCode.TOOL_PROVIDER_ERROR, '图片下载中断', true);
    }
  }
}
