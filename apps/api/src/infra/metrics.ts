import { createServer, type Server } from 'node:http';
import {
  Inject,
  Injectable,
  type OnModuleDestroy,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { Request, Response, NextFunction } from 'express';
import { DashboardService } from '../dashboard/dashboard.service.js';
import { ENV, type Env } from '../config/env.js';
import { PrismaService } from './prisma.service.js';

const bounds = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, Infinity];

@Injectable()
export class Metrics implements OnApplicationBootstrap, OnModuleDestroy {
  private server?: Server;
  private sse = 0;
  private disconnected = 0;
  private sum = 0;
  private readonly buckets = bounds.map(() => 0);
  private readonly requests = new Map<number, number>();
  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly prisma: PrismaService,
    private readonly moduleRef: ModuleRef,
  ) {}

  /**
   * 队列积压（19 CR B-I03）：复用 17 工作台的口径——最老等待按任务实际进入等待的时刻（事件流）计算，
   * 计划延迟、重试退避期间不计入；按需取 DashboardService，避免基础模块依赖业务模块。
   * Redis 未就绪或超时时不输出队列样本（抓取本身仍成功）。
   */
  private async queueLines(): Promise<string[]> {
    const dashboard = this.moduleRef.get(DashboardService, { strict: false });
    const queues = await dashboard.backlog().catch(() => null);
    return (queues ?? []).flatMap((q) => [
      'studio_queue_depth{queue="' + q.name + '"} ' + q.waiting,
      'studio_queue_oldest_seconds{queue="' + q.name + '"} ' + (q.oldestWaitMs ?? 0) / 1000,
    ]);
  }

  streamOpened() {
    this.sse++;
    return () => {
      this.sse--;
      this.disconnected++;
    };
  }

  readonly observe = (_req: Request, res: Response, next: NextFunction) => {
    const start = performance.now();
    res.once('finish', () => {
      const code = res.statusCode;
      this.requests.set(code, (this.requests.get(code) ?? 0) + 1);
      // 长连接时长不混入普通 HTTP 延迟。
      if (String(res.getHeader('Content-Type')).startsWith('text/event-stream')) return;
      const seconds = (performance.now() - start) / 1000;
      this.sum += seconds;
      bounds.forEach((b, i) => {
        if (seconds <= b) this.buckets[i]!++;
      });
    });
    next();
  };

  async render() {
    const db = this.prisma.client;
    const since = new Date(Date.now() - 300000);
    const [
      leases,
      health,
      invocations,
      pending,
      failed,
      rejected,
      diffs,
      auth,
      offline,
      jobs,
      queues,
    ] = await Promise.all([
      db.serviceLease.count({ where: { status: { not: 'RELEASED' } } }),
      db.agentHealthCheck.groupBy({
        by: ['ok'],
        where: { observedAt: { gte: since } },
        _count: true,
      }),
      db.agentInvocation.groupBy({
        by: ['status'],
        where: { updatedAt: { gte: since }, status: { in: ['SUCCEEDED', 'FAILED', 'UNKNOWN'] } },
        _count: true,
      }),
      db.outboxEvent.count({ where: { status: 'PENDING' } }),
      db.outboxEvent.count({ where: { status: 'FAILED' } }),
      db.artifact.count({ where: { scanStatus: 'REJECTED' } }),
      db.reconcileAlert.count({ where: { createdAt: { gte: since } } }),
      db.invocationAttempt.count({
        where: { statusCode: { in: [401, 403] }, startedAt: { gte: since } },
      }),
      db.agentHealthState.count({ where: { status: 'OFFLINE' } }),
      db.job.count({ where: { createdAt: { gte: since } } }),
      this.queueLines(),
    ]);
    const total = invocations.reduce((n, i) => n + i._count, 0);
    const checks = health.reduce((n, h) => n + h._count, 0);
    const values = {
      jobs_5m: jobs,
      leases_active: leases,
      outbox_pending: pending,
      outbox_failed: failed,
      agent_health_success_ratio: checks ? (health.find((h) => h.ok)?._count ?? 0) / checks : NaN,
      invocation_error_ratio: total
        ? (invocations.find((i) => i.status === 'FAILED')?._count ?? 0) / total
        : NaN,
      invocation_unknown_ratio: total
        ? (invocations.find((i) => i.status === 'UNKNOWN')?._count ?? 0) / total
        : NaN,
      artifacts_rejected: rejected,
      reconcile_diffs_5m: diffs,
      // 仅同步调用阶段（调用记录上的 401/403）；告警按 Worker 的 studio_credential_rejections_total（含状态查询）
      credential_rejections_5m: auth,
      agents_offline: offline,
      sse_connections: this.sse,
    };
    return [
      ...Object.entries(values).map(([key, value]) => 'studio_' + key + ' ' + value),
      ...queues,
      '# TYPE studio_sse_disconnects_total counter',
      'studio_sse_disconnects_total ' + this.disconnected,
      '# TYPE studio_http_requests_total counter',
      ...Array.from(
        this.requests,
        ([code, n]) => 'studio_http_requests_total{code="' + code + '"} ' + n,
      ),
      '# TYPE studio_http_duration_seconds histogram',
      ...bounds.map(
        (b, i) =>
          'studio_http_duration_seconds_bucket{le="' +
          (Number.isFinite(b) ? b : '+Inf') +
          '"} ' +
          this.buckets[i],
      ),
      'studio_http_duration_seconds_count ' + this.buckets.at(-1),
      'studio_http_duration_seconds_sum ' + this.sum,
      '',
    ].join('\n');
  }

  async onApplicationBootstrap() {
    if (!this.env.METRICS_PORT) return;
    const server = (this.server = createServer((req, res) => {
      if (req.url !== '/metrics' || req.method !== 'GET') return res.writeHead(404).end();
      void this.render().then(
        (body) => res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' }).end(body),
        () => res.writeHead(503).end(),
      );
    }));
    await new Promise<void>((resolve, reject) =>
      server.once('error', reject).listen(this.env.METRICS_PORT, () => resolve()),
    );
  }
  onModuleDestroy() {
    this.server?.close();
  }
}
