import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { acceptance } from '@agent-studio/database';
import { createTestApp, prismaOf } from './helpers.js';
import { type Ctx, finish, orderAgent, publish, review, setup } from './acceptance-fixtures.js';

const MASTER = randomBytes(32).toString('base64');
let app: INestApplication;
beforeAll(async () => {
  ({ app } = await createTestApp({ CREDENTIALS_MASTER_KEY: MASTER }));
});
afterAll(() => app.close());

let c: Ctx;
beforeEach(async () => {
  c = await setup(app, 'rec');
});
const db = () => prismaOf(app);

async function acceptedJob(credits = 100) {
  const agentId = await publish(c, credits);
  const { jobId, runId } = await orderAgent(c, agentId, 200);
  await finish(c, runId);
  const r = await review(c.user, jobId, { decision: 'accept' }, `rec-${Date.now()}-${credits}`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return { jobId, runId };
}

/** 只追加表的篡改需要临时关闭用户触发器（同一事务内，提交后恢复） */
async function tamper(table: string, sql: string) {
  await db().$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
    await tx.$executeRawUnsafe(sql);
    await tx.$executeRawUnsafe(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
  });
}

describe('16 TASK-001.01 结算与奖励对账（承接 11 TASK-004.02）', () => {
  it('正常验收后无差异；删除奖励流水 → REWARD_MISSING；告警按业务键去重', async () => {
    const { jobId } = await acceptedJob();
    expect(await acceptance.reconcileSettlements(db())).toEqual([]);

    const grant = await db().developerRewardLedger.findFirstOrThrow({ where: { jobId } });
    await tamper(
      'developer_reward_ledger',
      `DELETE FROM developer_reward_ledger WHERE id = '${grant.id}'::uuid`,
    );
    const missing = await acceptance.reconcileSettlements(db(), { jobId });
    expect(missing).toEqual([
      expect.objectContaining({ kind: 'REWARD_MISSING', jobId, quoteItemId: grant.quoteItemId }),
    ]);
    expect(await acceptance.recordReconcileAlerts(db(), missing)).toBe(1);
    expect(await acceptance.recordReconcileAlerts(db(), missing)).toBe(0);
    expect(await db().reconcileAlert.count()).toBe(1);
  });

  it('结算金额或明细与已交付项不一致 → SETTLEMENT_AMOUNT / SETTLEMENT_ITEMS', async () => {
    const { runId, jobId } = await acceptedJob();
    const hold = await db().creditHold.findFirstOrThrow({ where: { runId } });
    await tamper(
      'credit_holds',
      `UPDATE credit_holds SET consumed = consumed + 1, settlement_items = '[]'::jsonb
        WHERE id = '${hold.id}'::uuid`,
    );
    const diffs = await acceptance.reconcileSettlements(db(), { jobId });
    expect(diffs.map((d) => d.kind).sort()).toEqual(['SETTLEMENT_AMOUNT', 'SETTLEMENT_ITEMS']);
  });

  it('R2-S03：免费服务验收（零金额，冻结记为 RELEASED）也纳入对账', async () => {
    const { runId, jobId } = await acceptedJob(0);
    const hold = await db().creditHold.findFirstOrThrow({ where: { runId } });
    expect(hold).toMatchObject({
      status: 'RELEASED',
      consumed: 0,
      settlementKey: `accept:${runId}`,
    });
    expect(await acceptance.reconcileSettlements(db(), { jobId })).toEqual([]);
    await tamper(
      'credit_holds',
      `UPDATE credit_holds SET settlement_items = '[]'::jsonb WHERE id = '${hold.id}'::uuid`,
    );
    const diffs = await acceptance.reconcileSettlements(db(), { jobId });
    expect(diffs).toEqual([
      expect.objectContaining({ kind: 'SETTLEMENT_ITEMS', jobId, holdId: hold.id }),
    ]);
  });

  it('11 TASK-004.02：奖励流水的任务、报价项与调用外键（NOT VALID，新数据校验）', async () => {
    const { jobId } = await acceptedJob();
    const fks = await db().$queryRaw<{ conname: string; convalidated: boolean }[]>`
      SELECT conname, convalidated FROM pg_constraint
      WHERE conrelid = 'developer_reward_ledger'::regclass AND contype = 'f'
        AND conname IN ('developer_reward_ledger_job_id_fkey',
                        'developer_reward_ledger_quote_item_id_fkey',
                        'developer_reward_ledger_invocation_id_fkey')
      ORDER BY conname`;
    expect(fks).toHaveLength(3);
    // NOT VALID：不回溯 16 之前的历史行
    expect(fks.every((f) => !f.convalidated)).toBe(true);
    const grant = await db().developerRewardLedger.findFirstOrThrow({ where: { jobId } });
    await expect(
      db().developerRewardLedger.create({
        data: {
          developerId: grant.developerId,
          agentId: grant.agentId,
          agentVersionId: grant.agentVersionId,
          businessKey: `fk-test-${Date.now()}`,
          type: 'GRANT',
          rewardPoints: 1,
          serviceCredits: 1,
          jobId: '00000000-0000-4000-8000-000000000000',
          quoteItemId: grant.quoteItemId,
        },
      }),
    ).rejects.toThrow();
  });
});
