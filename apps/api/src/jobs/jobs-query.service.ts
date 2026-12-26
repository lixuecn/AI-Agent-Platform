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
import { failover, type Prisma, workflows } from '@agent-studio/database';
import { compileWorkflow } from '@agent-studio/workflow-engine';
import { AppException } from '../common/errors/app-exception.js';
import { PrismaService } from '../infra/prisma.service.js';
import { ARTIFACT_VIEW_SELECT, artifactView } from '../delivery/artifacts.service.js';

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
    if (q.runStatus) and.push({ currentRun: { status: q.runStatus } });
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
    // 总数按同样的筛选条件、不含游标（17：与工作台卡片一致）
    const total = await this.db.job.count({
      where: and.length ? { ...where, AND: [...and] } : where,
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
        mode: modeOf(j.mode),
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
      total,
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
      mode: modeOf(job.mode),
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
    // 快照在同一可重复读事务内读取（14 CR I-01）：状态、节点、事件与 lastSeq 来自同一时间点
    const loaded = await this.db.$transaction(
      async (tx) => {
        const r = await tx.run.findUnique({
          where: { id: runId },
          include: {
            job: { select: { ownerId: true } },
            quote: { select: { total: true } },
            hold: true,
            workflowVersion: { include: { workflow: { select: { name: true } } } },
            // 快照只带最近 500 条事件；更早的历史由 SSE 从头补齐（14 REQ-003）
            events: { orderBy: { seq: 'desc' }, take: 500 },
            artifacts: {
              where: { scanStatus: 'CLEAN' },
              orderBy: [{ nodeRunId: 'asc' }, { ordinal: 'asc' }],
              select: ARTIFACT_VIEW_SELECT,
            },
            nodeRuns: {
              orderBy: { createdAt: 'asc' },
              include: {
                assignment: {
                  include: { subtask: true, agentVersion: { include: { agent: true } } },
                },
                invocation: { include: { attempts: { orderBy: { attemptNo: 'asc' } } } },
                // 21：切换前失败的原调用（保留可查）
                replacedInvocations: {
                  orderBy: { createdAt: 'asc' },
                  include: { agentVersion: { include: { agent: true } } },
                },
              },
            },
            switchRequests: {
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              include: { nodeRun: { select: { nodeKey: true } } },
            },
          },
        });
        if (!r || r.job.ownerId !== userId) return null;
        // 21：待确认请求的需补冻结额按当前价格与冻结实时计算（同一快照，CR21 S-03）
        return { run: r, switchViews: await failover.switchRequestViews(tx, r, r.switchRequests) };
      },
      { isolationLevel: 'RepeatableRead' },
    );
    if (!loaded) throw notFound();
    const { run, switchViews } = loaded;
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
        const def = (n.definition ?? null) as { label?: string | null; required?: boolean } | null;
        return {
          id: n.id,
          nodeKey: n.nodeKey,
          label: def?.label ?? null,
          required: def?.required !== false,
          capabilityId: n.assignment.subtask.capabilityId,
          agentId: av.agentId,
          agentName: nameOf(av.snapshot, av.agent.name),
          version: av.version,
          status: n.status as NodeRunStatus,
          // 以节点交付为准：取消后的迟到正文仅作内部记录，取消前成功的子成果仍可验收。
          outputText: n.status === 'SUCCEEDED' ? n.outputText : null,
          // 只列已入库（CLEAN）的产物；服务方的原始描述（地址、未清洗的名称）不对用户展示（14 CR I-08）
          artifacts: run.artifacts
            .filter((a) => a.nodeRun.nodeKey === n.nodeKey)
            .map((a) => ({
              type: a.mimeType!.startsWith('image/') ? 'image' : 'file',
              mimeType: a.mimeType!,
              name: a.name,
              size: a.size,
            })),
          simulated: n.simulated,
          processingArtifacts:
            inv?.status === 'SUCCEEDED' && ['RUNNING', 'WAITING_EXTERNAL'].includes(n.status),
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
          switchCount: n.switchCount,
          replacedInvocations: n.replacedInvocations.map((r) => ({
            id: r.id,
            agentId: r.agentId,
            agentName: nameOf(r.agentVersion.snapshot, r.agentVersion.agent.name),
            version: r.agentVersion.version,
            status: r.status as AgentInvocationStatus,
            errorCode: r.errorCode,
            errorMessage: r.errorMessage,
            createdAt: r.createdAt.toISOString(),
            finishedAt: iso(r.finishedAt),
          })),
        };
      }),
      switchRequests: switchViews,
      events: run.events
        .map((e) => ({
          seq: e.seq,
          type: e.type as RunEventType,
          payload: e.payload as RunEventPayload,
          createdAt: e.createdAt.toISOString(),
        }))
        .reverse(),
      lastSeq: run.lastEventSeq,
      artifacts: run.artifacts.map(artifactView),
      workflow: run.workflowVersion
        ? {
            workflowId: run.workflowVersion.workflowId,
            versionId: run.workflowVersion.id,
            version: run.workflowVersion.version,
            name: run.workflowVersion.workflow.name,
            definition: workflows.definitionOf(run.workflowVersion),
            outputNodeIds: compileWorkflow(workflows.definitionOf(run.workflowVersion)).outputs,
            deadlineAt: iso(run.deadlineAt),
          }
        : null,
    };
  }
}

const modeOf = (m: string): JobSummaryView['mode'] =>
  m === 'AGENT' ? 'agent' : m === 'TEMPLATE' ? 'template' : 'auto';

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
