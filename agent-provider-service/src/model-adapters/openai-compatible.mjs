import { ModelError } from './errors.mjs';
import { validateImage } from './image-validate.mjs';
import { safeGet, UnsafeUrlError } from './safe-download.mjs';
import { textMessages } from './prompts.mjs';

const MAX_TEXT_RESPONSE = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_RESPONSE = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 64 * 1024;

function family(model) {
  const m = model.toLowerCase();
  if (m.startsWith('gpt-image')) return 'gpt-image';
  if (m.startsWith('dall-e-2')) return 'dall-e-2';
  return 'other';
}

const SIZE_MAP = {
  'gpt-image': { '512x512': '1024x1024', '1024x1792': '1024x1536', '1792x1024': '1536x1024' },
  'dall-e-2': { '1024x1792': '1024x1024', '1792x1024': '1024x1024' },
  other: {},
};

async function readBounded(res, max) {
  if (Number(res.headers.get('content-length') ?? 0) > max)
    throw new ModelError('INVALID_MODEL_OUTPUT', '模型返回内容过大', false);
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new ModelError('INVALID_MODEL_OUTPUT', '模型返回内容过大', false);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

function statusError(status) {
  if (status === 429 || status >= 500)
    return new ModelError('MODEL_UNAVAILABLE', `模型服务暂时不可用（HTTP ${status}）`, true);
  if (status === 401 || status === 403)
    return new ModelError('MODEL_AUTH_FAILED', '服务方模型凭据无效，请联系服务方', false);
  return new ModelError('MODEL_REJECTED', `模型拒绝了请求（HTTP ${status}）`, false);
}

/**
 * OpenAI 兼容适配器（chat completions + images/generations）。
 * API Key 只放在请求头，不进入日志、URL 与错误信息。
 */
export function createOpenAICompatibleAdapter(cfg, { fetchImpl = fetch, downloadImpl } = {}) {
  /**
   * 中止原因分类：模型超时或协议时限（TimeoutError）可重试；主动取消不可重试。
   * paid=true 表示生成接口已返回成功（已计费），此后的失败不能靠重新生成恢复，标为不可重试。
   */
  function abortFailure(signal, timeout, paid) {
    const reason = signal?.reason;
    const timedOut = timeout.aborted || (reason instanceof Error && reason.name === 'TimeoutError');
    if (timedOut) return new ModelError('MODEL_TIMEOUT', '模型响应超时', !paid);
    return new ModelError('CANCELLED', '任务已取消', false);
  }

  async function call(path, body, signal, max, { paidOnSuccess = false, onPaid } = {}) {
    const timeout = AbortSignal.timeout(cfg.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res;
    try {
      res = await fetchImpl(`${cfg.baseUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify(body),
        signal: combined,
        redirect: 'error',
      });
    } catch {
      if (combined.aborted) throw abortFailure(signal, timeout, false);
      throw new ModelError('MODEL_UNAVAILABLE', '无法连接模型服务', true);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw statusError(res.status);
    }
    // 生成接口已返回成功：通知调用方持久化“已付费”阶段（重启后不再重新生成）
    if (paidOnSuccess) onPaid?.();
    let raw;
    try {
      raw = await readBounded(res, max);
    } catch (err) {
      if (err instanceof ModelError) throw err;
      if (combined.aborted) throw abortFailure(signal, timeout, paidOnSuccess);
      throw new ModelError('MODEL_UNAVAILABLE', '模型响应读取中断', !paidOnSuccess);
    }
    try {
      return JSON.parse(raw.toString('utf8'));
    } catch {
      throw new ModelError('INVALID_MODEL_OUTPUT', '模型返回格式不正确', false);
    }
  }

  return {
    mode: 'live',
    async generateText(task) {
      const json = await call(
        '/chat/completions',
        { model: cfg.textModel, messages: textMessages(task) },
        task.signal,
        MAX_TEXT_RESPONSE,
      );
      const text = json?.choices?.[0]?.message?.content;
      if (typeof text !== 'string' || !text.trim())
        throw new ModelError('INVALID_MODEL_OUTPUT', '模型没有返回文本', false);
      return { text: text.trim() };
    },
    async generateImage(task) {
      const fam = family(cfg.imageModel);
      const prompt = task.style ? `${task.prompt}\n\nStyle: ${task.style}` : task.prompt;
      const json = await call(
        '/images/generations',
        {
          model: cfg.imageModel,
          prompt,
          size: SIZE_MAP[fam][task.size] ?? task.size,
          n: 1,
          ...(fam === 'gpt-image' ? {} : { response_format: 'b64_json' }),
        },
        task.signal,
        MAX_IMAGE_RESPONSE,
        { paidOnSuccess: true, onPaid: task.onPaid },
      );
      const item = Array.isArray(json?.data) ? json.data[0] : undefined;
      let data;
      if (typeof item?.b64_json === 'string' && item.b64_json) {
        if (Math.floor((item.b64_json.length * 3) / 4) > MAX_IMAGE_BYTES)
          throw new ModelError('INVALID_MODEL_OUTPUT', '图片过大', false);
        data = Buffer.from(item.b64_json, 'base64');
      } else if (typeof item?.url === 'string' && item.url) {
        data = await download(item.url, task.signal);
      } else throw new ModelError('INVALID_MODEL_OUTPUT', '模型没有返回图片', false);
      const type = validateImage(data);
      if (!type) throw new ModelError('INVALID_MODEL_OUTPUT', '模型返回的图片无效或已损坏', false);
      return { data, mimeType: type.mimeType };
    },
  };

  /**
   * 下载模型返回的图片 URL：默认不允许（只接受 b64_json），配置 IMAGE_DOWNLOAD_HOSTS 后经安全下载获取。
   * 图片已生成（已计费），下载失败一律不可重试，避免同键重试再次付费生成。
   */
  async function download(url, signal) {
    const allowHosts = cfg.imageDownloadHosts ?? [];
    if (allowHosts.length === 0)
      throw new ModelError(
        'INVALID_MODEL_OUTPUT',
        '模型返回了图片地址，但未配置 IMAGE_DOWNLOAD_HOSTS',
        false,
      );
    const timeout = AbortSignal.timeout(cfg.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res;
    try {
      res = await (downloadImpl ?? ((u, o) => safeGet(u, o)))(url, {
        allowHosts,
        signal: combined,
      });
    } catch (err) {
      if (err instanceof UnsafeUrlError)
        throw new ModelError('INVALID_MODEL_OUTPUT', err.message, false);
      if (combined.aborted) throw abortFailure(signal, timeout, true);
      throw new ModelError('MODEL_OUTPUT_UNAVAILABLE', '图片已生成但下载失败', false);
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined);
      throw new ModelError('INVALID_MODEL_OUTPUT', '图片地址发生重定向，已拒绝', false);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new ModelError(
        'MODEL_OUTPUT_UNAVAILABLE',
        `图片已生成但下载失败（HTTP ${res.status}）`,
        false,
      );
    }
    try {
      return await readBounded(res, MAX_IMAGE_BYTES);
    } catch (err) {
      if (err instanceof ModelError) throw err;
      throw new ModelError('MODEL_OUTPUT_UNAVAILABLE', '图片已生成但下载中断', false);
    }
  }
}
