import { schemaIssues } from '@agent-studio/agent-gateway';
import { signedArtifactUrl } from '@agent-studio/agent-runtime';
import { JOB_LIMITS, type MappingValue, parseMappingPath } from '@agent-studio/contracts';
import { type Prisma, runs, type TransactionClient, workflows } from '@agent-studio/database';
import {
  type CompiledWorkflow,
  compileWorkflow,
  type NodeState,
  nextStep,
  resolveInput,
  type UpstreamOutput,
} from '@agent-studio/workflow-engine';
import type { ExecDeps } from './deps.js';

type Tx = TransactionClient;

/** 冻结在 NodeRun.definition 上的节点执行定义（受理时写入，15 DES-003） */
export interface NodeDefinition {
  label: string | null;
  capabilityId: string;
  agentId: string;
  agentVersionId: string;
  agentVersion: number;
  inputMapping: Record<string, MappingValue>;
  required: boolean;
  attachments: boolean;
  timeoutSeconds: number;
  deps: string[];
}

export type AdvanceResult =
  'skipped' | 'advanced' | 'waiting' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';

/** 编译结果按版本缓存：版本不可修改（触发器），缓存不会过期。 */
const compiled = new Map<string, CompiledWorkflow>();

/** 已发出或已返回结果的调用：等其终态（SUCCEEDED 表示调用成功、节点产物仍在入库，CR I-03） */
const IN_FLIGHT = ['SENT', 'ACCEPTED', 'UNKNOWN', 'SUCCEEDED'];
/** 上游大文本在本次快照后才成功：重新读取后再计算，最多尝试次数 */
const MAX_TEXT_RELOADS = 3;

/**
 * DAG 编排器（15 DES-004，workflow-control 的唯一推进者）。在 Run 行锁内：
 * 1. 已请求取消 → 按 13 取消规则收尾（有在途调用时等其结束）；终态或结果不明 → 不动；
 * 2. 读取节点状态，按纯函数 `nextStep` 计算：SKIPPED / CANCELLED / READY；
 *    READY 节点按映射计算输入并冻结在节点上（重试发送同一请求体），投递 agent-dispatch；
 *    映射无法解析或不符合服务输入格式 → 节点 FAILED（MAPPING_UNRESOLVED / INPUT_INVALID）；
 * 3. 必需节点失败或总期限已到（失败中）：记录原因，停止派发尚未发出调用的节点；
 *    可能已执行的等待重试调用转为结果不明（13 规则：可能已执行优先于失败释放）；
 * 4. 全部节点终态：成功 → Run 成功、任务待验收；否则 Run 失败、冻结释放（部分交付结算见 16）。
 * 检查点即节点终态与输出：重复投递、Worker 重启后重新计算，已成功节点不会再次派发（REQ-004.04）。
 */
export async function advanceWorkflow(deps: ExecDeps, runId: string): Promise<AdvanceResult> {
  for (let i = 0; i < MAX_TEXT_RELOADS; i++) {
    // 映射需要的上游输出文本超过存库上限时在对象存储中：事务外先读回
    const texts = await loadStoredTexts(deps, runId);
    const result = await advanceOnce(deps, runId, texts);
    if (result === 'reload') {
      // 本次推进已提交（失败中标记等在同一事务内算完）：先通知，再重读文本
      await deps.notify?.(runId);
      continue;
    }
    if (result !== 'skipped') await deps.notify?.(runId);
    return result;
  }
  // 持续有新的大文本输出：交给队列重试（BullMQ attempts），不把未读取的输出当成缺失
  throw new Error('上游输出读取未能与节点状态一致，稍后重试');
}

async function advanceOnce(
  deps: ExecDeps,
  runId: string,
  texts: Map<string, string>,
): Promise<AdvanceResult | 'reload'> {
  return deps.db.$transaction(
    async (tx) => {
      const run = await runs.lockRun(tx, runId);
      if (!run || !run.workflowVersionId) return 'skipped' as const;
      if (run.status === 'CANCEL_REQUESTED') {
        const end = await runs.cancelRun(tx, run);
        return end === 'CANCELLED'
          ? 'cancelled'
          : end === 'UNKNOWN_OUTCOME'
            ? 'unknown'
            : 'waiting';
      }
      if (!['QUEUED', 'RUNNING', 'RETRY_WAIT'].includes(run.status)) return 'skipped' as const;
      const wf = await compiledOf(tx, run.workflowVersionId);
      const meta = await tx.run.findUniqueOrThrow({
        where: { id: runId },
        select: {
          deadlineAt: true,
          errorCode: true,
          errorMessage: true,
          job: { select: { input: true } },
        },
      });
      const nodes = await tx.nodeRun.findMany({
        where: { runId },
        include: { invocation: { select: { status: true, mayHaveExecuted: true } } },
      });
      const byKey = new Map(nodes.map((n) => [n.nodeKey, n]));
      // 21：等待确认切换服务的节点对编排器而言仍在执行中（不派发下游、不判定完成）
      const states: Record<string, NodeState> = Object.fromEntries(
        nodes.map((n) => [
          n.nodeKey,
          (n.status === 'WAITING_CONFIRMATION' ? 'RUNNING' : n.status) as NodeState,
        ]),
      );
      const abort = !!meta.deadlineAt && meta.deadlineAt.getTime() <= Date.now();
      let failure: { code: string; message: string } | null = meta.errorCode
        ? { code: meta.errorCode, message: meta.errorMessage ?? '' }
        : null;
      let changed = false;
      // 本次推进中失败的节点（映射/输入校验）：节点快照里还没有失败原因
      const errors = new Map<string, { code: string; message: string }>();
      // 需要的转存文本不在快照中的就绪节点：本次不处理，推进算完（含失败中标记）后再重读（R4-B01）
      const needReload = new Set<string>();

      for (let guard = 0; guard <= wf.agents.length + 1; guard++) {
        const step = nextStep(wf, states, { abort });
        let progressed = false;
        for (const id of step.skip) {
          if (await runs.cancelNode(tx, runId, { id: byKey.get(id)!.id, nodeKey: id }, 'SKIPPED'))
            progressed = true;
          states[id] = 'SKIPPED';
        }
        for (const id of step.cancel) {
          if (await runs.cancelNode(tx, runId, { id: byKey.get(id)!.id, nodeKey: id }, 'CANCELLED'))
            progressed = true;
          states[id] = 'CANCELLED';
        }
        if (step.failing) {
          if (!failure) {
            const failed = step.failedNode ? byKey.get(step.failedNode) : null;
            const own = step.failedNode ? errors.get(step.failedNode) : undefined;
            failure = abort
              ? { code: 'WORKFLOW_TIMEOUT', message: '工作流已超过总期限，停止派发后续节点' }
              : {
                  code: own?.code ?? failed?.errorCode ?? 'NODE_FAILED',
                  message:
                    `节点 ${step.failedNode ?? ''} 失败：${own?.message ?? failed?.errorMessage ?? '未完成'}`.slice(
                      0,
                      500,
                    ),
                };
            // 失败中标记：Run 仍在等待进行中的调用，期间不再发起新调用（含技术重试）
            await tx.run.update({
              where: { id: runId },
              data: { errorCode: failure.code, errorMessage: failure.message },
            });
            progressed = true;
          }
          // 停止派发。有可能已执行的等待重试调用时，按 13 规则（可能已执行优先于失败释放）转结果不明：
          // markUnknown 在同一事务内收口全部分支——每个可能已执行的重试转 UNKNOWN 并记事件、其余停止（R3-I01、R5-I01）
          const uncertain = nodes.some(
            (n) =>
              ['READY', 'RUNNING'].includes(states[n.nodeKey]!) &&
              n.invocation?.status === 'RETRY_WAIT' &&
              n.invocation.mayHaveExecuted,
          );
          if (uncertain) {
            await runs.markUnknown(tx, run, {
              // 不是用户取消：使用独立错误码，核对后按失败/成功收尾（18 第 2 轮 R2-S01）
              errorCode: runs.WORKFLOW_OUTCOME_UNKNOWN,
              message: '工作流已停止，但此前的尝试可能已被服务方执行，结果待核对',
            });
            return 'unknown' as const;
          }
          // 其余尚未发出调用（或确定未执行）的就绪节点取消；进行中的调用等其终态
          for (const n of nodes) {
            if (!['READY', 'RUNNING'].includes(states[n.nodeKey]!)) continue;
            const inv = n.invocation;
            if (inv && IN_FLIGHT.includes(inv.status)) continue;
            // 21：调用已确定失败、等待故障切换任务的节点：切换任务看到失败中会按原失败收尾（保留失败原因）。
            // 等待确认切换的节点（原调用同样是 FAILED）直接停止，待确认请求随之作废
            if (inv?.status === 'FAILED' && n.status !== 'WAITING_CONFIRMATION') continue;
            if (await runs.cancelNode(tx, runId, { id: n.id, nodeKey: n.nodeKey }, 'CANCELLED')) {
              states[n.nodeKey] = 'CANCELLED';
              progressed = true;
            }
          }
        } else {
          for (const id of step.ready) {
            const n = byKey.get(id)!;
            const def = n.definition as unknown as NodeDefinition;
            // 两阶段读取（CR B-02）：本节点映射需要文本的已成功上游若转存文本未在快照中，跳过本节点，
            // 继续计算其余节点与失败语义，事务提交后重读。只看文本/JSON 来源：产物引用不依赖对象存储（R4-I01）
            if (
              textSources(def).some((d) => {
                const src = byKey.get(d);
                return (
                  !!src &&
                  states[d] === 'SUCCEEDED' &&
                  src.outputText === null &&
                  !!src.outputKey &&
                  !texts.has(src.id)
                );
              })
            ) {
              needReload.add(id);
              continue;
            }
            // 只从 PENDING 推进（21 起 READY 也可由执行中/等待确认转入，那是故障切换的重新派发）
            const ok = await runs.transition(
              tx,
              'nodeRun',
              n.id,
              'READY',
              { readyAt: new Date() },
              { status: 'PENDING' },
            );
            if (!ok) continue;
            progressed = true;
            const upstream: Record<string, UpstreamOutput> = {};
            const artifactRows = new Map<
              string,
              { name: string | null; mimeType: string | null; size: number | null }
            >();
            for (const d of collectSources(def)) {
              const src = byKey.get(d);
              if (!src) continue;
              const artifacts = await tx.artifact.findMany({
                where: { nodeRunId: src.id, scanStatus: 'CLEAN' },
                orderBy: { ordinal: 'asc' },
                select: { id: true, name: true, mimeType: true, size: true },
              });
              for (const a of artifacts)
                artifactRows.set(a.id, { name: a.name, mimeType: a.mimeType, size: a.size });
              upstream[d] = {
                status: states[d]!,
                text: src.outputText ?? texts.get(src.id) ?? null,
                artifactIds: artifacts.map((a) => a.id),
              };
            }
            const resolved = resolveInput(def.inputMapping, {
              jobInput: (meta.job.input ?? {}) as Record<string, unknown>,
              nodes: upstream,
            });
            const fail = async (code: string, message: string) => {
              await runs.transition(tx, 'nodeRun', n.id, 'FAILED', {
                finishedAt: new Date(),
                errorCode: code,
                errorMessage: message.slice(0, 500),
              });
              await runs.appendRunEvent(tx, runId, 'node.failed', {
                nodeId: id,
                errorCode: code,
                message: message.slice(0, 500),
              });
              states[id] = 'FAILED';
              errors.set(id, { code, message: message.slice(0, 500) });
            };
            if (!resolved.ok) {
              await fail('MAPPING_UNRESOLVED', resolved.message);
              // 必需节点失败：不再处理本批其余节点，下一轮先写失败中标记、停止派发（R4-B01）
              if (def.required) break;
              continue;
            }
            const cap = await tx.agentCapability.findUnique({
              where: {
                agentVersionId_capabilityId: {
                  agentVersionId: def.agentVersionId,
                  capabilityId: def.capabilityId,
                },
              },
              select: { inputSchema: true },
            });
            // 产物引用在发送时才换成签名地址：按实际请求的形状（同名字段、同样的元数据）校验，
            // 地址用占位值；派发时再按完整输入做最终校验（CR I-01）
            const checked: Record<string, unknown> = { ...resolved.input };
            for (const r of resolved.artifacts)
              checked[r.key] = r.artifactIds.map((aid) => ({
                ...(artifactRows.get(aid) ?? { name: null, mimeType: null, size: null }),
                // 与实际发送相同结构与长度的签名地址（R2-I01）；未配置密钥时用占位地址
                url: deps.artifactKey
                  ? signedArtifactUrl(
                      deps.artifactKey,
                      deps.publicApiBaseUrl,
                      aid,
                      JOB_LIMITS.attachmentUrlTtlMs,
                    ).url
                  : `https://artifact.invalid/${aid}`,
              }));
            const issues = cap ? schemaIssues(cap.inputSchema, checked) : [];
            if (issues.length > 0) {
              await fail(
                'INPUT_INVALID',
                `节点输入不符合服务的输入格式：${issues.slice(0, 3).join('；')}`,
              );
              if (def.required) break;
              continue;
            }
            await tx.nodeRun.update({
              where: { id: n.id },
              data: {
                input: resolved.input as Prisma.InputJsonValue,
                inputArtifacts: resolved.artifacts as unknown as Prisma.InputJsonValue,
              },
            });
            states[id] = 'READY';
            await runs.appendRunEvent(tx, runId, 'node.ready', { nodeId: id });
            await runs.enqueueOutbox(
              tx,
              'agent-dispatch',
              { kind: 'dispatch', nodeRunId: n.id },
              `dispatch:${n.id}`,
            );
          }
        }
        changed ||= progressed;
        if (!progressed) break;
      }

      // 有节点等待重读文本、且未进入失败中：提交本次推进后由外层重读（R4-B01）。
      // 失败中/超时时这些节点已被停止，不需要文本
      if (!failure && !abort && [...needReload].some((id) => states[id] === 'PENDING'))
        return 'reload' as const;
      const final = nextStep(wf, states, { abort });
      if (final.done === 'succeeded') {
        // 定义校验要求至少一个必需节点，成功即有必需节点执行过、Run 已是 RUNNING；
        // 防御：Run 仍为 QUEUED（没有任何调用发出）时按失败收尾，不留在排队中（R2-I03）
        if (run.status === 'QUEUED')
          return (await runs.failRun(tx, run, {
            errorCode: 'NODE_FAILED',
            message: '工作流没有节点成功执行',
          }))
            ? ('failed' as const)
            : ('skipped' as const);
        return (await runs.succeedRun(tx, run)) ? ('succeeded' as const) : ('skipped' as const);
      }
      if (final.done === 'failed') {
        const f = failure ?? { code: 'NODE_FAILED', message: '工作流节点失败' };
        return (await runs.failRun(tx, run, { errorCode: f.code, message: f.message }))
          ? ('failed' as const)
          : ('skipped' as const);
      }
      return changed ? ('advanced' as const) : ('waiting' as const);
    },
    { maxWait: 5_000, timeout: 20_000 },
  );
}

/** 映射引用的上游节点（不止直接依赖：映射可引用任意上游祖先） */
function collectSources(def: NodeDefinition): string[] {
  const set = new Set<string>();
  for (const v of Object.values(def.inputMapping)) {
    const path = typeof v === 'string' ? v : 'path' in v ? v.path : null;
    const m = path ? /^nodes\.([^.]+)\./.exec(path) : null;
    if (m) set.add(m[1]!);
  }
  return [...set];
}

/** 映射需要上游输出文本（文本或 JSON 字段）的上游节点：只有这些需要读回转存文本 */
function textSources(def: NodeDefinition): string[] {
  const set = new Set<string>();
  for (const v of Object.values(def.inputMapping)) {
    const path = typeof v === 'string' ? v : 'path' in v ? v.path : null;
    const p = path ? parseMappingPath(path) : null;
    if (p?.source === 'node' && p.kind !== 'artifacts') set.add(p.nodeId);
  }
  return [...set];
}

async function compiledOf(tx: Tx, versionId: string): Promise<CompiledWorkflow> {
  const hit = compiled.get(versionId);
  if (hit) return hit;
  const v = await tx.workflowVersion.findUniqueOrThrow({ where: { id: versionId } });
  const wf = compileWorkflow(workflows.definitionOf(v));
  compiled.set(versionId, wf);
  return wf;
}

/** 已成功节点中输出转存到对象存储的文本（映射可能需要），在事务外读回。 */
async function loadStoredTexts(deps: ExecDeps, runId: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  // 失败中、已过总期限或不再推进的 Run 不需要映射输入：不读对象存储，收尾不受存储故障影响（R3-B01）
  const run = await deps.db.run.findUnique({
    where: { id: runId },
    select: { status: true, errorCode: true, deadlineAt: true },
  });
  if (
    !run ||
    !['QUEUED', 'RUNNING', 'RETRY_WAIT'].includes(run.status) ||
    run.errorCode ||
    (run.deadlineAt && run.deadlineAt.getTime() <= Date.now())
  )
    return out;
  const nodes = await deps.db.nodeRun.findMany({
    where: { runId },
    select: {
      id: true,
      nodeKey: true,
      status: true,
      outputText: true,
      outputKey: true,
      definition: true,
    },
  });
  // 只读待执行节点映射实际引用的上游文本
  const needed = new Set<string>();
  for (const n of nodes)
    if (n.status === 'PENDING' && n.definition)
      for (const d of textSources(n.definition as unknown as NodeDefinition)) needed.add(d);
  for (const n of nodes) {
    if (n.status !== 'SUCCEEDED' || n.outputText !== null || !n.outputKey || !needed.has(n.nodeKey))
      continue;
    try {
      const stream = await deps.storage.get(n.outputKey);
      const chunks: Buffer[] = [];
      for await (const c of stream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as string));
      out.set(n.id, Buffer.concat(chunks).toString('utf8'));
    } catch (e) {
      // 读取失败不视为“字段缺失”：需要它的节点在锁内复核时会要求重读，最终交给队列重试
      deps.logger.warn(
        { err: (e as Error).message, runId, nodeRunId: n.id },
        'stored output read failed',
      );
    }
  }
  return out;
}
