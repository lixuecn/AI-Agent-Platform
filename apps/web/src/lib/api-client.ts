import {
  CSRF_COOKIE,
  CSRF_HEADER,
  type ErrorDetail,
  type ErrorResponse,
} from '@agent-studio/contracts';

export const API_PREFIX = '/api/v1';

/** 统一错误：携带后端的 code 与 requestId，便于界面展示与排查（01 REQ-004.04）。 */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly requestId: string,
    public readonly details?: ErrorDetail[],
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

type UnauthenticatedHandler = (error: ApiError) => void;
let onUnauthenticated: UnauthenticatedHandler | undefined;

/** 由认证模块（02）注册 401 处理（跳转登录）。 */
export function setUnauthenticatedHandler(handler: UnauthenticatedHandler | undefined): void {
  onUnauthenticated = handler;
}

export interface RequestOptions extends Omit<RequestInit, 'body'> {
  body?: unknown;
  /** 额外请求头，如 Idempotency-Key。 */
  headers?: Record<string, string>;
  /**
   * 401 不触发全局会话失效处理：读取会话本身（/users/me）时用，401 只表示未登录，由会话查询结果表达；
   * 旧的会话请求晚到的 401 不能清掉刚显式写入的新身份（17 CR G6）
   */
  skipAuthExpiry?: boolean;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** 读取 CSRF Cookie（02 REQ-002.04：写请求需在请求头回传）。 */
export function readCsrfToken(): string | undefined {
  if (typeof document === 'undefined') return undefined;
  const prefix = `${CSRF_COOKIE}=`;
  const found = document.cookie.split('; ').find((c) => c.startsWith(prefix));
  return found ? decodeURIComponent(found.slice(prefix.length)) : undefined;
}

function newRequestId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`
  );
}

export async function apiRequest<T>(
  path: string,
  { skipAuthExpiry, ...options }: RequestOptions = {},
): Promise<T> {
  const requestId = newRequestId();
  const headers: Record<string, string> = { 'X-Request-Id': requestId, ...options.headers };
  const method = (options.method ?? 'GET').toUpperCase();
  const csrf = SAFE_METHODS.has(method) ? undefined : readCsrfToken();
  if (csrf) headers[CSRF_HEADER] = csrf;
  let body: BodyInit | undefined;
  if (options.body instanceof FormData) {
    body = options.body;
  } else if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }

  let res: Response;
  try {
    res = await fetch(`${API_PREFIX}${path}`, {
      ...options,
      headers,
      body,
      credentials: 'include',
    });
  } catch {
    throw new ApiError(0, 'NETWORK_ERROR', '网络连接失败，请检查网络后重试', requestId);
  }

  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let data: unknown = undefined;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
  }

  if (!res.ok) {
    const err = (data ?? {}) as Partial<ErrorResponse>;
    const error = new ApiError(
      res.status,
      err.code ?? 'INTERNAL_ERROR',
      err.message ?? '服务暂时不可用，请稍后重试',
      err.requestId ?? res.headers.get('x-request-id') ?? requestId,
      err.details,
    );
    if (res.status === 401 && !skipAuthExpiry) onUnauthenticated?.(error);
    throw error;
  }
  return data as T;
}

export const api = {
  get: <T>(path: string, options?: RequestOptions) =>
    apiRequest<T>(path, { ...options, method: 'GET' }),
  post: <T>(path: string, body?: unknown, options?: RequestOptions) =>
    apiRequest<T>(path, { ...options, method: 'POST', body }),
  put: <T>(path: string, body?: unknown, options?: RequestOptions) =>
    apiRequest<T>(path, { ...options, method: 'PUT', body }),
  patch: <T>(path: string, body?: unknown, options?: RequestOptions) =>
    apiRequest<T>(path, { ...options, method: 'PATCH', body }),
  delete: <T>(path: string, options?: RequestOptions) =>
    apiRequest<T>(path, { ...options, method: 'DELETE' }),
};
