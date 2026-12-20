import { z } from 'zod';
import type { StorageDriver } from '@agent-studio/contracts';
import { sanitizeFilename, storeArtifact } from '../artifact-store';
import { defineTool } from '../types';

export const FILE_MAX_BYTES = 1024 * 1024;

export const FILE_MIME_TYPES = [
  'text/plain',
  'text/markdown',
  'application/json',
  'text/csv',
  'text/x-python',
  'text/javascript',
  'text/x-typescript',
  'text/x-java',
  'text/x-go',
  'text/x-sql',
  'text/x-shellscript',
  'text/yaml',
] as const;

const input = z.object({
  filename: z.string().trim().min(1).max(200),
  mimeType: z.enum(FILE_MIME_TYPES),
  content: z
    .string()
    .refine((s) => Buffer.byteLength(s, 'utf8') <= FILE_MAX_BYTES, '内容不能超过 1 MB'),
});

const output = z.object({
  storageKey: z.string(),
  filename: z.string(),
  mimeType: z.string(),
  size: z.number().int(),
  sha256: z.string(),
});

/** file.generate（REQ-003.01）：把文本内容写成文件产物。 */
export function fileGenerateTool(deps: { storage: StorageDriver }) {
  return defineTool({
    id: 'file.generate',
    version: 1,
    name: '生成文件',
    description:
      '把文本内容保存为文件产物（Markdown、纯文本、JSON、CSV 或代码），返回文件描述。内容不超过 1 MB。',
    riskLevel: 'LOW',
    timeoutMs: 15_000,
    hasSideEffects: true,
    input,
    output,
    usage: () => ({ kind: 'TOOL', provider: 'builtin', model: 'file.generate', units: 1 }),
    // 文件名与内容可能含敏感信息，只记录扩展名与长度
    summarizeArgs: (args) => ({
      filenameChars: args.filename.length,
      extension: /\.([A-Za-z0-9]{1,10})$/.exec(args.filename)?.[1] ?? null,
      mimeType: args.mimeType,
      contentBytes: Buffer.byteLength(args.content, 'utf8'),
    }),
    async execute(args, ctx) {
      const body = Buffer.from(args.content, 'utf8');
      const artifact = await storeArtifact(
        deps.storage,
        body,
        { filename: sanitizeFilename(args.filename), mimeType: args.mimeType },
        ctx.signal,
      );
      return {
        output: {
          storageKey: artifact.storageKey,
          filename: artifact.filename,
          mimeType: artifact.mimeType,
          size: artifact.size,
          sha256: artifact.sha256,
        },
        artifacts: [artifact],
      };
    },
  });
}
