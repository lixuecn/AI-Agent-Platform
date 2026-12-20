import { createHash } from 'node:crypto';
import type { GeneratedImage, ImageProvider, ImageRequest } from './image-provider';
import { encodePng } from './png';

/** 5×7 点阵字形，仅含水印 “SIMULATED” 用到的字母。 */
const GLYPHS: Record<string, string[]> = {
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  I: ['11111', '00100', '00100', '00100', '00100', '00100', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
};
const WATERMARK = 'SIMULATED';

/**
 * 模拟图片供应商：按提示词哈希生成渐变底色的 PNG，并绘制 “SIMULATED” 水印；结果标注 simulated。
 * 用于本地开发与测试，不调用任何外部服务。
 */
export class MockImageProvider implements ImageProvider {
  readonly name = 'mock';
  readonly model = 'mock-image';
  calls = 0;

  async generate(req: ImageRequest): Promise<GeneratedImage> {
    this.calls++;
    const [width, height] = req.size.split('x').map(Number) as [number, number];
    const seed = createHash('sha256').update(req.prompt).digest();
    const c1 = [seed[0]!, seed[1]!, seed[2]!];
    const c2 = [seed[3]!, seed[4]!, seed[5]!];
    const rgb = new Uint8Array(width * height * 3);
    for (let y = 0; y < height; y++) {
      const t = y / Math.max(1, height - 1);
      const row = [0, 1, 2].map((i) => Math.round(c1[i]! * (1 - t) + c2[i]! * t));
      for (let x = 0; x < width; x++) rgb.set(row, (y * width + x) * 3);
    }
    // 水印：白色点阵，宽度约为图片的 70%
    const cell = Math.max(2, Math.floor((width * 0.7) / (WATERMARK.length * 6)));
    const textW = WATERMARK.length * 6 * cell;
    const ox = Math.floor((width - textW) / 2);
    const oy = Math.floor((height - 7 * cell) / 2);
    [...WATERMARK].forEach((ch, idx) => {
      GLYPHS[ch]!.forEach((line, gy) => {
        [...line].forEach((bit, gx) => {
          if (bit !== '1') return;
          for (let dy = 0; dy < cell; dy++)
            for (let dx = 0; dx < cell; dx++) {
              const x = ox + (idx * 6 + gx) * cell + dx;
              const y = oy + gy * cell + dy;
              if (x >= 0 && x < width && y >= 0 && y < height)
                rgb.set([255, 255, 255], (y * width + x) * 3);
            }
        });
      });
    });
    return { data: encodePng(width, height, rgb), simulated: true };
  }
}
