import { z } from 'zod';
import type { AgentReviewsView, RatingSummary } from './acceptance';
import type { AgentHealthStatus } from './governance';
import { AGENT_CATEGORIES, type AgentCategory, DATA_POLICIES, EXECUTION_MODES } from './registry';

/**
 * Agent 市场与规则匹配（12，PRD FR-06 / FR-08）。
 * 只展示可执行判定通过的公开 Agent 当前版本（离线仍展示但不可调用）；不含 Endpoint 与凭据。
 */

export const MARKET_SORTS = ['recommended', 'price_asc', 'price_desc', 'rating', 'newest'] as const;
export type MarketSort = (typeof MARKET_SORTS)[number];
export const MARKET_SORT_LABELS: Record<MarketSort, string> = {
  recommended: '推荐',
  price_asc: '价格从低到高',
  price_desc: '价格从高到低',
  rating: '评分',
  newest: '最新发布',
};

export const MARKET_PAGE_SIZE = 20;
export const MARKET_MAX_PAGE_SIZE = 50;
export const MARKET_FEATURED_COUNT = 8;
/** 成功率可信所需的最少样本数（PRD FR-06：样本不足不展示数值）；评分的门槛由 16 定义（RATING_LIMITS.minSamples） */
export const MIN_TRUSTED_SAMPLES = 5;
/** 详情页最多展示的使用示例（取自版本输入 Schema 的 `examples`，随版本冻结） */
export const MARKET_MAX_EXAMPLES = 3;

const csv = (max: number, item: z.ZodString) =>
  z
    .union([z.string(), z.array(z.string())])
    .transform((v) => (Array.isArray(v) ? v : v.split(',')).map((t) => t.trim()).filter(Boolean))
    .pipe(z.array(item).max(max, `最多 ${max} 个`));

export const marketListQuerySchema = z.object({
  keyword: z.string().trim().max(100, '关键词最多 100 个字符').optional(),
  capabilityId: z
    .string()
    .regex(/^[a-z]+(\.[a-z_]+)+$/, '能力 ID 格式不正确')
    .optional(),
  category: z.enum(AGENT_CATEGORIES, '分类不正确').optional(),
  tags: csv(10, z.string().max(20, '标签最多 20 个字符')).optional(),
  mode: z.enum(EXECUTION_MODES, '执行模式不正确').optional(),
  sort: z.enum(MARKET_SORTS, '排序方式不正确').default('recommended'),
  cursor: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(MARKET_MAX_PAGE_SIZE).default(MARKET_PAGE_SIZE),
});
export type MarketListQuery = z.infer<typeof marketListQuerySchema>;

/** 带样本量的统计值：样本不足时 value 为 null，前端显示“暂无可信评分”。 */
export interface SampledValue {
  value: number | null;
  sampleCount: number;
  trusted: boolean;
}

export interface MarketAgentCard {
  id: string;
  name: string;
  category: AgentCategory;
  capabilities: { id: string; name: string }[];
  /** 简介（描述前 140 个字符） */
  summary: string;
  tags: string[];
  price: { mode: 'free' | 'fixed'; credits: number };
  health: AgentHealthStatus;
  /** 离线：展示但不可调用 */
  callable: boolean;
  /** 平均星级 1–5（16 提供） */
  /** 平均星级 1–5（16 统计，近 90 天、样本 ≥ 3 才可信） */
  rating: RatingSummary;
  /** 成功率 0–1（10 指标提供） */
  successRate: SampledValue;
  executionMode: (typeof EXECUTION_MODES)[number];
  /** 历史耗时中位数（毫秒），历史统计，非保证 */
  p50Ms: number | null;
  developerName: string;
  version: number;
  publishedAt: string;
}

export interface MarketListView {
  items: MarketAgentCard[];
  nextCursor: string | null;
}

export interface InputFieldSummary {
  name: string;
  title: string | null;
  type: string;
  required: boolean;
  description: string | null;
  minLength: number | null;
  maxLength: number | null;
  enum: (string | number)[] | null;
}

export interface MarketAgentDetail extends MarketAgentCard {
  description: string;
  inputFields: InputFieldSummary[];
  outputDescription: string | null;
  examples: unknown[];
  timeoutSeconds: number;
  dataPolicy: (typeof DATA_POLICIES)[number];
  dataPolicyNote: string | null;
  developer: { displayName: string; bio: string | null };
  /** 评价首页（16；更多用 GET /agents/:id/reviews?cursor= 分页） */
  reviews: AgentReviewsView;
}

// ───────────── 规则匹配（REQ-003，供 13 报价调用） ─────────────

/** 评分权重（PRD FR-08 初始建议），和为 1 */
export const MATCH_WEIGHTS = { skill: 0.4, quality: 0.3, price: 0.2, load: 0.1 } as const;
/** 质量样本不足时使用的中性先验 */
export const MATCH_QUALITY_PRIOR = 0.5;
/** 质量输入：value 已归一化到 0–1（评分用 normalizeRating），samples 为样本数 */
export interface QualityInput {
  value: number | null;
  samples: number;
}

/** 平均星级（1–5）归一化到 0–1（16 定义评分，供推荐与匹配质量分使用） */
export const normalizeRating = (avg: number) => Math.min(1, Math.max(0, (avg - 1) / 4));

/**
 * 质量分（PRD FR-08：成功率 + 评分）：两项各自在样本达到门槛时取值，否则取中性先验，再取平均。
 * 成功率门槛 MIN_TRUSTED_SAMPLES，评分门槛 ratingMinSamples（16 RATING_LIMITS.minSamples，由调用方传入，规则只在 16 定义）。
 * 市场推荐排序（Worker 汇总写入 agent_rating_stats.quality）与匹配打分共用本函数。
 */
export function qualityScore(
  successRate: QualityInput,
  rating: QualityInput,
  ratingMinSamples: number,
): {
  quality: number;
  successRate: { value: number; trusted: boolean };
  rating: { value: number; trusted: boolean };
} {
  const part = (v: QualityInput, min: number) => {
    const trusted = v.value !== null && v.samples >= min;
    return {
      value: trusted ? Math.min(1, Math.max(0, v.value!)) : MATCH_QUALITY_PRIOR,
      trusted,
    };
  };
  const sr = part(successRate, MIN_TRUSTED_SAMPLES);
  const rt = part(rating, ratingMinSamples);
  return { quality: (sr.value + rt.value) / 2, successRate: sr, rating: rt };
}
/** 每个能力返回的候选数 */
export const MATCH_TOP_N = 5;
/** 满载服务可接受的最长排队时间（假设值，超时由 13 处理） */
export const MATCH_QUEUE_MAX_WAIT_MS = 5 * 60_000;
/** 匹配分批扫描候选池：每批条数与单次最多扫描数（超过时结果标记为不完整，不当作无候选） */
export const MATCH_SCAN_BATCH = 200;
export const MATCH_MAX_SCAN = 5000;
/** 单次匹配输入校验的累计时间预算（毫秒）；超出后停止扫描并标记不完整 */
export const MATCH_VALIDATION_BUDGET_MS = 1000;

/** 数据范围：按数据保留程度从低到高，服务的声明不能超过用户允许的范围 */
export const DATA_SCOPE_ORDER = DATA_POLICIES;

/**
 * 硬过滤原因（按检查顺序）。“声明所需能力”由候选查询保证：每个能力的候选只来自声明了它的服务；
 * 他人的私有服务不进入候选池（不在统计中暴露其存在）。
 */
export const MATCH_FILTER_REASONS = [
  'NOT_EXECUTABLE',
  'OFFLINE',
  'INPUT_INCOMPATIBLE',
  'NOT_VISIBLE',
  'OVER_BUDGET',
  'MODE_MISMATCH',
  'DATA_POLICY',
  /** 21：熔断开启（或半开且探测调用已被占用） */
  'CIRCUIT_OPEN',
  /** 21：故障切换时排除本节点已使用过的服务 */
  'EXCLUDED',
] as const;
export type MatchFilterReason = (typeof MATCH_FILTER_REASONS)[number];
export const MATCH_FILTER_REASON_LABELS: Record<MatchFilterReason, string> = {
  NOT_EXECUTABLE: '不可执行',
  OFFLINE: '离线',
  INPUT_INCOMPATIBLE: '输入不兼容',
  NOT_VISIBLE: '不可见',
  OVER_BUDGET: '超预算',
  MODE_MISMATCH: '执行模式不符',
  DATA_POLICY: '数据声明超出允许范围',
  CIRCUIT_OPEN: '熔断中',
  EXCLUDED: '已排除',
};

export const matchRequestSchema = z.object({
  requiredCapabilities: z
    .array(z.string().regex(/^[a-z]+(\.[a-z_]+)+$/, '能力 ID 格式不正确'))
    .min(1, '至少需要 1 个能力')
    .max(10)
    .refine((v) => new Set(v).size === v.length, '能力不能重复'),
  input: z.unknown().optional(),
  budgetCredits: z.number().int().min(0),
  executionMode: z.enum(EXECUTION_MODES).optional(),
  dataScope: z.enum(DATA_POLICIES).optional(),
  viewerId: z.string().uuid().nullable().optional(),
  /** 21：排除的服务（故障切换时排除本节点已使用过的服务） */
  excludeAgentIds: z.array(z.string().uuid()).max(20).optional(),
});
export type MatchRequest = z.infer<typeof matchRequestSchema>;

export interface MatchScore {
  skill: number;
  quality: number;
  price: number;
  load: number;
  /** 0–100，两位小数 */
  total: number;
}

export interface MatchCandidate {
  agentId: string;
  agentVersionId: string;
  version: number;
  name: string;
  score: MatchScore;
  reasons: string[];
  /** 报价：服务费、平台费（按当前费率）、合计 */
  price: { serviceCredits: number; platformFee: number; total: number };
  /** 当前并发已满：可进入有期限等待 */
  queued: boolean;
  /** 质量样本不足，按中性先验计分 */
  insufficientSamples: boolean;
}

export interface MatchResult {
  byCapability: {
    capabilityId: string;
    candidates: MatchCandidate[];
    /** 通过全部硬过滤的服务总数（候选只返回前 N 名；15） */
    total: number;
    /** 通过硬过滤的服务费区间（不含平台费）；无候选为 null */
    serviceRange: { min: number; max: number } | null;
  }[];
  /** 被过滤的服务数量（按首个不满足的条件统计，每个服务计一次） */
  filtered: Partial<Record<MatchFilterReason, number>>;
  feeRuleVersion: number;
  /**
   * 是否扫描完整个候选池。false：达到扫描上限或校验时间预算，未检查的服务既不在候选中也不在统计中，
   * 调用方（13）不应把空候选解释为“没有合适的服务”。
   */
  complete: boolean;
}
