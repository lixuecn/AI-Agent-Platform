import { describe, expect, it } from 'vitest';
import { assertOwned } from '../src/auth/ownership.js';

const me = { id: 'u1', roles: ['USER' as const] };
const admin = { id: 'a1', roles: ['USER' as const, 'ADMIN' as const] };

describe('assertOwned（REQ-005.02）', () => {
  it('returns a resource owned by the user', () => {
    const r = { ownerId: 'u1', name: 'x' };
    expect(assertOwned(r, me)).toBe(r);
  });

  it('throws NOT_FOUND for a resource owned by someone else', () => {
    expect(() => assertOwned({ ownerId: 'u2' }, me)).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND', status: 404 }),
    );
  });

  it('throws the same NOT_FOUND for a missing resource', () => {
    expect(() => assertOwned(null, me)).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND', status: 404 }),
    );
  });

  it('allows admins only with an explicit override', () => {
    const r = { ownerId: 'u2' };
    expect(() => assertOwned(r, admin)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    expect(assertOwned(r, admin, { adminOverride: true })).toBe(r);
    expect(() => assertOwned(r, me, { adminOverride: true })).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
  });
});
