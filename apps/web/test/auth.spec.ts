import { afterEach, describe, expect, it, vi } from 'vitest';
import { safeReturnTo } from '../src/features/auth/return-to';
import { api } from '../src/lib/api-client';

describe('safeReturnTo（02 REQ-002.03）', () => {
  it.each(['/jobs', '/jobs/123?tab=log', '/account/profile'])('keeps in-site path %s', (p) => {
    expect(safeReturnTo(p)).toBe(p);
  });

  it.each([
    null,
    '',
    'https://evil.com',
    '//evil.com',
    '/\\evil.com',
    'javascript:alert(1)',
    '/\tevil',
    'jobs',
  ])('falls back to /dashboard for %j', (p) => {
    expect(safeReturnTo(p)).toBe('/dashboard');
  });
});

describe('api client CSRF header', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.cookie = 'csrf_token=; expires=Thu, 01 Jan 1970 00:00:00 GMT';
  });

  function mockFetch() {
    const fn = vi
      .fn()
      .mockImplementation(async () => new Response(JSON.stringify({}), { status: 200 }));
    vi.stubGlobal('fetch', fn);
    return fn;
  }

  it('sends X-CSRF-Token from the cookie on writes but not on reads', async () => {
    document.cookie = 'csrf_token=abc123';
    const fn = mockFetch();
    await api.patch('/users/me', { nickname: 'x' });
    await api.get('/users/me');
    expect(fn.mock.calls[0]![1].headers['X-CSRF-Token']).toBe('abc123');
    expect(fn.mock.calls[1]![1].headers['X-CSRF-Token']).toBeUndefined();
  });

  it('omits the header when there is no cookie', async () => {
    const fn = mockFetch();
    await api.post('/auth/login', {});
    expect(fn.mock.calls[0]![1].headers['X-CSRF-Token']).toBeUndefined();
  });
});
