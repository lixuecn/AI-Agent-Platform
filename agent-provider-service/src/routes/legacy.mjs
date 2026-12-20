import { ModelError } from '../model-adapters/index.mjs';
import { HttpError, readJson, sendJson } from '../http.mjs';
import { validateLegacyMessages } from '../validate.mjs';

/**
 * POST /api/copywriter（legacy-messages，PRD §8.8）：`{messages}` → `{text}`。
 * 仅用于演示兼容适配器：不提供幂等、异步与取消保证。
 */
export function createLegacyHandler({ adapter }) {
  return async (req, res) => {
    const { prompt } = validateLegacyMessages(await readJson(req));
    try {
      const { text } = await adapter.generateText({
        kind: 'copywriter',
        prompt,
        signal: AbortSignal.timeout(90_000),
      });
      return sendJson(res, 200, { text });
    } catch (err) {
      if (err instanceof ModelError)
        throw new HttpError(err.retryable ? 503 : 502, err.code, err.message, err.retryable);
      throw err;
    }
  };
}
