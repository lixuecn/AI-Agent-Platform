import { z } from 'zod';
import type { ImageProvider } from './image-provider';
import { MockImageProvider } from './mock-image';
import { OpenAICompatibleImageProvider } from './openai-compatible-image';

/** 图片供应商配置（环境变量）。openai-compatible 时必须配置地址、密钥与模型。 */
export const imageProviderEnvSchema = z
  .object({
    IMAGE_PROVIDER: z.enum(['mock', 'openai-compatible']).default('mock'),
    IMAGE_API_BASE_URL: z.string().url().optional(),
    IMAGE_API_KEY: z.string().min(1).optional(),
    IMAGE_MODEL: z.string().min(1).optional(),
    /** 逗号分隔的图片下载主机白名单（".example.com" 匹配子域名）；为空则只接受 b64_json。 */
    IMAGE_DOWNLOAD_HOSTS: z.string().optional(),
  })
  .superRefine((env, ctx) => {
    if (env.IMAGE_PROVIDER !== 'openai-compatible') return;
    for (const key of ['IMAGE_API_BASE_URL', 'IMAGE_API_KEY', 'IMAGE_MODEL'] as const) {
      if (!env[key])
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: 'required when IMAGE_PROVIDER=openai-compatible',
        });
    }
  });

export type ImageProviderEnv = z.infer<typeof imageProviderEnvSchema>;

export function createImageProvider(env: ImageProviderEnv): ImageProvider {
  if (env.IMAGE_PROVIDER === 'openai-compatible') {
    return new OpenAICompatibleImageProvider({
      baseUrl: env.IMAGE_API_BASE_URL!,
      apiKey: env.IMAGE_API_KEY!,
      model: env.IMAGE_MODEL!,
      downloadHosts: (env.IMAGE_DOWNLOAD_HOSTS ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    });
  }
  return new MockImageProvider();
}
