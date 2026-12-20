import { HttpError, PROTOCOL_VERSION } from './http.mjs';

/**
 * 请求校验：与平台契约 `packages/contracts/schemas/agent-protocol/invocation-request.schema.json`
 * 保持一致的最小实现（示例服务可单独拷出，不依赖 monorepo 内部包）。
 */
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isId = (v) => typeof v === 'string' && v.length >= 1 && v.length <= 200;

const bad = (msg) => new HttpError(400, 'INVALID_REQUEST', msg);
const badInput = (msg) => new HttpError(422, 'INVALID_INPUT', msg);

function validAttachment(a, allowInsecure) {
  if (!isObj(a)) return false;
  if (typeof a.name !== 'string' || a.name.length < 1 || a.name.length > 255) return false;
  if (typeof a.mimeType !== 'string' || a.mimeType.length < 1 || a.mimeType.length > 200)
    return false;
  if (a.size !== undefined && (!Number.isInteger(a.size) || a.size < 0)) return false;
  if (typeof a.url !== 'string') return false;
  let u;
  try {
    u = new URL(a.url);
  } catch {
    return false;
  }
  return u.protocol === 'https:' || (allowInsecure && u.protocol === 'http:');
}

/**
 * 校验 marketplace-http-v1 请求外壳与必需请求头；返回 { invocationId, input, attachments, timeoutSeconds }。
 * @param {{ allowInsecureAttachmentUrls?: boolean }} opts 本地测试时允许 http 附件地址
 */
export function validateEnvelope(body, idempotencyKey, opts = {}) {
  if (!isObj(body)) throw bad('请求体必须是 JSON 对象');
  if (body.protocolVersion !== PROTOCOL_VERSION)
    throw bad(`protocolVersion 必须是 ${PROTOCOL_VERSION}`);
  for (const key of ['jobId', 'runId', 'nodeId', 'invocationId'])
    if (!isId(body[key])) throw bad(`${key} 必须是 1–200 字符的字符串`);
  if (!Number.isInteger(body.agentVersion) || body.agentVersion < 1)
    throw bad('agentVersion 必须是正整数');
  if (!isObj(body.input)) throw bad('input 必须是对象');
  if (!Array.isArray(body.attachments) || body.attachments.length > 20)
    throw bad('attachments 必须是最多 20 项的数组');
  body.attachments.forEach((a, i) => {
    if (!validAttachment(a, opts.allowInsecureAttachmentUrls))
      throw bad(`attachments[${i}] 必须包含 name、mimeType、https url（size 可选，非负整数）`);
  });
  if (
    !isObj(body.limits) ||
    !Number.isInteger(body.limits.timeoutSeconds) ||
    body.limits.timeoutSeconds < 1 ||
    body.limits.timeoutSeconds > 86_400
  )
    throw bad('limits.timeoutSeconds 必须是 1–86400 的整数');
  if (body.callback !== null) throw bad('callback 必须为 null（Webhook 为 P1，本服务未实现）');
  // Idempotency-Key 是必需请求头，且等于 invocationId（PRD §8.1、§8.3）
  if (idempotencyKey === undefined) throw bad('缺少 Idempotency-Key 请求头');
  if (idempotencyKey !== body.invocationId) throw bad('Idempotency-Key 必须与 invocationId 一致');
  return {
    invocationId: body.invocationId,
    input: body.input,
    attachments: body.attachments,
    timeoutSeconds: body.limits.timeoutSeconds,
  };
}

function onlyKeys(input, allowed) {
  for (const k of Object.keys(input))
    if (!allowed.includes(k)) throw badInput(`input 不支持字段 ${k}`);
}

function text(input, key, { min = 0, max, required = false }) {
  const v = input[key];
  if (v === undefined) {
    if (required) throw badInput(`input.${key} 必填`);
    return undefined;
  }
  if (typeof v !== 'string') throw badInput(`input.${key} 必须是字符串`);
  const t = v.trim();
  if (t.length < min || t.length > max)
    throw badInput(`input.${key} 长度必须在 ${min}–${max} 之间`);
  return t;
}

export const IMAGE_SIZES = ['512x512', '1024x1024', '1024x1792', '1792x1024'];

/** 各能力的输入 Schema（注册到平台时使用同样的约束，见 README）。 */
export const INPUT_VALIDATORS = {
  copywriter(input) {
    onlyKeys(input, ['prompt', 'tone']);
    return {
      prompt: text(input, 'prompt', { min: 1, max: 4000, required: true }),
      tone: text(input, 'tone', { min: 1, max: 100 }),
    };
  },
  code(input) {
    onlyKeys(input, ['prompt', 'language']);
    const language = text(input, 'language', { min: 1, max: 40, required: true });
    if (!/^[A-Za-z0-9+#._ -]+$/.test(language)) throw badInput('input.language 含不支持的字符');
    return { prompt: text(input, 'prompt', { min: 1, max: 4000, required: true }), language };
  },
  image(input) {
    onlyKeys(input, ['prompt', 'style', 'size']);
    const size = input.size ?? '1024x1024';
    if (!IMAGE_SIZES.includes(size)) throw badInput(`input.size 只能是 ${IMAGE_SIZES.join(' / ')}`);
    return {
      prompt: text(input, 'prompt', { min: 1, max: 4000, required: true }),
      style: text(input, 'style', { min: 1, max: 200 }),
      size,
    };
  },
};

/** legacy-messages：取最后一条 user 消息作为提示词（PRD §8.8）。 */
export function validateLegacyMessages(body) {
  if (
    !isObj(body) ||
    !Array.isArray(body.messages) ||
    body.messages.length < 1 ||
    body.messages.length > 50
  )
    throw bad('messages 必须是 1–50 项的数组');
  for (const m of body.messages) {
    if (!isObj(m) || !['system', 'user', 'assistant'].includes(m.role))
      throw bad('messages[].role 只能是 system / user / assistant');
    if (typeof m.content !== 'string' || m.content.length < 1 || m.content.length > 20_000)
      throw bad('messages[].content 必须是 1–20000 字符的字符串');
  }
  const last = [...body.messages].reverse().find((m) => m.role === 'user');
  if (!last) throw badInput('messages 中没有 user 消息');
  const prompt = last.content.trim().slice(0, 4000);
  if (!prompt) throw badInput('user 消息内容为空');
  return { prompt };
}
