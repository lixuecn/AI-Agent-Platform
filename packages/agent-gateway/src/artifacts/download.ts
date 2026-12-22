import { fileTypeFromBuffer } from 'file-type';
import { validateImage } from '@agent-studio/tools';
import { OutboundError } from '../transport/errors';
import { MAX_ARTIFACT_BYTES, type SafeHttpClient } from '../transport/safe-client';

export type ArtifactType = 'image' | 'file' | 'text';

export type ArtifactRejectCode =
  'TYPE_NOT_ALLOWED' | 'DOWNLOAD_FAILED' | 'TOO_LARGE' | 'CONTENT_MISMATCH' | 'DECODE_FAILED';

export class ArtifactRejectedError extends Error {
  constructor(
    readonly code: ArtifactRejectCode,
    message: string,
    /** 网络类暂时失败（连接、DNS、超时、中断、HTTP 429/5xx）：调用方可退避重试（14 REQ-001.03）；地址被拒、过期等不可恢复 */
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'ArtifactRejectedError';
  }
}

export interface ArtifactDownloadOptions {
  /** 服务注册的 allowedArtifactTypes */
  allowedTypes: readonly string[];
  /** 服务方声明的产物类型与 MIME（不可信，只用于比对） */
  declaredType: ArtifactType;
  declaredMime: string;
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface DownloadedArtifact {
  data: Buffer;
  mimeType: string;
  size: number;
  width?: number;
  height?: number;
}

/** 可退避重试的出站失败 */
const TRANSIENT = new Set(['DNS_FAILED', 'CONNECT_FAILED', 'TIMEOUT', 'NETWORK_ERROR']);

const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
/** 无魔数的文本类文件：只接受这些声明类型，且内容必须是 UTF-8、不能像 HTML。 */
const TEXT_MIMES = new Set(['text/plain', 'text/markdown', 'text/csv', 'application/json']);
const HTML_LIKE = /^\s*(<!doctype\s+html|<html|<head|<body|<script|<svg|<\?xml|<iframe)/i;

const normalizeMime = (m: string) => {
  const base = m.split(';')[0]!.trim().toLowerCase();
  return base === 'image/jpg' ? 'image/jpeg' : base;
};

function asUtf8Text(data: Buffer): string | null {
  if (data.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return null;
  }
}

/**
 * 产物 URL 隔离下载（09 REQ-005）：经受控出站获取，按魔数识别实际类型并与注册允许类型、声明 MIME 比对；
 * 图片复用 04 的 validateImage（结构校验 + sharp 完整解码）。返回字节与元数据，由 14 存储；
 * 浏览器不直接加载外部产物地址。
 */
export async function downloadArtifact(
  client: SafeHttpClient,
  url: string,
  opts: ArtifactDownloadOptions,
): Promise<DownloadedArtifact> {
  if (!opts.allowedTypes.includes(opts.declaredType))
    throw new ArtifactRejectedError(
      'TYPE_NOT_ALLOWED',
      `服务未声明可产出 ${opts.declaredType} 类型`,
    );
  const declared = normalizeMime(opts.declaredMime);
  const maxBytes = Math.min(opts.maxBytes ?? MAX_ARTIFACT_BYTES, MAX_ARTIFACT_BYTES);
  let res;
  try {
    res = await client.request({
      method: 'GET',
      url,
      timeoutMs: opts.timeoutMs ?? 30_000,
      maxBytes,
      signal: opts.signal,
    });
  } catch (err) {
    if (err instanceof OutboundError && err.code === 'RESPONSE_TOO_LARGE')
      throw new ArtifactRejectedError('TOO_LARGE', `产物超过 ${maxBytes} 字节`);
    throw new ArtifactRejectedError(
      'DOWNLOAD_FAILED',
      `产物下载失败：${err instanceof Error ? err.message : String(err)}`,
      err instanceof OutboundError && TRANSIENT.has(err.code),
    );
  }
  if (res.status !== 200)
    throw new ArtifactRejectedError(
      'DOWNLOAD_FAILED',
      `产物地址返回 HTTP ${res.status}`,
      res.status === 429 || res.status >= 500,
    );
  const data = res.body;
  if (data.length === 0) throw new ArtifactRejectedError('CONTENT_MISMATCH', '产物内容为空');
  const detected = (await fileTypeFromBuffer(data))?.mime;

  if (opts.declaredType === 'image') {
    if (!IMAGE_MIMES.has(declared))
      throw new ArtifactRejectedError('TYPE_NOT_ALLOWED', `不支持的图片类型 ${declared}`);
    if (detected !== declared)
      throw new ArtifactRejectedError(
        'CONTENT_MISMATCH',
        `声明为 ${declared}，实际内容为 ${detected ?? '未知类型'}`,
      );
    try {
      const { width, height } = await validateImage(data, declared);
      return { data, mimeType: declared, size: data.length, width, height };
    } catch (err) {
      throw new ArtifactRejectedError(
        'DECODE_FAILED',
        err instanceof Error ? err.message : '图片无法解码',
      );
    }
  }

  if (detected?.startsWith('image/') || declared.startsWith('image/'))
    // 实际或声明为图片却未按 image 声明：不能借 file/text 绕过图片白名单与完整解码
    throw new ArtifactRejectedError(
      'CONTENT_MISMATCH',
      `内容为图片（${detected ?? declared}），必须以 image 类型声明`,
    );
  if (detected) {
    // 有魔数的二进制文件：实际类型必须与声明一致；文本产物不允许二进制内容
    if (opts.declaredType === 'text' || detected !== declared)
      throw new ArtifactRejectedError(
        'CONTENT_MISMATCH',
        `声明为 ${declared}，实际内容为 ${detected}`,
      );
    return { data, mimeType: detected, size: data.length };
  }
  // 无魔数：只接受文本类声明，内容必须是 UTF-8 且不像 HTML/脚本
  const text = asUtf8Text(data);
  if (!TEXT_MIMES.has(declared) || text === null || HTML_LIKE.test(text))
    throw new ArtifactRejectedError('CONTENT_MISMATCH', `无法确认内容为 ${declared}`);
  if (declared === 'application/json') {
    try {
      JSON.parse(text);
    } catch {
      throw new ArtifactRejectedError('CONTENT_MISMATCH', '声明为 JSON，内容不是合法 JSON');
    }
  }
  return { data, mimeType: declared, size: data.length };
}
