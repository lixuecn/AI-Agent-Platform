import {
  AGENT_CATEGORIES,
  type AgentCategory,
  type AgentHealthStatus,
  DATA_POLICIES,
  EXECUTION_MODES,
  type InputFieldSummary,
  MARKET_MAX_EXAMPLES,
  type MarketAgentCard,
  type AgentReviewsView,
  type MarketAgentDetail,
  RATING_LIMITS,
  type RatingSummary,
  type SampledValue,
} from '@agent-studio/contracts';
import type { registry } from '@agent-studio/database';
import type { AgentQuality } from '@agent-studio/service-governance';

/**
 * 市场展示 DTO（12 DES-001）：白名单字段，只取自冻结版本快照与价格版本；
 * 不含 executeUrl、healthUrl、credentialRef、联系邮箱等内部字段（PRD FR-06）。
 */

type Batch = registry.BatchExecutable;
type Snapshot = Record<string, unknown>;

const SUMMARY_CHARS = 140;

/** 没有质量统计的服务：一律视为样本不足，不展示数值。 */
const NO_SAMPLES: SampledValue = { value: null, sampleCount: 0, trusted: false };
/** 没有评分统计的服务（16 REQ-006：暂无可信评分） */
const NO_RATING: RatingSummary = { ...NO_SAMPLES, windowDays: RATING_LIMITS.windowDays };

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const oneOf = <T extends string>(list: readonly T[], v: unknown, fallback: T): T =>
  list.includes(v as T) ? (v as T) : fallback;

function healthOf(b: Batch): AgentHealthStatus {
  return b.health as AgentHealthStatus;
}

/**
 * `quality` 来自 10 的 agentQuality（近 30 天，按服务汇总，不区分版本）；
 * 样本不足时不展示数值（trusted 为 false，p50 为空），保留样本数。
 */
/** 卡片中的质量字段（列表在筛选完成后单独填充）。 */
export function qualityFields(
  quality?: AgentQuality,
): Pick<MarketAgentCard, 'successRate' | 'p50Ms'> {
  if (!quality) return { successRate: NO_SAMPLES, p50Ms: null };
  const s = quality.successRate;
  return s.trusted
    ? { successRate: s, p50Ms: quality.p50Ms }
    : // 样本不足时保留真实样本数、隐藏数值（CR G2-10）
      { successRate: { value: null, sampleCount: s.sampleCount, trusted: false }, p50Ms: null };
}

export function cardOf(
  b: Batch,
  capabilityNames: Map<string, string>,
  quality?: AgentQuality,
  rating: RatingSummary = NO_RATING,
): MarketAgentCard {
  const v = b.version!;
  const s = (v.snapshot ?? {}) as Snapshot;
  const description = str(s.description) ?? '';
  const credits = v.pricing?.credits ?? v.priceCredits;
  const mode = (v.pricing?.mode ?? (v.priceMode === 'fixed' ? 'FIXED' : 'FREE')) === 'FIXED';
  return {
    id: b.agentId,
    name: str(s.name) ?? '',
    category: oneOf<AgentCategory>(AGENT_CATEGORIES, s.category, 'other'),
    capabilities: v.capabilities.map((c) => ({
      id: c.capabilityId,
      name: capabilityNames.get(c.capabilityId) ?? c.capabilityId,
    })),
    summary: [...description].slice(0, SUMMARY_CHARS).join(''),
    tags: Array.isArray(s.tags) ? s.tags.filter((t): t is string => typeof t === 'string') : [],
    price: mode ? { mode: 'fixed', credits } : { mode: 'free', credits: 0 },
    health: healthOf(b),
    callable: b.reason === null,
    rating,
    ...qualityFields(quality),
    executionMode: oneOf(EXECUTION_MODES, v.executionMode, 'sync'),
    developerName: b.developerProfile?.displayName ?? '',
    version: v.version,
    publishedAt: v.publishedAt.toISOString(),
  };
}

function inputFieldsOf(schema: unknown): InputFieldSummary[] {
  if (!schema || typeof schema !== 'object') return [];
  const sc = schema as { properties?: unknown; required?: unknown };
  if (!sc.properties || typeof sc.properties !== 'object') return [];
  const required = new Set(Array.isArray(sc.required) ? sc.required : []);
  // jsonb 不保留键的书写顺序：必填字段在前，再按名称排序，保证展示稳定
  const entries = Object.entries(sc.properties as Record<string, unknown>).sort(
    ([a], [b]) => Number(required.has(b)) - Number(required.has(a)) || a.localeCompare(b),
  );
  return entries.map(([name, raw]) => {
    const p = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const type = Array.isArray(p.type)
      ? p.type.filter((t) => typeof t === 'string').join(' | ')
      : (str(p.type) ?? (Array.isArray(p.enum) ? 'enum' : 'any'));
    return {
      name,
      title: str(p.title),
      type,
      required: required.has(name),
      description: str(p.description),
      minLength: num(p.minLength),
      maxLength: num(p.maxLength),
      enum: Array.isArray(p.enum)
        ? p.enum.filter((e): e is string | number => typeof e === 'string' || typeof e === 'number')
        : null,
    };
  });
}

export function detailOf(
  b: Batch,
  capabilityNames: Map<string, string>,
  quality: AgentQuality | undefined,
  reviews: AgentReviewsView,
): MarketAgentDetail {
  const { refreshedAt: _refreshed, ...rating } = reviews.stats;
  const v = b.version!;
  const s = (v.snapshot ?? {}) as Snapshot;
  const inputSchema = s.inputSchema ?? v.capabilities[0]?.inputSchema;
  const outputSchema = (s.outputSchema ?? v.capabilities[0]?.outputSchema) as
    Record<string, unknown> | undefined;
  const examples = (inputSchema as { examples?: unknown } | undefined)?.examples;
  const limits = (v.limits ?? {}) as { timeoutSeconds?: unknown };
  return {
    ...cardOf(b, capabilityNames, quality, rating),
    description: str(s.description) ?? '',
    inputFields: inputFieldsOf(inputSchema),
    outputDescription: str(outputSchema?.description) ?? str(outputSchema?.title),
    examples: Array.isArray(examples) ? examples.slice(0, MARKET_MAX_EXAMPLES) : [],
    timeoutSeconds: typeof limits.timeoutSeconds === 'number' ? limits.timeoutSeconds : 0,
    // 未知值按保留最多的声明展示，避免低估数据使用
    dataPolicy: oneOf(DATA_POLICIES, v.dataPolicy, 'retain-for-improvement'),
    dataPolicyNote: str(s.dataPolicyNote) || null,
    developer: {
      displayName: b.developerProfile?.displayName ?? '',
      bio: b.developerProfile?.bio || null,
    },
    // 评分摘要已在卡片字段中，这里只带第一页评价与刷新时间
    reviews,
  };
}
