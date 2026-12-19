import { describe, expect, it } from 'vitest';
import { REDACTED, redactObject } from '../src/common/redact.js';

describe('redactObject', () => {
  it('redacts sensitive keys case-insensitively at any depth without mutating input', () => {
    const input = {
      Password: 'p',
      user: { AccessToken: 't', name: 'n' },
      items: [{ client_secret: 's' }],
      when: new Date(0),
    };
    const out = redactObject(input) as Record<string, unknown>;
    expect(out).toEqual({
      Password: REDACTED,
      user: { AccessToken: REDACTED, name: 'n' },
      items: [{ client_secret: REDACTED }],
      when: new Date(0),
    });
    expect(input.Password).toBe('p');
  });
});
