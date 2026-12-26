import {
  FAILOVER_LIMITS,
  isFailoverEligibleCode,
  type MatchCandidate,
  parseMappingPath,
  type SwitchReason,
} from '@agent-studio/contracts';
import { failover, runs, type TransactionClient } from '@agent-studio/database';
import { matchAgents } from '@agent-studio/service-governance';
import type { ExecDeps } from './deps.js';
import type { NodeDefinition } from './orchestrator.js';

type Tx = TransactionClient;

/**
 * 21 故障切换（REQ-002，D-02/D-03）。两段式：
 * 1. 调用确定失败的事务里（持有 Run 行锁）只做便宜的资格判断（deferOrFailNode）：可以切换时节点保持未结束、
 *    原调用保持 FAILED 并关联在节点上，同事务投递 node-failover；否则按原失败处理（runs.failNode）。
 * 2. 切换任务（handleFailover）在事务外匹配候选（扫描与输入校验可能较慢，不占 Run 行锁），
 *    再加锁复核：范围内 → 自动切换；超出范围 → 生成确认请求；没有候选或已不满足条件 → 按原失败处理。
 * 只处理“确定未交付”（调用 FAILED）的节点；结果不明、取消中、模板任务失败中或已过期、用户原因的失败都不切换。
 */

/** 匹配时不按预算过滤：价格是否在用户确认范围内由切换判定决定（超出则请求确认、补冻结差额） */
const UNBOUNDED_BUDGET = 10_000_000;
/** 节点处于这些状态才可能切换（调用已失败、节点未结束） */
const SWITCHABLE_NODE = ['READY', 'RUNNING', 'WAITING_EXTERNAL'];
/** 异步受理的单服务任务确定失败时 Run 处于 WAITING_EXTERNAL，同样可以切换（CR21 S-02） */
const ACTIVE_RUN = ['QUEUED', 'RUNNING', 'RETRY_WAIT', 'WAITING_EXTERNAL'];

interface NodeRef {
  id: string;
  nodeKey: string;
}
interface Failure {
  errorCode: string;
  message: string;
}

/**
 * 锁内资格判断：Run 仍在执行、失败原因可切换、模板任务未失败中、节点未达切换上限，且存在可能的备选服务
 * （同能力、已发布、对发布者可见、未用过、未熔断；一条索引查询）。没有备选时直接按原失败处理，不多走一趟切换任务。
 */
async function eligible(tx: Tx, runId: string, nodeRunId: string, code: string): Promise<boolean> {
  if (!isFailoverEligibleCode(code)) return false;
  const run = await tx.run.findUnique({
    where: { id: runId },
    select: {
      status: true,
      workflowVersionId: true,
      errorCode: true,
      deadlineAt: true,
      job: { select: { ownerId: true } },
    },
  });
  if (!run || !ACTIVE_RUN.includes(run.status) || runs.isWorkflowFailing(run)) return false;
  const node = await tx.nodeRun.findUnique({
    where: { id: nodeRunId },
    select: {
      status: true,
      switchCount: true,
      definition: true,
      invocation: { select: { agentId: true } },
      replacedInvocations: { select: { agentId: true } },
      assignment: { select: { agentId: true, subtask: { select: { capabilityId: true } } } },
    },
  });
  if (
    !node ||
    !SWITCHABLE_NODE.includes(node.status) ||
    node.switchCount >= FAILOVER_LIMITS.maxSwitchesPerNode
  )
    return false;
  const capabilityId =
    ((node.definition ?? null) as { capabilityId?: string } | null)?.capabilityId ??
    node.assignment.subtask.capabilityId;
  const used = [
    node.assignment.agentId,
    ...(node.invocation ? [node.invocation.agentId] : []),
    ...node.replacedInvocations.map((i) => i.agentId),
  ];
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT a.id FROM agents a JOIN agent_versions v ON v.id = a.current_version_id
    WHERE a.status = 'PUBLISHED'
      AND (a.visibility = 'PUBLIC' OR a.developer_id = ${run.job.ownerId}::uuid)
      AND a.id <> ALL(${used}::uuid[])
      AND EXISTS (SELECT 1 FROM agent_capabilities ac
        WHERE ac.agent_version_id = v.id AND ac.capability_id = ${capabilityId})
      AND NOT EXISTS (SELECT 1 FROM agent_breakers b WHERE b.agent_id = a.id AND b.state = 'OPEN')
    LIMIT 1`;
  return rows.length > 0;
}

/**
 * 节点确定未交付（调用已转为 FAILED）时代替 runs.failNode：可以切换则投递切换任务（节点暂不结束），否则按原失败处理。
 * 调用方持有 Run 行锁。
 */
export async function deferOrFailNode(
  tx: Tx,
  run: runs.LockedRun,
  node: NodeRef,
  f: Failure,
  invocationId: string,
): Promise<'failed' | 'advancing' | 'deferred'> {
  if (await eligible(tx, run.id, node.id, f.errorCode)) {
    await runs.enqueueOutbox(
      tx,
      'node-failover',
      { kind: 'failover', nodeRunId: node.id, invocationId },
      `failover:${invocationId}`,
    );
    // 异步任务失败后由平台继续处理（切换或等待确认）：Run 回到 RUNNING，新服务才能被派发（CR21 S-02）
    if (run.status === 'WAITING_EXTERNAL') await runs.transition(tx, 'run', run.id, 'RUNNING');
    return 'deferred';
  }
  return runs.failNode(tx, run, node, f);
}

/** 输出 Schema 是否声明了某个 JSON 字段路径（按 properties 逐层查找）。 */
export function declaresPath(schema: unknown, fields: string[]): boolean {
  let cur = schema as { properties?: Record<string, unknown> } | null;
  for (const f of fields) {
    const next = cur?.properties?.[f];
    if (next === undefined) return false;
    cur = next as typeof cur;
  }
  return true;
}

/** 下游节点映射引用的本节点 JSON 输出字段路径（模板任务；文本与产物引用不依赖输出 Schema）。 */
function downstreamJsonFields(defs: NodeDefinition[], nodeKey: string): string[][] {
  const out: string[][] = [];
  for (const d of defs)
    for (const v of Object.values(d.inputMapping ?? {})) {
      const path = typeof v === 'string' ? v : 'path' in v ? v.path : null;
      const p = path ? parseMappingPath(path) : null;
      if (p?.source === 'node' && p.nodeId === nodeKey && p.kind === 'json' && p.fields.length > 0)
        out.push(p.fields);
    }
  return out;
}

export type FailoverResult = 'skipped' | 'switched' | 'requested' | 'failed';

/** 切换任务（node-failover）。 */
export async function handleFailover(
  deps: ExecDeps,
  nodeRunId: string,
  invocationId: string,
): Promise<FailoverResult> {
  const { db } = deps;
  const node = await db.nodeRun.findUnique({
    where: { id: nodeRunId },
    include: {
      invocation: true,
      replacedInvocations: { select: { agentId: true } },
      run: { include: { job: true, consent: true } },
      assignment: {
        include: {
          subtask: true,
          quoteItem: true,
          agentVersion: { include: { capabilities: true } },
        },
      },
    },
  });
  if (
    !node ||
    node.invocation?.id !== invocationId ||
    node.invocation.status !== 'FAILED' ||
    !SWITCHABLE_NODE.includes(node.status)
  )
    return 'skipped';
  const inv = node.invocation;
  const f: Failure = {
    errorCode: inv.errorCode ?? 'NODE_FAILED',
    message: inv.errorMessage ?? '服务调用失败',
  };
  const def = (node.definition ?? null) as NodeDefinition | null;
  const capabilityId = def?.capabilityId ?? node.assignment.subtask.capabilityId;
  const fromVersion = node.assignment.agentVersion;
  // 范围按用户下单时确认的原报价项（修订 0）判断：多次切换后不以中间服务的价格 / 数据政策为准
  const original = await db.quoteItem.findUnique({
    where: {
      quoteId_subtaskKey_revision: {
        quoteId: node.assignment.quoteItem.quoteId,
        subtaskKey: node.assignment.quoteItem.subtaskKey,
        revision: 0,
      },
    },
    select: { serviceCredits: true, agentVersion: { select: { dataPolicy: true } } },
  });
  const fromCredits = original?.serviceCredits ?? node.assignment.quoteItem.serviceCredits;
  const fromPolicy = original?.agentVersion.dataPolicy ?? fromVersion.dataPolicy;

  // 候选：排除本节点已使用过的服务；输入按实际会发送的形状校验（模板节点含上游产物引用的元数据）
  const used = [
    node.assignment.agentId,
    inv.agentId,
    ...node.replacedInvocations.map((i) => i.agentId),
  ];
  let candidates: MatchCandidate[] = [];
  try {
    const input = def ? await sendShapeOf(deps, node) : node.run.job.input;
    const r = await matchAgents(db, {
      requiredCapabilities: [capabilityId],
      input,
      budgetCredits: UNBOUNDED_BUDGET,
      viewerId: node.run.job.ownerId,
      excludeAgentIds: [...new Set(used.map((a) => a.toLowerCase()))].slice(0, 20),
    });
    candidates = r.byCapability[0]?.candidates ?? [];
  } catch (e) {
    deps.logger.warn({ err: (e as Error).message, nodeRunId }, 'failover matching failed');
  }

  // 模板任务：下游映射引用的输出字段，原服务声明了的新服务也必须声明（否则下游映射可能无法解析）
  if (def && candidates.length > 0) {
    const others = await db.nodeRun.findMany({
      where: { runId: node.runId, NOT: { id: node.id } },
      select: { definition: true },
    });
    const needed = downstreamJsonFields(
      others.map((o) => o.definition as unknown as NodeDefinition).filter(Boolean),
      node.nodeKey,
    );
    const fromSchema = fromVersion.capabilities.find(
      (c) => c.capabilityId === capabilityId,
    )?.outputSchema;
    const must = needed.filter((p) => declaresPath(fromSchema, p));
    if (must.length > 0) {
      const caps = await db.agentCapability.findMany({
        where: { agentVersionId: { in: candidates.map((c) => c.agentVersionId) }, capabilityId },
        select: { agentVersionId: true, outputSchema: true },
      });
      const schemaOf = new Map(caps.map((c) => [c.agentVersionId, c.outputSchema]));
      candidates = candidates.filter((c) =>
        must.every((p) => declaresPath(schemaOf.get(c.agentVersionId), p)),
      );
    }
  }

  const versions = await db.agentVersion.findMany({
    where: { id: { in: candidates.map((c) => c.agentVersionId) } },
    select: { id: true, dataPolicy: true, priceVersionId: true },
  });
  const versionOf = new Map(versions.map((v) => [v.id, v]));
  const allowAuto = node.run.consent?.allowAutoSwitch === true;
  const userSelected = node.run.job.mode === 'AGENT';
  const judged = candidates
    .map((c) => {
      const v = versionOf.get(c.agentVersionId);
      if (!v?.priceVersionId) return null;
      const reasons: SwitchReason[] = [];
      if (userSelected) reasons.push('USER_SELECTED_AGENT');
      else if (!allowAuto) reasons.push('NOT_AUTHORIZED');
      if (c.price.serviceCredits > fromCredits) reasons.push('PRICE_HIGHER');
      if (failover.policyWider(fromPolicy, v.dataPolicy))
        reasons.push('DATA_POLICY_WIDER');
      const candidate: failover.SwitchCandidate = {
        agentId: c.agentId,
        agentVersionId: c.agentVersionId,
        priceVersionId: v.priceVersionId,
        serviceCredits: c.price.serviceCredits,
        capabilityId,
        score: c.score.total,
        reasons: c.reasons,
      };
      return { candidate, reasons };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);
  // 按匹配排名：范围内的第一名自动切换；都超出范围时对第一名请求确认（锁内跳过已熔断的候选）
  const ordered = [
    ...judged.filter((j) => j.reasons.length === 0),
    ...judged.filter((j) => j.reasons.length > 0),
  ];
  // 锁内选定（类型断言避免 TS 把回调外的 let 收窄为 null）
  let pick = null as (typeof judged)[number] | null;

  const result = await db.$transaction(
    async (tx) => {
      const run = await runs.lockRun(tx, node.runId);
      if (!run) return 'skipped' as const;
      // 锁内复核：仍是同一个失败调用关联在未结束的节点上
      const cur = await tx.agentInvocation.findUnique({
        where: { id: invocationId },
        select: { nodeRunId: true, status: true },
      });
      if (cur?.nodeRunId !== node.id || cur.status !== 'FAILED') return 'skipped' as const;
      const ref = { id: node.id, nodeKey: node.nodeKey };
      const nodeNow = await tx.nodeRun.findUnique({
        where: { id: node.id },
        select: { status: true },
      });
      if (!nodeNow || !SWITCHABLE_NODE.includes(nodeNow.status)) return 'skipped' as const;
      // 锁内对选定候选复核熔断（匹配在事务外，期间候选可能已熔断，CR21 M-01）
      for (const j of ordered)
        if (!(await failover.candidateBlocked(tx, j.candidate.agentId))) {
          pick = j;
          break;
        }
      if (!pick || !(await eligible(tx, run.id, node.id, f.errorCode))) {
        await runs.failNode(tx, run, ref, f);
        return 'failed' as const;
      }
      let reasons = pick.reasons;
      // 自动切换还要求不需要补冻结（价格不高于原报价项时恒成立；防御性复核）
      if (
        reasons.length === 0 &&
        (await failover.extraHoldFor(tx, run, node.id, pick.candidate.serviceCredits)) > 0
      )
        reasons = ['PRICE_HIGHER'];
      if (reasons.length === 0) {
        if (
          await failover.applySwitch(tx, run, {
            node: ref,
            invocationId,
            candidate: pick.candidate,
            failure: f,
            cause: 'AUTO',
          })
        )
          return 'switched' as const;
      } else if (
        await failover.createSwitchRequest(tx, run, {
          node: ref,
          candidate: pick.candidate,
          failure: f,
          reasons,
        })
      )
        return 'requested' as const;
      await runs.failNode(tx, run, ref, f);
      return 'failed' as const;
    },
    { maxWait: 5_000, timeout: 20_000 },
  );
  deps.logger.info(
    { nodeRunId, invocationId, result, toAgentId: pick?.candidate.agentId },
    'failover processed',
  );
  return result;
}

/** 模板节点实际发送的输入形状：冻结输入 + 上游产物引用（地址用占位值，与编排器的校验口径一致）。 */
async function sendShapeOf(
  deps: ExecDeps,
  node: { input: unknown; inputArtifacts: unknown },
): Promise<Record<string, unknown>> {
  const input = { ...((node.input ?? {}) as Record<string, unknown>) };
  const refs = (node.inputArtifacts ?? []) as { key: string; artifactIds: string[] }[];
  if (refs.length === 0) return input;
  const ids = refs.flatMap((r) => r.artifactIds);
  const rows = await deps.db.artifact.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true, mimeType: true, size: true },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const r of refs)
    input[r.key] = r.artifactIds.map((id) => ({
      name: byId.get(id)?.name ?? null,
      mimeType: byId.get(id)?.mimeType ?? null,
      size: byId.get(id)?.size ?? null,
      url: `https://artifact.invalid/${id}`,
    }));
  return input;
}
