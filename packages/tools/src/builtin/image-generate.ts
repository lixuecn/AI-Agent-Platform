import { fileTypeFromBuffer } from 'file-type';
import { z } from 'zod';
import type { StorageDriver, UsageInput } from '@agent-studio/contracts';
import { storeArtifact } from '../artifact-store';
import { validateImage } from '../providers/image-validate';
import { ToolError, ToolErrorCode } from '../errors';
import { IMAGE_SIZES, type ImageProvider } from '../providers/image-provider';
import { retryTransient } from '../retry';
import { defineTool } from '../types';

const IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/webp']);

const input = z.object({
  prompt: z.string().trim().min(1).max(4000),
  size: z.enum(IMAGE_SIZES).default('1024x1024'),
  style: z.string().trim().max(200).optional(),
});

const output = z.object({
  storageKey: z.string(),
  filename: z.string(),
  mimeType: z.string(),
  size: z.number().int(),
  sha256: z.string(),
  simulated: z.boolean(),
});

/** image.generate（REQ-003.02）：调用图片供应商，校验确实是图片后写入存储。 */
export function imageGenerateTool(deps: { storage: StorageDriver; provider: ImageProvider }) {
  const { provider } = deps;
  return defineTool({
    id: 'image.generate',
    version: 1,
    name: '生成图片',
    description: '根据文字描述生成一张图片（PNG/JPEG/WebP），返回图片文件描述。',
    riskLevel: 'MEDIUM',
    timeoutMs: 120_000,
    hasSideEffects: true,
    input,
    output,
    usage: () => ({ kind: 'IMAGE', provider: provider.name, model: provider.model, units: 1 }),
    summarizeArgs: (args) => ({
      size: args.size,
      promptChars: args.prompt.length,
      ...(args.style ? { styleChars: args.style.length } : {}),
    }),
    async execute(args, ctx) {
      // 重试时优先复用检查点中已生成的图片，不再重复调用付费图片接口；
      // 计费身份（供应商与模型）取自首次生成，避免换配置的 Worker 按新模型记账（04 重开 R2）
      const saved = await ctx.checkpoint?.load();
      const reused =
        saved?.meta.tool === 'image.generate' &&
        typeof saved.meta.provider === 'string' &&
        typeof saved.meta.model === 'string';
      let data: Buffer;
      let simulated: boolean;
      let usage: UsageInput;
      if (saved && reused) {
        data = Buffer.from(saved.data);
        simulated = saved.meta.simulated === true;
        usage = {
          kind: 'IMAGE',
          provider: saved.meta.provider as string,
          model: saved.meta.model as string,
          units: 1,
        };
      } else {
        usage = { kind: 'IMAGE', provider: provider.name, model: provider.model, units: 1 };
        const markPaid = () => ctx.markPaid?.(usage);
        const image = await provider.generate({ ...args, signal: ctx.signal, onPaid: markPaid });
        markPaid();
        data = image.data;
        simulated = image.simulated === true;
      }
      const type = await fileTypeFromBuffer(data);
      if (!type || !IMAGE_MIME.has(type.mime))
        throw new ToolError(ToolErrorCode.TOOL_PROVIDER_ERROR, '图片服务返回的内容不是有效图片');
      await validateImage(data, type.mime);
      // 先保存检查点：后续存储失败时，重试复用这张图片而不是重新生成
      const reusable =
        reused ||
        (ctx.checkpoint !== undefined &&
          (await ctx.checkpoint.save({
            data,
            meta: {
              tool: 'image.generate',
              simulated,
              provider: usage.provider ?? '',
              model: usage.model ?? '',
            },
          })));
      let artifact: Awaited<ReturnType<typeof storeArtifact>>;
      try {
        artifact = await retryTransient(
          () =>
            storeArtifact(
              deps.storage,
              data,
              { filename: `image.${type.ext}`, mimeType: type.mime, simulated },
              ctx.signal,
            ),
          ctx.signal,
        );
      } catch (err) {
        // 不可复用时由网关处理：标为不可自动重试并上报已发生的供应商成本
        if (!reusable || !(err instanceof ToolError)) throw err;
        throw new ToolError(
          err.code,
          err.code === ToolErrorCode.TOOL_EXECUTION_FAILED
            ? '图片已生成但保存失败，重试将复用已生成的图片'
            : err.message,
          err.retryable,
          err.details,
        );
      }
      return {
        output: {
          storageKey: artifact.storageKey,
          filename: artifact.filename,
          mimeType: artifact.mimeType,
          size: artifact.size,
          sha256: artifact.sha256,
          simulated,
        },
        artifacts: [artifact],
        usage,
      };
    },
  });
}
