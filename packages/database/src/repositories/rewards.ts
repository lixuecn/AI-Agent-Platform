import {
  REWARD_RATIO_BPS,
  REWARD_REVERSAL_REASONS,
  type RewardReversalReason,
  rewardPointsOf,
} from '@agent-studio/contracts';
import type { DeveloperRewardLedger } from '../generated/prisma/client';
import { CreditsError } from '../errors';
import { type Db, inTransaction, type TransactionClient } from './db';
import { canonicalUuid, canonicalUuidOrNull } from './ids';

/**
 * 开发者贡献奖励（11 DES-003，PRD FR-14）：不可提现、不可转让、不能支付任务，与用户积分分账。
 * 余额只在这里变更，每次变更同时写追加型流水；business_key 唯一保证同一报价项只发放一次，
 * 撤销用冲正流水（不删除原流水）。
 */

export interface RewardGrantItem {
  /** 已验收的报价项（13 quote_items.id），奖励业务键 `reward:<quoteItemId>` */
  quoteItemId: string;
  /** 提供服务的 Agent 版本：奖励发给该 Agent 的开发者 */
  agentVersionId: string;
  /** 该项的服务费（报价快照金额，不含平台费） */
  serviceCredits: number;
  jobId?: string | null;
  invocationId?: string | null;
}

export interface RewardResult {
  ledger: DeveloperRewardLedger;
  /** false 表示同一业务键已发放过，本次未变更余额。 */
  created: boolean;
}

/** 奖励业务键：报价项 ID 先规范化（大小写不同的同一 UUID 只能对应一个业务键）。 */
export const rewardKey = (quoteItemId: string) =>
  `reward:${canonicalUuid(quoteItemId, '报价项 ID')}`;
const reversalKey = (ledgerId: string) => `reward-reversal:${ledgerId}`;

/**
 * 按开发者 ID 顺序确保账户存在并锁定账户行。所有写奖励流水的路径都先取得账户锁，
 * 涉及同一开发者的并发事务在插入流水前就已串行，不会出现“账户锁 ↔ 唯一索引”的循环等待。
 */
async function lockAccounts(tx: TransactionClient, developerIds: string[]): Promise<void> {
  const ids = [...new Set(developerIds)].sort();
  if (ids.length === 0) return;
  await tx.developerRewardAccount.createMany({
    data: ids.map((developerId) => ({ developerId })),
    skipDuplicates: true,
  });
  for (const id of ids)
    await tx.$queryRaw`SELECT 1 FROM developer_reward_accounts WHERE developer_id = ${id}::uuid FOR UPDATE`;
}

/** 某报价项的发放流水：按报价项与类型定位（UUID 按值比较），不依赖业务键的字面形式。 */
function grantOf(tx: TransactionClient, quoteItemId: string) {
  return tx.developerRewardLedger.findFirst({ where: { quoteItemId, type: 'GRANT' } });
}

async function credit(tx: TransactionClient, developerId: string, points: number) {
  await tx.developerRewardAccount.update({
    where: { developerId },
    data: { balance: { increment: BigInt(points) } },
  });
}

/**
 * 验收结算时发放奖励（REQ-004）：每个已交付的服务项按 服务费 × 奖励比例（向下取整）发放；
 * 奖励为 0 的项（免费服务）不产生流水。应在结算的同一事务内调用；重复调用只发放一次。
 */
export async function grantRewards(
  db: Db,
  items: RewardGrantItem[],
  opts: { ratioBps?: number } = {},
): Promise<RewardResult[]> {
  const ratio = opts.ratioBps ?? REWARD_RATIO_BPS;
  if (!Number.isInteger(ratio) || ratio < 0 || ratio > 10_000)
    throw new CreditsError('INVALID_AMOUNT', '奖励比例必须是 0–10000 的整数（万分比）');
  const keys = new Set<string>();
  const normalized = items.map((i) => {
    if (!Number.isSafeInteger(i.serviceCredits) || i.serviceCredits < 0)
      throw new CreditsError('INVALID_AMOUNT', '服务费必须是非负整数');
    const quoteItemId = canonicalUuid(i.quoteItemId, '报价项 ID');
    if (keys.has(quoteItemId)) throw new CreditsError('INVALID_AMOUNT', '报价项不能重复');
    keys.add(quoteItemId);
    return {
      ...i,
      quoteItemId,
      agentVersionId: canonicalUuid(i.agentVersionId, '服务版本 ID'),
      jobId: canonicalUuidOrNull(i.jobId, '任务 ID'),
      invocationId: canonicalUuidOrNull(i.invocationId, '调用 ID'),
    };
  });
  return inTransaction(db, async (tx) => {
    const versionIds = [...new Set(normalized.map((i) => i.agentVersionId))];
    const versions = await tx.agentVersion.findMany({
      where: { id: { in: versionIds } },
      select: { id: true, agentId: true, agent: { select: { developerId: true } } },
    });
    const byId = new Map(versions.map((v) => [v.id, v]));
    const missing = versionIds.filter((id) => !byId.has(id));
    if (missing.length > 0)
      throw new CreditsError('AGENT_VERSION_NOT_FOUND', `服务版本不存在：${missing.join('、')}`);
    const planned = normalized
      .map((i) => {
        const v = byId.get(i.agentVersionId)!;
        return { ...i, agentId: v.agentId, developerId: v.agent.developerId };
      })
      .map((i) => ({ ...i, points: rewardPointsOf(i.serviceCredits, ratio) }))
      .filter((i) => i.points > 0)
      // 固定全序（开发者，再报价项）：并发发放同一批或顺序不同的报价项时，
      // 唯一索引与账户行的加锁顺序一致，避免死锁
      .sort((a, b) =>
        a.developerId !== b.developerId
          ? a.developerId < b.developerId
            ? -1
            : 1
          : a.quoteItemId < b.quoteItemId
            ? -1
            : a.quoteItemId > b.quoteItemId
              ? 1
              : 0,
      );
    await lockAccounts(
      tx,
      planned.map((i) => i.developerId),
    );
    const results: RewardResult[] = [];
    for (const i of planned) {
      const businessKey = rewardKey(i.quoteItemId);
      const { count } = await tx.developerRewardLedger.createMany({
        data: [
          {
            developerId: i.developerId,
            businessKey,
            type: 'GRANT',
            rewardPoints: i.points,
            agentId: i.agentId,
            agentVersionId: i.agentVersionId,
            jobId: i.jobId,
            quoteItemId: i.quoteItemId,
            invocationId: i.invocationId,
            serviceCredits: i.serviceCredits,
          },
        ],
        skipDuplicates: true,
      });
      // 冲突可能来自业务键或“同一报价项只有一条发放”的唯一索引，都按报价项定位原流水
      const ledger = await grantOf(tx, i.quoteItemId);
      if (!ledger) throw new CreditsError('IDEMPOTENCY_CONFLICT', '奖励业务键已被其他报价项使用');
      if (count === 0) {
        if (
          ledger.type !== 'GRANT' ||
          ledger.developerId !== i.developerId ||
          ledger.rewardPoints !== i.points
        )
          throw new CreditsError('IDEMPOTENCY_CONFLICT', '该报价项已按不同参数发放过奖励');
        results.push({ ledger, created: false });
        continue;
      }
      await credit(tx, i.developerId, i.points);
      results.push({ ledger, created: true });
    }
    return results;
  });
}

/**
 * 冲正奖励（争议改判，REQ-004）：新增反向流水，原流水不变；同一笔奖励只冲正一次。
 * 开发者只能看到预定义的原因码；note 为内部说明（可能含争议细节），只用于审计，不返回给开发者。
 * 奖励不能被消费，余额始终不小于未冲正的发放之和，冲正不会使余额为负。
 */
export async function reverseReward(
  db: Db,
  input: {
    quoteItemId: string;
    reasonCode: RewardReversalReason;
    note?: string | null;
    actorId?: string | null;
  },
): Promise<RewardResult> {
  if (!REWARD_REVERSAL_REASONS.includes(input.reasonCode))
    throw new CreditsError('INVALID_AMOUNT', '冲正原因不正确');
  const quoteItemId = canonicalUuid(input.quoteItemId, '报价项 ID');
  return inTransaction(db, async (tx) => {
    const original = await grantOf(tx, quoteItemId);
    if (!original) throw new CreditsError('REWARD_NOT_FOUND', '该报价项没有发放奖励');
    await lockAccounts(tx, [original.developerId]);
    const businessKey = reversalKey(original.id);
    const { count } = await tx.developerRewardLedger.createMany({
      data: [
        {
          developerId: original.developerId,
          businessKey,
          type: 'REVERSAL',
          rewardPoints: -original.rewardPoints,
          agentId: original.agentId,
          agentVersionId: original.agentVersionId,
          jobId: original.jobId,
          quoteItemId: original.quoteItemId,
          invocationId: original.invocationId,
          serviceCredits: original.serviceCredits,
          reversalOf: original.id,
          actorId: canonicalUuidOrNull(input.actorId, '操作人 ID'),
          reasonCode: input.reasonCode,
          reason: input.note?.trim() || null,
        },
      ],
      skipDuplicates: true,
    });
    const ledger = await tx.developerRewardLedger.findUniqueOrThrow({ where: { businessKey } });
    if (count === 0) return { ledger, created: false };
    await credit(tx, original.developerId, -original.rewardPoints);
    return { ledger, created: true };
  });
}

export interface RewardReconcileDiff {
  developerId: string;
  balance: number;
  ledgerBalance: number;
}

/**
 * 奖励对账（REQ-005 第一段）：账户余额 = 流水之和；有流水但没有账户也视为不一致。
 * 与 Job / 报价项的一致性检查依赖 13 的 quotes，随 13 接入。
 */
export async function reconcileRewards(db: Db): Promise<RewardReconcileDiff[]> {
  const rows = await db.$queryRaw<
    { developer_id: string; balance: bigint | null; ledger_balance: bigint }[]
  >`
    WITH l AS (
      SELECT developer_id, SUM(reward_points) AS s FROM developer_reward_ledger GROUP BY developer_id
    ), ids AS (
      SELECT developer_id FROM developer_reward_accounts UNION SELECT developer_id FROM l
    )
    SELECT ids.developer_id::text AS developer_id, acc.balance,
           COALESCE(l.s, 0)::bigint AS ledger_balance
    FROM ids
    LEFT JOIN developer_reward_accounts acc ON acc.developer_id = ids.developer_id
    LEFT JOIN l ON l.developer_id = ids.developer_id
    WHERE acc.developer_id IS NULL OR acc.balance <> COALESCE(l.s, 0)
    ORDER BY ids.developer_id`;
  return rows.map((r) => ({
    developerId: r.developer_id,
    balance: Number(r.balance ?? 0),
    ledgerBalance: Number(r.ledger_balance),
  }));
}
