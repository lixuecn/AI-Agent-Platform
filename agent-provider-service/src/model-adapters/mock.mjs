import { setTimeout as sleep } from 'node:timers/promises';
import { mockPng } from './png.mjs';

const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** mock 适配器：确定性输出，结果标注 simulated（REQ-003.05）。不调用任何外部服务。 */
export function createMockAdapter({ imageDelayMs = 1500 } = {}) {
  return {
    mode: 'mock',
    async generateText(task) {
      if (task.kind === 'copywriter') {
        const tone = task.tone ? `（${task.tone}）` : '';
        return {
          text: `【模拟文案${tone}】围绕“${clip(task.prompt, 60)}”：好产品值得被看见。简洁的设计、可靠的品质，让每一天都更轻松。现在就来体验吧！`,
        };
      }
      if (task.kind === 'code') {
        const lang = task.language.toLowerCase();
        return {
          text: [
            '```' + lang,
            `// 模拟代码（${task.language}）：${clip(task.prompt, 80).replace(/\n/g, ' ')}`,
            '// mock 模式不调用模型；切换 MODEL_MODE=live 获得真实生成结果。',
            '```',
            '',
            '说明：这是模拟输出，仅用于联调。本服务不会执行生成的代码。',
          ].join('\n'),
        };
      }
      throw new Error(`unknown text task ${task.kind}`);
    },
    async generateImage(task) {
      if (imageDelayMs > 0) await sleep(imageDelayMs, undefined, { signal: task.signal });
      return {
        data: mockPng(`${task.prompt}|${task.style ?? ''}|${task.size}`),
        mimeType: 'image/png',
      };
    },
  };
}
