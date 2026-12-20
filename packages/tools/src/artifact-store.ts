import { createHash } from 'node:crypto';
import { generateKey } from '@agent-studio/agent-runtime';
import type { ArtifactDescriptor, StorageDriver } from '@agent-studio/contracts';
import { ToolError, ToolErrorCode } from './errors';

/** 产物写入对象存储，key 由服务端生成：`artifacts/<yyyy>/<mm>/<uuid>`。 */
export async function storeArtifact(
  storage: StorageDriver,
  body: Buffer,
  meta: { filename: string; mimeType: string; simulated?: boolean },
  signal?: AbortSignal,
): Promise<ArtifactDescriptor> {
  // 已取消或超时的调用不再写入存储（CR：避免网关返回后仍产生副作用）
  if (signal?.aborted) throw new ToolError(ToolErrorCode.RUN_CANCELLED, '调用已中止');
  const storageKey = generateKey('artifacts');
  try {
    await storage.put(storageKey, body, { contentType: meta.mimeType, size: body.length });
  } catch {
    throw new ToolError(ToolErrorCode.TOOL_EXECUTION_FAILED, '产物写入存储失败', true);
  }
  return {
    storageKey,
    filename: meta.filename,
    mimeType: meta.mimeType,
    size: body.length,
    sha256: createHash('sha256').update(body).digest('hex'),
    ...(meta.simulated ? { simulated: true } : {}),
  };
}

/** 文件名清洗：去掉路径、控制字符与不安全字符，最长 100 字符。 */
export function sanitizeFilename(name: string, fallback = 'file'): string {
  const base = name.replace(/\\/g, '/').split('/').pop() ?? '';
  const cleaned = base
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}._\- ]+/gu, '_')
    .replace(/^[.\s]+/, '')
    .trim();
  const limited = [...cleaned].slice(0, 100).join('').trim();
  return limited || fallback;
}
