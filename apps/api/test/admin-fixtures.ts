import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { runs } from '@agent-studio/database';
import type { Client } from './helpers.js';
import { prismaOf } from './helpers.js';
import { withRoles } from './registry-helpers.js';

let n = 0;

/** 18 管理端测试的三种管理角色与普通用户 */
export async function staff(app: INestApplication, tag: string) {
  n += 1;
  const mk = (role: string, roles: Parameters<typeof withRoles>[2]) =>
    withRoles(app, `${tag}-${role}-${n}-${Date.now()}@example.com`, roles);
  return {
    admin: await mk('admin', ['USER', 'ADMIN']),
    reviewer: await mk('reviewer', ['USER', 'REVIEWER']),
    operator: await mk('operator', ['USER', 'OPERATOR']),
    user: await mk('user', ['USER']),
  } satisfies Record<string, Client>;
}

/**
 * 把受理后的单服务 Run 推进到“调用结果不明”（与 Worker 的 markUncertain 相同的状态）：
 * Run/任务执行中 → 节点执行中、调用 UNKNOWN（可带外部任务号与尝试状态码）→ Run UNKNOWN_OUTCOME。返回调用 ID。
 */
export async function makeUnknown(
  app: INestApplication,
  runId: string,
  o: {
    externalTaskId?: string | null;
    statusCode?: number;
    errorCode?: string;
    /** 用户已请求取消（取消中转入结果不明，核对后按取消收尾） */
    cancelRequested?: boolean;
  } = {},
): Promise<string> {
  const db = prismaOf(app);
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
    await tx.agentInvocation.create({
      data: {
        id,
        nodeRunId: node.id,
        agentId: node.assignment.agentId,
        agentVersionId: node.assignment.agentVersionId,
        idempotencyKey: id,
        inputDigest: 'x',
        status: 'UNKNOWN',
        attemptCount: 1,
        externalTaskId:
          o.externalTaskId === undefined ? `task-${id.slice(0, 8)}` : o.externalTaskId,
        deadline: new Date(),
        errorClass: 'UNKNOWN',
        errorCode: 'AGENT_TIMEOUT',
        errorMessage: '超时，结果待核对',
        attempts: {
          create: {
            attemptNo: 1,
            requestId: randomUUID(),
            statusCode: o.statusCode ?? null,
            errorClass: 'UNKNOWN',
            errorCode: 'AGENT_TIMEOUT',
            latencyMs: 30_000,
          },
        },
      },
    });
    await runs.markUnknown(
      tx,
      { ...run, status: 'RUNNING' },
      {
        errorCode: o.errorCode ?? 'AGENT_TIMEOUT',
        message: '超时，结果待核对',
      },
    );
    if (o.cancelRequested)
      await tx.run.update({ where: { id: runId }, data: { cancelRequestedAt: new Date() } });
    return id;
  });
}
