import type { PrismaClient } from '../src/generated/prisma/client';
import * as credits from '../src/repositories/credits';
import { makeJobRefs, makeUser } from './credits-fixtures';
import { pricedVersion } from './pricing-fixtures';
import { makeDeveloper } from './registry-fixtures';

/** 直接写库构造一个单节点 Run（报价、任务、冻结、Run、子任务、分配、节点），用于状态与事件测试。 */
export async function makeRun(
  prisma: PrismaClient,
  opts: { budget?: number; grant?: number } = {},
) {
  const budget = opts.budget ?? 100;
  const ownerId = await makeUser(prisma, opts.grant ?? 1000);
  const dev = await makeDeveloper(prisma);
  const v = await pricedVersion(prisma, dev.id, 50);
  const { jobId, quoteId } = await makeJobRefs(prisma, ownerId);
  const item = await prisma.quoteItem.create({
    data: {
      quoteId,
      subtaskKey: 'main',
      capabilityId: 'text.copywrite',
      agentId: v.agentId,
      agentVersionId: v.versionId,
      priceVersionId: v.priceVersionId,
      serviceCredits: 50,
    },
  });
  const { hold } = await credits.hold(
    prisma,
    ownerId,
    budget,
    { jobId, quoteId },
    `job:${jobId}:1`,
  );
  const run = await prisma.run.create({ data: { jobId, runNo: 1, quoteId, holdId: hold.id } });
  await prisma.job.update({ where: { id: jobId }, data: { currentRunId: run.id } });
  const subtask = await prisma.subtask.create({
    data: { jobId, key: 'main', capabilityId: 'text.copywrite' },
  });
  const assignment = await prisma.taskAssignment.create({
    data: {
      subtaskId: subtask.id,
      runId: run.id,
      quoteItemId: item.id,
      agentId: v.agentId,
      agentVersionId: v.versionId,
      status: 'ACCEPTED',
      acceptedAt: new Date(),
    },
  });
  const node = await prisma.nodeRun.create({
    data: { runId: run.id, nodeKey: 'main', assignmentId: assignment.id, status: 'READY' },
  });
  return {
    ownerId,
    jobId,
    quoteId,
    holdId: hold.id,
    runId: run.id,
    nodeRunId: node.id,
    version: v,
  };
}
