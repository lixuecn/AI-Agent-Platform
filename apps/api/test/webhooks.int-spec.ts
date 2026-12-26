import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { signWebhook } from '@agent-studio/agent-gateway';
import { credentials, runs, webhooks } from '@agent-studio/database';
import { rateKey } from '../src/common/rate-limiter.js';
import { WEBHOOK_RATE_PER_MINUTE } from '../src/webhooks/webhooks.service.js';
import { type Ctx, orderAgent, setup } from './acceptance-fixtures.js';
import { createTestApp, prismaOf, redisOf, resetState } from './helpers.js';
import { insertPublished } from './market-fixtures.js';
import { COMPLETE_DRAFT, createDraft, developer, seedCapabilities } from './registry-helpers.js';

const MASTER = randomBytes(32).toString('base64');
const wrapper = credentials.createEnvKeyWrapper(MASTER);

let app: INestApplication;
beforeAll(async () => {
  ({ app } = await createTestApp({
    CREDENTIALS_MASTER_KEY: MASTER,
    PUBLIC_API_BASE_URL: 'https://platform.example.com/api/v1',
  }));
});
afterAll(() => app.close());

const nowSec = () => Math.floor(Date.now() / 1000);

/** 按服务方的方式签名并发送回调。 */
function send(
  agentId: string,
  secret: string | null,
  body: Record<string, unknown> | string,
  o: { eventId?: string; ts?: number | string; signature?: string } = {},
) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const eventId = o.eventId ?? (typeof body === 'string' ? 'evt_raw' : (body.eventId as string));
  const ts = String(o.ts ?? nowSec());
  const sig =
    o.signature ?? (secret ? signWebhook(secret, ts, eventId, raw) : 'v1=' + '0'.repeat(64));
  return request(app.getHttpServer())
    .post(`/api/v1/webhooks/agent/${agentId}`)
    .set('content-type', 'application/json')
    .set('x-event-id', eventId)
    .set('x-timestamp', ts)
    .set('x-signature', sig)
    .send(raw);
}

describe('20 REQ-001 回调签名密钥', () => {
  beforeEach(async () => {
    await resetState(app);
    await seedCapabilities(app);
  });

  it('生成：明文只在响应中出现一次（禁止缓存），查看只返回掩码；库与审计中没有明文', async () => {
    const dev = await developer(app, 'wh-dev@example.com');
    const { body: draft } = await createDraft(dev, COMPLETE_DRAFT);
    const url = `/api/v1/developer/agents/${draft.id as string}/webhook-secret`;

    const empty = await dev.agent.get(url);
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({
      webhookUrl: `https://platform.example.com/api/v1/webhooks/agent/${draft.id as string}`,
      version: 0,
      current: null,
      previous: null,
    });

    const created = await dev.post(url).send({ expectedVersion: 0 });
    expect(created.status).toBe(201);
    expect(created.headers['cache-control']).toBe('no-store');
    const secret = created.body.secret as string;
    expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(created.body.current).toMatchObject({ version: 1, maskedTail: secret.slice(-4) });

    const view = await dev.agent.get(url);
    expect(view.body.current.maskedTail).toBe(secret.slice(-4));
    expect(JSON.stringify(view.body)).not.toContain(secret);

    const db = prismaOf(app);
    const rows = await db.agentWebhookSecret.findMany();
    expect(rows).toHaveLength(1);
    expect(Buffer.from(rows[0]!.ciphertext!).toString('latin1')).not.toContain(secret);
    const audits = await db.auditLog.findMany({
      where: { action: { startsWith: 'agent_webhook_secret' } },
    });
    expect(audits.map((a) => a.action)).toEqual(['agent_webhook_secret.create']);
    expect(JSON.stringify(audits)).not.toContain(secret);
  });

  it('路径中的 UUID 大小写不影响：地址与加密附加数据用规范小写 UUID，可用小写 Agent ID 解密（CR A-02）', async () => {
    const dev = await developer(app, 'wh-case@example.com');
    const { body: draft } = await createDraft(dev, COMPLETE_DRAFT);
    const id = draft.id as string;
    const created = await dev
      .post(`/api/v1/developer/agents/${id.toUpperCase()}/webhook-secret`)
      .send({ expectedVersion: 0 });
    expect(created.status).toBe(201);
    expect(created.body.webhookUrl).toBe(
      `https://platform.example.com/api/v1/webhooks/agent/${id}`,
    );
    const keys = await webhooks.webhookVerificationKeys(prismaOf(app), wrapper, id);
    expect(keys.map((k) => k.toString('utf8'))).toEqual([created.body.secret]);
  });

  it('轮换携带看到的版本：旧版本 409；他人的 Agent 404；未配置主密钥 503', async () => {
    const dev = await developer(app, 'wh-dev2@example.com');
    const other = await developer(app, 'wh-other@example.com');
    const { body: draft } = await createDraft(dev, COMPLETE_DRAFT);
    const url = `/api/v1/developer/agents/${draft.id as string}/webhook-secret`;
    expect((await dev.post(url).send({ expectedVersion: 0 })).status).toBe(201);
    // 双击 / 旧页面：仍携带 0
    expect((await dev.post(url).send({ expectedVersion: 0 })).status).toBe(409);
    const rotated = await dev.post(url).send({ expectedVersion: 1 });
    expect(rotated.status).toBe(201);
    expect(rotated.body.current.version).toBe(2);
    expect(rotated.body.previous.version).toBe(1);
    expect((await other.agent.get(url)).status).toBe(404);
    expect((await other.post(url).send({ expectedVersion: 2 })).status).toBe(404);

    // 覆盖根 .env 中的主密钥（空字符串不能通过校验，只能置为 undefined）
    const { app: bare } = await createTestApp({
      CREDENTIALS_MASTER_KEY: undefined as unknown as string,
    });
    try {
      const login = await request(bare.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ email: 'wh-dev2@example.com', password: 'Passw0rd123' });
      const agent = request.agent(bare.getHttpServer());
      const cookies = login.headers['set-cookie'] as unknown as string[];
      const csrf = /csrf_token=([^;]+)/.exec(cookies.join(';'))![1]!;
      const r = await agent
        .post(url)
        .set('cookie', cookies.map((c) => c.split(';')[0]).join('; '))
        .set('x-csrf-token', csrf)
        .send({ expectedVersion: 2 });
      expect(r.status).toBe(503);
    } finally {
      await bare.close();
    }
  });
});

/** 受理后等待外部结果的调用（与 Worker 写入 ACCEPTED 时的状态一致）。 */
async function acceptedInvocation(
  c: Ctx,
  runId: string,
  o: { status?: 'ACCEPTED' | 'SENT'; externalTaskId?: string | null } = {},
): Promise<string> {
  const db = prismaOf(c.app);
  return db.$transaction(async (tx) => {
    const run = (await runs.lockRun(tx, runId))!;
    await runs.transition(tx, 'run', runId, 'RUNNING', { startedAt: new Date() });
    await runs.transition(tx, 'job', run.jobId, 'RUNNING');
    const node = await tx.nodeRun.findFirstOrThrow({
      where: { runId },
      include: { assignment: true },
    });
    await runs.transition(tx, 'nodeRun', node.id, 'READY');
    await runs.transition(tx, 'nodeRun', node.id, 'RUNNING', { startedAt: new Date() });
    const id = randomUUID();
    const status = o.status ?? 'ACCEPTED';
    await tx.agentInvocation.create({
      data: {
        id,
        nodeRunId: node.id,
        agentId: node.assignment.agentId,
        agentVersionId: node.assignment.agentVersionId,
        idempotencyKey: id,
        inputDigest: 'x',
        status,
        attemptCount: 1,
        externalTaskId:
          o.externalTaskId === undefined
            ? status === 'ACCEPTED'
              ? `task-${id.slice(0, 8)}`
              : null
            : o.externalTaskId,
        deadline: new Date(Date.now() + 3_600_000),
      },
    });
    if (status === 'ACCEPTED') {
      await runs.transition(tx, 'nodeRun', node.id, 'WAITING_EXTERNAL');
      await runs.transition(tx, 'run', runId, 'WAITING_EXTERNAL');
    }
    return id;
  });
}

const ASYNC = {
  executionMode: 'async' as const,
  statusUrlTemplate: 'https://agent.example.com/agents/x/tasks/{externalTaskId}',
};

async function fixture(c: Ctx, o: { streaming?: boolean } = {}) {
  const db = prismaOf(c.app);
  const [agentId] = await insertPublished(db, c.devId, 1, {
    credits: 10,
    name: () => `异步服务 ${Math.random()}`,
    ...ASYNC,
    ...(o.streaming ? { snapshot: { streamingAllowed: true } } : {}),
  });
  const { runId } = await orderAgent(c, agentId!, 100);
  const invocationId = await acceptedInvocation(c, runId);
  const inv = await db.agentInvocation.findUniqueOrThrow({ where: { id: invocationId } });
  const { secret } = await webhooks.rotateWebhookSecret(db, wrapper, {
    agentId: agentId!,
    userId: c.devId,
    expectedVersion: 0,
  });
  return { agentId: agentId!, runId, invocationId, externalTaskId: inv.externalTaskId!, secret };
}

const running = (
  f: { invocationId: string; externalTaskId: string },
  o: Record<string, unknown> = {},
) => ({
  eventId: `evt_${randomUUID()}`,
  type: 'invocation.running',
  invocationId: f.invocationId,
  externalTaskId: f.externalTaskId,
  sequence: 1,
  status: 'RUNNING',
  ...o,
});

describe('20 REQ-002 接收与验证（AT-32）', () => {
  let c: Ctx;
  beforeEach(async () => {
    c = await setup(app, 'wh');
  });

  it('合法事件先入库再返回 2xx；同一事件投递 3 次只入库、只投递一次', async () => {
    const f = await fixture(c);
    const ev = {
      ...running(f),
      type: 'invocation.succeeded',
      status: 'SUCCEEDED',
      sequence: 3,
      output: { text: '完成', artifacts: [] },
    };
    const results = [];
    for (let i = 0; i < 3; i++) results.push(await send(f.agentId, f.secret, ev));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(results.map((r) => r.body.duplicate)).toEqual([false, true, true]);
    const db = prismaOf(app);
    const rows = await db.webhookEvent.findMany({ where: { agentId: f.agentId } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      eventId: ev.eventId,
      invocationId: f.invocationId,
      type: 'invocation.succeeded',
      seq: 3,
      status: 'RECEIVED',
    });
    expect(rows[0]!.payloadDigest).toMatch(/^[0-9a-f]{64}$/);
    const outbox = await db.outboxEvent.findMany({ where: { topic: 'agent-webhook' } });
    expect(outbox).toHaveLength(1);
    // 路径中的 Agent ID 大写同样通过验签与归属核对（CR A-02）
    const upper = await send(f.agentId.toUpperCase(), f.secret, {
      ...ev,
      eventId: `evt_${randomUUID()}`,
    });
    expect(upper.status).toBe(200);
    expect(outbox[0]!.payload).toEqual({ kind: 'webhook', webhookEventId: rows[0]!.id });
  });

  it('伪造签名、错误密钥、篡改请求体、超窗时间戳均返回 401 且不入库；说明不泄露原因', async () => {
    const f = await fixture(c);
    const ev = running(f);
    const raw = JSON.stringify(ev);
    const forged = await send(f.agentId, null, ev);
    const wrongKey = await send(f.agentId, 'whsec_not_the_right_key_at_all_0000', ev);
    const ts = String(nowSec());
    const tampered = await send(f.agentId, f.secret, JSON.stringify({ ...ev, sequence: 9 }), {
      eventId: ev.eventId,
      ts,
      signature: signWebhook(f.secret, ts, ev.eventId, raw),
    });
    const old = await send(f.agentId, f.secret, ev, { ts: nowSec() - 301 });
    const future = await send(f.agentId, f.secret, ev, { ts: nowSec() + 301 });
    for (const r of [forged, wrongKey, tampered, old, future]) {
      expect(r.status).toBe(401);
      expect(r.body.message).toBe('回调验证失败');
    }
    // 窗口边界内仍有效
    expect((await send(f.agentId, f.secret, ev, { ts: nowSec() - 290 })).status).toBe(200);
    expect(await prismaOf(app).webhookEvent.count()).toBe(1);
  });

  it('他人 Agent 的调用、externalTaskId 不一致、未知 Agent 均被拒绝；尚未受理完成的调用返回 409 供重投', async () => {
    const a = await fixture(c);
    const b = await fixture(c);
    // 用 A 的密钥为 B 的调用签名，发到 A 的地址
    expect((await send(a.agentId, a.secret, running(b))).status).toBe(401);
    // 用 B 的密钥发到 A 的地址（签名不符）
    expect((await send(a.agentId, b.secret, running(a))).status).toBe(401);
    expect(
      (await send(a.agentId, a.secret, running(a, { externalTaskId: 'task-other' }))).status,
    ).toBe(401);
    expect((await send(randomUUID(), a.secret, running(a))).status).toBe(401);
    expect((await send('not-a-uuid', a.secret, running(a))).status).toBe(401);
    expect((await send(a.agentId, a.secret, running(a, { invocationId: 'inv_1' }))).status).toBe(
      401,
    );

    const db = prismaOf(app);
    const [agentId] = await insertPublished(db, c.devId, 1, { credits: 10, ...ASYNC });
    const { runId } = await orderAgent(c, agentId!, 100);
    const sent = await acceptedInvocation(c, runId, { status: 'SENT' });
    const { secret } = await webhooks.rotateWebhookSecret(db, wrapper, {
      agentId: agentId!,
      userId: c.devId,
      expectedVersion: 0,
    });
    const r = await send(agentId!, secret, running({ invocationId: sent, externalTaskId: 't1' }));
    expect(r.status).toBe(409);
    expect(await db.webhookEvent.count()).toBe(0);
  });

  it('请求头或请求体格式不对返回 400；请求体超过 1 MiB 返回 413；超过频率返回 429', async () => {
    const f = await fixture(c);
    const ev = running(f);
    expect((await send(f.agentId, f.secret, ev, { signature: 'sha256=abc' })).status).toBe(400);
    expect((await send(f.agentId, f.secret, ev, { ts: 'yesterday' })).status).toBe(400);
    expect((await send(f.agentId, f.secret, ev, { eventId: 'bad id!' })).status).toBe(400);
    // 签名正确，但事件 ID 与请求头不一致 / 结构不符 / 不是 JSON
    expect(
      (await send(f.agentId, f.secret, { ...ev, eventId: 'evt_other' }, { eventId: ev.eventId }))
        .status,
    ).toBe(400);
    expect((await send(f.agentId, f.secret, { ...ev, status: 'DONE' })).status).toBe(400);
    expect((await send(f.agentId, f.secret, 'not json', { eventId: 'evt_x' })).status).toBe(400);
    const big = { ...ev, padding: 'x'.repeat(1024 * 1024) };
    const tooBig = await send(f.agentId, f.secret, big);
    expect(tooBig.status).toBe(413);
    await redisOf(app).set(rateKey('webhook', f.agentId), String(WEBHOOK_RATE_PER_MINUTE));
    expect((await send(f.agentId, f.secret, running(f))).status).toBe(429);
    expect(await prismaOf(app).webhookEvent.count()).toBe(0);
  });

  it('轮换宽限期内新旧密钥都能验签，过期后旧密钥失败；再次轮换时更早的旧密钥立即失效', async () => {
    const f = await fixture(c);
    const db = prismaOf(app);
    const v2 = await webhooks.rotateWebhookSecret(db, wrapper, {
      agentId: f.agentId,
      userId: c.devId,
      expectedVersion: 1,
    });
    expect((await send(f.agentId, f.secret, running(f))).status).toBe(200);
    expect((await send(f.agentId, v2.secret, running(f))).status).toBe(200);
    // 宽限期结束
    await db.agentWebhookSecret.updateMany({
      where: { agentId: f.agentId, version: 1 },
      data: { validUntil: new Date(Date.now() - 1000) },
    });
    expect((await send(f.agentId, f.secret, running(f))).status).toBe(401);
    expect((await send(f.agentId, v2.secret, running(f))).status).toBe(200);
    // v2 → v3（v2 进入宽限期）→ v4：v2 立即销毁
    const v3 = await webhooks.rotateWebhookSecret(db, wrapper, {
      agentId: f.agentId,
      userId: c.devId,
      expectedVersion: 2,
    });
    expect((await send(f.agentId, v2.secret, running(f))).status).toBe(200);
    await webhooks.rotateWebhookSecret(db, wrapper, {
      agentId: f.agentId,
      userId: c.devId,
      expectedVersion: 3,
    });
    expect((await send(f.agentId, v2.secret, running(f))).status).toBe(401);
    expect((await send(f.agentId, v3.secret, running(f))).status).toBe(200);
    const live = await db.agentWebhookSecret.count({
      where: { agentId: f.agentId, destroyedAt: null },
    });
    // v3（宽限期）+ v4（当前）；v1 过期未销毁的密文由清理任务销毁
    expect(live).toBe(2);
  });

  it('流式片段：版本未声明时只作观测；声明后按 500 ms 时间桶延迟刷写，累计 2 KB 立即刷写', async () => {
    const plain = await fixture(c);
    const delta = (f: typeof plain, seq: number, text: string) =>
      running(f, { type: 'invocation.delta', sequence: seq, delta: { text } });
    expect((await send(plain.agentId, plain.secret, delta(plain, 2, '片段'))).status).toBe(200);
    const db = prismaOf(app);
    const ignored = await db.webhookEvent.findFirstOrThrow({ where: { agentId: plain.agentId } });
    expect(ignored.status).toBe('IGNORED');
    expect(await db.outboxEvent.count({ where: { topic: 'agent-webhook' } })).toBe(0);

    const s = await fixture(c, { streaming: true });
    expect((await send(s.agentId, s.secret, delta(s, 2, 'a'))).status).toBe(200);
    const flush = await db.outboxEvent.findMany({ where: { topic: 'agent-webhook' } });
    expect(flush).toHaveLength(1);
    expect(flush[0]).toMatchObject({
      payload: { kind: 'delta-flush', invocationId: s.invocationId },
      delayMs: 500,
    });
    expect((await send(s.agentId, s.secret, delta(s, 3, 'x'.repeat(2048)))).status).toBe(200);
    const all = await db.outboxEvent.findMany({
      where: { topic: 'agent-webhook' },
      orderBy: { createdAt: 'asc' },
    });
    expect(all.some((o) => o.delayMs === 0)).toBe(true);
    const row = await db.webhookEvent.findFirstOrThrow({
      where: { agentId: s.agentId, seq: 3 },
    });
    expect(row.deltaBytes).toBe(2048);
  });
});

describe('20 REQ-005 远程取消的投递', () => {
  let c: Ctx;
  beforeEach(async () => {
    c = await setup(app, 'wh-cancel');
  });

  it('取消等待外部结果的 Run：注册了取消地址的已受理调用写入一次取消任务；未注册的不写', async () => {
    const db = prismaOf(app);
    const [withCancel] = await insertPublished(db, c.devId, 1, {
      credits: 10,
      name: () => '可取消服务',
      ...ASYNC,
      cancelUrlTemplate: 'https://agent.example.com/agents/x/tasks/{externalTaskId}/cancel',
    });
    const a = await orderAgent(c, withCancel!, 100);
    const invA = await acceptedInvocation(c, a.runId);
    const r1 = await c.user.post(`/api/v1/runs/${a.runId}/cancel`).send();
    expect(r1.status, JSON.stringify(r1.body)).toBe(200);
    expect(r1.body.status).toBe('CANCEL_REQUESTED');
    // 重复取消不重复投递
    await c.user.post(`/api/v1/runs/${a.runId}/cancel`).send();
    const cancels = await db.outboxEvent.findMany({ where: { topic: 'agent-cancel' } });
    expect(cancels).toHaveLength(1);
    expect(cancels[0]!.payload).toEqual({ kind: 'cancel', invocationId: invA, attemptNo: 1 });

    const [noCancel] = await insertPublished(db, c.devId, 1, {
      credits: 10,
      name: () => '不可取消服务',
      ...ASYNC,
    });
    const b = await orderAgent(c, noCancel!, 100);
    await acceptedInvocation(c, b.runId);
    expect((await c.user.post(`/api/v1/runs/${b.runId}/cancel`).send()).status).toBe(200);
    expect(await db.outboxEvent.count({ where: { topic: 'agent-cancel' } })).toBe(1);
  });
});
