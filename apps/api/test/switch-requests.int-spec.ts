import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { IDEMPOTENCY_HEADER, platformFeeOf } from '@agent-studio/contracts';
import { failover, pricing, runs } from '@agent-studio/database';
import { createTestApp, prismaOf, registerUser } from './helpers.js';
import { balance, type Ctx, orderAgent, publish, setup } from './acceptance-fixtures.js';

const MASTER = randomBytes(32).toString('base64');
let app: INestApplication;
beforeAll(async () => {
  ({ app } = await createTestApp({ CREDENTIALS_MASTER_KEY: MASTER }));
});
afterAll(() => app.close());

let c: Ctx;
beforeEach(async () => {
  c = await setup(app, 'switch');
});
const db = () => prismaOf(app);

/** 模拟 Worker 的切换判定：原服务确定未交付、候选价格更高 → 生成确认请求（节点 WAITING_CONFIRMATION） */
async function requestSwitch(runId: string, toAgentId: string) {
  const to = await db().agent.findUniqueOrThrow({
    where: { id: toAgentId },
    include: { currentVersion: true },
  });
  const node = await db().nodeRun.findFirstOrThrow({ where: { runId } });
  const id = await db().$transaction(async (tx) => {
    const run = (await runs.lockRun(tx, runId))!;
    return failover.createSwitchRequest(tx, run, {
      node: { id: node.id, nodeKey: node.nodeKey },
      candidate: {
        agentId: to.id,
        agentVersionId: to.currentVersion!.id,
        priceVersionId: to.currentVersion!.priceVersionId!,
        serviceCredits: to.currentVersion!.priceCredits,
        capabilityId: 'text.copywrite',
      },
      failure: { errorCode: 'AGENT_SERVER_ERROR', message: '服务返回 HTTP 500' },
      reasons: ['PRICE_HIGHER'],
    });
  });
  return { id: id!, nodeRunId: node.id };
}

describe('21 REQ-003 切换确认接口', () => {
  it('查询 → 补冻结额不一致 409 → 确认（补冻结差额、节点重新派发）→ 重复确认幂等；他人 404', async () => {
    const a = await publish(c, 100);
    const b = await publish(c, 300);
    const { runId } = await orderAgent(c, a, 150);
    const { id, nodeRunId } = await requestSwitch(runId, b);

    const list = await c.user.agent.get(`/api/v1/runs/${runId}/switch-requests`).expect(200);
    const rule = await pricing.currentFeeRule(db());
    const need = 300 + platformFeeOf(300, rule) - 150;
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({
      id,
      status: 'PENDING',
      reasons: ['PRICE_HIGHER'],
      priceDelta: 200,
      extraHoldCredits: need,
      failure: { errorCode: 'AGENT_SERVER_ERROR' },
      fields: ['prompt'],
    });
    // 任务详情（Run 视图）同样带上切换请求
    const view = await c.user.agent.get(`/api/v1/runs/${runId}`).expect(200);
    expect(view.body.switchRequests.map((r: { id: string }) => r.id)).toEqual([id]);
    expect(view.body.nodes[0]).toMatchObject({ status: 'WAITING_CONFIRMATION', switchCount: 0 });

    const other = await registerUser(app, `switch-other-${Date.now()}@example.com`);
    await other.agent.get(`/api/v1/runs/${runId}/switch-requests`).expect(404);
    const stranger = await other
      .post(`/api/v1/switch-requests/${id}/confirm`)
      .set(IDEMPOTENCY_HEADER, 'x')
      .send({});
    expect(stranger.status).toBe(404);

    const stale = await c.user
      .post(`/api/v1/switch-requests/${id}/confirm`)
      .send({ expectedExtraHoldCredits: need + 1 });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('CONFLICT');

    const ok = await c.user
      .post(`/api/v1/switch-requests/${id}/confirm`)
      .send({ expectedExtraHoldCredits: need });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.status).toBe('CONFIRMED');
    const again = await c.user.post(`/api/v1/switch-requests/${id}/confirm`).send({});
    expect(again.status).toBe(200);
    expect(again.body.status).toBe('CONFIRMED');

    expect(await balance(c)).toMatchObject({ held: 150 + need });
    const node = await db().nodeRun.findUniqueOrThrow({
      where: { id: nodeRunId },
      include: { assignment: true },
    });
    expect(node).toMatchObject({ status: 'READY', switchCount: 1 });
    expect(node.assignment.agentId).toBe(b);
    expect(
      await db().outboxEvent.count({ where: { dedupKey: `dispatch:${nodeRunId}:sw1` } }),
    ).toBe(1);
    // 确认后不能再拒绝
    const late = await c.user.post(`/api/v1/switch-requests/${id}/reject`).send({});
    expect(late.status).toBe(409);
  });

  it('拒绝 → 节点按原失败处理、冻结全部释放；可用积分不足以补冻结时确认返回 402', async () => {
    const a = await publish(c, 100);
    const b = await publish(c, 300);
    const first = await orderAgent(c, a, 150);
    const r1 = await requestSwitch(first.runId, b);
    const rej = await c.user.post(`/api/v1/switch-requests/${r1.id}/reject`).send({});
    expect(rej.status).toBe(200);
    expect(rej.body.status).toBe('REJECTED');
    expect((await c.user.post(`/api/v1/switch-requests/${r1.id}/reject`).send({})).status).toBe(
      200,
    );
    const run = await db().run.findUniqueOrThrow({ where: { id: first.runId } });
    expect(run).toMatchObject({ status: 'FAILED', errorCode: 'AGENT_SERVER_ERROR' });
    expect(await balance(c)).toMatchObject({ held: 0 });

    const big = await publish(c, 990);
    const second = await orderAgent(c, a, 150);
    const r2 = await requestSwitch(second.runId, big);
    // 确认必须带上看到的补冻结额（CR21 S-03）
    const blind = await c.user.post(`/api/v1/switch-requests/${r2.id}/confirm`).send({});
    expect(blind.status).toBe(409);
    const [view2] = await failover.listSwitchRequests(db(), second.runId);
    const poor = await c.user
      .post(`/api/v1/switch-requests/${r2.id}/confirm`)
      .send({ expectedExtraHoldCredits: view2!.extraHoldCredits });
    expect(poor.status).toBe(402);
    expect(poor.body.code).toBe('INSUFFICIENT_CREDITS');
    // 失败的确认不改变任何状态
    const [still] = await failover.listSwitchRequests(db(), second.runId);
    expect(still!.status).toBe('PENDING');
  });

  it('下单时允许自动切换：指定服务的任务不保存（只发确认请求）', async () => {
    const a = await publish(c, 100);
    const q = await c.user.post('/api/v1/jobs/quote').send({
      title: '写一段文案',
      description: '为新品写一段文案',
      mode: 'agent',
      agentId: a,
      input: { prompt: '新品咖啡' },
      budgetCredits: 150,
    });
    expect(q.body.mode).toBe('agent');
    const r = await c.user
      .post('/api/v1/jobs')
      .set(IDEMPOTENCY_HEADER, `auto-${Date.now()}`)
      .send({
        quoteId: q.body.quoteId,
        budgetCredits: 150,
        confirmedDataRecipients: [a],
        allowAutoSwitch: true,
      });
    expect(r.status).toBe(202);
    const consent = await db().dataConsent.findUniqueOrThrow({ where: { runId: r.body.runId } });
    expect(consent.allowAutoSwitch).toBe(false);
  });
});
