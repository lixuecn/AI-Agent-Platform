import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api, setUnauthenticatedHandler } from '../src/lib/api-client';

function mockFetch(status: number, body: unknown, headers: Record<string, string> = {}) {
  const fn = vi
    .fn()
    .mockResolvedValue(
      new Response(body === undefined ? null : JSON.stringify(body), { status, headers }),
    );
  vi.stubGlobal('fetch', fn);
  return fn;
}

afterEach(() => {
  vi.unstubAllGlobals();
  setUnauthenticatedHandler(undefined);
});

describe('api client', () => {
  it('prefixes path, sends request id and credentials', async () => {
    const fn = mockFetch(200, { ok: true });
    await expect(api.get('/health')).resolves.toEqual({ ok: true });
    const [url, init] = fn.mock.calls[0]!;
    expect(url).toBe('/api/v1/health');
    expect(init.credentials).toBe('include');
    expect(init.headers['X-Request-Id']).toBeTruthy();
  });

  it('maps 400 error body to ApiError with code, requestId and details', async () => {
    mockFetch(400, {
      code: 'VALIDATION_FAILED',
      message: '参数错误',
      requestId: 'r-1',
      details: [{ path: 'title', message: 'required' }],
    });
    const err = (await api.post('/jobs', {}).catch((e: unknown) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 400, code: 'VALIDATION_FAILED', requestId: 'r-1' });
    expect(err.details?.[0]?.path).toBe('title');
  });

  it('maps 500 without body to INTERNAL_ERROR using response request id', async () => {
    mockFetch(500, undefined, { 'x-request-id': 'r-2' });
    await expect(api.get('/x')).rejects.toMatchObject({ code: 'INTERNAL_ERROR', requestId: 'r-2' });
  });

  it('invokes unauthenticated handler on 401', async () => {
    const handler = vi.fn();
    setUnauthenticatedHandler(handler);
    mockFetch(401, { code: 'UNAUTHENTICATED', message: '未登录', requestId: 'r-3' });
    await expect(api.get('/users/me')).rejects.toBeInstanceOf(ApiError);
    expect(handler).toHaveBeenCalledOnce();
  });

  it('maps network failure to NETWORK_ERROR', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('failed')));
    await expect(api.get('/x')).rejects.toMatchObject({ status: 0, code: 'NETWORK_ERROR' });
  });
});
