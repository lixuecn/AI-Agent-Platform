import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  ErrorCode,
  RUN_TERMINAL_EVENTS,
  RUN_TERMINAL_STATUSES,
  SNAPSHOT_REQUIRED_EVENT,
  SSE_LIMITS,
  toRunStreamEvent,
} from '@agent-studio/contracts';
import { AppException } from '../common/errors/app-exception.js';
import { PrismaService } from '../infra/prisma.service.js';
import { Metrics } from '../infra/metrics.js';
import { RedisService } from '../infra/redis.service.js';
import { RunEventsHub } from './run-events.hub.js';

const notFound = () => new AppException(ErrorCode.NOT_FOUND, '资源不存在');
const connKey = (userId: string) => `sse:conn:${userId}`;
/** 连接登记的有效期：心跳续期成员与集合；进程崩溃留下的登记过期后自动不再计数 */
const CONN_TTL_MS = 60_000;
/** 连续读取失败这么多次后关闭连接（客户端会重连并补齐） */
const MAX_PUMP_FAILURES = 3;
/** 会话复核与事件读取独立计数，避免正常补拉掩盖持续的鉴权查询故障。 */
const MAX_SESSION_FAILURES = 3;

/** 解析续传位置：Last-Event-ID 优先，其次 after；缺省从头开始。非法值 400。 */
export function parseCursor(lastEventId: unknown, after: unknown): number {
  const raw = typeof lastEventId === 'string' && lastEventId !== '' ? lastEventId : after;
  if (raw === undefined || raw === '') return 0;
  if (typeof raw !== 'string' || !/^\d{1,10}$/.test(raw))
    throw new AppException(ErrorCode.VALIDATION_FAILED, '事件序号不合法', [
      { path: 'after', message: '必须是非负整数' },
    ]);
  return Number(raw);
}

/**
 * Run 事件流（14 DES-002，REQ-002）：
 * - 只有任务 owner 能订阅，否则 404；每个用户同时最多 10 条连接（Redis 有序集合登记，心跳续期成员与集合；
 *   登记不可用时拒绝 503，客户端退回轮询）。
 * - 先订阅通知，再从数据库按序号补历史、接实时：逐条校验序号连续，严格按序、不跳号不重复；
 *   出现断档（早于保留窗口、已被清理）时发送 snapshot.required 后关闭。
 * - 每 15 秒心跳并复核会话（退出、过期、账户停用后关闭）；通知丢失由兜底补拉覆盖；
 *   推送 Run 终态事件并读到最新序号后关闭。连接在任何阶段断开都统一、幂等地清理。
 */
@Injectable()
export class RunStreamService {
  private readonly logger = new Logger(RunStreamService.name);
  /** 可在测试中调小 */
  heartbeatMs: number = SSE_LIMITS.heartbeatMs;
  fallbackPollMs: number = SSE_LIMITS.fallbackPollMs;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly metrics: Metrics,
    private readonly hub: RunEventsHub,
  ) {}

  private get db() {
    return this.prisma.client;
  }

  async open(
    user: { id: string; sessionId: string },
    runId: string,
    cursor: number,
    req: Request,
    res: Response,
  ) {
    const userId = user.id;
    const connId = randomUUID();
    let endMetric = () => {};
    let closed = false;
    let registered = false;
    let pumping = false;
    let again = false;
    let failures = 0;
    const timers: NodeJS.Timeout[] = [];
    let unsubscribe = () => {};

    const close = () => {
      if (closed) return;
      closed = true;
      endMetric();
      for (const t of timers) clearInterval(t);
      unsubscribe();
      if (registered) void this.redis.client.zrem(connKey(userId), connId).catch(() => {});
      if (res.headersSent && !res.writableEnded) res.end();
    };
    // 握手期间客户端断开也要清理（CR I-03）：在第一次 await 之前安装
    req.on('close', close);
    res.on('close', close);
    res.on('error', close);

    // 会话守卫的异步查询期间客户端可能已断开：close 事件已错过，按连接状态判断（CR 第 2 轮 I-01）
    const gone = () =>
      closed || req.destroyed || res.destroyed || res.writableEnded || !!res.socket?.destroyed;
    if (gone()) return close();

    const run = await this.db.run.findUnique({
      where: { id: runId },
      select: { id: true, jobId: true, job: { select: { ownerId: true } } },
    });
    if (!run || run.job.ownerId !== userId) throw notFound();
    if (gone()) return close();
    await this.register(userId, connId);
    registered = true;
    if (gone()) {
      // 登记期间已关闭时 close 未清理登记（当时尚未登记），这里补删
      if (closed) void this.redis.client.zrem(connKey(userId), connId).catch(() => {});
      else close();
      return;
    }

    endMetric = this.metrics.streamOpened();
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    /** 写入；缓冲区满时等待 drain（背压），连接已断开时返回 false */
    const write = async (chunk: string): Promise<boolean> => {
      if (closed || res.writableEnded || res.destroyed) return false;
      if (!res.write(chunk))
        await new Promise<void>((resolve) => {
          const done = () => {
            res.off('drain', done);
            res.off('close', done);
            resolve();
          };
          res.on('drain', done);
          res.on('close', done);
        });
      return !closed;
    };
    if (!(await write('retry: 3000\n\n')) || gone()) return close();

    let lastSent = cursor;
    const snapshotRequired = async () => {
      await write(
        `event: ${SNAPSHOT_REQUIRED_EVENT}\ndata: ${JSON.stringify({ runId, after: lastSent })}\n\n`,
      );
      close();
    };

    const pumpOnce = async (): Promise<void> => {
      for (;;) {
        const events = await this.db.runEvent.findMany({
          where: { runId, seq: { gt: lastSent } },
          orderBy: { seq: 'asc' },
          take: SSE_LIMITS.batchSize,
        });
        if (closed) return;
        if (events.length === 0) {
          const cur = await this.db.run.findUnique({
            where: { id: runId },
            select: { status: true, lastEventSeq: true },
          });
          if (!cur) return close();
          // 未终态：Run 的序号可能刚在两次读取之间推进（新事件已提交），等下一次通知或补拉即可
          if (!RUN_TERMINAL_STATUSES.includes(cur.status as never)) return;
          if (cur.lastEventSeq <= lastSent) return close();
          // 已终态（事件只追加、终态后不再变化）：复读确认，仍读不到后续事件说明已被保留清理
          const next = await this.db.runEvent.findFirst({
            where: { runId, seq: { gt: lastSent } },
            select: { seq: true },
          });
          if (next) continue;
          return snapshotRequired();
        }
        let terminal = false;
        for (const e of events) {
          // 逐条校验连续（CR I-04）：事件在 Run 行锁下按序提交，断档只可能来自保留清理
          if (e.seq !== lastSent + 1) return snapshotRequired();
          const ok = await write(
            `id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(toRunStreamEvent(run, e))}\n\n`,
          );
          if (!ok) return;
          lastSent = e.seq;
          if (RUN_TERMINAL_EVENTS.includes(e.type as never)) terminal = true;
        }
        // 终态事件之后同一事务可能还有事件（例如冻结释放的 credit.updated）：继续读到最新序号，再按 Run 终态关闭
        if (!terminal && events.length < SSE_LIMITS.batchSize) return;
      }
    };
    /** 串行补拉：进行中收到的通知合并为下一轮；连续失败时关闭（客户端重连补齐） */
    const pump = () => {
      if (closed) return;
      if (pumping) {
        again = true;
        return;
      }
      pumping = true;
      void (async () => {
        try {
          do {
            again = false;
            await pumpOnce();
          } while (again && !closed);
          failures = 0;
        } catch (e) {
          failures += 1;
          this.logger.warn(`run stream read failed: ${(e as Error).message}`);
          if (failures >= MAX_PUMP_FAILURES) close();
        } finally {
          pumping = false;
        }
      })();
    };

    let sessionFailures = 0;
    let checkingSession = false;
    const heartbeat = async () => {
      if (closed) return;
      // 上一轮查询仍未完成时不叠加请求，连续错过复核也要关闭。
      if (checkingSession) {
        if (++sessionFailures >= MAX_SESSION_FAILURES) close();
        return;
      }
      checkingSession = true;
      // 会话复核（CR I-09）：退出、过期、账户停用后不再推送（只读查询，不续期会话）
      try {
        const s = await this.db.session.findUnique({
          where: { id: user.sessionId },
          select: { expiresAt: true, user: { select: { id: true, status: true } } },
        });
        if (
          !s?.user ||
          s.expiresAt.getTime() <= Date.now() ||
          s.user.status !== 'ACTIVE' ||
          s.user.id !== userId
        )
          return close();
        sessionFailures = 0;
      } catch {
        if (++sessionFailures >= MAX_SESSION_FAILURES) return close();
      } finally {
        checkingSession = false;
      }
      if (!(await write(': ping\n\n'))) return;
      if (!(await this.renew(userId, connId))) {
        // 登记丢失后重新登记时超过上限（CR 第 2 轮 I-02）：关闭本连接；页面重连时按上限返回 429 并退避
        close();
      }
    };

    unsubscribe = this.hub.subscribe(runId, pump);
    timers.push(
      setInterval(
        () =>
          void heartbeat().catch((e: unknown) =>
            this.logger.warn(`run stream heartbeat failed: ${(e as Error).message}`),
          ),
        this.heartbeatMs,
      ),
      setInterval(pump, this.fallbackPollMs),
    );
    pump();
  }

  /**
   * 心跳续期：本连接的登记仍在则续写分数与键有效期；登记已丢失（Redis 重启、键被淘汰）时按新连接重新计数，
   * 超过上限返回 false（由调用方关闭连接），避免登记丢失后突破每用户上限。Redis 不可用时保持连接（返回 true）。
   */
  private async renew(userId: string, connId: string): Promise<boolean> {
    const key = connKey(userId);
    const now = Date.now();
    try {
      const r = await this.redis.client
        .multi()
        .zremrangebyscore(key, '-inf', now)
        .zscore(key, connId)
        .zadd(key, now + CONN_TTL_MS, connId)
        .zcard(key)
        .pexpire(key, CONN_TTL_MS * 2)
        .exec();
      if (!r || r.some(([err]) => err)) return true;
      const existed = r[1]![1] !== null;
      if (existed || Number(r[3]![1]) <= SSE_LIMITS.maxConnectionsPerUser) return true;
      await this.redis.client.zrem(key, connId).catch(() => {});
      return false;
    } catch {
      return true;
    }
  }

  /** 登记连接（原子：清理过期成员、加入、计数、续期集合）；超过上限 429；登记不可用 503。 */
  private async register(userId: string, connId: string) {
    const key = connKey(userId);
    const now = Date.now();
    let count: number;
    try {
      const r = await this.redis.client
        .multi()
        .zremrangebyscore(key, '-inf', now)
        .zadd(key, now + CONN_TTL_MS, connId)
        .zcard(key)
        .pexpire(key, CONN_TTL_MS * 2)
        .exec();
      if (!r || r.some(([err]) => err)) throw new Error('registry transaction failed');
      count = Number(r[2]![1]);
    } catch (e) {
      this.logger.warn(`sse connection registry unavailable: ${(e as Error).message}`);
      throw new AppException(ErrorCode.SERVICE_UNAVAILABLE, '实时连接暂不可用，请稍后重试');
    }
    if (count > SSE_LIMITS.maxConnectionsPerUser) {
      await this.redis.client.zrem(key, connId).catch(() => {});
      throw new AppException(
        ErrorCode.RATE_LIMITED,
        `同时打开的实时连接过多（上限 ${SSE_LIMITS.maxConnectionsPerUser}），请关闭部分页面后重试`,
      );
    }
  }
}
