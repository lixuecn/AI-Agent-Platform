import { describe, expect, it } from 'vitest';
import { assertAccessible, assertOwned } from '../src/auth/ownership.js';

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

describe('assertAccessible（06 REQ-001.02）', () => {
  const reviewer = { id: 'r1', roles: ['USER' as const, 'REVIEWER' as const] };
  it('allows the owner and the listed roles, otherwise NOT_FOUND', () => {
    const r = { ownerId: 'u2' };
    expect(assertAccessible(r, { id: 'u2', roles: ['USER'] })).toBe(r);
    expect(assertAccessible(r, reviewer, ['REVIEWER', 'ADMIN'])).toBe(r);
    expect(() => assertAccessible(r, reviewer)).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND', status: 404 }),
    );
    expect(() => assertAccessible(r, me, ['REVIEWER'])).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
    expect(() => assertAccessible(null, reviewer, ['REVIEWER'])).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
  });
});
