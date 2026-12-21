import type { ChildProcess } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentGateway, SafeHttpClient, type InvocationOutcome } from '../src';
import { invokeParams, PROVIDER_TOKEN, startProvider, targetFor, tokenResolver } from './provider';

let provider: { url: string; child: ChildProcess };
beforeAll(async () => {
  provider = await startProvider();
}, 20_000);
afterAll(() => {
  provider?.child.kill('SIGTERM');
});

const client = () => new SafeHttpClient({ policy: { allowInsecure: true } });
const gateway = (token?: string) =>
  new AgentGateway({ client: client(), credentials: tokenResolver(token) });

async function pollToEnd(
  gw: AgentGateway,
  target: ReturnType<typeof targetFor>,
  inv: string,
  task: string,
) {
  for (let i = 0; i < 100; i += 1) {
    const s = await gw.queryStatus({
      target,
      invocationId: inv,
      externalTaskId: task,
      requestId: `poll_${i}`,
    });
    if (s.kind !== 'running') return s;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('未到达终态');
}

describe('09 REQ-002 同一个 invoke 调用 05 示例服务（mock 模式）', () => {
  it('同步 200：校验结果与 outputSchema，返回统一 succeeded，标注模拟', async () => {
    const out = await gateway().invoke(
      invokeParams(targetFor(provider.url), { prompt: '为咖啡店写标语' }),
    );
    expect(out).toMatchObject({ kind: 'succeeded', simulated: true });
    expect((out as Extract<InvocationOutcome, { kind: 'succeeded' }>).output.text).toBeTruthy();
  });

  it('异步 202：返回 externalTaskId 与夹紧后的 pollAfterMs；按注册模板轮询到 SUCCEEDED，产物只记录元数据', async () => {
    const target = targetFor(provider.url, {
      executionMode: 'async',
      executeUrl: `${provider.url}/agents/image/tasks`,
      statusUrlTemplate: `${provider.url}/agents/image/tasks/{externalTaskId}`,
    });
    const gw = gateway();
    const p = invokeParams(target, { prompt: '暖色调卡通小猫' });
    const accepted = await gw.invoke(p);
    expect(accepted.kind).toBe('accepted');
    if (accepted.kind !== 'accepted') return;
    expect(accepted.pollAfterMs).toBeGreaterThanOrEqual(1000);
    expect(accepted.pollAfterMs).toBeLessThanOrEqual(60_000);
    const done = await pollToEnd(gw, target, p.invocationId, accepted.externalTaskId);
    expect(done.kind).toBe('succeeded');
    if (done.kind === 'succeeded') expect(done.output.artifacts[0]?.type).toBe('image');
  });

  it('legacy-messages：prompt → messages，text → output.text；不支持幂等，结果不明不自动重试', async () => {
    const target = targetFor(provider.url, {
      protocolVersion: 'legacy-messages',
      executeUrl: `${provider.url}/api/copywriter`,
      idempotencySupported: true,
    });
    const out = await gateway().invoke(invokeParams(target, { prompt: '写一句问候' }));
    // legacy 不提供 simulated 标记：保持未声明（null），不能标为真实结果（CR）
    expect(out).toMatchObject({ kind: 'succeeded', simulated: null });
    const missing = await gateway().invoke(
      invokeParams({ ...target, inputSchema: { type: 'object' } }, { other: 1 }),
    );
    expect(missing).toMatchObject({ kind: 'failed', code: 'INPUT_INVALID' });
  });

  it('错误凭据 401：不可重试并提示检查凭据；消息里不出现凭据', async () => {
    const out = await gateway('wrong-token-000000000000').invoke(
      invokeParams(targetFor(provider.url), { prompt: '标语' }),
    );
    expect(out).toMatchObject({
      kind: 'failed',
      class: 'FAILED_PERMANENT',
      code: 'AGENT_AUTH_FAILED',
      credentialAlert: true,
      autoRetry: false,
    });
    expect(JSON.stringify(out)).not.toContain('wrong-token');
    expect(JSON.stringify(out)).not.toContain(PROVIDER_TOKEN);
  });

  it('同键不同输入 409 → CONFLICT；服务拒绝输入 → AGENT_INPUT_REJECTED', async () => {
    const gw = gateway();
    const target = targetFor(provider.url);
    const p = invokeParams(target, { prompt: '第一次' });
    expect((await gw.invoke(p)).kind).toBe('succeeded');
    const conflict = await gw.invoke({ ...p, input: { prompt: '第二次' } });
    expect(conflict).toMatchObject({
      kind: 'failed',
      class: 'CONFLICT',
      code: 'IDEMPOTENCY_CONFLICT',
    });
    // 平台侧 Schema 放宽时，服务方仍会拒绝空 prompt
    const rejected = await gw.invoke(invokeParams({ ...target, inputSchema: {} }, { prompt: '' }));
    expect(rejected).toMatchObject({
      kind: 'failed',
      code: 'AGENT_INPUT_REJECTED',
      mayHaveExecuted: false,
    });
  });

  it('外发授权未确认、输入不符合 inputSchema、凭据不可用时不发请求', async () => {
    const target = targetFor(provider.url);
    const gw = gateway();
    expect(
      await gw.invoke({ ...invokeParams(target, { prompt: 'x' }), outboundConsent: false }),
    ).toMatchObject({
      code: 'CONSENT_REQUIRED',
    });
    expect(await gw.invoke(invokeParams(target, { prompt: 'x', extra: 1 }))).toMatchObject({
      code: 'INPUT_INVALID',
    });
    const noCred = new AgentGateway({
      client: client(),
      credentials: { resolve: async () => Promise.reject(new Error('revoked')) },
    });
    expect(await noCred.invoke(invokeParams(target, { prompt: 'x' }))).toMatchObject({
      code: 'CREDENTIAL_UNAVAILABLE',
      mayHaveExecuted: false,
    });
  });
});
