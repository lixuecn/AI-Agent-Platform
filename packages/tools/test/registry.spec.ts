import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  createBuiltinRegistry,
  defineTool,
  InMemoryPlatformQuery,
  MockImageProvider,
  toJsonSchema,
  toolMetaSchema,
  ToolRegistry,
} from '../src';
import { tmpStorage } from './fixtures';

const builtin = () =>
  createBuiltinRegistry({
    storage: tmpStorage(),
    imageProvider: new MockImageProvider(),
    platformQuery: new InMemoryPlatformQuery(),
  });

const tool = (id: string, over: object = {}) =>
  defineTool({
    id,
    version: 1,
    name: 'x',
    description: 'x',
    riskLevel: 'LOW',
    timeoutMs: 1000,
    hasSideEffects: false,
    input: z.object({}),
    output: z.object({}),
    usage: () => ({ kind: 'TOOL', provider: 'builtin', model: id }),
    execute: async () => ({ output: {} }),
    ...over,
  });

describe('04 REQ-001.01 工具定义', () => {
  it('预置工具定义均通过定义 schema', () => {
    const list = builtin().list();
    expect(list.map((t) => t.id).sort()).toEqual([
      'file.generate',
      'image.generate',
      'platform.query',
    ]);
    for (const def of list) expect(toolMetaSchema.safeParse(def).success, def.id).toBe(true);
  });

  it('输入输出生成 JSON Schema', () => {
    const file = builtin().get('file.generate')!;
    const schema = toJsonSchema(file.input);
    expect(schema).toMatchObject({
      type: 'object',
      required: expect.arrayContaining(['filename', 'mimeType', 'content']),
    });
    expect(schema).not.toHaveProperty('$schema');
    expect(toJsonSchema(builtin().get('platform.query')!.input)).toHaveProperty('oneOf');
  });

  it('ID 重复时注册失败', () => {
    expect(() => new ToolRegistry().register(tool('a.b')).register(tool('a.b'))).toThrow(/重复/);
  });

  it.each([
    ['大写 ID', tool('File.generate')],
    ['缺少域', tool('generate')],
    ['超过两段（P3-03）', tool('a.b.c')],
    ['超时超过 120 秒', tool('a.b', { timeoutMs: 120_001 })],
    ['版本非正整数', tool('a.b', { version: 0 })],
  ])('非法定义被拒绝：%s', (_name, def) => {
    expect(() => new ToolRegistry().register(def)).toThrow(/不合法/);
  });
});
