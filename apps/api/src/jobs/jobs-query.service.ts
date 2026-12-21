import { Injectable } from '@nestjs/common';
import {
  type AgentInvocationStatus,
  type AssignmentStatus,
  type AttachmentView,
  ErrorCode,
  type JobDetailView,
  type JobListQuery,
  type JobListView,
  type JobStatus,
  type JobSummaryView,
  type NodeRunStatus,
  type RunEventType,
  type RunEventPayload,
  type RunStatus,
  type RunView,
} from '@agent-studio/contracts';
import type { Prisma } from '@agent-studio/database';
import { AppException } from '../common/errors/app-exception.js';
import { PrismaService } from '../infra/prisma.service.js';

const notFound = () => new AppException(ErrorCode.NOT_FOUND, '资源不存在');
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const nameOf = (snapshot: unknown, fallback: string) => {
  const n = (snapshot as { name?: unknown } | null)?.name;
  return typeof n === 'string' && n ? n : fallback;
};

interface Cursor {
  t: string;
  id: string;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decodeCursor(raw?: string): Cursor | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Cursor;
    if (
      typeof c?.t === 'string' &&
      typeof c.id === 'string' &&
      UUID.test(c.id) &&
      !Number.isNaN(Date.parse(c.t)) &&
      new Date(c.t).toISOString() === c.t
    )
      return c;
  } catch {
    // 落到下方统一错误
  }
  throw new AppException(ErrorCode.VALIDATION_FAILED, '分页游标无效，请从第一页重新查询');
}

/** 查询（13 DES-009，REQ-014）：只返回本人的任务，非本人与不存在一样返回 404。 */
@Injectable()
export class JobsQueryService {
  constructor(private readonly prisma: PrismaService) {}

  private get db() {
    return this.prisma.client;
  }

  async list(userId: string, q: JobListQuery): Promise<JobListView> {
    const cursor = decodeCursor(q.cursor);
    const where: Prisma.JobWhereInput = { ownerId: userId };
    const and: Prisma.JobWhereInput[] = [];
    if (q.status) where.status = q.status;
    if (q.keyword)
      and.push({
        OR: [
          { title: { contains: q.keyword, mode: 'insensitive' } },
          { description: { contains: q.keyword, mode: 'insensitive' } },
        ],
      });
    if (q.agentId)
      and.push({ subtasks: { some: { assignments: { some: { agentId: q.agentId } } } } });
    if (q.from || q.to)
      and.push({
        createdAt: {
          ...(q.from ? { gte: new Date(q.from) } : {}),
          ...(q.to ? { lte: new Date(q.to) } : {}),
        },
      });
    if (cursor)
      and.push({
        OR: [
          { createdAt: { lt: new Date(cursor.t) } },
          { createdAt: new Date(cursor.t), id: { lt: cursor.id } },
        ],
      });
    if (and.length) where.AND = and;
    const rows = await this.db.job.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
      include: {
        currentRun: {
          include: {
            quote: { select: { total: true } },
            assignments: { include: { agentVersion: { include: { agent: true } } } },
          },
        },
      },
    });
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    return {
      items: page.map((j) => ({
        id: j.id,
        title: j.title,
        status: j.status as JobStatus,
        currentRunStatus: (j.currentRun?.status ?? null) as RunStatus | null,
        mode: j.mode === 'AGENT' ? 'agent' : 'auto',
        agentNames: (j.currentRun?.assignments ?? []).map((a) =>
          nameOf(a.agentVersion.snapshot, a.agentVersion.agent.name),
        ),
        budgetCredits: j.budgetCredits,
        quotedTotalCredits: j.currentRun?.quote.total ?? 0,
        createdAt: j.createdAt.toISOString(),
        updatedAt: j.updatedAt.toISOString(),
      })),
      nextCursor:
        rows.length > q.limit && last
          ? Buffer.from(JSON.stringify({ t: last.createdAt.toISOString(), id: last.id })).toString(
              'base64url',
            )
          : null,
    };
  }

  async detail(userId: string, jobId: string): Promise<JobDetailView> {
    const job = await this.db.job.findUnique({
      where: { id: jobId },
      include: {
        runs: { orderBy: { runNo: 'asc' }, include: { quote: { select: { total: true } } } },
        subtasks: {
          include: {
            assignments: {
              orderBy: { createdAt: 'asc' },
              include: { agentVersion: { include: { agent: true } } },
            },
          },
        },
      },
    });
    if (!job || job.ownerId !== userId) throw notFound();
    const attachments = await this.db.attachment.findMany({
      where: { id: { in: job.attachmentIds }, ownerId: userId },
    });
    const current = job.runs.find((r) => r.id === job.currentRunId) ?? null;
    const summary: JobSummaryView = {
      id: job.id,
      title: job.title,
      status: job.status as JobStatus,
      currentRunStatus: (current?.status ?? null) as RunStatus | null,
      mode: job.mode === 'AGENT' ? 'agent' : 'auto',
      agentNames: job.subtasks.flatMap((s) =>
        s.assignments
          .filter((a) => a.runId === job.currentRunId)
          .map((a) => nameOf(a.agentVersion.snapshot, a.agentVersion.agent.name)),
      ),
      budgetCredits: job.budgetCredits,
      quotedTotalCredits: current?.quote.total ?? 0,
      createdAt: job.createdAt.toISOString(),
      updatedAt: job.updatedAt.toISOString(),
    };
    return {
      ...summary,
      description: job.description,
      input: job.input as Record<string, unknown>,
      attachments: attachments.map(attachmentView),
      currentRunId: job.currentRunId,
      assignments: job.subtasks.flatMap((s) =>
        s.assignments.map((a) => ({
          id: a.id,
          runId: a.runId,
          subtaskKey: s.key,
          capabilityId: s.capabilityId,
          agentId: a.agentId,
          agentName: nameOf(a.agentVersion.snapshot, a.agentVersion.agent.name),
          version: a.agentVersion.version,
          status: a.status as AssignmentStatus,
          score: a.score,
          reasons: (a.reasons as string[]) ?? [],
        })),
      ),
      runs: job.runs.map((r) => ({
        id: r.id,
        runNo: r.runNo,
        status: r.status as RunStatus,
        createdAt: r.createdAt.toISOString(),
        finishedAt: iso(r.finishedAt),
      })),
      canCancel:
        !!current &&
        ['QUEUED', 'RETRY_WAIT', 'RUNNING', 'WAITING_EXTERNAL'].includes(current.status),
      canRetry: job.status === 'FAILED' || job.status === 'CANCELLED',
    };
  }

  async run(userId: string, runId: string): Promise<RunView> {
    const run = await this.db.run.findUnique({
      where: { id: runId },
      include: {
        job: { select: { ownerId: true } },
        quote: { select: { total: true } },
        hold: true,
        events: { orderBy: { seq: 'asc' }, take: 500 },
        nodeRuns: {
          orderBy: { createdAt: 'asc' },
          include: {
            assignment: {
              include: { subtask: true, agentVersion: { include: { agent: true } } },
            },
            invocation: { include: { attempts: { orderBy: { attemptNo: 'asc' } } } },
          },
        },
      },
    });
    if (!run || run.job.ownerId !== userId) throw notFound();
    const settled = run.hold.status === 'SETTLED' ? (run.hold.consumed ?? 0) : 0;
    return {
      id: run.id,
      jobId: run.jobId,
      runNo: run.runNo,
      status: run.status as RunStatus,
      errorCode: run.errorCode,
      errorMessage: run.errorMessage,
      externalMayStillRun:
        run.status === 'CANCEL_REQUESTED' &&
        run.nodeRuns.some((n) => n.invocation?.status === 'ACCEPTED'),
      createdAt: run.createdAt.toISOString(),
      startedAt: iso(run.startedAt),
      finishedAt: iso(run.finishedAt),
      cost: {
        quotedTotal: run.quote.total,
        held: run.hold.status === 'HELD' ? run.hold.amount : 0,
        holdStatus: run.hold.status,
        settled,
        // 只按冻结的实际状态计算（CR）：HELD 时尚未退回任何积分（待验收的成功 Run 仍冻结）
        released: run.hold.status === 'HELD' ? 0 : run.hold.amount - settled,
      },
      nodes: run.nodeRuns.map((n) => {
        const av = n.assignment.agentVersion;
        const inv = n.invocation;
        return {
          id: n.id,
          nodeKey: n.nodeKey,
          capabilityId: n.assignment.subtask.capabilityId,
          agentId: av.agentId,
          agentName: nameOf(av.snapshot, av.agent.name),
          version: av.version,
          status: n.status as NodeRunStatus,
          outputText: n.outputText,
          // 产物 URL 只交给 14 入库，不对用户展示
          artifacts: ((n.artifacts as Record<string, unknown>[]) ?? []).map((a) => ({
            type: String(a.type ?? ''),
            mimeType: String(a.mimeType ?? ''),
            name: typeof a.name === 'string' ? a.name : null,
            size: typeof a.size === 'number' ? a.size : null,
          })),
          simulated: n.simulated,
          errorCode: n.errorCode,
          errorMessage: n.errorMessage,
          startedAt: iso(n.startedAt),
          finishedAt: iso(n.finishedAt),
          invocation: inv
            ? {
                id: inv.id,
                status: inv.status as AgentInvocationStatus,
                externalTaskId: inv.externalTaskId,
                pollCount: inv.pollCount,
                errorCode: inv.errorCode,
                errorMessage: inv.errorMessage,
                attempts: inv.attempts.map((a) => ({
                  attemptNo: a.attemptNo,
                  statusCode: a.statusCode,
                  errorClass: a.errorClass,
                  errorCode: a.errorCode,
                  latencyMs: a.latencyMs,
                  startedAt: a.startedAt.toISOString(),
                })),
              }
            : null,
        };
      }),
      events: run.events.map((e) => ({
        seq: e.seq,
        type: e.type as RunEventType,
        payload: e.payload as RunEventPayload,
        createdAt: e.createdAt.toISOString(),
      })),
    };
  }
}

export function attachmentView(a: {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  createdAt: Date;
}): AttachmentView {
  return {
    id: a.id,
    filename: a.filename,
    contentType: a.contentType,
    size: a.size,
    createdAt: a.createdAt.toISOString(),
  };
}
