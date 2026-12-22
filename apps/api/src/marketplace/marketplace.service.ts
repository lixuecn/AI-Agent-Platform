import { Injectable } from '@nestjs/common';
import {
  ErrorCode,
  MARKET_FEATURED_COUNT,
  type MarketAgentCard,
  type MarketAgentDetail,
  type MarketListQuery,
  type MarketListView,
  type MarketSort,
  RATING_LIMITS,
} from '@agent-studio/contracts';
import { Prisma, registry } from '@agent-studio/database';
import { agentQuality } from '@agent-studio/service-governance';
import { AppException } from '../common/errors/app-exception.js';
import { isServerTime, UUID_RE } from '../common/cursor-keys.js';
import { PrismaService } from '../infra/prisma.service.js';
import { RatingsService } from '../reviews/ratings.service.js';
import { cardOf, detailOf, qualityFields } from './market-view.js';

/**
 * 每批粗筛条数与最多批数：可执行判定不在 SQL 里，按批补足一页，最坏情况也有上限。
 * 列表达到上限时返回已找到的条目与游标（可能为空页，前端可继续查找）；热门服务没有分页，批数更多。
 */
const BATCH_FACTOR = 2;
const MAX_BATCHES = 5;
const FEATURED_MAX_BATCHES = 25;

/** featured 只在内部使用（热门服务没有分页，不对外签发游标） */
type SortKey = MarketSort | 'featured';

/** 复合排序键：[主键, 次键, 发布时间 ISO]（推荐、评分、热门） */
type Composite = [number, number, string];

interface Cursor {
  s: SortKey;
  /** 排序键：发布时间（ISO）、价格，或复合键 */
  k: string | number | Composite;
  id: string;
  /**
   * 推荐与评分排序：签发时的统计版本（agent_rating_stats 最新刷新时间，没有统计为空串）。
   * 统计每 10 分钟刷新会改变排序键，版本变化后旧游标失效，避免翻页重复或漏项（16 CR I-06）。
   */
  v?: string;
}

interface Row {
  id: string;
  /** 粗筛时的当前版本：批量判定读到的版本不同（期间发布了新版本）时跳过该行 */
  version_id: string;
  published_at: Date;
  price_credits: number;
  /** 推荐分（16 agent_rating_stats.quality，无统计取中性 0.5） */
  quality: number;
  /** 推荐次键：成功率样本 + 评分样本 */
  samples: number;
  /** 评分排序键：可信评分，样本不足取 -1（排在有评分的之后） */
  rating_key: number;
  rating_samples: number;
  accepted_30d: number;
}

function badCursor(): never {
  throw new AppException(ErrorCode.VALIDATION_FAILED, '分页游标无效，请从第一页重新查询');
}

function statsChanged(): AppException {
  return new AppException(ErrorCode.VALIDATION_FAILED, '排序数据已更新，请从第一页重新查询');
}

function decodeCursor(raw: string | undefined, sort: MarketSort): Cursor | null {
  if (!raw) return null;
  let c: unknown;
  try {
    c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    badCursor();
  }
  if (typeof c !== 'object' || c === null || Array.isArray(c)) badCursor();
  const { s, k, id, v } = c as Record<string, unknown>;
  if (s !== sort || typeof id !== 'string' || !UUID_RE.test(id)) badCursor();
  if (byStats(sort) && !(v === '' || isServerTime(v))) badCursor();
  const keyOk = byPrice(sort)
    ? typeof k === 'number' && Number.isSafeInteger(k) && k >= 0
    : byComposite(sort)
      ? Array.isArray(k) &&
        k.length === 3 &&
        typeof k[0] === 'number' &&
        Number.isFinite(k[0]) &&
        typeof k[1] === 'number' &&
        Number.isSafeInteger(k[1]) &&
        k[1] >= 0 &&
        isServerTime(k[2])
      : isServerTime(k);
  if (!keyOk) badCursor();
  return { s: sort, k: k as Cursor['k'], id, ...(byStats(sort) ? { v: v as string } : {}) };
}

const byPrice = (s: SortKey) => s === 'price_asc' || s === 'price_desc';
const byComposite = (s: SortKey) => s === 'recommended' || s === 'rating' || s === 'featured';
/** 对外分页、排序键来自统计的排序（游标带统计版本） */
const byStats = (s: SortKey) => s === 'recommended' || s === 'rating';

function compositeOf(sort: SortKey, r: Row): Composite {
  const at = r.published_at.toISOString();
  if (sort === 'recommended') return [r.quality, r.samples, at];
  if (sort === 'rating') return [r.rating_key, r.rating_samples, at];
  return [r.accepted_30d, 0, at];
}

const keyOf = (sort: SortKey, r: Row, version = ''): Cursor => ({
  s: sort,
  ...(byStats(sort) ? { v: version } : {}),
  k: byPrice(sort)
    ? r.price_credits
    : byComposite(sort)
      ? compositeOf(sort, r)
      : r.published_at.toISOString(),
  id: r.id,
});

const cursorOf = (sort: SortKey, r: Row, version = ''): string =>
  Buffer.from(JSON.stringify(keyOf(sort, r, version))).toString('base64url');

/** 排序表达式（agent_rating_stats 左连接，没有统计的服务取中性值） */
const QUALITY = Prisma.sql`COALESCE(st.quality, 0.5)::float8`;
const SAMPLES = Prisma.sql`(COALESCE(st.sample_count, 0) + COALESCE(st.success_samples, 0))::bigint`;
const RATING_KEY = Prisma.sql`(CASE WHEN st.sample_count >= ${RATING_LIMITS.minSamples} AND st.avg_rating IS NOT NULL
  THEN st.avg_rating ELSE -1 END)::float8`;
const RATING_SAMPLES = Prisma.sql`COALESCE(st.sample_count, 0)::bigint`;
const ACCEPTED = Prisma.sql`COALESCE(st.accepted_30d, 0)::bigint`;

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);

/**
 * Agent 市场（12 DES-001）。SQL 只做粗筛（已发布、公开、关键词与筛选、排序与游标），
 * 是否可展示以 07 的可执行判定为准（registry.resolveExecutableVersions，规则单处定义）：
 * 可执行的正常展示，OFFLINE 展示但不可调用，其余原因不展示。
 *
 * 推荐排序按 16 的质量分（成功率分与评分分的平均，样本不足的分量取中性 0.5）倒序，再按样本量、发布时间；
 * 评分排序按可信评分倒序（样本不足的排最后），再按评分样本量、发布时间。统计由 Worker 每 10 分钟刷新。
 */
@Injectable()
export class MarketplaceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ratings: RatingsService,
  ) {}

  async list(q: MarketListQuery): Promise<MarketListView> {
    const cursor = decodeCursor(q.cursor, q.sort);
    const opts = { includeOffline: true, maxBatches: MAX_BATCHES };
    if (!byStats(q.sort)) return this.collect(q, cursor, q.limit, opts);
    // 统计版本在查询前后各读一次：两次一致才说明整页基于同一份统计（Worker 整体刷新一个事务提交）。
    // 续页版本不符直接 400；首页遇到刷新最多重试 2 次，仍不稳定返回 503 让客户端稍后重试。
    for (let attempt = 0; attempt < 3; attempt++) {
      const version = await this.statsVersion();
      if (cursor && cursor.v !== version) throw statsChanged();
      const page = await this.collect(q, cursor, q.limit, { ...opts, version });
      if ((await this.statsVersion()) === version) return page;
      if (cursor) throw statsChanged();
    }
    throw new AppException(ErrorCode.SERVICE_UNAVAILABLE, '排序数据正在更新，请稍后重试');
  }

  /** 热门服务：按近 30 天验收通过次数倒序，次数相同（含 0）按发布时间补齐；只含可调用的服务。 */
  async featured(): Promise<MarketAgentCard[]> {
    const r = await this.collect({ sort: 'featured' }, null, MARKET_FEATURED_COUNT, {
      includeOffline: false,
      maxBatches: FEATURED_MAX_BATCHES,
    });
    return r.items;
  }

  async detail(id: string, viewerId: string | null): Promise<MarketAgentDetail> {
    const db = this.prisma.client;
    const b = (await registry.resolveExecutableVersions(db, [id], { viewerId })).get(id);
    // 私有（非所有者）、禁用、暂停、未发布等一律 404，不泄露是否存在
    if (!b || !b.version || (b.reason !== null && b.reason !== 'OFFLINE'))
      throw new AppException(ErrorCode.NOT_FOUND, '服务不存在或未公开');
    const [names, quality, reviews] = await Promise.all([
      this.capabilityNames(),
      agentQuality(db, [id]),
      this.ratings.agentReviews(b.agentId, { limit: 10 }),
    ]);
    return detailOf(b, names, quality.get(b.agentId), reviews);
  }

  /** 公开评价分页（16 REQ-005）：可发现性与详情相同，不可见的服务一律 404 */
  async reviews(id: string, viewerId: string | null, q: { cursor?: string; limit: number }) {
    const b = (
      await registry.resolveExecutableVersions(this.prisma.client, [id], { viewerId })
    ).get(id);
    if (!b || !b.version || (b.reason !== null && b.reason !== 'OFFLINE'))
      throw new AppException(ErrorCode.NOT_FOUND, '服务不存在或未公开');
    return this.ratings.agentReviews(b.agentId, q);
  }

  private async collect(
    q: Partial<Omit<MarketListQuery, 'sort'>> & { sort: SortKey },
    start: Cursor | null,
    limit: number,
    opts: { includeOffline: boolean; maxBatches: number; version?: string },
  ): Promise<MarketListView> {
    const db = this.prisma.client;
    const names = await this.capabilityNames();
    const items: MarketAgentCard[] = [];
    let cursor = start;
    let lastRow: Row | null = null;
    let exhausted = false;
    const batchSize = Math.max(limit * BATCH_FACTOR, 20);
    for (let i = 0; i < opts.maxBatches && items.length < limit; i += 1) {
      const rows = await this.candidates(q, cursor, batchSize, !opts.includeOffline);
      if (rows.length < batchSize) exhausted = true;
      const judged = await registry.resolveExecutableVersions(
        db,
        rows.map((r) => r.id),
        { viewerId: null },
      );
      let consumed = 0;
      for (const r of rows) {
        consumed += 1;
        lastRow = r;
        const b = judged.get(r.id);
        const show =
          b?.version &&
          b.version.id === r.version_id &&
          (b.reason === null || (opts.includeOffline && b.reason === 'OFFLINE'));
        if (show) items.push(cardOf(b, names));
        if (items.length >= limit) break;
      }
      if (consumed < rows.length) exhausted = false;
      if (exhausted || !lastRow) break;
      cursor = keyOf(q.sort, lastRow, opts.version);
    }
    // 质量统计与评分只查最终展示的服务（CR G2-06）
    const ids = items.map((c) => c.id);
    const [quality, ratings] = await Promise.all([
      agentQuality(db, ids),
      this.ratings.summaries(ids),
    ]);
    const withQuality = items.map((c) => ({
      ...c,
      ...qualityFields(quality.get(c.id)),
      rating: ratings.get(c.id) ?? c.rating,
    }));
    // 下一页从最后检查过的行之后开始：被排除的行不会重复检查，已返回的不会重复出现
    return {
      items: withQuality,
      nextCursor: !exhausted && lastRow ? cursorOf(q.sort, lastRow, opts.version) : null,
    };
  }

  private async candidates(
    q: Partial<Omit<MarketListQuery, 'sort'>> & { sort: SortKey },
    c: Cursor | null,
    take: number,
    excludeOffline = false,
  ): Promise<Row[]> {
    const where: Prisma.Sql[] = [
      Prisma.sql`a.status = 'PUBLISHED'`,
      Prisma.sql`a.visibility = 'PUBLIC'`,
      Prisma.sql`v.visibility = 'PUBLIC'`,
    ];
    // 以下只是预筛（可执行的必要条件），是否展示仍以 07 可执行判定为准（CR：大量失效服务不再遮挡后面的服务）。
    // 开发者身份有效；版本引用的凭据有效且至少有一个未销毁的版本（主机匹配仍由判定检查）
    where.push(
      Prisma.sql`EXISTS (SELECT 1 FROM users u JOIN developer_profiles p ON p.user_id = u.id
        WHERE u.id = a.developer_id AND u.status = 'ACTIVE' AND 'DEVELOPER' = ANY(u.roles)
          AND p.status = 'APPROVED')`,
      Prisma.sql`EXISTS (SELECT 1 FROM agent_credentials c JOIN agent_credential_versions cv
          ON cv.credential_id = c.id
        WHERE c.id::text = v.credential_ref AND c.status = 'ACTIVE' AND cv.destroyed_at IS NULL)`,
    );
    // 离线以当前版本的健康状态为准
    if (excludeOffline)
      where.push(Prisma.sql`NOT EXISTS (SELECT 1 FROM agent_health_states h
        WHERE h.agent_id = a.id AND h.agent_version_id = v.id AND h.status = 'OFFLINE')`);
    if (q.keyword) {
      const kw = `%${likeEscape(q.keyword)}%`;
      where.push(
        Prisma.sql`(v.snapshot->>'name' ILIKE ${kw} OR v.snapshot->>'description' ILIKE ${kw})`,
      );
    }
    if (q.category) where.push(Prisma.sql`v.snapshot->>'category' = ${q.category}`);
    if (q.mode) where.push(Prisma.sql`v.execution_mode = ${q.mode}`);
    if (q.capabilityId)
      where.push(Prisma.sql`EXISTS (SELECT 1 FROM agent_capabilities ac
        WHERE ac.agent_version_id = v.id AND ac.capability_id = ${q.capabilityId})`);
    if (q.tags && q.tags.length > 0) {
      const tags = q.tags.map((t) => t.toLowerCase());
      // 任一标签命中即可（标签不区分大小写）
      where.push(Prisma.sql`EXISTS (SELECT 1 FROM jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(v.snapshot->'tags') = 'array' THEN v.snapshot->'tags' ELSE '[]'::jsonb END) t
        WHERE lower(t) = ANY(${tags}::text[]))`);
    }
    let order: Prisma.Sql;
    const k = c?.k as Composite | undefined;
    const ck = k
      ? Prisma.sql`(${k[0]}::float8, ${k[1]}::bigint, ${k[2]}::timestamptz, ${c!.id}::uuid)`
      : null;
    switch (q.sort) {
      case 'recommended':
        if (ck) where.push(Prisma.sql`(${QUALITY}, ${SAMPLES}, v.published_at, a.id) < ${ck}`);
        order = Prisma.sql`${QUALITY} DESC, ${SAMPLES} DESC, v.published_at DESC, a.id DESC`;
        break;
      case 'rating':
        if (ck)
          where.push(Prisma.sql`(${RATING_KEY}, ${RATING_SAMPLES}, v.published_at, a.id) < ${ck}`);
        order = Prisma.sql`${RATING_KEY} DESC, ${RATING_SAMPLES} DESC, v.published_at DESC, a.id DESC`;
        break;
      case 'featured':
        if (ck) where.push(Prisma.sql`(${ACCEPTED}, 0::bigint, v.published_at, a.id) < ${ck}`);
        order = Prisma.sql`${ACCEPTED} DESC, v.published_at DESC, a.id DESC`;
        break;
      case 'price_asc':
        if (c) where.push(Prisma.sql`(v.price_credits, a.id) > (${c.k as number}, ${c.id}::uuid)`);
        order = Prisma.sql`v.price_credits ASC, a.id ASC`;
        break;
      case 'price_desc':
        if (c) where.push(Prisma.sql`(v.price_credits, a.id) < (${c.k as number}, ${c.id}::uuid)`);
        order = Prisma.sql`v.price_credits DESC, a.id DESC`;
        break;
      default:
        if (c)
          where.push(
            Prisma.sql`(v.published_at, a.id) < (${String(c.k)}::timestamptz, ${c.id}::uuid)`,
          );
        order = Prisma.sql`v.published_at DESC, a.id DESC`;
    }
    return this.prisma.client.$queryRaw<Row[]>`
      SELECT a.id, v.id AS version_id, v.published_at, v.price_credits,
        ${QUALITY} AS quality, ${SAMPLES}::int AS samples,
        ${RATING_KEY} AS rating_key, ${RATING_SAMPLES}::int AS rating_samples,
        ${ACCEPTED}::int AS accepted_30d
      FROM agents a JOIN agent_versions v ON v.id = a.current_version_id
        LEFT JOIN agent_rating_stats st ON st.agent_id = a.id
      WHERE ${Prisma.join(where, ' AND ')}
      ORDER BY ${order}
      LIMIT ${take}`;
  }

  /** 统计版本：评分统计最新一次刷新时间（Worker 整体刷新在一个事务内提交） */
  private async statsVersion(): Promise<string> {
    const r = await this.prisma.client.agentRatingStat.aggregate({ _max: { refreshedAt: true } });
    return r._max.refreshedAt?.toISOString() ?? '';
  }

  private async capabilityNames(): Promise<Map<string, string>> {
    const rows = await this.prisma.client.capability.findMany({ select: { id: true, name: true } });
    return new Map(rows.map((r) => [r.id, r.name]));
  }
}
