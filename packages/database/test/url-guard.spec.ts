import { describe, expect, it } from 'vitest';
import { assertTestDatabaseUrl } from '../src/test-utils/migrate';

describe('assertTestDatabaseUrl', () => {
  it('accepts a test database', () => {
    expect(assertTestDatabaseUrl('postgresql://u:p@localhost:5432/agent_studio_test')).toContain(
      'test',
    );
  });
  it('rejects a non-test database', () => {
    expect(() => assertTestDatabaseUrl('postgresql://u:p@localhost:5432/agent_studio')).toThrow(
      /非测试库/,
    );
  });
  it('rejects names that merely contain "test"', () => {
    expect(() => assertTestDatabaseUrl('postgresql://u:p@localhost:5432/latest')).toThrow(
      /非测试库/,
    );
    expect(() => assertTestDatabaseUrl('postgresql://u:p@localhost:5432/contest')).toThrow(
      /非测试库/,
    );
  });
  it('rejects the application database', () => {
    const url = 'postgresql://u:p@localhost:5432/app_test';
    expect(() => assertTestDatabaseUrl(url, url)).toThrow(/同一个库/);
  });
  it('rejects missing url', () => expect(() => assertTestDatabaseUrl(undefined)).toThrow());
});
