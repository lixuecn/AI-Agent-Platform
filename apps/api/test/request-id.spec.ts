import { describe, expect, it } from 'vitest';
import { resolveRequestId } from '../src/common/request-id.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('resolveRequestId', () => {
  it('keeps a valid id', () => expect(resolveRequestId('abc_123-X')).toBe('abc_123-X'));
  it.each([undefined, '', 'bad id!', 'a'.repeat(65), '<script>'])(
    'replaces invalid %j with uuid',
    (v) => {
      expect(resolveRequestId(v)).toMatch(UUID);
    },
  );
  it('uses first value of array header', () =>
    expect(resolveRequestId(['ok1', 'ok2'])).toBe('ok1'));
});
