import { randomUUID } from 'node:crypto';
import {
  AgentGateway,
  e2eDelayMs,
  type E2eResult,
  type E2eState,
  type InterfaceTestCheck,
  redactValue,
  settleE2eItems,
  type StatusOutcome,
} from '@agent-studio/agent-gateway';
import { credentials, type Prisma, runs } from '@agent-studio/database';
import type { ExecDeps } from './deps.js';

/** 单次状态查询的超时；认领时把下一次排期推到超时之后，恢复器不会把在途查询误判为丢失 */
const QUERY_TIMEOUT_MS = 30_000;
const CLAIM_GRACE_MS = 15_000;

export type AgentTestPollResult = 'skipped' | 'running' | 'passed' | 'failed';

/** 服务方给出的终态（成功、任务失败或取消、输出不合法）与无法继续核对的永久错误：结束端到端 */
const isFinal = (o: StatusOutcome) =>
  o.kind === 'succeeded' ||
  (o.kind === 'failed' &&
    (o.code === 'AGENT_TASK_FAILED' ||
      o.code === 'AGENT_TASK_CANCELLED' ||
      o.code === 'AGENT_OUTPUT_INVALID' ||
      o.class === 'FAILED_PERMANENT'));

/**
 * 09 长任务支持：接口测试的后台端到端查询（与 13 状态查询同一队列）。
 * 每次查询先以 e2e_poll_count 条件递增认领，重复或过期的投递认领不到；
 * 到终态、超过截止时间、凭据已替换或撤销、被同一 Agent 同模式的新测试取代时结束并改写逐项结果；
 * 仍在执行或查询暂时失败时按 pollDelayMs 退避，经 Outbox 投递下一次查询。
 */
export async function pollAgentTest(
  deps: ExecDeps,
  recordId: string,
  pollNo: number,
): Promise<AgentTestPollResult> {
  const { db, logger } = deps;
  const rec = await db.agentTestRecord.findUnique({ where: { id: recordId } });
  if (!rec || rec.e2eStatus !== 'PENDING') return 'skipped';
  const claimed = await db.agentTestRecord.updateMany({
    where: { id: recordId, e2eStatus: 'PENDING', e2ePollCount: pollNo - 1 },
    data: {
      e2ePollCount: pollNo,
      e2eNextPollAt: new Date(Date.now() + QUERY_TIMEOUT_MS + CLAIM_GRACE_MS),
    },
  });
  if (claimed.count === 0) return 'skipped';
  const state = rec.e2eState as unknown as E2eState;

  const deadline = rec.e2eDeadline?.getTime() ?? 0;
  const expired = (): E2eResult => ({
    kind: 'ended',
    reason: `未在 ${state.target.timeoutSeconds} 秒内到达终态`,
  });

  /**
   * 结束端到端：只从本次认领的状态改写，期间被更新的查询取代则放弃。
   * 写回事务内锁 Agent 行（与 API 写测试记录串行）并复核：查询期间有更新的同模式测试落库、
   * 凭据被替换或撤销、成功结果在截止时间之后才拿到，都改写为相应的结束原因（CR S-01、I-01）。
   */
  const finish = (
    result: E2eResult,
    extra: { simulated?: boolean | null; response?: unknown } = {},
  ): Promise<AgentTestPollResult> =>
    db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM agents WHERE id = ${rec.agentId}::uuid FOR UPDATE`;
      const newer = await tx.agentTestRecord.count({
        where: { agentId: rec.agentId, mode: rec.mode, startedAt: { gt: rec.startedAt } },
      });
      const live = await credentials.liveCredentialVersion(tx, rec.agentId, state.host);
      let final = result;
      let ex = extra;
      if (newer > 0) final = { kind: 'ended', reason: '已被新的测试取代' };
      else if (!live) final = { kind: 'ended', reason: '服务凭据已撤销或不可用，请重新测试' };
      else if (live.credentialId !== rec.credentialId || live.version !== rec.credentialVersion)
        final = { kind: 'ended', reason: '服务凭据已更换，请重新测试' };
      else if (result.kind === 'outcome' && Date.now() > deadline) final = expired();
      if (final !== result) ex = {};
      const settled = settleE2eItems(rec.items as unknown as InterfaceTestCheck[], final);
      const done = await tx.agentTestRecord.updateMany({
        where: { id: recordId, e2eStatus: 'PENDING', e2ePollCount: pollNo },
        data: {
          e2eStatus: settled.passed ? 'PASSED' : 'FAILED',
          passed: settled.passed,
          items: settled.items as unknown as Prisma.InputJsonValue,
          ...(ex.simulated !== undefined ? { simulated: ex.simulated } : {}),
          ...(ex.response !== undefined
            ? { responseSummary: ex.response as Prisma.InputJsonValue }
            : {}),
          durationMs: Date.now() - rec.startedAt.getTime(),
          completedAt: new Date(),
          e2eNextPollAt: null,
        },
      });
      if (done.count === 0) return 'skipped' as const;
      logger.info(
        { recordId, agentId: rec.agentId, passed: settled.passed },
        'agent test e2e settled',
      );
      return settled.passed ? ('passed' as const) : ('failed' as const);
    });

  // 同一 Agent 同模式已有更新的测试：本记录不再代表最近结论，停止查询
  const newer = await db.agentTestRecord.count({
    where: { agentId: rec.agentId, mode: rec.mode, startedAt: { gt: rec.startedAt } },
  });
  if (newer > 0) return finish({ kind: 'ended', reason: '已被新的测试取代' });

  if (deadline <= Date.now()) return finish(expired());

  // 凭据按主机重新解析，并与测试开始时的版本比对：替换或撤销后结果不能作为发布依据
  let secret: credentials.SecretValue;
  try {
    if (!deps.credentialWrapper) throw new Error('credential unavailable');
    const resolved = await credentials.resolveForHost(
      db,
      deps.credentialWrapper,
      rec.agentId,
      state.host,
    );
    if (resolved.credentialId !== rec.credentialId || resolved.version !== rec.credentialVersion)
      return finish({ kind: 'ended', reason: '服务凭据已更换，请重新测试' });
    secret = resolved.secret;
  } catch {
    return finish({ kind: 'ended', reason: '服务凭据已撤销或不可用，请重新测试' });
  }
  const token = secret.reveal();
  const gateway = new AgentGateway({
    client: deps.client,
    credentials: { resolve: async () => ({ authType: 'bearer', secret }) },
  });

  let outcome: StatusOutcome;
  try {
    outcome = await gateway.queryStatus({
      target: state.target,
      invocationId: state.invocationId,
      externalTaskId: state.externalTaskId,
      requestId: `test_poll_${randomUUID()}`,
      // 查询不越过截止时间（CR S-01）
      signal: AbortSignal.timeout(Math.max(1, Math.min(QUERY_TIMEOUT_MS, deadline - Date.now()))),
    });
  } catch (e) {
    logger.warn({ err: (e as Error).message, recordId }, 'agent test status query threw');
    outcome = {
      kind: 'failed',
      class: 'RETRYABLE',
      code: 'AGENT_NETWORK_ERROR',
      message: '状态查询失败',
      mayHaveExecuted: true,
      autoRetry: true,
    };
  }

  if (isFinal(outcome) && outcome.kind !== 'running')
    return finish(
      { kind: 'outcome', outcome, elapsedMs: Date.now() - rec.startedAt.getTime() },
      {
        simulated: outcome.kind === 'succeeded' ? outcome.simulated : null,
        response: redactValue(outcome, [token]),
      },
    );

  // 仍在执行或暂时失败：按退避排下一次，保证截止前还有一次查询；期限已耗尽则直接结束（CR I-03）
  const delay = e2eDelayMs(state.pollAfterMs, pollNo, deadline);
  if (delay === null) return finish(expired());
  await db.$transaction(async (tx) => {
    const ok = await tx.agentTestRecord.updateMany({
      where: { id: recordId, e2eStatus: 'PENDING', e2ePollCount: pollNo },
      data: { e2eNextPollAt: new Date(Date.now() + delay) },
    });
    if (ok.count === 0) return;
    await runs.enqueueOutbox(
      tx,
      'agent-test-status',
      { kind: 'agent-test', recordId, pollNo: pollNo + 1 },
      `agent-test:${recordId}:${pollNo + 1}`,
      delay,
    );
  });
  return 'running';
}
