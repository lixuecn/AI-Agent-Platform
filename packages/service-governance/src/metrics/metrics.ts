import {
  type AgentMetricsHour,
  type AgentMetricsSummary,
  type InvocationCounts,
  METRICS_RETENTION_DAYS,
  METRICS_ROLLUP_OVERLAP_MS,
  MIN_TRUSTED_SAMPLES,
  QUALITY_WINDOW_DAYS,
  type SampledValue,
} from '@agent-studio/contracts';
import { Prisma, type PrismaClient } from '@agent-studio/database';

/**
 * 10 服务指标（REQ-003，DES-003）。口径只在下面的 SQL 片段定义一次，实时汇总、小时回算与质量统计共用：
 * - 只统计已外发的调用（attempt_count > 0）；窗口按调用创建（派发）时间的 UTC 小时；
 * - 用户取消：调用被取消，或用户请求取消之后才结束的调用（外部结果仍保留在调用上供审计，CR G2-02）；
 * - 其余按调用状态：成功 SUCCEEDED；超时 FAILED + AGENT_TIMEOUT；失败 其余 FAILED；结果不明 UNKNOWN；
 * - 成功率 = 成功 / (成功 + 失败 + 超时)，用户取消与结果不明不计入分母（PRD FR-15）；
 * - 耗时取成功调用的派发到结束；队列等待取 Run 受理到首次外发。
 */

type Db = PrismaClient | Prisma.TransactionClient;

interface CountRow {
  total: bigint;
  succeeded: bigint;
  failed: bigint;
  timed_out: bigint;
  unknown: bigint;
  cancelled: bigint;
  in_flight: bigint;
  p50_ms: number | null;
  p95_ms: number | null;
  queue_wait_p95_ms: number | null;
}

/** 每个调用的派生量（之后可用 i、r、x.cls、x.dur、x.qw）。 */
const DERIVED = Prisma.sql`
  FROM agent_invocations i
  JOIN node_runs n ON n.id = i.node_run_id
  JOIN runs r ON r.id = n.run_id
  LEFT JOIN invocation_attempts a1 ON a1.invocation_id = i.id AND a1.attempt_no = 1
  CROSS JOIN LATERAL (
    SELECT CASE
      WHEN i.status = 'CANCELLED'
        OR (i.status IN ('SUCCEEDED', 'FAILED', 'UNKNOWN') AND r.cancel_requested_at IS NOT NULL
            AND i.finished_at IS NOT NULL AND i.finished_at >= r.cancel_requested_at)
        THEN 'cancelled'
      WHEN i.status = 'SUCCEEDED' THEN 'succeeded'
      WHEN i.status = 'FAILED' AND i.error_code = 'AGENT_TIMEOUT' THEN 'timed_out'
      WHEN i.status = 'FAILED' THEN 'failed'
      WHEN i.status = 'UNKNOWN' THEN 'unknown'
      WHEN i.status IN ('SENT', 'ACCEPTED', 'RETRY_WAIT') THEN 'in_flight'
    END AS cls
  ) c
  CROSS JOIN LATERAL (
    SELECT
      c.cls,
      CASE WHEN c.cls = 'succeeded' AND i.finished_at IS NOT NULL
        THEN extract(epoch FROM i.finished_at - i.created_at) * 1000 END AS dur,
      CASE WHEN a1.started_at IS NOT NULL
        THEN greatest(0, extract(epoch FROM a1.started_at - r.created_at) * 1000) END AS qw
  ) x`;

/** 聚合列（percentile_cont 忽略 NULL）。 */
const AGG = Prisma.sql`
  count(*) AS total,
  count(*) FILTER (WHERE x.cls = 'succeeded') AS succeeded,
  count(*) FILTER (WHERE x.cls = 'failed') AS failed,
  count(*) FILTER (WHERE x.cls = 'timed_out') AS timed_out,
  count(*) FILTER (WHERE x.cls = 'unknown') AS unknown,
  count(*) FILTER (WHERE x.cls = 'cancelled') AS cancelled,
  count(*) FILTER (WHERE x.cls = 'in_flight') AS in_flight,
  round(percentile_cont(0.5) WITHIN GROUP (ORDER BY x.dur))::int AS p50_ms,
  round(percentile_cont(0.95) WITHIN GROUP (ORDER BY x.dur))::int AS p95_ms,
  round(percentile_cont(0.95) WITHIN GROUP (ORDER BY x.qw))::int AS queue_wait_p95_ms`;

const num = (v: bigint | number | null | undefined) => Number(v ?? 0);
const HOUR_MS = 3600_000;
const DAY_MS = 86_400_000;
const hourOf = (d: Date) => new Date(Math.floor(d.getTime() / HOUR_MS) * HOUR_MS);
const ceilHour = (d: Date) => new Date(Math.ceil(d.getTime() / HOUR_MS) * HOUR_MS);

function countsOf(r: CountRow | undefined): InvocationCounts {
  return {
    total: num(r?.total),
    succeeded: num(r?.succeeded),
    failed: num(r?.failed),
    timedOut: num(r?.timed_out),
    unknown: num(r?.unknown),
    cancelled: num(r?.cancelled),
  };
}

/** 成功率与样本数（样本 = 成功 + 失败 + 超时）。 */
export function successRateOf(
  c: Pick<InvocationCounts, 'succeeded' | 'failed' | 'timedOut'>,
): SampledValue {
  const samples = c.succeeded + c.failed + c.timedOut;
  return {
    value: samples > 0 ? c.succeeded / samples : null,
    sampleCount: samples,
    trusted: samples >= MIN_TRUSTED_SAMPLES,
  };
}

const ROLLUP_STATE_ID = 'agent_metrics';

/**
 * 回算（CR G2-01/G2-05）：在全局 advisory lock 内，找出水位之后有变化的调用（updated_at，
 * 含迟到的终态与人工核对）所在的完整小时窗口，按窗口内全部调用重算并 upsert，再把水位推进到本次开始时刻。
 * - 首次运行（无水位）或停机恢复：从水位（或保留期起点）补算，不会永久遗漏；
 * - 多个 Worker 同时执行时串行化，后执行的一方基于更新的快照，不会用旧结果覆盖新结果。
 * 返回写入的窗口数。
 */
export async function rollupMetrics(db: PrismaClient, opts: { now?: number } = {}) {
  const now = opts.now ?? Date.now();
  const retentionStart = new Date(now - METRICS_RETENTION_DAYS * DAY_MS);
  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('gov-metrics-rollup', 0))`;
      const started = (
        await tx.$queryRaw<{ started: Date }[]>`SELECT clock_timestamp() AS started`
      )[0]!.started;
      const state = await tx.metricsRollupState.findUnique({ where: { id: ROLLUP_STATE_ID } });
      const since = state
        ? new Date(state.watermark.getTime() - METRICS_ROLLUP_OVERLAP_MS)
        : retentionStart;
      const windows = await tx.$executeRaw`
        WITH affected AS (
          SELECT DISTINCT agent_id, date_trunc('hour', created_at) AS ws
          FROM agent_invocations
          WHERE updated_at >= ${since} AND attempt_count > 0 AND created_at >= ${retentionStart}
        )
        INSERT INTO agent_metrics
          (agent_id, window_start, total, succeeded, failed, timed_out, unknown, cancelled,
           p50_ms, p95_ms, queue_wait_p95_ms, updated_at)
        SELECT agent_id, window_start, total, succeeded, failed, timed_out, unknown, cancelled,
               p50_ms, p95_ms, queue_wait_p95_ms, clock_timestamp()
        FROM (
          SELECT i.agent_id, date_trunc('hour', i.created_at) AS window_start, ${AGG}
          ${DERIVED}
          JOIN affected w ON w.agent_id = i.agent_id AND w.ws = date_trunc('hour', i.created_at)
          WHERE i.attempt_count > 0
          GROUP BY i.agent_id, date_trunc('hour', i.created_at)
        ) g
        ON CONFLICT (agent_id, window_start) DO UPDATE SET
          total = EXCLUDED.total, succeeded = EXCLUDED.succeeded, failed = EXCLUDED.failed,
          timed_out = EXCLUDED.timed_out, unknown = EXCLUDED.unknown, cancelled = EXCLUDED.cancelled,
          p50_ms = EXCLUDED.p50_ms, p95_ms = EXCLUDED.p95_ms,
          queue_wait_p95_ms = EXCLUDED.queue_wait_p95_ms, updated_at = EXCLUDED.updated_at`;
      await tx.metricsRollupState.upsert({
        where: { id: ROLLUP_STATE_ID },
        create: { id: ROLLUP_STATE_ID, watermark: started },
        update: { watermark: started },
      });
      return windows;
    },
    { timeout: 120_000, maxWait: 30_000 },
  );
}

/** 删除保留期之前的小时聚合（随回算任务执行）。 */
export async function pruneMetrics(db: Db, now = Date.now()): Promise<number> {
  const r = await db.agentMetric.deleteMany({
    where: { windowStart: { lt: new Date(now - METRICS_RETENTION_DAYS * DAY_MS) } },
  });
  return r.count;
}

/** 按原始调用实时汇总 [from, to)（toInclusive 时含 to）。 */
async function liveRow(
  db: Db,
  agentId: string,
  from: Date,
  to: Date,
  toInclusive: boolean,
): Promise<CountRow | undefined> {
  const upper = toInclusive ? Prisma.sql`i.created_at <= ${to}` : Prisma.sql`i.created_at < ${to}`;
  const rows = await db.$queryRaw<CountRow[]>`
    SELECT ${AGG}
    ${DERIVED}
    WHERE i.agent_id = ${agentId}::uuid AND i.attempt_count > 0
      AND i.created_at >= ${from} AND ${upper}`;
  return rows[0];
}

/** 单个 Agent 在 [from, to] 内的实时汇总（开发者监控页）。 */
export async function metricsSummary(
  db: Db,
  agentId: string,
  from: Date,
  to: Date,
): Promise<AgentMetricsSummary> {
  const r = await liveRow(db, agentId, from, to, true);
  const counts = countsOf(r);
  return {
    ...counts,
    inFlight: num(r?.in_flight),
    successRate: successRateOf(counts),
    p50Ms: r?.p50_ms ?? null,
    p95Ms: r?.p95_ms ?? null,
    queueWaitP95Ms: r?.queue_wait_p95_ms ?? null,
  };
}

function hourView(
  start: Date,
  end: Date,
  partial: boolean,
  c: InvocationCounts,
  p: { p50Ms: number | null; p95Ms: number | null; queueWaitP95Ms: number | null },
): AgentMetricsHour {
  return {
    windowStart: start.toISOString(),
    windowEnd: end.toISOString(),
    partial,
    total: c.total,
    succeeded: c.succeeded,
    failed: c.failed,
    timedOut: c.timedOut,
    unknown: c.unknown,
    cancelled: c.cancelled,
    successRate: successRateOf(c),
    p50Ms: p.p50Ms,
    p95Ms: p.p95Ms,
    queueWaitP95Ms: p.queueWaitP95Ms,
  };
}

/**
 * 单个 Agent 的小时指标，严格限定在 [from, to] 内（CR G2-03），按时间倒序：
 * 完整小时读回算表；首尾不足一小时的部分按原始调用实时计算并标记 partial。没有调用的时段不返回。
 */
export async function metricsHourly(
  db: Db,
  agentId: string,
  from: Date,
  to: Date,
): Promise<AgentMetricsHour[]> {
  const segments: { a: Date; b: Date; inclusive: boolean }[] = [];
  let fullStart = ceilHour(from);
  let fullEnd = fullStart;
  if (hourOf(from).getTime() === hourOf(to).getTime()) {
    segments.push({ a: from, b: to, inclusive: true });
  } else {
    fullEnd = hourOf(to);
    if (from < fullStart) segments.push({ a: from, b: fullStart, inclusive: false });
    // 截止时刻落在整点时，恰好在该时刻创建的调用也计入（与汇总的闭区间一致）
    segments.push({ a: fullEnd, b: to, inclusive: true });
  }
  if (fullStart > fullEnd) fullStart = fullEnd;
  const [full, ...live] = await Promise.all([
    fullStart < fullEnd
      ? db.agentMetric.findMany({
          where: { agentId, windowStart: { gte: fullStart, lt: fullEnd } },
        })
      : Promise.resolve([]),
    ...segments.map((s) => liveRow(db, agentId, s.a, s.b, s.inclusive)),
  ]);
  const out: AgentMetricsHour[] = full.map((m) =>
    hourView(m.windowStart, new Date(m.windowStart.getTime() + HOUR_MS), false, m, m),
  );
  segments.forEach((s, k) => {
    const r = live[k];
    if (!r || num(r.total) === 0) return;
    out.push(
      hourView(s.a, s.b, true, countsOf(r), {
        p50Ms: r.p50_ms,
        p95Ms: r.p95_ms,
        queueWaitP95Ms: r.queue_wait_p95_ms,
      }),
    );
  });
  return out.sort((x, y) => y.windowStart.localeCompare(x.windowStart));
}

/**
 * 近 QUALITY_WINDOW_DAYS 天的成功率（CR G2-04/G2-06）：窗口精确为 [now − 30 天, now]，
 * 首个不完整小时与截止时刻所在的小时按原始调用实时计算，其余完整小时读回算表。匹配评分只用这一项。
 */
export async function agentSuccessRates(
  db: Db,
  agentIds: string[],
  now = Date.now(),
): Promise<Map<string, SampledValue>> {
  const ids = [...new Set(agentIds.map((id) => id.toLowerCase()))];
  const out = new Map<string, SampledValue>();
  if (ids.length === 0) return out;
  const since = new Date(now - QUALITY_WINDOW_DAYS * DAY_MS);
  const fullStart = ceilHour(since);
  // 截止小时可能已回算进晚于 now 的调用（CR 第 2 轮 G2-04 遗留），改为实时计算到 now
  const fullEnd = hourOf(new Date(now));
  const [sums, head] = await Promise.all([
    db.agentMetric.groupBy({
      by: ['agentId'],
      where: { agentId: { in: ids }, windowStart: { gte: fullStart, lt: fullEnd } },
      _sum: { succeeded: true, failed: true, timedOut: true },
    }),
    db.$queryRaw<{ agent_id: string; succeeded: bigint; failed: bigint; timed_out: bigint }[]>`
          SELECT i.agent_id::text AS agent_id,
                 count(*) FILTER (WHERE x.cls = 'succeeded') AS succeeded,
                 count(*) FILTER (WHERE x.cls = 'failed') AS failed,
                 count(*) FILTER (WHERE x.cls = 'timed_out') AS timed_out
          ${DERIVED}
          WHERE i.agent_id = ANY(${ids}::uuid[]) AND i.attempt_count > 0
            AND ((i.created_at >= ${since} AND i.created_at < ${fullStart})
              OR (i.created_at >= ${fullEnd} AND i.created_at <= ${new Date(now)}))
          GROUP BY i.agent_id`,
  ]);
  const acc = new Map(ids.map((id) => [id, { succeeded: 0, failed: 0, timedOut: 0 }]));
  for (const s of sums) {
    const a = acc.get(s.agentId.toLowerCase())!;
    a.succeeded += s._sum.succeeded ?? 0;
    a.failed += s._sum.failed ?? 0;
    a.timedOut += s._sum.timedOut ?? 0;
  }
  for (const h of head) {
    const a = acc.get(h.agent_id.toLowerCase())!;
    a.succeeded += num(h.succeeded);
    a.failed += num(h.failed);
    a.timedOut += num(h.timed_out);
  }
  for (const [id, c] of acc) out.set(id, successRateOf(c));
  return out;
}

export interface AgentQuality {
  successRate: SampledValue;
  /** 成功调用的耗时中位数（历史统计，非保证）；成功率样本不足时为空 */
  p50Ms: number | null;
}

/**
 * 市场卡片与详情使用的质量统计：成功率同 agentSuccessRates；中位数无法由小时值合并，
 * 对同一窗口的原始成功调用实时计算，且只查成功率可信的服务（调用方只传要展示的服务）。
 */
export async function agentQuality(
  db: Db,
  agentIds: string[],
  now = Date.now(),
): Promise<Map<string, AgentQuality>> {
  const rates = await agentSuccessRates(db, agentIds, now);
  const trusted = [...rates].filter(([, r]) => r.trusted).map(([id]) => id);
  const since = new Date(now - QUALITY_WINDOW_DAYS * DAY_MS);
  const medians = trusted.length
    ? await db.$queryRaw<{ agent_id: string; p50_ms: number | null }[]>`
        SELECT i.agent_id::text AS agent_id,
               round(percentile_cont(0.5) WITHIN GROUP (ORDER BY x.dur))::int AS p50_ms
        ${DERIVED}
        WHERE i.agent_id = ANY(${trusted}::uuid[]) AND i.attempt_count > 0
          AND i.status = 'SUCCEEDED' AND i.created_at >= ${since}
          AND i.created_at <= ${new Date(now)}
        GROUP BY i.agent_id`
    : [];
  const p50 = new Map(medians.map((m) => [m.agent_id.toLowerCase(), m.p50_ms]));
  const out = new Map<string, AgentQuality>();
  for (const [id, successRate] of rates)
    out.set(id, { successRate, p50Ms: successRate.trusted ? (p50.get(id) ?? null) : null });
  return out;
}

/**
 * 开发者名下全部服务在 [from, to] 内的实时汇总（17 工作台开发者视图）：口径同 metricsSummary。
 * 归属与 10 调用记录列表相同：调用的版本 → 版本所属 Agent → Agent 的开发者（CR G3：不用调用上冗余的
 * agent_id，两处按同一关联判断归属，总数可在列表中按同样范围核对）。
 * 耗时中位数只在成功率样本可信时给出（与市场卡片一致）。
 */
export async function developerMetricsSummary(
  db: Db,
  developerId: string,
  from: Date,
  to: Date,
): Promise<InvocationCounts & { successRate: SampledValue; p50Ms: number | null }> {
  const rows = await db.$queryRaw<CountRow[]>`
    SELECT ${AGG}
    ${DERIVED}
    JOIN agent_versions v ON v.id = i.agent_version_id
    JOIN agents ag ON ag.id = v.agent_id
    WHERE ag.developer_id = ${developerId}::uuid AND i.attempt_count > 0
      AND i.created_at >= ${from} AND i.created_at <= ${to}`;
  const counts = countsOf(rows[0]);
  const successRate = successRateOf(counts);
  return { ...counts, successRate, p50Ms: successRate.trusted ? (rows[0]?.p50_ms ?? null) : null };
}

/** 全平台 [from, to] 内已外发调用的确定失败（含超时）与结果不明（17 工作台管理员视图）。 */
export async function platformOutcomeCounts(
  db: Db,
  from: Date,
  to: Date,
): Promise<{ failed: number; unknown: number }> {
  // 只需要分类计数，不做分位数（CR A2：全平台大范围时避免无用的排序聚合）
  const rows = await db.$queryRaw<{ failed: bigint; timed_out: bigint; unknown: bigint }[]>`
    SELECT count(*) FILTER (WHERE x.cls = 'failed') AS failed,
           count(*) FILTER (WHERE x.cls = 'timed_out') AS timed_out,
           count(*) FILTER (WHERE x.cls = 'unknown') AS unknown
    ${DERIVED}
    WHERE i.attempt_count > 0 AND i.created_at >= ${from} AND i.created_at <= ${to}`;
  const r = rows[0];
  return { failed: num(r?.failed) + num(r?.timed_out), unknown: num(r?.unknown) };
}

/**
 * 18：与 platformOutcomeCounts 同一口径的调用明细（工作台卡片跳转的明细列表）：已外发、[from, to] 内创建，
 * failed 含超时；按 (created_at, id) 倒序，after 为上一页最后一条（不含）。只返回 ID，调用方按 ID 读取详情。
 */
export async function platformOutcomeInvocationIds(
  db: Db,
  q: {
    outcome: 'failed' | 'unknown';
    from?: Date;
    to?: Date;
    after?: { createdAt: Date; id: string };
    limit: number;
  },
): Promise<string[]> {
  const cls = q.outcome === 'failed' ? ['failed', 'timed_out'] : ['unknown'];
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT i.id::text AS id
    ${DERIVED}
    WHERE i.attempt_count > 0 AND x.cls = ANY(${cls}::text[])
      ${q.from ? Prisma.sql`AND i.created_at >= ${q.from}` : Prisma.empty}
      ${q.to ? Prisma.sql`AND i.created_at <= ${q.to}` : Prisma.empty}
      ${
        q.after
          ? Prisma.sql`AND (i.created_at, i.id) < (${q.after.createdAt}, ${q.after.id}::uuid)`
          : Prisma.empty
      }
    ORDER BY i.created_at DESC, i.id DESC
    LIMIT ${q.limit}`;
  return rows.map((r) => r.id);
}
