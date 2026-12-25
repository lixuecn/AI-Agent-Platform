import { describe, expect, it } from 'vitest';
import {
  AGENT_DRAFT_DEFAULTS,
  ASYNC_TIMEOUT_HARD_MAX_SECONDS,
  checkEndpointUrl,
  createAgentDraftSchemas,
} from '../src/registry';

const strict = createAgentDraftSchemas({ allowInsecureEndpoints: false });
const insecure = createAgentDraftSchemas({ allowInsecureEndpoints: true });

export const COMPLETE = {
  ...AGENT_DRAFT_DEFAULTS,
  name: '图片 Agent',
  description: '根据描述生成图片',
  category: 'design',
  capabilityIds: ['image.generate'],
  executionMode: 'async',
  executeUrl: 'https://agent.example.com/agents/image/tasks',
  healthUrl: 'https://agent.example.com/health',
  statusUrlTemplate: 'https://agent.example.com/agents/image/tasks/{externalTaskId}',
  priceMode: 'fixed',
  priceCredits: 100,
  timeoutSeconds: 300,
};

const paths = (r: { success: boolean; error?: { issues: { path: PropertyKey[] }[] } }) =>
  (r.error?.issues ?? []).map((i) => i.path.join('.'));

describe('07 REQ-002 草稿字段', () => {
  it('完整草稿通过；缺字段时 complete 失败而 partial 通过', () => {
    expect(strict.complete.safeParse(COMPLETE).success).toBe(true);
    const { description: _d, ...rest } = COMPLETE;
    expect(paths(strict.complete.safeParse(rest))).toContain('description');
    expect(strict.partial.safeParse({ name: '只有名称' }).success).toBe(true);
  });

  it('拒绝未知字段与超出范围的值', () => {
    expect(paths(strict.partial.safeParse({ hacker: 1 }))).toEqual(['']);
    const r = strict.partial.safeParse({
      name: '',
      capabilityIds: [],
      tags: Array.from({ length: 11 }, (_, i) => `t${i}`),
      maxConcurrency: 21,
      timeoutSeconds: 3601,
      authType: 'none',
    });
    expect(paths(r).sort()).toEqual(
      ['authType', 'capabilityIds', 'maxConcurrency', 'name', 'tags', 'timeoutSeconds'].sort(),
    );
  });

  it('长任务支持：异步超时默认上限 3600；选项可放宽，但不超过 24 小时；同步仍 ≤ 120', () => {
    const t = (schemas: typeof strict, v: number, mode = 'async') =>
      schemas.complete.safeParse({ ...COMPLETE, executionMode: mode, timeoutSeconds: v }).success;
    expect(t(strict, 3600)).toBe(true);
    expect(t(strict, 3601)).toBe(false);
    const wide = createAgentDraftSchemas({
      allowInsecureEndpoints: false,
      asyncTimeoutMaxSeconds: 86_400,
    });
    expect(t(wide, 86_400)).toBe(true);
    expect(t(wide, 86_401)).toBe(false);
    const beyond = createAgentDraftSchemas({
      allowInsecureEndpoints: false,
      asyncTimeoutMaxSeconds: 999_999,
    });
    expect(t(beyond, ASYNC_TIMEOUT_HARD_MAX_SECONDS + 1)).toBe(false);
    const { statusUrlTemplate: _s, ...sync } = COMPLETE;
    expect(
      paths(wide.complete.safeParse({ ...sync, executionMode: 'sync', timeoutSeconds: 121 })),
    ).toContain('timeoutSeconds');
  });

  it('跨字段规则：异步必须有状态地址；legacy 仅同步；同步超时 ≤ 120；固定报价 ≥ 1；免费不能设积分', () => {
    const { statusUrlTemplate: _s, ...noStatus } = COMPLETE;
    expect(paths(strict.complete.safeParse(noStatus))).toContain('statusUrlTemplate');
    expect(
      paths(
        strict.partial.safeParse({ protocolVersion: 'legacy-messages', executionMode: 'async' }),
      ),
    ).toContain('executionMode');
    expect(
      paths(strict.partial.safeParse({ executionMode: 'sync', timeoutSeconds: 121 })),
    ).toContain('timeoutSeconds');
    expect(paths(strict.complete.safeParse({ ...COMPLETE, priceCredits: 0 }))).toContain(
      'priceCredits',
    );
    expect(paths(strict.partial.safeParse({ priceMode: 'free', priceCredits: 5 }))).toContain(
      'priceCredits',
    );
    expect(
      paths(
        strict.partial.safeParse({
          executionMode: 'sync',
          statusUrlTemplate: 'https://a.example.com/t/{externalTaskId}',
        }),
      ),
    ).toContain('statusUrlTemplate');
  });

  it('健康、状态、取消地址必须与执行地址同一主机', () => {
    const r = strict.complete.safeParse({
      ...COMPLETE,
      healthUrl: 'https://other.example.com/health',
      cancelUrlTemplate: 'https://evil.example.com/t/{externalTaskId}/cancel',
    });
    expect(paths(r).sort()).toEqual(['cancelUrlTemplate', 'healthUrl']);
  });
});

describe('07 REQ-002.02 URL 规则', () => {
  const bad = (url: string, template = false) =>
    typeof checkEndpointUrl(url, { allowInsecure: false, template }) === 'string';

  it('生产模式拒绝 http、用户信息、非默认端口、片段与查询中的凭据', () => {
    expect(bad('http://agent.example.com/run')).toBe(true);
    expect(bad('https://user:pass@agent.example.com/run')).toBe(true);
    expect(bad('https://agent.example.com:8443/run')).toBe(true);
    expect(bad('https://agent.example.com/run#x')).toBe(true);
    expect(bad('https://agent.example.com/run?token=abc')).toBe(true);
    expect(bad('https://agent.example.com/run?API_KEY=abc')).toBe(true);
    expect(bad('https://agent.example.com/run?lang=zh')).toBe(false);
    expect(bad('https://agent.example.com:443/run')).toBe(false);
    expect(bad('not a url')).toBe(true);
  });

  it('状态模板只能有一个 {externalTaskId} 占位且位于路径中', () => {
    expect(bad('https://a.example.com/t/{externalTaskId}', true)).toBe(false);
    expect(bad('https://a.example.com/t/{id}', true)).toBe(true);
    expect(bad('https://a.example.com/t/{externalTaskId}/{externalTaskId}', true)).toBe(true);
    expect(bad('https://a.example.com/t', true)).toBe(true);
    expect(bad('https://a.example.com/t?id={externalTaskId}', true)).toBe(true);
    expect(bad('https://a.example.com/{externalTaskId}')).toBe(true); // 非模板字段不允许占位
  });

  it('本地测试模式允许 http 与任意端口，仍拒绝凭据', () => {
    expect(
      insecure.partial.safeParse({ executeUrl: 'http://localhost:3005/agents/x/tasks' }).success,
    ).toBe(true);
    expect(insecure.partial.safeParse({ executeUrl: 'http://u:p@localhost:3005/x' }).success).toBe(
      false,
    );
    expect(strict.partial.safeParse({ executeUrl: 'http://localhost:3005/x' }).success).toBe(false);
  });
});

describe('07 CR 回归：地址规则', () => {
  const ok = (raw: string, template = false) =>
    typeof checkEndpointUrl(raw, { allowInsecure: false, template }) !== 'string';

  it('占位符不能出现在主机名、查询参数中，也不能残留其他花括号', () => {
    expect(ok('https://{externalTaskId}.example.com/tasks', true)).toBe(false);
    expect(ok('https://a.example.com/tasks?id={externalTaskId}', true)).toBe(false);
    expect(ok('https://a.example.com/{externalTaskId}/{x', true)).toBe(false);
    expect(ok('https://a.example.com/tasks/{externalTaskId}/status', true)).toBe(true);
    const r = strict.complete.safeParse({
      ...COMPLETE,
      executeUrl: 'https://task_1.example.com/run',
      healthUrl: 'https://task_1.example.com/health',
      statusUrlTemplate: 'https://{externalTaskId}.example.com/tasks',
    });
    expect(paths(r)).toContain('statusUrlTemplate');
  });

  it('生产模式拒绝 IP 字面量（含非标准写法与 IPv6）、单标签与内网主机名；测试模式放行', () => {
    for (const host of [
      '127.0.0.1',
      '0x7f.1',
      '2130706433',
      '10.0.0.8',
      '8.8.8.8',
      '[::1]',
      '[::ffff:127.0.0.1]',
      'localhost',
      'api.localhost',
      'intranet',
      'svc.internal',
      'printer.local',
    ])
      expect(ok(`https://${host}/run`), host).toBe(false);
    expect(typeof checkEndpointUrl('http://127.0.0.1:4100/run', { allowInsecure: true })).not.toBe(
      'string',
    );
  });

  it('查询参数凭据按规范化键名识别', () => {
    for (const key of [
      'api-key',
      'API_KEY',
      'x-api-key',
      'access.token',
      'client_secret',
      'Sig',
      'jwt',
    ])
      expect(ok(`https://a.example.com/run?${encodeURIComponent(key)}=v`), key).toBe(false);
    expect(ok('https://a.example.com/run?lang=zh&model=v2')).toBe(true);
  });

  it('草稿不接受开发者填写 credentialRef（由 08 凭据端口提供）', () => {
    expect(paths(strict.partial.safeParse({ credentialRef: 'cred_other_user' }))).toEqual(['']);
  });
});
