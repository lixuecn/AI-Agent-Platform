import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, prismaOf, registerUser } from './helpers.js';
import { type Ctx, finish, orderAgent, publish, review, setup } from './acceptance-fixtures.js';

const MASTER = randomBytes(32).toString('base64');
let app: INestApplication;
beforeAll(async () => {
  ({ app } = await createTestApp({ CREDENTIALS_MASTER_KEY: MASTER }));
});
afterAll(() => app.close());

let c: Ctx;
let k = 0;
const key = () => `rate-key-${Date.now()}-${(k += 1)}`;
beforeEach(async () => {
  c = await setup(app, 'rate');
});
const db = () => prismaOf(app);
const http = () => request(app.getHttpServer());

/** 完成并验收的任务 */
async function completed(agentId: string) {
  const { jobId, runId } = await orderAgent(c, agentId, 200);
  await finish(c, runId);
  const r = await review(c.user, jobId, { decision: 'accept' }, key());
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return jobId;
}

const rate = (jobId: string, body: Record<string, unknown>) =>
  c.user.post(`/api/v1/jobs/${jobId}/ratings`).send(body);

describe('16 REQ-005 评价', () => {
  it('完成前不能评价；未服务过的服务 403；提交与重复提交为更新；30 天后不能修改', async () => {
    const agentId = await publish(c, 100);
    const other = await publish(c, 50, { name: '未参与的服务' });
    const { jobId, runId } = await orderAgent(c, agentId, 200);
    await finish(c, runId);
    const early = await rate(jobId, { agentId, rating: 5 });
    expect(early.status).toBe(409);
    expect((await review(c.user, jobId, { decision: 'accept' }, key())).status).toBe(200);

    const list = await c.user.agent.get(`/api/v1/jobs/${jobId}/ratings`);
    expect(list.status).toBe(200);
    expect(list.body).toEqual([
      expect.objectContaining({ agentId, reviewId: null, rating: null, canEdit: true }),
    ]);

    const forbidden = await rate(jobId, { agentId: other, rating: 5 });
    expect(forbidden.status).toBe(403);
    const bad = await rate(jobId, { agentId, rating: 6 });
    expect(bad.status).toBe(400);

    const first = await rate(jobId, { agentId, rating: 4, comment: '<b>不错</b>' });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toMatchObject({ agentId, rating: 4, comment: '<b>不错</b>', canEdit: true });
    const second = await rate(jobId, { agentId, rating: 5, comment: '很好' });
    expect(second.status).toBe(200);
    expect(second.body.reviewId).toBe(first.body.reviewId);
    expect(await db().agentReview.count({ where: { jobId } })).toBe(1);
    expect(
      await db().agentReview.findUniqueOrThrow({ where: { id: first.body.reviewId } }),
    ).toMatchObject({ rating: 5, comment: '很好', counted: true });

    // 30 天后不能修改
    await db().agentReview.update({
      where: { id: first.body.reviewId },
      data: { createdAt: new Date(Date.now() - 31 * 24 * 3600_000) },
    });
    const late = await rate(jobId, { agentId, rating: 1 });
    expect(late.status).toBe(409);

    // 他人不能查看或评价
    const stranger = await registerUser(app, `rs-${Date.now()}@example.com`);
    expect((await stranger.agent.get(`/api/v1/jobs/${jobId}/ratings`)).status).toBe(404);
    expect(
      (await stranger.post(`/api/v1/jobs/${jobId}/ratings`).send({ agentId, rating: 1 })).status,
    ).toBe(404);
  });

  it('防刷：同一用户对同一服务 24 小时内的多条评价只有第一条计入评分', async () => {
    const agentId = await publish(c, 100);
    const j1 = await completed(agentId);
    const j2 = await completed(agentId);
    expect((await rate(j1, { agentId, rating: 5 })).status).toBe(200);
    expect((await rate(j2, { agentId, rating: 1 })).status).toBe(200);
    const rows = await db().agentReview.findMany({
      where: { agentId },
      orderBy: { createdAt: 'asc' },
    });
    expect(rows.map((r) => [r.jobId, r.counted])).toEqual([
      [j1, true],
      [j2, false],
    ]);
  });

  it('被拒绝重做的旧 Run 不算交付：只能评价被验收的 Run 中交付的服务', async () => {
    const agentId = await publish(c, 100);
    const { jobId, runId } = await orderAgent(c, agentId, 200);
    await finish(c, runId);
    await review(c.user, jobId, { decision: 'reject', reason: '成果与需求不符，需要重做' }, key());
    const r = await c.user
      .post(`/api/v1/jobs/${jobId}/redo`)
      .set('Idempotency-Key', key())
      .send({ runId, heldCredits: 110 });
    expect(r.status).toBe(202);
    // 新 Run 失败：单服务任务无部分交付 → 任务失败，不能评价
    await finish(c, r.body.runId, 'fail', []);
    expect((await db().job.findUniqueOrThrow({ where: { id: jobId } })).status).toBe('FAILED');
    const list = await c.user.agent.get(`/api/v1/jobs/${jobId}/ratings`);
    expect(list.body).toEqual([]);
  });

  it('举报：登录用户可举报，同一用户重复举报只记一次；游客 401', async () => {
    const agentId = await publish(c, 100);
    const jobId = await completed(agentId);
    const r = await rate(jobId, { agentId, rating: 2, comment: '一般' });
    const id = r.body.reviewId as string;
    const reporter = await registerUser(app, `rp-${Date.now()}@example.com`);
    for (let i = 0; i < 2; i += 1) {
      const res = await reporter.post(`/api/v1/reviews/${id}/report`).send({ reason: '内容不实' });
      expect(res.status).toBe(204);
    }
    expect(await db().reviewReport.count({ where: { reviewId: id } })).toBe(1);
    expect((await http().post(`/api/v1/reviews/${id}/report`).send({ reason: 'x' })).status).toBe(
      401,
    );
    expect(
      (await reporter.post(`/api/v1/reviews/${randomUuid()}/report`).send({ reason: '内容不实' }))
        .status,
    ).toBe(404);
  });
});

function randomUuid() {
  return '00000000-0000-4000-8000-000000000000';
}

describe('16 REQ-006 评分统计与市场展示', () => {
  const stat = (agentId: string, o: Record<string, unknown>) =>
    db().agentRatingStat.create({
      data: { agentId, windowDays: 90, refreshedAt: new Date(), ...o },
    });

  it('公开评价分页：不含任务内容、昵称脱敏；样本 < 3 显示暂无可信评分；隐藏的评价不展示', async () => {
    const agentId = await publish(c, 100);
    const jobs = [];
    for (let i = 0; i < 3; i += 1) jobs.push(await completed(agentId));
    for (const [i, j] of jobs.entries())
      expect((await rate(j, { agentId, rating: 3 + i, comment: `评价 ${i}` })).status).toBe(200);
    await stat(agentId, { avgRating: 4, sampleCount: 2 });

    const p1 = await http().get(`/api/v1/agents/${agentId}/reviews?limit=2`);
    expect(p1.status).toBe(200);
    expect(p1.body.stats).toMatchObject({
      value: null,
      sampleCount: 2,
      trusted: false,
      windowDays: 90,
    });
    expect(p1.body.items).toHaveLength(2);
    expect(p1.body.items[0]).toEqual({
      id: expect.any(String),
      rating: 5,
      comment: '评价 2',
      reviewerName: expect.any(String),
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    });
    expect(JSON.stringify(p1.body)).not.toContain('新品');
    const p2 = await http().get(
      `/api/v1/agents/${agentId}/reviews?limit=2&cursor=${p1.body.nextCursor}`,
    );
    expect(p2.body.items.map((x: { comment: string }) => x.comment)).toEqual(['评价 0']);
    expect(p2.body.nextCursor).toBeNull();
    const bad = await http().get(`/api/v1/agents/${agentId}/reviews?cursor=abc`);
    expect(bad.status).toBe(400);

    await db().agentReview.updateMany({ where: { comment: '评价 0' }, data: { status: 'HIDDEN' } });
    const after = await http().get(`/api/v1/agents/${agentId}/reviews`);
    expect(after.body.items).toHaveLength(2);

    // 详情含第一页评价与评分摘要
    await db().agentRatingStat.update({
      where: { agentId },
      data: { sampleCount: 3, avgRating: 4 },
    });
    const detail = await http().get(`/api/v1/agents/${agentId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.rating).toEqual({ value: 4, sampleCount: 3, trusted: true, windowDays: 90 });
    expect(detail.body.reviews.items).toHaveLength(2);
    expect(detail.body.reviews.stats.refreshedAt).toEqual(expect.any(String));

    // 不可发现的服务 404
    await db().agent.update({ where: { id: agentId }, data: { status: 'PAUSED' } });
    expect((await http().get(`/api/v1/agents/${agentId}/reviews`)).status).toBe(404);
  });

  it('市场：卡片带评分；按评分排序（不可信排最后）与推荐排序（质量分）；游标分页不重不漏', async () => {
    const a = await publish(c, 10, { name: '服务 A' });
    const b = await publish(c, 10, { name: '服务 B' });
    const d = await publish(c, 10, { name: '服务 D' });
    const e = await publish(c, 10, { name: '服务 E' });
    await stat(a, { avgRating: 4.5, sampleCount: 10, quality: 0.6 });
    await stat(b, { avgRating: 5, sampleCount: 2, quality: 0.9 });
    await stat(d, { avgRating: 3.2, sampleCount: 4, quality: 0.2 });
    // e 没有统计：质量取中性 0.5

    const byRating = await http().get('/api/v1/agents?sort=rating&limit=50');
    expect(byRating.status).toBe(200);
    const ids = byRating.body.items.map((x: { id: string }) => x.id);
    expect(ids.indexOf(a)).toBeLessThan(ids.indexOf(d));
    expect(ids.indexOf(d)).toBeLessThan(ids.indexOf(b));
    expect(byRating.body.items.find((x: { id: string }) => x.id === a).rating).toEqual({
      value: 4.5,
      sampleCount: 10,
      trusted: true,
      windowDays: 90,
    });
    expect(byRating.body.items.find((x: { id: string }) => x.id === b).rating).toMatchObject({
      value: null,
      sampleCount: 2,
      trusted: false,
    });

    const rec = await http().get('/api/v1/agents?sort=recommended&limit=50');
    const r = rec.body.items.map((x: { id: string }) => x.id);
    expect([r.indexOf(b), r.indexOf(a), r.indexOf(e), r.indexOf(d)]).toEqual(
      [...[r.indexOf(b), r.indexOf(a), r.indexOf(e), r.indexOf(d)]].sort((x, y) => x - y),
    );

    // 每页 1 条逐页翻：顺序与一次取完相同
    for (const sort of ['rating', 'recommended']) {
      const all = (await http().get(`/api/v1/agents?sort=${sort}&limit=50`)).body.items.map(
        (x: { id: string }) => x.id,
      );
      const paged: string[] = [];
      let cursor: string | null = null;
      do {
        const res: request.Response = await http().get(
          `/api/v1/agents?sort=${sort}&limit=1${cursor ? `&cursor=${cursor}` : ''}`,
        );
        expect(res.status).toBe(200);
        paged.push(...res.body.items.map((x: { id: string }) => x.id));
        cursor = res.body.nextCursor;
      } while (cursor);
      expect(paged).toEqual(all);
    }
    // 游标与排序不匹配 → 400
    const p = await http().get('/api/v1/agents?sort=rating&limit=1');
    expect(
      (await http().get(`/api/v1/agents?sort=recommended&cursor=${p.body.nextCursor}`)).status,
    ).toBe(400);
  });

  it('热门服务：按近 30 天验收通过次数倒序，相同按发布时间补齐', async () => {
    const a = await publish(c, 10, { name: '热门 A' });
    const b = await publish(c, 10, { name: '热门 B' });
    await stat(a, { accepted30d: 1 });
    await stat(b, { accepted30d: 5 });
    const res = await http().get('/api/v1/market/featured');
    expect(res.status).toBe(200);
    const ids = res.body.items.map((x: { id: string }) => x.id);
    expect(ids.slice(0, 2)).toEqual([b, a]);
  });
});
