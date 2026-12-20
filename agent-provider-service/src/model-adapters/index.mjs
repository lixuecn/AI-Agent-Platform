import { createMockAdapter } from './mock.mjs';
import { createOpenAICompatibleAdapter } from './openai-compatible.mjs';

export { ModelError } from './errors.mjs';

/** 按 MODEL_MODE 选择适配器：mock 不调用外部服务；live 调用服务方自己的模型账户。 */
export function createModelAdapter(config, opts = {}) {
  if (config.mode === 'live') return createOpenAICompatibleAdapter(config.model, opts);
  return createMockAdapter({ imageDelayMs: config.mockImageDelayMs });
}
