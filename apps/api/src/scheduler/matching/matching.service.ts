import { Injectable } from '@nestjs/common';
import { schemaIssues } from '@agent-studio/agent-gateway';
import {
  DATA_SCOPE_ORDER,
  ErrorCode,
  MATCH_MAX_SCAN,
  MATCH_SCAN_BATCH,
  MATCH_TOP_N,
  MATCH_VALIDATION_BUDGET_MS,
  type MatchCandidate,
  type MatchFilterReason,
  type MatchRequest,
  matchRequestSchema,
  normalizeRating,
  type MatchResult,
  platformFeeOf,
} from '@agent-studio/contracts';
import { pricing, registry } from '@agent-studio/database';
import { agentSuccessRates, leaseOccupancies, limitOf } from '@agent-studio/service-governance';
import { AppException } from '../../common/errors/app-exception.js';
import { PrismaService } from '../../infra/prisma.service.js';
import { createInputChecker } from './input-check.js';
import { compareRanked, reasonsOf, scoreOf } from './score.js';

type Ranked = MatchCandidate & { lastAssignedAt: Date | null };

const byRank = (a: Ranked, b: Ranked) =>
  compareRanked(
    { agentId: a.agentId, total: a.score.total, lastAssignedAt: a.lastAssignedAt },
    { agentId: b.agentId, total: b.score.total, lastAssignedAt: b.lastAssignedAt },
  );

interface PoolRow {
  id: string;
  published_at: Date;
}

/**
 * 规则匹配（12 DES-002，PRD FR-08 P0）：供 13 报价调用，不暴露 HTTP 接口。
 *
 * 候选池：已发布、当前版本声明了任一所需能力的服务（他人的私有服务不进入，避免在统计中暴露）。
 * 按 (发布时间, id) 键集分批扫描整个候选池，每个能力维护全局前 N 名（CR：不在过滤前截断）。
 * 硬过滤按顺序：可执行（07 判定，私有→不可见、离线单独统计）→ 输入兼容 → 报价含平台费 ≤ 预算
 * → 执行模式 → 数据声明不超出允许范围。并发已满不过滤，标记 queued（有期限等待，13 处理超时）。
 * 每个服务只按首个不满足的条件计入过滤统计一次。
 * 达到扫描上限或输入校验时间预算时停止并返回 complete: false。
 */
/** 评分输入：平均星级归一化到 0–1，样本门槛由 scoreOf 按 16 的规则判定 */
function ratingOf(r: { avgRating: number | null; sampleCount: number } | undefined) {
  return r && r.avgRating !== null
    ? { value: normalizeRating(r.avgRating), samples: r.sampleCount }
    : { value: null, samples: 0 };
}

@Injectable()
export class MatchingService {
  constructor(private readonly prisma: PrismaService) {}

  async match(raw: MatchRequest): Promise<MatchResult> {
    const parsed = matchRequestSchema.safeParse(raw);
    if (!parsed.success)
      throw new AppException(
        ErrorCode.VALIDATION_FAILED,
        '匹配参数不合法',
        parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      );
    const req = parsed.data;
    const viewerId = req.viewerId ?? null;
    const db = this.prisma.client;
    const required = req.requiredCapabilities;
    const feeRule = await pricing.currentFeeRule(db);

    const filtered: Partial<Record<MatchFilterReason, number>> = {};
    const drop = (r: MatchFilterReason) => {
      filtered[r] = (filtered[r] ?? 0) + 1;
    };
    const top = new Map<string, Ranked[]>(required.map((c) => [c, []]));
    // 截断前的全量统计（15：模板详情的候选数与参考价格区间不能只看前 N 名）
    const stats = new Map<string, { total: number; min: number; max: number }>(
      required.map((c) => [c, { total: 0, min: Infinity, max: -Infinity }]),
    );

    // 输入兼容：同一 Schema 内容只校验一次；累计耗时超出预算即停止（CR：避免长时间阻塞事件循环）
    const checker = createInputChecker(req.input, schemaIssues, MATCH_VALIDATION_BUDGET_MS);

    let cursor: PoolRow | null = null;
    let scanned = 0;
    let complete = true;
    scan: for (;;) {
      const rows: PoolRow[] = await db.$queryRaw<PoolRow[]>`
        SELECT a.id, v.published_at FROM agents a JOIN agent_versions v ON v.id = a.current_version_id
        WHERE a.status = 'PUBLISHED'
          AND (a.visibility = 'PUBLIC' OR a.developer_id = ${viewerId}::uuid)
          AND EXISTS (SELECT 1 FROM agent_capabilities ac
            WHERE ac.agent_version_id = v.id AND ac.capability_id = ANY(${required}::text[]))
          AND (${cursor === null}
            OR (v.published_at, a.id) < (${cursor?.published_at ?? new Date(0)}, ${cursor?.id ?? null}::uuid))
        ORDER BY v.published_at DESC, a.id DESC
        LIMIT ${MATCH_SCAN_BATCH}`;
      if (rows.length === 0) break;
      const ids = rows.map((r) => r.id);
      const [judged, occupancy, successRates, ratingRows] = await Promise.all([
        registry.resolveExecutableVersions(db, ids, { viewerId }),
        leaseOccupancies(db, ids),
        // 只读回算的成功率，不计算用不到的 P50（CR G2-06）
        agentSuccessRates(db, ids),
        // 16：评分统计（Worker 每 10 分钟刷新）
        db.agentRatingStat.findMany({
          where: { agentId: { in: ids } },
          select: { agentId: true, avgRating: true, sampleCount: true },
        }),
      ]);
      const ratings = new Map(ratingRows.map((r) => [r.agentId, r]));

      for (const id of ids) {
        // 校验时间预算已用完：之前的服务都有结论，其余不再检查（CR2）
        if (checker.exhausted) {
          complete = false;
          break scan;
        }
        const b = judged.get(id);
        const v = b?.version;
        if (!b || !v) {
          drop('NOT_EXECUTABLE');
          continue;
        }
        if (b.reason === 'OFFLINE') {
          drop('OFFLINE');
          continue;
        }
        if (b.reason === 'PRIVATE') {
          drop('NOT_VISIBLE');
          continue;
        }
        if (b.reason !== null) {
          drop('NOT_EXECUTABLE');
          continue;
        }
        const declared = v.capabilities.filter((c) => required.includes(c.capabilityId));
        let compatible = declared;
        if (req.input !== undefined) {
          compatible = [];
          for (const c of declared) {
            const ok = checker.check(c.inputSchema);
            if (ok === null) {
              complete = false;
              break scan;
            }
            if (ok) compatible.push(c);
          }
        }
        if (compatible.length === 0) {
          drop('INPUT_INCOMPATIBLE');
          continue;
        }
        const serviceCredits = v.pricing?.credits ?? v.priceCredits;
        const platformFee = platformFeeOf(serviceCredits, feeRule);
        const total = serviceCredits + platformFee;
        if (total > req.budgetCredits) {
          drop('OVER_BUDGET');
          continue;
        }
        if (req.executionMode && v.executionMode !== req.executionMode) {
          drop('MODE_MISMATCH');
          continue;
        }
        if (req.dataScope) {
          const declaredLevel = DATA_SCOPE_ORDER.indexOf(v.dataPolicy as never);
          // 未知声明视为超出范围
          if (declaredLevel < 0 || declaredLevel > DATA_SCOPE_ORDER.indexOf(req.dataScope)) {
            drop('DATA_POLICY');
            continue;
          }
        }
        const occ = occupancy.get(id) ?? { current: 0, lastAcquiredAt: null };
        const limit = limitOf(v.limits);
        const queued = occ.current >= limit;
        const input = {
          // 技能匹配按兼容的能力计算
          matched: compatible.length,
          required: required.length,
          // 10 DES-003：近 30 天成功率；16：近 90 天平均星级归一化（样本不足时 scoreOf 用中性先验）
          successRate: {
            value: successRates.get(id)?.value ?? null,
            samples: successRates.get(id)?.sampleCount ?? 0,
          },
          rating: ratingOf(ratings.get(id)),
          totalCredits: total,
          budgetCredits: req.budgetCredits,
          occupancy: occ.current,
          limit,
        };
        const { score, insufficientSamples } = scoreOf(input);
        const snapshot = (v.snapshot ?? {}) as { name?: unknown };
        const candidate: Ranked = {
          agentId: id,
          agentVersionId: v.id,
          version: v.version,
          name: typeof snapshot.name === 'string' ? snapshot.name : '',
          score,
          reasons: reasonsOf(input, { insufficientSamples, queued }),
          price: { serviceCredits, platformFee, total },
          queued,
          insufficientSamples,
          lastAssignedAt: occ.lastAcquiredAt,
        };
        for (const c of compatible) {
          const st = stats.get(c.capabilityId)!;
          st.total += 1;
          st.min = Math.min(st.min, serviceCredits);
          st.max = Math.max(st.max, serviceCredits);
          const list = top.get(c.capabilityId)!;
          list.push(candidate);
          // 全序比较：分批保留前 N 名与一次性排序的结果相同
          list.sort(byRank);
          if (list.length > MATCH_TOP_N) list.length = MATCH_TOP_N;
        }
      }

      scanned += rows.length;
      if (rows.length < MATCH_SCAN_BATCH) break;
      if (scanned >= MATCH_MAX_SCAN) {
        complete = false;
        break;
      }
      cursor = rows[rows.length - 1]!;
    }
    if (checker.exhausted) complete = false;

    return {
      byCapability: required.map((capabilityId) => ({
        capabilityId,
        candidates: top.get(capabilityId)!.map(({ lastAssignedAt: _l, ...c }) => c),
        total: stats.get(capabilityId)!.total,
        serviceRange:
          stats.get(capabilityId)!.total > 0
            ? { min: stats.get(capabilityId)!.min, max: stats.get(capabilityId)!.max }
            : null,
      })),
      filtered,
      feeRuleVersion: feeRule.version,
      complete,
    };
  }
}
