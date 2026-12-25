import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  IDEMPOTENCY_HEADER,
  JOB_LIMITS,
  runChannel,
  type RunEventType,
  runStreamEventSchema,
  SESSION_COOKIE,
  snapshotRequiredEventSchema,
  type StorageDriver,
} from '@agent-studio/contracts';
import { artifactUrlKey, signedArtifactUrl } from '@agent-studio/agent-runtime';
import { pricing, runs } from '@agent-studio/database';
import { RunEventsHub } from '../src/delivery/run-events.hub.js';
import { RunStreamService } from '../src/delivery/run-stream.service.js';
import { STORAGE } from '../src/storage/storage.module.js';
import {
  type Client,
  createTestApp,
  prismaOf,
  redisOf,
  registerUser,
  resetState,
} from './helpers.js';
import { insertPublished } from './market-fixtures.js';
import { developer, seedCapabilities } from './registry-helpers.js';

/** 14 REQ-002/003/005：SSE 事件流（补齐、接续、终态关闭、越权、上限、延迟）、Run 快照、产物列表与下载。 */
const MASTER = randomBytes(32).toString('base64');
let app: INestApplication;
let base: string;
beforeAll(async () => {
  ({ app } = await createTestApp({ CREDENTIALS_MASTER_KEY: MASTER }));
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});
afterAll(() => app.close());

const db = () => prismaOf(app);
let n = 0;
let user: Client;
let other: Client;
let agentId: string;
beforeEach(async () => {
  await resetState(app);
  await seedCapabilities(app);
  await pricing.ensureDefaultFeeRule(db());
  const svc = app.get(RunStreamService);
  svc.heartbeatMs = 15_000;
  svc.fallbackPollMs = 5_000;
  n += 1;
  const dev = await developer(app, `dl-dev-${n}@example.com`);
  user = await registerUser(app, `dl-user-${n}@example.com`);
  other = await registerUser(app, `dl-other-${n}@example.com`);
  agentId = (await insertPublished(db(), dev.userId, 1, { credits: 10 }))[0]!;
});

/** 用户经 API 受理一个任务，返回 runId、jobId 与节点 */
async function acceptedRun() {
  const q = await user.post('/api/v1/jobs/quote').send({
    title: '写一段文案',
    description: '为新品写一段文案',
    mode: 'agent',
    agentId,
    input: { prompt: '咖啡' },
    budgetCredits: 100,
  });
  expect(q.status, JSON.stringify(q.body)).toBe(200);
  const r = await user
    .post('/api/v1/jobs')
    .set(IDEMPOTENCY_HEADER, randomUUID())
    .send({ quoteId: q.body.quoteId, budgetCredits: 100, confirmedDataRecipients: [agentId] });
  expect(r.status, JSON.stringify(r.body)).toBe(202);
  const node = await db().nodeRun.findFirstOrThrow({
    where: { runId: r.body.runId as string },
    include: { assignment: true },
  });
  return { runId: r.body.runId as string, jobId: r.body.jobId as string, node };
}

/** 模拟 Worker：追加事件并发布通知 */
async function emit(
  runId: string,
  type: RunEventType,
  payload: Record<string, unknown> = {},
  notify = true,
) {
  // 与 Worker 相同：事件在事务内追加（序号推进与事件写入同时可见）
  const seq = await db().$transaction((tx) => runs.appendRunEvent(tx, runId, type, payload));
  if (notify) await redisOf(app).publish(runChannel(runId), String(seq));
  return seq;
}

interface SseEvent {
  id: string | null;
  event: string | null;
  data: string;
  at: number;
}
interface Stream {
  status: number;
  body: string;
  events: SseEvent[];
  comments: string[];
  ended: Promise<void>;
  isEnded: () => boolean;
  waitFor: (count: number, timeoutMs?: number) => Promise<SseEvent[]>;
  close: () => void;
}

/** 最小 SSE 客户端：按空行切分事件块，记录到达时间。 */
function open(
  c: Client | null,
  path: string,
  headers: Record<string, string> = {},
): Promise<Stream> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      `${base}${path}`,
      { headers: { ...(c ? { cookie: `${SESSION_COOKIE}=${c.sid}` } : {}), ...headers } },
      (res) => {
        const events: SseEvent[] = [];
        const comments: string[] = [];
        let buf = '';
        let body = '';
        let ended = false;
        const waiters: (() => void)[] = [];
        const endedP = new Promise<void>((r) =>
          res.on('close', () => {
            ended = true;
            r();
            waiters.forEach((w) => w());
          }),
        );
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
          buf += chunk;
          let i: number;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const e: SseEvent = { id: null, event: null, data: '', at: Date.now() };
            let isEvent = false;
            for (const line of block.split('\n')) {
              if (line.startsWith(':')) {
                comments.push(line);
                continue;
              }
              if (line.startsWith('id: ')) e.id = line.slice(4);
              else if (line.startsWith('event: ')) e.event = line.slice(7);
              else if (line.startsWith('data: ')) e.data = line.slice(6);
              else continue;
              isEvent = true;
            }
            if (isEvent) events.push(e);
          }
          waiters.forEach((w) => w());
        });
        resolve({
          status: res.statusCode!,
          get body() {
            return body;
          },
          events,
          comments,
          ended: endedP,
          isEnded: () => ended,
          waitFor: (count, timeoutMs = 5000) =>
            new Promise((ok, fail) => {
              const check = () => {
                if (events.length >= count) {
                  clearTimeout(t);
                  ok(events);
                  return true;
                }
                if (ended) {
                  clearTimeout(t);
                  fail(new Error(`stream ended with ${events.length} events`));
                  return true;
                }
                return false;
              };
              const t = setTimeout(
                () => fail(new Error(`timeout with ${events.length} events`)),
                timeoutMs,
              );
              if (!check()) waiters.push(() => void check());
            }),
          close: () => req.destroy(),
        } as Stream);
      },
    );
    req.on('error', (e) => (e.message === 'socket hang up' ? undefined : reject(e)));
  });
}
const seqs = (events: SseEvent[]) => events.filter((e) => e.id).map((e) => Number(e.id));

describe('14 REQ-002 SSE 事件流', () => {
  it('越权 404、未登录 401、序号不合法 400、Run 不存在 404', async () => {
    const { runId } = await acceptedRun();
    expect((await open(other, `/api/v1/runs/${runId}/events`)).status).toBe(404);
    expect((await open(null, `/api/v1/runs/${runId}/events`)).status).toBe(401);
    expect((await open(user, `/api/v1/runs/${runId}/events?after=-1`)).status).toBe(400);
    expect((await open(user, `/api/v1/runs/${randomUUID()}/events`)).status).toBe(404);
  });

  it('AT-22：读取 5 个事件后断开，带 Last-Event-ID 重连：按序补齐、无重复，接续实时事件，终态后关闭', async () => {
    const { runId, jobId, node } = await acceptedRun();
    for (let i = 0; i < 5; i++)
      await emit(runId, 'invocation.retrying', { nodeId: node.nodeKey, attemptNo: i + 1 });
    const first = await open(user, `/api/v1/runs/${runId}/events`);
    expect(first.status).toBe(200);
    const head = await first.waitFor(5);
    const firstFive = seqs(head).slice(0, 5);
    expect(firstFive).toEqual([1, 2, 3, 4, 5]);
    const sample = JSON.parse(head[1]!.data);
    // 实际运行事件符合导出的 Schema（19 CR B-I04）
    runStreamEventSchema.parse(sample);
    expect(sample).toMatchObject({
      eventId: `${runId}-2`,
      sequence: 2,
      jobId,
      runId,
    });
    first.close();

    const total = (await db().run.findUniqueOrThrow({ where: { id: runId } })).lastEventSeq;
    await emit(runId, 'node.started', { nodeId: node.nodeKey });
    const again = await open(user, `/api/v1/runs/${runId}/events`, { 'Last-Event-ID': '5' });
    await again.waitFor(total + 1 - 5);
    expect(seqs(again.events)).toEqual(Array.from({ length: total + 1 - 5 }, (_, i) => i + 6));
    const started = JSON.parse(again.events.at(-1)!.data);
    expect(started).toMatchObject({ type: 'node.started', nodeId: node.nodeKey, data: {} });

    // 实时接续：新事件推送；终态推送后服务端关闭
    await emit(runId, 'node.completed', { nodeId: node.nodeKey });
    await db().$transaction(async (tx) => {
      const run = (await runs.lockRun(tx, runId))!;
      await runs.transition(tx, 'run', runId, 'RUNNING');
      await runs.succeedRun(tx, run);
    });
    await redisOf(app).publish(runChannel(runId), 'x');
    await again.ended;
    const all = seqs(again.events);
    expect(all).toEqual(Array.from({ length: all.length }, (_, i) => i + 6));
    expect(again.events.at(-1)!.event).toBe('run.succeeded');
  });

  it('after 续订与终态：Run 已终态且已推送到最新序号时立即关闭', async () => {
    const { runId } = await acceptedRun();
    await db().$transaction(async (tx) => {
      const run = (await runs.lockRun(tx, runId))!;
      await runs.failRun(tx, run, { errorCode: 'X', message: '失败' });
    });
    const last = (await db().run.findUniqueOrThrow({ where: { id: runId } })).lastEventSeq;
    const s = await open(user, `/api/v1/runs/${runId}/events?after=${last}`);
    await s.ended;
    expect(s.events).toHaveLength(0);
    const full = await open(user, `/api/v1/runs/${runId}/events?after=0`);
    await full.ended;
    expect(seqs(full.events)).toEqual(Array.from({ length: last }, (_, i) => i + 1));
    // 终态之后同一事务的冻结释放事件也送达后才关闭
    expect(full.events.slice(-2).map((e) => e.event)).toEqual(['run.failed', 'credit.updated']);
  });

  it('REQ-002.04：事件持久化到客户端收到的延迟 P95 ≤ 2 秒（生产补拉间隔，靠通知送达）；通知丢失时由兜底补拉送达；心跳', async () => {
    const svc = app.get(RunStreamService);
    const { runId, node } = await acceptedRun();
    const s = await open(user, `/api/v1/runs/${runId}/events`);
    const base0 = (await db().run.findUniqueOrThrow({ where: { id: runId } })).lastEventSeq;
    await s.waitFor(base0);
    const sent: number[] = [];
    for (let i = 0; i < 20; i++) {
      sent.push(Date.now());
      await emit(runId, 'invocation.retrying', { nodeId: node.nodeKey, attemptNo: 1 });
      await new Promise((r) => setTimeout(r, 20));
    }
    await s.waitFor(base0 + 20);
    const lat = s.events
      .slice(base0, base0 + 20)
      .map((e, i) => e.at - sent[i]!)
      .sort((a, b) => a - b);
    expect(lat[Math.ceil(0.95 * lat.length) - 1]!).toBeLessThanOrEqual(2000);
    s.close();

    // 调小补拉与心跳间隔：不发布通知也能送达，心跳可见
    svc.heartbeatMs = 200;
    svc.fallbackPollMs = 300;
    const s2 = await open(user, `/api/v1/runs/${runId}/events`);
    await s2.waitFor(base0 + 20);

    // 不发布通知：兜底补拉仍送达
    await emit(runId, 'node.started', { nodeId: node.nodeKey }, false);
    await s2.waitFor(base0 + 21, 3000);
    await new Promise((r) => setTimeout(r, 450));
    expect(s2.comments).toContain(': ping');
    s2.close();
  });

  it('每个用户同时最多 10 条连接：第 11 条 429，关闭一条后可再连', async () => {
    const { runId } = await acceptedRun();
    const streams: Stream[] = [];
    for (let i = 0; i < 10; i++) {
      const s = await open(user, `/api/v1/runs/${runId}/events`);
      expect(s.status).toBe(200);
      streams.push(s);
    }
    const over = await open(user, `/api/v1/runs/${runId}/events`);
    expect(over.status).toBe(429);
    // 其他用户不受影响（越权仍是 404，而不是 429）
    expect((await open(other, `/api/v1/runs/${runId}/events`)).status).toBe(404);
    streams[0]!.close();
    await new Promise((r) => setTimeout(r, 200));
    const again = await open(user, `/api/v1/runs/${runId}/events`);
    expect(again.status).toBe(200);
    for (const s of [...streams, again]) s.close();
  });

  it('请求的序号早于保留窗口（事件已清理）：发送 snapshot.required 后关闭；快照仍可获取', async () => {
    const { runId } = await acceptedRun();
    await db().$transaction(async (tx) => {
      const run = (await runs.lockRun(tx, runId))!;
      await runs.failRun(tx, run, { errorCode: 'X', message: '失败' });
    });
    await db().run.update({
      where: { id: runId },
      data: { finishedAt: new Date(Date.now() - 31 * 24 * 60 * 60_000) },
    });
    await db().$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.run_events_retention', 'on', true)`;
      await tx.$executeRaw`DELETE FROM run_events WHERE run_id = ${runId}::uuid`;
    });
    const s = await open(user, `/api/v1/runs/${runId}/events?after=2`);
    await s.ended;
    expect(s.events.map((e) => e.event)).toEqual(['snapshot.required']);
    // 实际数据符合导出的控制事件 Schema（19 CR B-I04）
    expect(snapshotRequiredEventSchema.parse(JSON.parse(s.events[0]!.data!))).toEqual({
      runId,
      after: 2,
    });
    const snap = await user.agent.get(`/api/v1/runs/${runId}`);
    expect(snap.status).toBe(200);
    expect(snap.body).toMatchObject({ status: 'FAILED', events: [] });
    expect(snap.body.lastSeq).toBeGreaterThan(2);
  });
});

describe('14 CR 第 1 轮回归：连接管理与断档', () => {
  it('I-02：心跳续期连接登记（集合过期后重建并带有效期）；I-03：握手后立即断开不留登记', async () => {
    const svc = app.get(RunStreamService);
    svc.heartbeatMs = 150;
    const { runId } = await acceptedRun();
    const key = `sse:conn:${user.userId}`;
    const s = await open(user, `/api/v1/runs/${runId}/events`);
    expect(await redisOf(app).zcard(key)).toBe(1);
    await redisOf(app).del(key);
    await new Promise((r) => setTimeout(r, 400));
    expect(await redisOf(app).zcard(key)).toBe(1);
    expect(await redisOf(app).pttl(key)).toBeGreaterThan(0);
    s.close();
    await new Promise((r) => setTimeout(r, 200));
    expect(await redisOf(app).zcard(key)).toBe(0);

    // 发出请求后立即断开：服务端清理登记
    const req = http.get(`${base}/api/v1/runs/${runId}/events`, {
      headers: { cookie: `${SESSION_COOKIE}=${user.sid}` },
    });
    req.on('error', () => {});
    req.on('response', () => req.destroy());
    await new Promise((r) => setTimeout(r, 400));
    expect(await redisOf(app).zcard(key)).toBe(0);
  });

  it('第 2 轮 I-01：会话鉴权期间客户端已断开（进入 open 时连接已销毁）：不订阅、不登记、不启动定时器', async () => {
    const svc = app.get(RunStreamService);
    const hub = app.get(RunEventsHub);
    const { runId } = await acceptedRun();
    const key = `sse:conn:${user.userId}`;
    let subscribed = 0;
    const orig = hub.subscribe.bind(hub);
    hub.subscribe = (id, fn) => {
      subscribed += 1;
      return orig(id, fn);
    };
    try {
      const fake = () =>
        Object.assign(new EventEmitter(), {
          destroyed: true,
          headersSent: false,
          writableEnded: false,
          socket: { destroyed: true },
          status() {
            return this;
          },
          setHeader() {},
          flushHeaders() {},
          write: () => false,
          end() {},
        });
      await svc.open(
        { id: user.userId, sessionId: randomUUID() },
        runId,
        0,
        fake() as never,
        fake() as never,
      );
      await new Promise((r) => setTimeout(r, 200));
      expect(subscribed).toBe(0);
      expect(await redisOf(app).zcard(key)).toBe(0);
    } finally {
      hub.subscribe = orig;
    }
  });

  it('第 2 轮 I-02：登记丢失后不能借心跳重新登记突破上限：已有 10 条时新连第 11 条，心跳后只保留 10 条', async () => {
    const svc = app.get(RunStreamService);
    svc.heartbeatMs = 150;
    const { runId } = await acceptedRun();
    const key = `sse:conn:${user.userId}`;
    const streams: Stream[] = [];
    for (let i = 0; i < 10; i++) streams.push(await open(user, `/api/v1/runs/${runId}/events`));
    await redisOf(app).del(key);
    const extra = await open(user, `/api/v1/runs/${runId}/events`);
    expect(extra.status).toBe(200);
    streams.push(extra);
    await new Promise((r) => setTimeout(r, 500));
    expect(streams.filter((x) => x.isEnded())).toHaveLength(1);
    expect(await redisOf(app).zcard(key)).toBe(10);
    for (const x of streams) x.close();
  });

  it('会话复核连续失败三次关闭并清理登记，期间成功则重新计数', async () => {
    const svc = app.get(RunStreamService);
    svc.heartbeatMs = 150;
    svc.fallbackPollMs = 50;
    const { runId } = await acceptedRun();
    const session = await db().session.findFirstOrThrow({
      where: { userId: user.userId },
      include: { user: true },
    });
    const stream = await open(user, `/api/v1/runs/${runId}/events`);
    const failure = new Error('会话数据库不可用');
    const lookup = vi
      .spyOn(db().session, 'findUnique')
      .mockRejectedValueOnce(failure)
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(session)
      .mockRejectedValue(failure);
    try {
      await vi.waitFor(() => expect(stream.isEnded()).toBe(true), { timeout: 4000 });
      expect(lookup).toHaveBeenCalledTimes(6);
      await vi.waitFor(async () =>
        expect(await redisOf(app).zcard(`sse:conn:${user.userId}`)).toBe(0),
      );
    } finally {
      lookup.mockRestore();
      stream.close();
    }
  });

  it('I-09：会话失效（退出登录）后，已建立的事件流在下一次心跳时关闭', async () => {
    const svc = app.get(RunStreamService);
    svc.heartbeatMs = 150;
    const { runId } = await acceptedRun();
    const s = await open(user, `/api/v1/runs/${runId}/events`);
    expect(s.status).toBe(200);
    await db().session.deleteMany({ where: { userId: user.userId } });
    await s.ended;
    expect(s.isEnded()).toBe(true);
  });

  it('I-04：事件中间出现断档（保留清理）时逐条校验，送达断档前的事件后发 snapshot.required', async () => {
    const { runId } = await acceptedRun();
    await db().$transaction(async (tx) => {
      const run = (await runs.lockRun(tx, runId))!;
      await runs.failRun(tx, run, { errorCode: 'X', message: '失败' });
    });
    await db().run.update({
      where: { id: runId },
      data: { finishedAt: new Date(Date.now() - 31 * 24 * 60 * 60_000) },
    });
    await db().$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.run_events_retention', 'on', true)`;
      await tx.$executeRaw`DELETE FROM run_events WHERE run_id = ${runId}::uuid AND seq = 3`;
    });
    const s = await open(user, `/api/v1/runs/${runId}/events`);
    await s.ended;
    expect(s.events.map((e) => e.id ?? e.event)).toEqual(['1', '2', 'snapshot.required']);
  });
});

describe('14 REQ-003 / REQ-005 快照与产物交付', () => {
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );
  const MD = Buffer.from('# 报告\n\n<script>alert(1)</script>');

  /** 已成功调用的节点上写入产物：两个 CLEAN（对象已存入存储）、一个 PENDING、一个 REJECTED */
  async function withArtifacts() {
    const r = await acceptedRun();
    await db().nodeRun.update({ where: { id: r.node.id }, data: { status: 'RUNNING' } });
    const inv = await db().agentInvocation.create({
      data: {
        nodeRunId: r.node.id,
        agentId,
        agentVersionId: r.node.assignment.agentVersionId,
        idempotencyKey: randomUUID(),
        inputDigest: 'x',
        status: 'SUCCEEDED',
        attemptCount: 1,
        deadline: new Date(Date.now() + 60_000),
      },
    });
    const storage = app.get<StorageDriver>(STORAGE);
    const mk = async (
      ordinal: number,
      status: 'CLEAN' | 'PENDING' | 'REJECTED',
      body?: Buffer,
      mime?: string,
      name = `f${ordinal}`,
    ) => {
      const key = body ? `artifacts/2026/12/${randomUUID()}` : null;
      if (key && body) await storage.put(key, body, { contentType: mime, size: body.length });
      return db().artifact.create({
        data: {
          ownerId: user.userId,
          runId: r.runId,
          nodeRunId: r.node.id,
          invocationId: inv.id,
          ordinal,
          sourceAgentVersionId: r.node.assignment.agentVersionId,
          declaredType: 'image',
          declaredMime: mime ?? 'image/png',
          name,
          sourceUrl: 'https://agent.example.com/secret-signed-url?sig=abc',
          scanStatus: status,
          ...(status === 'CLEAN'
            ? {
                storageKey: key,
                mimeType: mime,
                size: body!.length,
                sha256: createHash('sha256').update(body!).digest('hex'),
                ingestedAt: new Date(),
                width: mime === 'image/png' ? 1 : null,
                height: mime === 'image/png' ? 1 : null,
              }
            : {}),
          ...(status === 'REJECTED' ? { rejectCode: 'CONTENT_MISMATCH' } : {}),
        },
      });
    };
    const png = await mk(0, 'CLEAN', PNG, 'image/png', 'cat.png');
    const md = await mk(1, 'CLEAN', MD, 'text/markdown', '报告.md');
    const pending = await mk(2, 'PENDING');
    const rejected = await mk(3, 'REJECTED');
    return { ...r, png, md, pending, rejected, storage };
  }

  it('取消后迟到的正文仅内部留存，未完成入库也不可提前读取', async () => {
    const { runId, node } = await acceptedRun();
    const path = `/api/v1/runs/${runId}`;
    const outputText = '仅内部保留的迟到结果';
    await db().nodeRun.update({ where: { id: node.id }, data: { status: 'RUNNING', outputText } });
    expect((await user.agent.get(path).expect(200)).body.nodes[0].outputText).toBeNull();
    await db().run.update({ where: { id: runId }, data: { status: 'CANCELLED' } });
    await db().nodeRun.update({
      where: { id: node.id },
      data: { status: 'CANCELLED', errorCode: 'RESULT_AFTER_CANCEL' },
    });
    const snap = await user.agent.get(path).expect(200);
    expect(snap.body.nodes[0]).toMatchObject({
      status: 'CANCELLED',
      errorCode: 'RESULT_AFTER_CANCEL',
      outputText: null,
    });
    expect(snap.text).not.toContain(outputText);
    expect((await db().nodeRun.findUniqueOrThrow({ where: { id: node.id } })).outputText).toBe(
      outputText,
    );
  });

  // 19 CR A-I03：未交付节点的正文可见性（临时假设：只有 SUCCEEDED 节点返回正文，见 13/16 task.md 后续事项）
  it.each([
    ['服务方报告失败', 'FAILED', 'AGENT_TASK_FAILED', 'FAILED'],
    ['产物入库被拒', 'FAILED', 'ARTIFACT_REJECTED', 'FAILED'],
    ['结果不明', 'WAITING_EXTERNAL', null, 'UNKNOWN_OUTCOME'],
  ] as const)('%s的节点不返回正文（仍在库内留存）', async (_name, status, errorCode, runStatus) => {
    const { runId, node } = await acceptedRun();
    const outputText = `未交付正文-${status}-${errorCode ?? 'none'}`;
    await db().nodeRun.update({ where: { id: node.id }, data: { status, errorCode, outputText } });
    await db().run.update({ where: { id: runId }, data: { status: runStatus } });
    const snap = await user.agent.get(`/api/v1/runs/${runId}`).expect(200);
    expect(snap.body.nodes[0]).toMatchObject({ status, outputText: null });
    expect(snap.text).not.toContain(outputText);
    expect((await db().nodeRun.findUniqueOrThrow({ where: { id: node.id } })).outputText).toBe(
      outputText,
    );
  });

  it('Run 取消前已成功的子成果仍可读取', async () => {
    const { runId, node } = await acceptedRun();
    const path = `/api/v1/runs/${runId}`;
    await db().nodeRun.update({
      where: { id: node.id },
      data: { status: 'SUCCEEDED', errorCode: null, outputText: '已交付正文' },
    });
    await db().run.update({ where: { id: runId }, data: { status: 'CANCELLED' } });
    expect((await user.agent.get(path).expect(200)).body.nodes[0].outputText).toBe('已交付正文');
  });

  it('列表只返回 owner 的 CLEAN 产物，字段白名单（不含来源地址与存储键）；快照含 lastSeq 与产物', async () => {
    const r = await withArtifacts();
    const res = await user.agent.get(`/api/v1/runs/${r.runId}/artifacts`);
    expect(res.status).toBe(200);
    expect(res.body.items.map((a: { id: string }) => a.id)).toEqual([r.png.id, r.md.id]);
    expect(Object.keys(res.body.items[0]).sort()).toEqual(
      [
        'createdAt',
        'height',
        'id',
        'mimeType',
        'name',
        'nodeKey',
        'preview',
        'runId',
        'sha256',
        'size',
        'width',
      ].sort(),
    );
    expect(res.body.items.map((a: { preview: string }) => a.preview)).toEqual([
      'image',
      'markdown',
    ]);
    expect(JSON.stringify(res.body)).not.toMatch(/secret-signed-url|artifacts\/2026/);
    expect((await other.agent.get(`/api/v1/runs/${r.runId}/artifacts`)).status).toBe(404);

    const snap = await user.agent.get(`/api/v1/runs/${r.runId}`);
    expect(snap.body.lastSeq).toBe(
      (await db().run.findUniqueOrThrow({ where: { id: r.runId } })).lastEventSeq,
    );
    expect(snap.body.artifacts.map((a: { id: string }) => a.id)).toEqual([r.png.id, r.md.id]);
    expect(snap.body.nodes[0].processingArtifacts).toBe(true);
    // 节点上只列已入库产物（清洗后的名称），不含待处理与被拒的
    expect(snap.body.nodes[0].artifacts).toEqual([
      { type: 'image', mimeType: 'image/png', name: 'cat.png', size: PNG.length },
      { type: 'file', mimeType: 'text/markdown', name: '报告.md', size: MD.length },
    ]);
    expect(JSON.stringify(snap.body)).not.toMatch(/secret-signed-url/);
  });

  it('下载：内容 sha256 一致、安全响应头；只有图片可 inline；越权、未入库 404，对象缺失 410', async () => {
    const r = await withArtifacts();
    const get = (c: Client, id: string, q = '') =>
      c.agent
        .get(`/api/v1/artifacts/${id}/download${q}`)
        .buffer(true)
        .parse((res, cb) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => cb(null, Buffer.concat(chunks)));
        });
    const png = await get(user, r.png.id);
    expect(png.status).toBe(200);
    expect(
      createHash('sha256')
        .update(png.body as Buffer)
        .digest('hex'),
    ).toBe(r.png.sha256);
    expect(png.headers['content-disposition']).toBe("attachment; filename*=UTF-8''cat.png");
    expect(png.headers['x-content-type-options']).toBe('nosniff');
    expect(png.headers['content-security-policy']).toMatch(/^sandbox/);
    expect(png.headers['content-type']).toBe('image/png');
    expect((await get(user, r.png.id, '?inline=1')).headers['content-disposition']).toMatch(
      /^inline;/,
    );

    const md = await get(user, r.md.id, '?inline=1');
    expect(md.headers['content-disposition']).toBe(
      `attachment; filename*=UTF-8''${encodeURIComponent('报告.md')}`,
    );
    expect((md.body as Buffer).equals(MD)).toBe(true);

    expect((await get(other, r.png.id)).status).toBe(404);
    expect((await get(user, r.pending.id)).status).toBe(404);
    expect((await get(user, r.rejected.id)).status).toBe(404);
    expect((await get(user, randomUUID())).status).toBe(404);
    await r.storage.delete(r.md.storageKey!);
    const gone = await get(user, r.md.id);
    expect(gone.status).toBe(410);
    // Chrome 会永久缓存不带缓存头的 410：文件恢复后图片仍显示失败（2026-12-24 本地联调）
    expect(gone.headers['cache-control']).toBe('no-store');
  });

  it('15 CR S-03：下游服务读取上游产物（agent-content）：有效签名 200 + 安全头；换产物、篡改、过期、未入库 404；对象缺失 410；不需要会话', async () => {
    const r = await withArtifacts();
    const key = artifactUrlKey(MASTER);
    const urlOf = (id: string, now = Date.now()) => {
      const u = new URL(
        signedArtifactUrl(key, 'http://x/api/v1', id, JOB_LIMITS.attachmentUrlTtlMs, now).url,
      );
      return { path: u.pathname, exp: u.searchParams.get('exp')!, sig: u.searchParams.get('sig')! };
    };
    const anon = request(app.getHttpServer());
    const fetch = (path: string, exp: string, sig: string) =>
      anon
        .get(path)
        .query({ exp, sig })
        .buffer(true)
        .parse((res, cb) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => cb(null, Buffer.concat(chunks)));
        });

    const ok = urlOf(r.png.id);
    const res = await fetch(ok.path, ok.exp, ok.sig);
    expect(res.status).toBe(200);
    expect((res.body as Buffer).equals(PNG)).toBe(true);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['content-disposition']).toMatch(/^attachment;/);
    expect(res.headers['content-security-policy']).toContain('sandbox');

    // 用 png 的签名读取其他产物
    expect((await fetch(ok.path.replace(r.png.id, r.md.id), ok.exp, ok.sig)).status).toBe(404);
    // 篡改签名
    expect(
      (await fetch(ok.path, ok.exp, `${ok.sig.slice(0, -1)}${ok.sig.endsWith('0') ? '1' : '0'}`))
        .status,
    ).toBe(404);
    // 过期
    const old = urlOf(r.png.id, Date.now() - 2 * JOB_LIMITS.attachmentUrlTtlMs);
    expect((await fetch(old.path, old.exp, old.sig)).status).toBe(404);
    // 未入库、被拒绝
    for (const a of [r.pending, r.rejected]) {
      const u = urlOf(a.id);
      expect((await fetch(u.path, u.exp, u.sig)).status).toBe(404);
    }
    // 对象缺失
    await r.storage.delete(r.md.storageKey!);
    const md = urlOf(r.md.id);
    const gone = await fetch(md.path, md.exp, md.sig);
    expect(gone.status).toBe(410);
    expect(gone.headers['cache-control']).toBe('no-store');
  });
});
