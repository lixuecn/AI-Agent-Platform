export const PROTOCOL_VERSION = 'marketplace-http-v1';
export const MAX_BODY_BYTES = 1024 * 1024;

/** 协议错误：携带 HTTP 状态与 PRD §8.7 错误结构。 */
export class HttpError extends Error {
  constructor(status, code, message, retryable = false, headers = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.headers = headers;
  }
}

export function sendJson(res, status, body, headers = {}) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': data.length,
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(data);
}

/** 失败响应：`{protocolVersion, invocationId, status:"FAILED", error{code,message,retryable}}`。 */
export function failureBody(invocationId, code, message, retryable, externalTaskId) {
  return {
    protocolVersion: PROTOCOL_VERSION,
    invocationId: invocationId ?? null,
    ...(externalTaskId ? { externalTaskId } : {}),
    status: 'FAILED',
    error: { code, message, retryable },
  };
}

/** 读取 JSON 请求体：要求 application/json，超过 1 MiB 立即中止。 */
export async function readJson(req) {
  const type = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!/^application\/json(\s*;|$)/.test(type))
    throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', '请求体必须是 application/json');
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > MAX_BODY_BYTES) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', '请求体超过 1 MiB');
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', '请求体超过 1 MiB');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'INVALID_REQUEST', '请求体不是合法 JSON');
  }
}

/** X-Request-Id 只接受安全字符，避免日志注入。 */
export function requestIdOf(req) {
  const v = req.headers['x-request-id'];
  return typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(v) ? v : undefined;
}
