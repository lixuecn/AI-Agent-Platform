import { createHash } from 'node:crypto';
import {
  type ArtifactType,
  ArtifactRejectedError,
  downloadArtifact,
  type SafeHttpClient,
} from '@agent-studio/agent-gateway';
import { generateKey } from '@agent-studio/agent-runtime';
import { ARTIFACT_LIMITS, type ArtifactRejectReason } from '@agent-studio/contracts';
import { runs, type TransactionClient } from '@agent-studio/database';
import type { ExecDeps } from './deps.js';

/** 入库依赖：受控出站客户端（与调用共用的 09 SafeHttpClient）。 */
export type IngestDeps = Pick<ExecDeps, 'db' | 'storage' | 'logger' | 'notify'> & {
  client: SafeHttpClient;
};

export type IngestResult = 'skipped' | 'pending' | 'succeeded' | 'rejected' | 'cancelled';

/** 网络类失败、尚未用尽次数：抛出后由队列按退避重试（EXEC_JOB_OPTS）。 */
export class ArtifactRetryLater extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArtifactRetryLater';
  }
}

/** 单次领取的有效期：覆盖下载超时（30 秒）与存储写入；过期视为处理者中断，可被重新领取。 */
export const ARTIFACT_LEASE_MS = 2 * 60_000;

const OPEN_NODE = ['RUNNING', 'WAITING_EXTERNAL'];
/** 允许继续入库的 Run 状态：已请求取消后停止入库（14 CR B-03） */
const INGESTING_RUN = ['RUNNING', 'WAITING_EXTERNAL'];

interface Failure {
  code: ArtifactRejectReason;
  message: string;
}
interface NodeRef {
  id: string;
  runId: string;
  nodeKey: string;
}
type Tx = TransactionClient;

/**
 * artifact-ingest（14 DES-001）：逐个领取并处理节点的 PENDING 产物。
 * 1. 领取：条件更新 attempts + 1 与领取有效期（并发、重复投递时同一产物同时只有一个处理者，总下载次数 ≤ 3）；
 * 2. 09 downloadArtifact 隔离下载与校验，存入对象存储；
 * 3. Run 行锁内复核（节点仍在处理、Run 未请求取消），按领取版本条件更新 CLEAN 并写 `artifact.created`；
 *    若这是最后一个产物，同一事务内推进节点与 Run（不会出现“产物全部 CLEAN、节点仍在处理”的中间态）；
 * 4. 被拒（按领取版本条件更新，迟到的失败不生效）→ 节点失败、Run 失败、冻结全部释放（不计费）；
 * 5. 已请求取消 → 剩余产物作废，按取消收尾。未被引用的对象一律删除。
 */
export async function ingestArtifacts(deps: IngestDeps, nodeRunId: string): Promise<IngestResult> {
  const { db } = deps;
  const node = await db.nodeRun.findUnique({
    where: { id: nodeRunId },
    select: {
      id: true,
      runId: true,
      nodeKey: true,
      status: true,
      invocation: {
        select: { status: true, agentVersion: { select: { snapshot: true } } },
      },
    },
  });
  if (!node) return 'skipped';
  if (!OPEN_NODE.includes(node.status) || node.invocation?.status !== 'SUCCEEDED') {
    await discardPending(db, nodeRunId);
    return 'skipped';
  }
  const snap = (node.invocation.agentVersion.snapshot ?? {}) as { allowedArtifactTypes?: unknown };
  const allowedTypes = Array.isArray(snap.allowedArtifactTypes)
    ? (snap.allowedArtifactTypes as string[])
    : ['text'];

  for (;;) {
    const gate = await gateOf(deps, node);
    if (gate !== 'open') return gate;
    const a = await db.artifact.findFirst({
      where: { nodeRunId, scanStatus: 'PENDING' },
      orderBy: { ordinal: 'asc' },
    });
    if (!a) return finishNode(deps, node);

    const now = new Date();
    const claimed = await db.artifact.updateMany({
      where: {
        id: a.id,
        scanStatus: 'PENDING',
        // 以读到的次数为条件：并发方读到同一次数时只有一个能认领，本地版本与数据库一致
        // 次数已用尽（第 3 次认领后中断）时不能再递增，交给下方按下载失败处理（CR 第 3 轮）
        attempts: { equals: a.attempts, lt: ARTIFACT_LIMITS.maxDownloadAttempts },
        OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
      },
      data: {
        attempts: { increment: 1 },
        leaseUntil: new Date(now.getTime() + ARTIFACT_LEASE_MS),
      },
    });
    if (claimed.count === 0) {
      const cur = await db.artifact.findUnique({ where: { id: a.id } });
      if (!cur || cur.scanStatus !== 'PENDING') continue;
      const leaseExpired = !cur.leaseUntil || cur.leaseUntil < new Date();
      // 次数已用尽且上一次处理者已中断：不再下载，按下载失败处理
      if (cur.attempts >= ARTIFACT_LIMITS.maxDownloadAttempts && leaseExpired)
        return reject(deps, node, cur.id, cur.attempts, {
          code: 'DOWNLOAD_FAILED',
          message: `下载已尝试 ${cur.attempts} 次仍未完成`,
        });
      // 读到的次数已过期（另一方认领后已释放）：重新读取后再认领
      if (leaseExpired) continue;
      // 其他处理者正在处理：由它继续（它完成最后一个产物时会推进节点）
      return 'pending';
    }
    const version = a.attempts + 1;

    let stored: { key: string; data: Buffer; mimeType: string; width?: number; height?: number };
    try {
      const got = await downloadArtifact(deps.client, a.sourceUrl, {
        allowedTypes,
        declaredType: a.declaredType as ArtifactType,
        declaredMime: a.declaredMime,
        maxBytes: ARTIFACT_LIMITS.maxBytes,
      });
      const key = generateKey('artifacts');
      await deps.storage.put(key, got.data, { contentType: got.mimeType, size: got.size });
      stored = {
        key,
        data: got.data,
        mimeType: got.mimeType,
        width: got.width,
        height: got.height,
      };
    } catch (err) {
      if (!(err instanceof ArtifactRejectedError)) {
        await releaseClaim(deps, a.id, version);
        throw err;
      }
      if (err.retryable && version < ARTIFACT_LIMITS.maxDownloadAttempts) {
        await releaseClaim(deps, a.id, version);
        throw new ArtifactRetryLater(`产物 ${a.ordinal} 下载暂时失败，稍后重试：${err.message}`);
      }
      return reject(deps, node, a.id, version, { code: err.code, message: err.message });
    }

    let outcome: { kept: boolean; result: IngestResult | null };
    try {
      outcome = await db.$transaction(async (tx) => {
        const run = await runs.lockRun(tx, node.runId);
        const n = await tx.nodeRun.findUnique({
          where: { id: nodeRunId },
          select: { status: true },
        });
        if (!run || !n || !OPEN_NODE.includes(n.status)) {
          await discardPending(tx, nodeRunId);
          return { kept: false, result: 'skipped' as const };
        }
        if (cancelling(run)) {
          return { kept: false, result: await closeCancelledNode(tx, run, node) };
        }
        const { count } = await tx.artifact.updateMany({
          where: { id: a.id, scanStatus: 'PENDING', attempts: version },
          data: {
            scanStatus: 'CLEAN',
            storageKey: stored.key,
            mimeType: stored.mimeType,
            size: stored.data.length,
            sha256: createHash('sha256').update(stored.data).digest('hex'),
            width: stored.width ?? null,
            height: stored.height ?? null,
            leaseUntil: null,
            ingestedAt: new Date(),
          },
        });
        if (count === 0) return { kept: false, result: null };
        await runs.appendRunEvent(tx, run.id, 'artifact.created', {
          nodeId: node.nodeKey,
          artifactId: a.id,
        });
        const done = await completeInTx(tx, run, node);
        return { kept: true, result: done === 'pending' ? null : done };
      });
    } catch (err) {
      // 提交结果不明：以数据库为准，未被引用的对象删除
      const ref = await db.artifact
        .findUnique({ where: { id: a.id }, select: { storageKey: true } })
        .catch(() => null);
      if (ref && ref.storageKey !== stored.key) await deleteObject(deps, stored.key);
      throw err;
    }
    if (!outcome.kept) await deleteObject(deps, stored.key);
    await deps.notify?.(node.runId);
    if (outcome.result) return outcome.result;
  }
}

/** 每个产物开始前复核：节点已结束 → 作废；Run 已请求取消 → 作废并按取消收尾。 */
async function gateOf(deps: IngestDeps, node: NodeRef): Promise<'open' | IngestResult> {
  const cur = await deps.db.nodeRun.findUnique({
    where: { id: node.id },
    select: {
      status: true,
      run: { select: { status: true, workflowVersionId: true, cancelRequestedAt: true } },
    },
  });
  if (!cur || !OPEN_NODE.includes(cur.status)) {
    await discardPending(deps.db, node.id);
    return 'skipped';
  }
  if (INGESTING_RUN.includes(cur.run.status)) return 'open';
  // 结果不明的 Run：已成功调用的产物继续入库，保留交付证据与节点检查点，入库完成后按 18 收尾规则决定 Run。
  // - 模板任务因其他分支结果不明（R2-I02）：Run 保持结果不明与冻结，编排器不会再启动新节点；
  // - 单服务任务：只有核对成功（18）后才会出现
  // 因用户取消转入结果不明的 Run 与“已请求取消”相同：不再入库，节点按取消关闭（第 2 轮 R2-S03）
  if (cur.run.status === 'UNKNOWN_OUTCOME' && !cur.run.cancelRequestedAt) return 'open';
  const r = await deps.db.$transaction(async (tx) => {
    const run = await runs.lockRun(tx, node.runId);
    if (!run) return 'skipped' as const;
    if (cancelling(run)) return closeCancelledNode(tx, run, node);
    await discardPending(tx, node.id);
    return 'skipped' as const;
  });
  await deps.notify?.(node.runId);
  return r;
}

/** 没有待处理产物时推进节点（恢复器补投、或最后一个产物由其他处理者完成后的兜底）。 */
async function finishNode(deps: IngestDeps, node: NodeRef): Promise<IngestResult> {
  const r = await deps.db.$transaction(async (tx) => {
    const run = await runs.lockRun(tx, node.runId);
    if (!run) return 'skipped' as const;
    return completeInTx(tx, run, node);
  });
  if (r !== 'skipped' && r !== 'pending') await deps.notify?.(node.runId);
  return r;
}

/** 调用方持有 Run 行锁：节点的产物全部 CLEAN 时推进节点与 Run。 */
async function completeInTx(tx: Tx, run: runs.LockedRun, node: NodeRef): Promise<IngestResult> {
  const counts = await tx.artifact.groupBy({
    by: ['scanStatus'],
    where: { nodeRunId: node.id },
    _count: true,
  });
  const of = (s: string) => counts.find((c) => c.scanStatus === s)?._count ?? 0;
  // 取消请求之后才完成的节点不计入交付（与 finalize 一致）；此前因取消被作废产物、仍未关闭的节点也在这里收口
  // （恢复器补投入库时走到这里，R2-S03）
  if (cancelling(run)) return closeCancelledNode(tx, run, node);
  if (of('PENDING') > 0) return 'pending';
  if (of('REJECTED') > 0) return 'skipped';
  const ok = await runs.transition(tx, 'nodeRun', node.id, 'SUCCEEDED', { finishedAt: new Date() });
  if (!ok) return 'skipped';
  await runs.appendRunEvent(tx, run.id, 'node.completed', {
    nodeId: node.nodeKey,
    count: of('CLEAN'),
  });
  await runs.afterNodeSucceeded(tx, run, node.id);
  return 'succeeded';
}

/** 已请求取消，或因用户取消转入结果不明（18 核对中） */
const cancelling = (run: runs.LockedRun) =>
  run.status === 'CANCEL_REQUESTED' || runs.isCancelOutcome(run);

/**
 * 取消期间入库中的节点（调用方持有 Run 行锁）：剩余产物作废，节点本身立即按取消关闭并记事件——
 * 即使其他分支仍有在途调用、Run 暂不能收尾，也不留下开放节点（第 2 轮 R2-S03：否则其他分支核对完成后
 * Run 因该节点开放而永远停在结果不明、冻结不释放）。随后已请求取消的按 13 规则尝试收尾，
 * 因取消结果不明的按 18 收尾规则。
 */
async function closeCancelledNode(
  tx: Tx,
  run: runs.LockedRun,
  node: NodeRef,
): Promise<IngestResult> {
  await discardPending(tx, node.id);
  const message = '已取消，产物未入库，不计入交付';
  if (
    await runs.transition(tx, 'nodeRun', node.id, 'CANCELLED', {
      finishedAt: new Date(),
      errorCode: 'RESULT_AFTER_CANCEL',
      errorMessage: message,
    })
  )
    await runs.appendRunEvent(tx, run.id, 'node.cancelled', {
      nodeId: node.nodeKey,
      errorCode: 'RESULT_AFTER_CANCEL',
      message,
    });
  if (run.status === 'CANCEL_REQUESTED') await runs.cancelRun(tx, run);
  else await runs.settleUnknownRun(tx, run);
  return 'cancelled';
}

/**
 * 产物被拒（REQ-001.02）：只有持有该次领取的处理者能生效（迟到的失败不改变已入库的结果，14 CR B-02）；
 * 其余未处理的产物作废；节点失败、Run 失败并释放冻结（不计费）。已请求取消的以取消收尾。
 */
async function reject(
  deps: IngestDeps,
  node: NodeRef,
  artifactId: string,
  version: number,
  f: Failure,
): Promise<IngestResult> {
  const message = `产物未通过校验：${f.message}`.slice(0, 500);
  const r = await deps.db.$transaction(async (tx) => {
    const run = await runs.lockRun(tx, node.runId);
    if (!run) return 'skipped' as const;
    const { count } = await tx.artifact.updateMany({
      where: { id: artifactId, scanStatus: 'PENDING', attempts: version },
      data: {
        scanStatus: 'REJECTED',
        rejectCode: f.code,
        rejectMessage: message,
        leaseUntil: null,
      },
    });
    if (count === 0) return 'skipped' as const;
    await discardPending(tx, node.id);
    const n = await tx.nodeRun.findUnique({ where: { id: node.id }, select: { status: true } });
    if (!n || !OPEN_NODE.includes(n.status)) return 'skipped' as const;
    if (cancelling(run)) return closeCancelledNode(tx, run, node);
    await runs.failNode(tx, run, node, { errorCode: 'ARTIFACT_REJECTED', message });
    return 'rejected' as const;
  });
  if (r !== 'skipped') {
    deps.logger.info({ nodeRunId: node.id, code: f.code }, 'artifact rejected');
    await deps.notify?.(node.runId);
  }
  return r;
}

/** 放弃本次领取（暂时失败或异常）：下一次投递可立即重新领取。 */
async function releaseClaim(deps: IngestDeps, id: string, version: number) {
  await deps.db.artifact
    .updateMany({
      where: { id, scanStatus: 'PENDING', attempts: version },
      data: { leaseUntil: null },
    })
    .catch(() => {});
}

async function deleteObject(deps: IngestDeps, key: string) {
  await deps.storage
    .delete(key)
    .catch((e: unknown) =>
      deps.logger.warn({ err: (e as Error).message, key }, 'artifact orphan delete failed'),
    );
}

/** 节点已结束、已请求取消或同节点产物被拒：剩余 PENDING 产物作废（不入库、不可见）。 */
async function discardPending(tx: Tx | IngestDeps['db'], nodeRunId: string) {
  await tx.artifact.updateMany({
    where: { nodeRunId, scanStatus: 'PENDING' },
    data: {
      scanStatus: 'REJECTED',
      rejectCode: 'NODE_CLOSED',
      rejectMessage: '节点已结束或已取消，产物未入库',
      leaseUntil: null,
    },
  });
}
