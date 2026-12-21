import { describe, expect, it } from 'vitest';
import { DEFAULT_INPUT_SCHEMA, DEFAULT_OUTPUT_SCHEMA } from '@agent-studio/contracts';
import { schemaCompileIssues } from '../src/registry/schema-compile.js';

describe('07 DES-002 Ajv 离线编译检查', () => {
  it('默认模板可编译；未提供的字段跳过', () => {
    expect(
      schemaCompileIssues({
        inputSchema: DEFAULT_INPUT_SCHEMA,
        outputSchema: DEFAULT_OUTPUT_SCHEMA,
      }),
    ).toEqual([]);
    expect(schemaCompileIssues({})).toEqual([]);
  });

  it('元 Schema 不合法、悬空引用、远程引用都不能编译', () => {
    const issues = schemaCompileIssues({
      inputSchema: { type: 'object', required: ['a', 'a'] },
      outputSchema: { type: 'object', properties: { x: { $ref: 'https://evil.example.com/s' } } },
    });
    expect(issues.map((i) => i.path)).toEqual(['inputSchema', 'outputSchema']);
    expect(
      schemaCompileIssues({ inputSchema: { type: 'object', examples: 'x' } }).map((i) => i.path),
    ).toEqual(['inputSchema']);
  });

  it('同一 Schema 重复编译不受缓存影响', () => {
    const s = { $id: 'https://a.example.com/s', type: 'object' };
    expect(schemaCompileIssues({ inputSchema: s, outputSchema: s })).toEqual([]);
    expect(schemaCompileIssues({ inputSchema: s })).toEqual([]);
  });

  it('09 CR：不消耗输入的循环引用被拒绝，正常的树形递归通过', () => {
    expect(
      schemaCompileIssues({ inputSchema: { type: 'object', $ref: '#' } })[0]?.message,
    ).toContain('循环引用');
    const tree = {
      type: 'object',
      properties: { children: { type: 'array', items: { $ref: '#' } } },
    };
    expect(schemaCompileIssues({ inputSchema: tree })).toEqual([]);
  });
});
