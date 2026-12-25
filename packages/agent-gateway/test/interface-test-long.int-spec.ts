import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  E2E_ITEM,
  e2eDelayMs,
  runInterfaceTest,
  SafeHttpClient,
  settleE2eItems,
  type InterfaceTestCheck,
  type InterfaceTestReport,
} from '../src';
import { PROVIDER_TOKEN, targetFor } from './provider';

const client = new SafeHttpClient({ policy: { allowInsecure: true } });
const statusOf = (r: { items: InterfaceTestCheck[] }) =>
  Object.fromEntries(r.items.map((i) => [i.id, i.status]));

/**
 * 符合协议的异步假服务：任务在 doneAfterMs 后成功（Infinity 表示一直 RUNNING）；
 * statusMode=bad 时状态查询返回不合法的状态值。
 */
function asyncServer(opts: {
  doneAfterMs: number;
  statusMode?: 'ok' | 'bad';
  /** 第 2 次起的状态查询延迟响应（模拟慢查询） */
  laterStatusDelayMs?: number;
  /** 把平台凭据当作 externalTaskId 返回（错误实现） */
  echoToken?: boolean;
}) {
  let statusQueries = 0;
  const tasks = new Map<string, { id: string; input: string; at: number; invocationId: string }>();
  const json = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const fail = (res: http.ServerResponse, status: number, code: string) =>
    json(res, status, {
      protocolVersion: 'marketplace-http-v1',
      invocationId: null,
      status: 'FAILED',
      error: { code, message: code, retryable: false },
    });
  return http.createServer((req, res) => {
    let data = '';
    req.on('data', (c: Buffer) => (data += c.toString()));
    req.on('end', () => {
      if (req.url === '/health')
        return json(res, 200, { status: 'ok', protocolVersion: 'marketplace-http-v1' });
      if (req.headers.authorization !== `Bearer ${PROVIDER_TOKEN}`)
        return fail(res, 401, 'UNAUTHORIZED');
      const m = /^\/tasks\/([^/?]+)$/.exec(req.url ?? '');
      if (req.method === 'GET' && m) {
        statusQueries += 1;
        const t = [...tasks.values()].find((x) => x.id === decodeURIComponent(m[1]!));
        if (!t) return fail(res, 404, 'TASK_NOT_FOUND');
        const done = Date.now() - t.at >= opts.doneAfterMs;
        const base = {
          protocolVersion: 'marketplace-http-v1',
          invocationId: t.invocationId,
          externalTaskId: t.id,
          updatedAt: new Date().toISOString(),
        };
        if (opts.statusMode === 'bad') return json(res, 200, { ...base, status: 'WORKING' });
        if (statusQueries > 1 && opts.laterStatusDelayMs) {
          const timer = setTimeout(
            () =>
              json(
                res,
                200,
                done
                  ? { ...base, status: 'SUCCEEDED', output: { text: 'done', artifacts: [] } }
                  : { ...base, status: 'RUNNING' },
              ),
            opts.laterStatusDelayMs,
          );
          res.on('close', () => clearTimeout(timer));
          return;
        }
        return json(
          res,
          200,
          done
            ? { ...base, status: 'SUCCEEDED', output: { text: 'done', artifacts: [] } }
            : { ...base, status: 'RUNNING' },
        );
      }
      if (req.method === 'POST' && req.url === '/tasks') {
        let body: { invocationId: string; input: unknown };
        try {
          body = JSON.parse(data) as typeof body;
        } catch {
          return fail(res, 400, 'INVALID_REQUEST');
        }
        if (!body.input || typeof body.input !== 'object') return fail(res, 400, 'INVALID_INPUT');
        const input = JSON.stringify(body.input);
        const existing = tasks.get(body.invocationId);
        if (existing && existing.input !== input) return fail(res, 409, 'IDEMPOTENCY_CONFLICT');
        const t = existing ?? {
          id: opts.echoToken ? PROVIDER_TOKEN : `task_${tasks.size + 1}`,
          input,
          at: Date.now(),
          invocationId: body.invocationId,
        };
        tasks.set(body.invocationId, t);
        return json(res, 202, {
          protocolVersion: 'marketplace-http-v1',
          invocationId: body.invocationId,
          status: 'ACCEPTED',
          externalTaskId: t.id,
          pollAfterMs: 100,
        });
      }
      fail(res, 404, 'NOT_FOUND');
    });
  });
}

async function listen(server: http.Server) {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const asyncTarget = (base: string) =>
  targetFor(base, {
    executionMode: 'async',
    executeUrl: `${base}/tasks`,
    statusUrlTemplate: `${base}/tasks/{externalTaskId}`,
    timeoutSeconds: 3600,
  });

describe('09 长任务支持：协议测试与端到端拆分', () => {
  const servers: http.Server[] = [];
  const start = async (o: Parameters<typeof asyncServer>[0]) => {
    const s = asyncServer(o);
    servers.push(s);
    return listen(s);
  };
  afterAll(() => Promise.all(servers.map((s) => new Promise((r) => s.close(r)))));

  let slow: InterfaceTestReport;
  let slowMs = 0;
  beforeAll(async () => {
    const base = await start({ doneAfterMs: Infinity });
    const t0 = Date.now();
    slow = await runInterfaceTest({
      client,
      target: asyncTarget(base),
      healthUrl: `${base}/health`,
      token: PROVIDER_TOKEN,
      input: { prompt: '一段很长的视频' },
      mode: 'contract',
      statusWindowMs: 500,
    });
    slowMs = Date.now() - t0;
  });

  it('慢任务：协议各项通过，终态与输出两项为 pending，整体未通过并返回后台查询信息', () => {
    expect(slow.items.filter((i) => i.status === 'failed')).toEqual([]);
    expect(statusOf(slow)).toMatchObject({
      health: 'passed',
      'auth.missing': 'passed',
      'auth.invalid': 'passed',
      execute: 'passed',
      'async.status': 'passed',
      [E2E_ITEM.terminal]: 'pending',
      [E2E_ITEM.output]: 'pending',
      'idempotency.replay': 'passed',
      'idempotency.conflict': 'passed',
      'error.structure': 'passed',
      'async.not_found': 'passed',
    });
    expect(slow.passed).toBe(false);
    expect(slow.pendingE2e).toMatchObject({ externalTaskId: 'task_1', pollAfterMs: 1000 }); // 网关把 pollAfterMs 限制在 ≥1 秒;
    expect(slow.pendingE2e!.seen.length).toBeGreaterThan(0);
    expect(slow.pendingE2e!.invocationId).toMatch(/^test_/);
    // 不再等到 120 秒时限：等待窗口结束即继续后续检查
    expect(slowMs).toBeLessThan(5_000);
    expect(slow.items.find((i) => i.id === E2E_ITEM.terminal)!.name).toBe(
      '异步任务在 3600 秒内完成',
    );
  });

  it('窗口内到达终态：当场检查输出，不转入后台', async () => {
    const base = await start({ doneAfterMs: 200 });
    const r = await runInterfaceTest({
      client,
      target: asyncTarget(base),
      healthUrl: `${base}/health`,
      token: PROVIDER_TOKEN,
      input: { prompt: '一张图' },
      mode: 'contract',
      statusWindowMs: 5_000,
    });
    expect(r.items.filter((i) => i.status === 'failed' || i.status === 'pending')).toEqual([]);
    expect(statusOf(r)).toMatchObject({
      'async.status': 'passed',
      [E2E_ITEM.terminal]: 'passed',
      [E2E_ITEM.output]: 'passed',
    });
    expect(r.passed).toBe(true);
    expect(r.pendingE2e).toBeNull();
  });

  it('状态查询返回不合法的状态：格式项失败，终态项不适用，不转入后台', async () => {
    const base = await start({ doneAfterMs: Infinity, statusMode: 'bad' });
    const r = await runInterfaceTest({
      client,
      target: asyncTarget(base),
      healthUrl: `${base}/health`,
      token: PROVIDER_TOKEN,
      input: { prompt: '一张图' },
      mode: 'contract',
      statusWindowMs: 500,
    });
    expect(statusOf(r)).toMatchObject({
      'async.status': 'failed',
      [E2E_ITEM.terminal]: 'skipped',
      [E2E_ITEM.output]: 'skipped',
    });
    expect(r.passed).toBe(false);
    expect(r.pendingE2e).toBeNull();
  });

  it('settleE2eItems：成功、输出不合法、服务方失败、提前结束分别改写两项', () => {
    const pending = slow.items;
    const ok = settleE2eItems(pending, {
      kind: 'outcome',
      outcome: { kind: 'succeeded', output: { text: 'x', artifacts: [] }, simulated: false },
      elapsedMs: 95_000,
    } as never);
    expect(ok.passed).toBe(true);
    expect(statusOf(ok)).toMatchObject({
      [E2E_ITEM.terminal]: 'passed',
      [E2E_ITEM.output]: 'passed',
    });
    expect(ok.items.find((i) => i.id === E2E_ITEM.terminal)!.detail).toBe('耗时 95.0 秒');

    const invalid = settleE2eItems(pending, {
      kind: 'outcome',
      outcome: { kind: 'failed', code: 'AGENT_OUTPUT_INVALID', message: '输出不符合 outputSchema' },
      elapsedMs: 1000,
    } as never);
    expect(invalid.passed).toBe(false);
    expect(statusOf(invalid)).toMatchObject({
      [E2E_ITEM.terminal]: 'passed',
      [E2E_ITEM.output]: 'failed',
    });

    const failed = settleE2eItems(pending, {
      kind: 'outcome',
      outcome: { kind: 'failed', code: 'AGENT_TASK_FAILED', message: '服务方报告任务失败' },
      elapsedMs: 1000,
    } as never);
    expect(failed.passed).toBe(false);
    expect(statusOf(failed)).toMatchObject({
      [E2E_ITEM.terminal]: 'failed',
      [E2E_ITEM.output]: 'skipped',
    });

    const ended = settleE2eItems(pending, { kind: 'ended', reason: '已被新的测试取代' });
    expect(ended.passed).toBe(false);
    expect(ended.items.find((i) => i.id === E2E_ITEM.terminal)).toMatchObject({
      status: 'failed',
      detail: '已被新的测试取代',
    });
    // 其他项保持原样
    expect(ended.items.filter((i) => !Object.values(E2E_ITEM).includes(i.id as never))).toEqual(
      pending.filter((i) => !Object.values(E2E_ITEM).includes(i.id as never)),
    );
  });

  it('CR I-02：窗口内第二次查询很慢时，窗口到点即转入后台，不被慢查询拖长', async () => {
    const base = await start({ doneAfterMs: Infinity, laterStatusDelayMs: 3_000 });
    const t0 = Date.now();
    const r = await runInterfaceTest({
      client,
      target: asyncTarget(base),
      healthUrl: `${base}/health`,
      token: PROVIDER_TOKEN,
      input: { prompt: '慢查询' },
      mode: 'sample',
      statusWindowMs: 1_500,
    });
    // 窗口 1.5 秒 + 受理等开销；不会等满第二次查询的 3 秒
    expect(Date.now() - t0).toBeLessThan(2_800);
    expect(statusOf(r)).toMatchObject({
      'async.status': 'passed',
      [E2E_ITEM.terminal]: 'pending',
    });
    expect(r.pendingE2e).not.toBeNull();
  });

  it('CR I-04：服务方把平台凭据当作任务标识返回时，状态项失败且不转入后台（凭据不会进入快照）', async () => {
    const base = await start({ doneAfterMs: Infinity, echoToken: true });
    const r = await runInterfaceTest({
      client,
      target: asyncTarget(base),
      healthUrl: `${base}/health`,
      token: PROVIDER_TOKEN,
      input: { prompt: '回显凭据' },
      mode: 'contract',
      statusWindowMs: 500,
    });
    expect(statusOf(r)).toMatchObject({
      'async.status': 'failed',
      [E2E_ITEM.terminal]: 'skipped',
    });
    expect(r.pendingE2e).toBeNull();
    expect(r.passed).toBe(false);
    expect(JSON.stringify({ ...r, request: null })).not.toContain(PROVIDER_TOKEN);
  });

  it('CR I-03：e2eDelayMs 按退避排期但不晚于截止前 1 秒，期限耗尽返回 null', () => {
    const now = 1_000_000;
    expect(e2eDelayMs(3_000, 1, now + 3_600_000, now)).toBe(3_000);
    // 短超时 + 大 pollAfterMs：截止前 1 秒还会查询一次
    expect(e2eDelayMs(60_000, 1, now + 15_000, now)).toBe(14_000);
    expect(e2eDelayMs(60_000, 1, now + 500, now)).toBe(0);
    expect(e2eDelayMs(1_000, 1, now, now)).toBeNull();
    expect(e2eDelayMs(1_000, 1, now - 1, now)).toBeNull();
  });
});
