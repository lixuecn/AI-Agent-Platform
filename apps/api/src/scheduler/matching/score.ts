import {
  MATCH_QUALITY_PRIOR,
  MATCH_QUEUE_MAX_WAIT_MS,
  MATCH_WEIGHTS,
  type MatchScore,
  MIN_TRUSTED_SAMPLES,
} from '@agent-studio/contracts';

/** 评分输入（12 DES-002）：全部来自同一次快照，保证相同输入得到相同结果。 */
export interface ScoreInput {
  /** 命中的所需能力数 / 所需能力总数 */
  matched: number;
  required: number;
  /** 成功率与平均星级（0–1，已归一化）及样本数；接入前为 null */
  successRate: { value: number | null; samples: number };
  rating: { value: number | null; samples: number };
  /** 报价合计（服务费 + 平台费）与预算 */
  totalCredits: number;
  budgetCredits: number;
  /** 当前占用与并发上限 */
  occupancy: number;
  limit: number;
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
const round = (n: number, d: number) => Math.round(n * 10 ** d) / 10 ** d;

/** 单项质量分：样本足够时取值，否则用中性先验。 */
function qualityPart(v: { value: number | null; samples: number }) {
  const trusted = v.value !== null && v.samples >= MIN_TRUSTED_SAMPLES;
  return { value: trusted ? clamp01(v.value!) : MATCH_QUALITY_PRIOR, trusted };
}

export function scoreOf(i: ScoreInput): { score: MatchScore; insufficientSamples: boolean } {
  const skill = i.required > 0 ? clamp01(i.matched / i.required) : 0;
  const sr = qualityPart(i.successRate);
  const rt = qualityPart(i.rating);
  const quality = (sr.value + rt.value) / 2;
  // 预算为 0 时只有免费服务能通过硬过滤，价格优势按满分
  const price = i.budgetCredits > 0 ? clamp01(1 - i.totalCredits / i.budgetCredits) : 1;
  const load = i.limit > 0 ? clamp01(1 - i.occupancy / i.limit) : 0;
  const total =
    100 *
    (MATCH_WEIGHTS.skill * skill +
      MATCH_WEIGHTS.quality * quality +
      MATCH_WEIGHTS.price * price +
      MATCH_WEIGHTS.load * load);
  return {
    score: {
      skill: round(skill, 4),
      quality: round(quality, 4),
      price: round(price, 4),
      load: round(load, 4),
      total: round(total, 2),
    },
    insufficientSamples: !sr.trusted || !rt.trusted,
  };
}

export interface Ranked {
  agentId: string;
  total: number;
  /** 最近一次被分配（取得租约）的时间；从未分配为 null，等待最久 */
  lastAssignedAt: Date | null;
}

/** 稳定排序：总分降序 → 距上次分配更久者优先（从未分配最先）→ agentId 升序。 */
export function compareRanked(a: Ranked, b: Ranked): number {
  if (a.total !== b.total) return b.total - a.total;
  const ta = a.lastAssignedAt?.getTime() ?? -Infinity;
  const tb = b.lastAssignedAt?.getTime() ?? -Infinity;
  if (ta !== tb) return ta < tb ? -1 : 1;
  return a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0;
}

/** 推荐原因（面向用户的文案，只用可公开的信息）。 */
export function reasonsOf(
  i: ScoreInput,
  r: { insufficientSamples: boolean; queued: boolean },
): string[] {
  const out = [
    i.matched === i.required
      ? `覆盖全部 ${i.required} 个所需能力`
      : `覆盖 ${i.matched}/${i.required} 个所需能力`,
    i.totalCredits === 0
      ? '免费'
      : `报价 ${i.totalCredits} 积分（含平台费），预算 ${i.budgetCredits} 积分`,
  ];
  if (r.queued)
    out.push(
      `当前满载（${i.occupancy}/${i.limit}），需排队，最长等待 ${MATCH_QUEUE_MAX_WAIT_MS / 60_000} 分钟`,
    );
  else out.push(`当前负载 ${i.occupancy}/${i.limit}`);
  if (r.insufficientSamples) {
    // 分别说明哪一项用了中性分（CR G2-10）
    const sr = qualityPart(i.successRate).trusted;
    const rt = qualityPart(i.rating).trusted;
    out.push(
      !sr && !rt
        ? '质量样本不足，按中性分计算'
        : !sr
          ? '成功率样本不足，成功率按中性分计算'
          : '评分样本不足，评分按中性分计算',
    );
  }
  return out;
}
