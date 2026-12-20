export const IMAGE_SIZES = ['512x512', '1024x1024', '1024x1792', '1792x1024'] as const;
export type ImageSize = (typeof IMAGE_SIZES)[number];

export interface ImageRequest {
  prompt: string;
  size: ImageSize;
  style?: string;
  signal: AbortSignal;
  /**
   * 供应商确认生成成功（已计费）时调用，在读取或下载图片之前。之后的任何失败都意味着成本已发生，
   * 不能自动重新生成（04 重开 R2）。
   */
  onPaid?: () => void;
}

export interface GeneratedImage {
  data: Buffer;
  simulated?: boolean;
}

/** 图片供应商适配器（04 DES-003.02）。name/model 用于计费价格键 `name/model`。 */
export interface ImageProvider {
  readonly name: string;
  readonly model: string;
  generate(req: ImageRequest): Promise<GeneratedImage>;
}
