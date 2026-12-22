import { schemaIssues } from '@agent-studio/agent-gateway';
import {
  type DataRecipient,
  DATA_POLICIES,
  ErrorCode,
  type ErrorDetail,
  EXECUTION_MODES,
  parseMappingPath,
  type QuoteAssignmentView,
  type WorkflowDefinition,
} from '@agent-studio/contracts';
import { type PrismaClient, registry, workflows } from '@agent-studio/database';
import {
  type CompiledAgent,
  compileWorkflow,
  resolveInput,
  validateWorkflow,
} from '@agent-studio/workflow-engine';
import { AppException } from '../common/errors/app-exception.js';
import type { MatchingService } from '../scheduler/matching/matching.service.js';

type DataPolicy = (typeof DATA_POLICIES)[number];
type ExecutionMode = (typeof EXECUTION_MODES)[number];

export interface TemplateNodeChoice {
  node: CompiledAgent;
  label: string;
  agentId: string;
  agentVersionId: string;
  score: number | null;
  reasons: string[];
}

export interface TemplatePlan {
  version: { id: string; version: number; workflowId: string; name: string };
  definition: WorkflowDefinition;
  choices: TemplateNodeChoice[];
}

const notFound = () => new AppException(ErrorCode.NOT_FOUND, '工作流不存在');

/**
 * 模板任务的选服（15 REQ-003）：每个服务节点一个报价项。
 * 固定服务直接取其可执行版本（须提供该能力）；否则调用 12 匹配取第一名。
 * 只依赖任务输入的节点在报价时就按其输入格式校验（依赖上游输出的节点在运行时校验）。
 */
export async function planTemplate(
  db: PrismaClient,
  matching: MatchingService,
  opts: {
    workflowId: string;
    workflowVersion?: number;
    input: Record<string, unknown>;
    budgetCredits: number;
    viewerId: string;
  },
): Promise<TemplatePlan> {
  const v = await workflows.versionOf(db, opts.workflowId, opts.workflowVersion);
  // P0 只开放内置模板
  if (!v || !v.workflow.builtin) throw notFound();
  const checked = validateWorkflow(v.definition);
  if (!checked.ok)
    throw new AppException(
      ErrorCode.VALIDATION_FAILED,
      '工作流定义不合法',
      checked.errors
        .slice(0, 20)
        .map((e) => ({ path: e.nodeId ?? e.edgeId ?? '', message: e.message })),
    );
  const def = checked.definition;
  const wf = compileWorkflow(def);
  const caps = await db.capability.findMany({ select: { id: true, name: true } });
  const capName = new Map(caps.map((c) => [c.id, c.name]));

  const choices: TemplateNodeChoice[] = [];
  for (const node of wf.agents) {
    const d = node.data;
    const label = d.label ?? capName.get(d.capabilityId) ?? node.id;
    const at = (message: string): ErrorDetail[] => [{ path: `nodes.${node.id}`, message }];
    // 只依赖任务输入（与常量）的节点：报价时即可算出输入，匹配按输入兼容过滤（12），并按所选服务的输入格式校验
    const usesUpstream = Object.values(d.inputMapping).some((m) => {
      const path = typeof m === 'string' ? m : 'path' in m ? m.path : null;
      return path !== null && parseMappingPath(path)?.source === 'node';
    });
    let known: Record<string, unknown> | null = null;
    if (!usesUpstream) {
      const resolved = resolveInput(d.inputMapping, { jobInput: opts.input, nodes: {} });
      if (!resolved.ok)
        throw new AppException(ErrorCode.INPUT_INVALID, '输入缺少模板需要的字段', [
          { path: 'input', message: `节点“${label}”：${resolved.message}` },
        ]);
      known = resolved.input;
    }
    let chosen: Omit<TemplateNodeChoice, 'node' | 'label'>;
    if (d.agentId) {
      const r = await registry.resolveExecutableVersion(db, d.agentId, {
        version: d.agentVersion,
        viewerId: opts.viewerId,
      });
      if (!r.ok)
        throw new AppException(
          ErrorCode.AGENT_NOT_EXECUTABLE,
          `节点“${label}”指定的服务当前不可执行`,
          at(r.reason),
        );
      if (!r.value.version.capabilities.some((c) => c.capabilityId === d.capabilityId))
        throw new AppException(
          ErrorCode.AGENT_NOT_EXECUTABLE,
          `节点“${label}”指定的服务不提供所需能力`,
          at('能力不匹配'),
        );
      chosen = {
        agentId: r.value.agentId,
        agentVersionId: r.value.version.id,
        score: null,
        reasons: ['模板指定的服务'],
      };
    } else {
      const m = await matching.match({
        requiredCapabilities: [d.capabilityId],
        ...(known ? { input: known } : {}),
        budgetCredits: opts.budgetCredits,
        viewerId: opts.viewerId,
      });
      const first = m.byCapability[0]!.candidates[0];
      if (!first)
        throw new AppException(
          ErrorCode.NO_MATCHING_AGENT,
          `节点“${label}”没有满足条件的服务`,
          at(
            !m.complete
              ? '候选池未扫描完整，可稍后重试'
              : m.filtered.INPUT_INCOMPATIBLE
                ? `有 ${m.filtered.INPUT_INCOMPATIBLE} 个服务的输入格式与任务输入不兼容`
                : '没有可匹配的候选',
          ),
        );
      chosen = {
        agentId: first.agentId,
        agentVersionId: first.agentVersionId,
        score: first.score.total,
        reasons: first.reasons,
      };
    }
    if (known) {
      const cap = await db.agentCapability.findUnique({
        where: {
          agentVersionId_capabilityId: {
            agentVersionId: chosen.agentVersionId,
            capabilityId: d.capabilityId,
          },
        },
      });
      const issues = cap ? schemaIssues(cap.inputSchema, known) : [];
      if (issues.length > 0)
        throw new AppException(
          ErrorCode.INPUT_INVALID,
          `输入不符合节点“${label}”所选服务的输入格式`,
          issues.slice(0, 20).map((m) => ({ path: 'input', message: m })),
        );
    }
    choices.push({ node, label, ...chosen });
  }
  return {
    version: { id: v.id, version: v.version, workflowId: v.workflowId, name: v.workflow.name },
    definition: def,
    choices,
  };
}

/**
 * 数据接收方（按节点列出，REQ-003）：每个节点会收到的任务输入字段、上游输出与附件。
 * 同一服务承担多个节点时分别列出；受理时按服务集合核对确认。
 */
export async function templateRecipients(
  db: PrismaClient,
  plan: TemplatePlan,
  attachments: { id: string; filename: string }[],
): Promise<{
  recipients: DataRecipient[];
  assignments: Omit<QuoteAssignmentView, 'serviceCredits'>[];
}> {
  const labelOf = new Map(plan.choices.map((c) => [c.node.id, c.label]));
  const recipients: DataRecipient[] = [];
  const assignments: Omit<QuoteAssignmentView, 'serviceCredits'>[] = [];
  for (const c of plan.choices) {
    const version = await db.agentVersion.findUniqueOrThrow({
      where: { id: c.agentVersionId },
      include: { agent: { include: { developer: { include: { developerProfile: true } } } } },
    });
    const agentName = nameOf(version.snapshot, version.agent.name);
    const fields = new Set<string>();
    const upstream: NonNullable<DataRecipient['upstream']> = [];
    for (const m of Object.values(c.node.data.inputMapping)) {
      const path = typeof m === 'string' ? m : 'path' in m ? m.path : null;
      const p = path ? parseMappingPath(path) : null;
      if (!p) continue;
      if (p.source === 'job') fields.add(p.fields.join('.'));
      else if (!upstream.some((u) => u.nodeId === p.nodeId && u.kind === p.kind))
        upstream.push({
          nodeId: p.nodeId,
          nodeLabel: labelOf.get(p.nodeId) ?? p.nodeId,
          kind: p.kind,
        });
    }
    recipients.push({
      agentId: c.agentId,
      agentName,
      developerName: version.agent.developer.developerProfile?.displayName ?? '服务方',
      dataPolicy: version.dataPolicy as DataPolicy,
      fields: [...fields].sort(),
      attachments: c.node.data.attachments ? attachments : [],
      nodeId: c.node.id,
      nodeLabel: c.label,
      upstream,
    });
    assignments.push({
      subtaskKey: c.node.id,
      label: c.label,
      capabilityId: c.node.data.capabilityId,
      agentId: c.agentId,
      agentName,
      version: version.version,
      executionMode: version.executionMode as ExecutionMode,
      reasons: c.reasons,
    });
  }
  return { recipients, assignments };
}

function nameOf(snapshot: unknown, fallback: string): string {
  const n = (snapshot as { name?: unknown } | null)?.name;
  return typeof n === 'string' && n ? n : fallback;
}
