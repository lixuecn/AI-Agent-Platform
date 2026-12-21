import { Injectable } from '@nestjs/common';
import {
  ErrorCode,
  MARKET_FEATURED_COUNT,
  type MarketAgentCard,
  type MarketAgentDetail,
  type MarketListQuery,
  type MarketListView,
  type MarketSort,
} from '@agent-studio/contracts';
import { Prisma, registry } from '@agent-studio/database';
import { agentQuality } from '@agent-studio/service-governance';
import { AppException } from '../common/errors/app-exception.js';
import { PrismaService } from '../infra/prisma.service.js';
import { cardOf, detailOf, qualityFields } from './market-view.js';

/**
 * 每批粗筛条数与最多批数：可执行判定不在 SQL 里，按批补足一页，最坏情况也有上限。
 * 列表达到上限时返回已找到的条目与游标（可能为空页，前端可继续查找）；热门服务没有分页，批数更多。
 */
const BATCH_FACTOR = 2;
const MAX_BATCHES = 5;
const FEATURED_MAX_BATCHES = 25;

interface Cursor {
  s: MarketSort;
  /** 排序键：发布时间（ISO）或价格 */
  k: string | number;
  id: string;
}

interface Row {
  id: string;
  /** 粗筛时的当前版本：批量判定读到的版本不同（期间发布了新版本）时跳过该行 */
  version_id: string;
  published_at: Date;
  price_credits: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function badCursor(): never {
  throw new AppException(ErrorCode.VALIDATION_FAILED, '分页游标无效，请从第一页重新查询');
}

/**
 * 服务端生成的时间键：UTC ISO 毫秒格式，年份 0001–9999（PostgreSQL 不接受 0 年），
 * 且解析后能原样还原（排除 2 月 30 日等非法日期）。
 */
const ISO_UTC = /^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const isServerTime = (k: unknown): k is string =>
  typeof k === 'string' &&
  ISO_UTC.test(k) &&
  !Number.isNaN(Date.parse(k)) &&
  new Date(k).toISOString() === k;

function decodeCursor(raw: string | undefined, sort: MarketSort): Cursor | null {
  if (!raw) return null;
  let c: unknown;
  try {
    c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    badCursor();
  }
  if (typeof c !== 'object' || c === null || Array.isArray(c)) badCursor();
  const { s, k, id } = c as Record<string, unknown>;
  if (s !== sort || typeof id !== 'string' || !UUID.test(id)) badCursor();
  const keyOk = byPrice(sort)
    ? typeof k === 'number' && Number.isSafeInteger(k) && k >= 0
    : isServerTime(k);
  if (!keyOk) badCursor();
  return { s: sort, k: k as string | number, id };
}

const byPrice = (s: MarketSort) => s === 'price_asc' || s === 'price_desc';

const keyOf = (sort: MarketSort, r: Row): Cursor => ({
  s: sort,
  k: byPrice(sort) ? r.price_credits : r.published_at.toISOString(),
  id: r.id,
});

const cursorOf = (sort: MarketSort, r: Row): string =>
  Buffer.from(JSON.stringify(keyOf(sort, r))).toString('base64url');

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);

/**
 * Agent 市场（12 DES-001）。SQL 只做粗筛（已发布、公开、关键词与筛选、排序与游标），
 * 是否可展示以 07 的可执行判定为准（registry.resolveExecutableVersions，规则单处定义）：
 * 可执行的正常展示，OFFLINE 展示但不可调用，其余原因不展示。
 *
 * 推荐与评分排序：10 的成功率与 16 的评分尚未接入，样本不足时按发布时间倒序（与 newest 相同）。
 */
@Injectable()
export class MarketplaceService {
  constructor(private readonly prisma: PrismaService) {}

  async list(q: MarketListQuery): Promise<MarketListView> {
    const cursor = decodeCursor(q.cursor, q.sort);
    return this.collect(q, cursor, q.limit, { includeOffline: true, maxBatches: MAX_BATCHES });
  }

  /** 热门服务：近 30 天验收通过次数（13/16 接入前没有数据）不足时按发布时间补齐；只含可调用的服务。 */
  async featured(): Promise<MarketAgentCard[]> {
    const r = await this.collect({ sort: 'newest' }, null, MARKET_FEATURED_COUNT, {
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
    const [names, quality] = await Promise.all([this.capabilityNames(), agentQuality(db, [id])]);
    return detailOf(b, names, quality.get(b.agentId));
  }

  private async collect(
    q: Partial<MarketListQuery> & { sort: MarketSort },
    start: Cursor | null,
    limit: number,
    opts: { includeOffline: boolean; maxBatches: number },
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
      cursor = keyOf(q.sort, lastRow);
    }
    // 质量统计只查最终展示的服务（CR G2-06）
    const quality = await agentQuality(
      db,
      items.map((c) => c.id),
    );
    const withQuality = items.map((c) => ({ ...c, ...qualityFields(quality.get(c.id)) }));
    // 下一页从最后检查过的行之后开始：被排除的行不会重复检查，已返回的不会重复出现
    return {
      items: withQuality,
      nextCursor: !exhausted && lastRow ? cursorOf(q.sort, lastRow) : null,
    };
  }

  private async candidates(
    q: Partial<MarketListQuery> & { sort: MarketSort },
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
    switch (q.sort) {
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
      SELECT a.id, v.id AS version_id, v.published_at, v.price_credits
      FROM agents a JOIN agent_versions v ON v.id = a.current_version_id
      WHERE ${Prisma.join(where, ' AND ')}
      ORDER BY ${order}
      LIMIT ${take}`;
  }

  private async capabilityNames(): Promise<Map<string, string>> {
    const rows = await this.prisma.client.capability.findMany({ select: { id: true, name: true } });
    return new Map(rows.map((r) => [r.id, r.name]));
  }
}
