import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AGENT_PROTOCOL_JSON_SCHEMAS,
  asyncAcceptedSchema,
  createAgentProtocolSchemas,
  healthSchema,
  invocationRequestSchema,
  invocationResponseSchema,
  legacyMessagesRequestSchema,
  legacyMessagesResponseSchema,
  PROTOCOL_EXAMPLES,
  protocolFailureSchema,
  syncResultSchema,
  taskStatusSchema,
  toProtocolJsonSchema,
} from '../src/agent-protocol';

const ex = PROTOCOL_EXAMPLES;

describe('05 REQ-001 协议契约', () => {
  it.each([
    ['health', healthSchema, ex.health],
    ['invocationRequest', invocationRequestSchema, ex.invocationRequest],
    ['syncResult', syncResultSchema, ex.syncResult],
    ['asyncAccepted', asyncAcceptedSchema, ex.asyncAccepted],
    ['taskStatusRunning', taskStatusSchema, ex.taskStatusRunning],
    ['failure', protocolFailureSchema, ex.failure],
    ['legacyMessagesRequest', legacyMessagesRequestSchema, ex.legacyMessagesRequest],
    ['legacyMessagesResponse', legacyMessagesResponseSchema, ex.legacyMessagesResponse],
  ] as const)('PRD §8 示例 %s 通过对应 Schema', (_name, schema, value) => {
    expect(schema.safeParse(value).success).toBe(true);
  });

  it('创建任务的三种响应（同步、异步受理、失败）都属于 invocationResponse', () => {
    for (const v of [ex.syncResult, ex.asyncAccepted, ex.failure])
      expect(invocationResponseSchema.safeParse(v).success).toBe(true);
  });

  it('状态查询终态复用 output / error 结构，未知状态被拒绝', () => {
    const base = { ...ex.taskStatusRunning };
    expect(
      taskStatusSchema.safeParse({ ...base, status: 'SUCCEEDED', output: ex.syncResult.output })
        .success,
    ).toBe(true);
    expect(
      taskStatusSchema.safeParse({ ...base, status: 'FAILED', error: ex.failure.error }).success,
    ).toBe(true);
    expect(taskStatusSchema.safeParse({ ...base, status: 'CANCELLED' }).success).toBe(true);
    for (const status of ['DONE', 'PENDING', 'succeeded', 'UNKNOWN_OUTCOME'])
      expect(taskStatusSchema.safeParse({ ...base, status }).success).toBe(false);
    // 终态缺少必需结构
    expect(taskStatusSchema.safeParse({ ...base, status: 'SUCCEEDED' }).success).toBe(false);
    expect(taskStatusSchema.safeParse({ ...base, status: 'FAILED' }).success).toBe(false);
    expect(taskStatusSchema.safeParse({ ...base, updatedAt: 'yesterday' }).success).toBe(false);
  });

  it('缺少 invocationId 的结果、请求与受理被拒绝', () => {
    const { invocationId: _a, ...sync } = ex.syncResult;
    const { invocationId: _b, ...req } = ex.invocationRequest;
    const { invocationId: _c, ...acc } = ex.asyncAccepted;
    expect(syncResultSchema.safeParse(sync).success).toBe(false);
    expect(invocationRequestSchema.safeParse(req).success).toBe(false);
    expect(asyncAcceptedSchema.safeParse(acc).success).toBe(false);
    expect(asyncAcceptedSchema.safeParse({ ...ex.asyncAccepted, externalTaskId: '' }).success).toBe(
      false,
    );
  });

  it('产物与附件地址必须是 https；本地测试模式才允许 http', () => {
    const withUrl = (url: string) => ({
      ...ex.syncResult,
      output: { text: 'x', artifacts: [{ type: 'image', mimeType: 'image/png', url }] },
    });
    for (const url of [
      'http://agent.example.com/a.png',
      'ftp://agent.example.com/a.png',
      'javascript:alert(1)',
      'file:///etc/passwd',
      '/artifacts/a.png',
    ])
      expect(syncResultSchema.safeParse(withUrl(url)).success, url).toBe(false);
    expect(syncResultSchema.safeParse(withUrl('https://cdn.example.com/a.png')).success).toBe(true);

    const local = createAgentProtocolSchemas({ allowInsecureUrls: true });
    expect(local.syncResult.safeParse(withUrl('http://localhost:3005/a.png')).success).toBe(true);
    expect(local.syncResult.safeParse(withUrl('ftp://localhost/a.png')).success).toBe(false);

    const att = (url: string) => ({
      ...ex.invocationRequest,
      attachments: [{ name: 'a.png', mimeType: 'image/png', url }],
    });
    expect(invocationRequestSchema.safeParse(att('http://x.example.com/a')).success).toBe(false);
    expect(invocationRequestSchema.safeParse(att('https://x.example.com/a')).success).toBe(true);
  });

  it('请求的其他约束：协议版本固定、callback 只能为 null、产物数有上限、产物类型受限', () => {
    expect(
      invocationRequestSchema.safeParse({ ...ex.invocationRequest, protocolVersion: 'v2' }).success,
    ).toBe(false);
    expect(
      invocationRequestSchema.safeParse({
        ...ex.invocationRequest,
        callback: { url: 'https://evil.example.com' },
      }).success,
    ).toBe(false);
    const art = { type: 'image', mimeType: 'image/png', url: 'https://a.example.com/x' };
    const many = { ...ex.syncResult, output: { text: '', artifacts: Array(21).fill(art) } };
    expect(syncResultSchema.safeParse(many).success).toBe(false);
    const badType = {
      ...ex.syncResult,
      output: { text: '', artifacts: [{ ...art, type: 'exe' }] },
    };
    expect(syncResultSchema.safeParse(badType).success).toBe(false);
    expect(
      protocolFailureSchema.safeParse({
        ...ex.failure,
        error: { code: 'lower case', message: 'x', retryable: true },
      }).success,
    ).toBe(false);
  });

  describe('JSON Schema 导出', () => {
    const dir = path.resolve(import.meta.dirname, '../schemas/agent-protocol');

    it('仓库中的 JSON Schema 文件与源 Schema 一致（运行 contracts:export-schemas 更新）', () => {
      expect(readdirSync(dir).sort()).toEqual(Object.keys(AGENT_PROTOCOL_JSON_SCHEMAS).sort());
      for (const [file, schema] of Object.entries(AGENT_PROTOCOL_JSON_SCHEMAS)) {
        const onDisk: unknown = JSON.parse(readFileSync(path.join(dir, file), 'utf8'));
        expect(onDisk, file).toEqual(toProtocolJsonSchema(schema));
      }
    });

    it('不含远程或外部 $ref', () => {
      const refs: string[] = [];
      const walk = (v: unknown) => {
        if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v === 'object')
          for (const [k, x] of Object.entries(v)) {
            if (k === '$ref' && typeof x === 'string') refs.push(x);
            walk(x);
          }
      };
      for (const schema of Object.values(AGENT_PROTOCOL_JSON_SCHEMAS))
        walk(toProtocolJsonSchema(schema));
      expect(refs.filter((r) => !r.startsWith('#'))).toEqual([]);
    });
  });
});
