import { Injectable } from '@nestjs/common';
import {
  ErrorCode,
  isAgentNode,
  platformFeeOf,
  type WorkflowDetailView,
  type WorkflowNodeInfo,
  type WorkflowSummaryView,
} from '@agent-studio/contracts';
import { pricing, registry, workflows } from '@agent-studio/database';
import { compileWorkflow } from '@agent-studio/workflow-engine';
import { AppException } from '../common/errors/app-exception.js';
import { PrismaService } from '../infra/prisma.service.js';
import { MatchingService } from '../scheduler/matching/matching.service.js';

/** 参考报价区间只做展示：匹配用的预算上限（不按用户预算过滤） */
const REFERENCE_BUDGET = 10_000_000;

const notFound = () => new AppException(ErrorCode.NOT_FOUND, '工作流不存在');

/** 工作流中心（15 REQ-002.03）：P0 只返回内置模板。 */
@Injectable()
export class WorkflowsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly matching: MatchingService,
  ) {}

  private get db() {
    return this.prisma.client;
  }

  async list(): Promise<{ items: WorkflowSummaryView[] }> {
    const rows = await this.db.workflow.findMany({
      where: { builtin: true },
      orderBy: { createdAt: 'asc' },
      include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
    });
    return {
      items: rows.filter((w) => w.versions.length > 0).map((w) => summaryOf(w, w.versions[0]!)),
    };
  }

  async detail(id: string, viewerId: string | null): Promise<WorkflowDetailView> {
    const w = await this.db.workflow.findUnique({
      where: { id },
      include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
    });
    if (!w || !w.builtin || w.versions.length === 0) throw notFound();
    const v = w.versions[0]!;
    const def = workflows.definitionOf(v);
    const caps = await this.db.capability.findMany({ select: { id: true, name: true } });
    const capName = new Map(caps.map((c) => [c.id, c.name]));
    const nodes: WorkflowNodeInfo[] = [];
    for (const a of compileWorkflow(def).agents) {
      const c = await this.candidates(a.data, viewerId);
      nodes.push({
        id: a.id,
        label: a.data.label ?? capName.get(a.data.capabilityId) ?? a.id,
        capabilityId: a.data.capabilityId,
        capabilityName: capName.get(a.data.capabilityId) ?? a.data.capabilityId,
        required: a.data.required !== false,
        candidateCount: c.count,
        priceRange: c.range,
        candidatesComplete: c.complete,
      });
    }
    const rule = await pricing.currentFeeRule(this.db);
    const total = (pick: (r: { min: number; max: number }) => number) => {
      const sub = nodes.reduce((s, n) => s + pick(n.priceRange!), 0);
      return sub + platformFeeOf(sub, rule);
    };
    return {
      ...summaryOf(w, v),
      versionId: v.id,
      definition: def,
      nodes,
      totalRange: nodes.every((n) => n.priceRange)
        ? { min: total((r) => r.min), max: total((r) => r.max) }
        : null,
      feeRuleVersion: rule.version,
    };
  }

  /**
   * 节点的候选数与服务费区间：固定服务取其当前可执行版本（须提供该能力，与报价一致）；
   * 否则按能力匹配，取截断前的全量统计（CR I-04）。
   */
  private async candidates(
    data: { capabilityId: string; agentId?: string; agentVersion?: number },
    viewerId: string | null,
  ): Promise<{ count: number; range: { min: number; max: number } | null; complete: boolean }> {
    if (data.agentId) {
      const r = await registry.resolveExecutableVersion(this.db, data.agentId, {
        version: data.agentVersion,
        viewerId,
      });
      if (!r.ok || !r.value.version.capabilities.some((c) => c.capabilityId === data.capabilityId))
        return { count: 0, range: null, complete: true };
      const q = await pricing.quote(this.db, [{ agentVersionId: r.value.version.id }]);
      return { count: 1, range: { min: q.subtotal, max: q.subtotal }, complete: true };
    }
    const m = await this.matching.match({
      requiredCapabilities: [data.capabilityId],
      budgetCredits: REFERENCE_BUDGET,
      viewerId,
    });
    const b = m.byCapability[0]!;
    return { count: b.total, range: b.serviceRange, complete: m.complete };
  }
}

function summaryOf(
  w: { id: string; key: string | null; name: string; description: string | null; builtin: boolean },
  v: { version: number; definition: unknown },
): WorkflowSummaryView {
  const def = workflows.definitionOf(v);
  const agents = def.nodes.filter(isAgentNode);
  return {
    id: w.id,
    key: w.key,
    name: w.name,
    description: w.description,
    builtin: w.builtin,
    version: v.version,
    nodeCount: agents.length,
    capabilities: [...new Set(agents.map((n) => n.data.capabilityId))],
  };
}
