import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, statSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SafeHttpClient, SECURE_POLICY } from '@agent-studio/agent-gateway';
import { createPrismaClient, resetDatabase, runs } from '@agent-studio/database';
import { ArtifactRetryLater, ingestArtifacts } from '../src/execution/artifacts';
import type { ExecDeps } from '../src/execution/deps';
import { dispatchNode } from '../src/execution/dispatch';
import { recoverOnce } from '../src/execution/recovery';
import { pollInvocation } from '../src/execution/status';
import {
  acceptJob,
  asyncAccepted,
  makeDeps,
  publishAgent,
  startStub,
  stateOf,
  type StubRequest,
  taskStatus,
} from './exec-fixtures';

/** 合法的 1×1 PNG。 */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const MD = '# 标题\n\n正文 <script>alert(1)</script>';

const db = createPrismaClient(process.env.DATABASE_URL_TEST!);
let stub: Awaited<ReturnType<typeof startStub>>;
let deps: ExecDeps;
let storageDir: string;
let files: http.Server;
let fileBase: string;
/** 每个路径被请求的次数 */
const hits = new Map<string, number>();
/** /flaky.png 前几次返回 503 */
let flakyFailures = 0;

beforeAll(async () => {
  stub = await startStub();
  storageDir = mkdtempSync(path.join(os.tmpdir(), 'worker-artifacts-'));
  deps = makeDeps(db, storageDir);
  files = http.createServer((req, res) => {
    const p = (req.url ?? '').split('?')[0]!;
    const n = (hits.get(p) ?? 0) + 1;
    hits.set(p, n);
    const send = (body: Buffer | string, type = 'application/octet-stream') => {
      res.writeHead(200, { 'content-type': type });
      res.end(body);
    };
    if (p === '/cat.png') return send(PNG, 'image/png');
    if (p === '/note.md') return send(MD, 'text/markdown');
    if (p === '/fake.png') return send('<!DOCTYPE html><html><script>alert(1)</script></html>');
    if (p === '/big.bin') return send(Buffer.alloc(20 * 1024 * 1024 + 1, 1));
    if (p === '/flaky.png' && n > flakyFailures) return send(PNG, 'image/png');
    if (p === '/once.png' && n === 1) return send(PNG, 'image/png');
    if (p === '/once.png') {
      res.writeHead(404);
      return res.end();
    }
    if (p === '/slow.png') {
      setTimeout(() => send(PNG, 'image/png'), 400);
      return;
    }
    res.writeHead(p === '/gone.png' ? 404 : 503);
    res.end();
  });
  await new Promise<void>((r) => files.listen(0, '127.0.0.1', r));
  fileBase = `http://127.0.0.1:${(files.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await stub.close();
  files.closeAllConnections();
  await new Promise<void>((r) => files.close(() => r()));
  await db.$disconnect();
});
beforeEach(async () => {
  await resetDatabase(db);
  stub.requests.length = 0;
  hits.clear();
  flakyFailures = 0;
});

type Decl = { type: string; mimeType: string; url: string; name?: string };
const png = (file = 'cat.png', name?: string): Decl => ({
  type: 'image',
  mimeType: 'image/png',
  url: `${fileBase}/${file}`,
  ...(name ? { name } : {}),
});
const md = (): Decl => ({
  type: 'text',
  mimeType: 'text/markdown',
  url: `${fileBase}/note.md`,
  name: '../../etc/报告.md',
});
const syncWith = (req: StubRequest, artifacts: Decl[]) => ({
  status: 200,
  json: {
    protocolVersion: 'marketplace-http-v1',
    invocationId: req.body!.invocationId,
    status: 'SUCCEEDED',
    output: { text: '已生成', artifacts },
  },
});
const eventsOf = async (runId: string) =>
  (await db.runEvent.findMany({ where: { runId }, orderBy: { seq: 'asc' } })).map((e) => e.type);
const artifactsOf = (nodeRunId: string) =>
  db.artifact.findMany({ where: { nodeRunId }, orderBy: { ordinal: 'asc' } });
/** 存储目录中的对象文件数 */
function storedObjects(dir = storageDir): number {
  let n = 0;
  for (const f of readdirSync(dir)) {
    const full = path.join(dir, f);
    n += statSync(full).isDirectory() ? storedObjects(full) : 1;
  }
  return n;
}

async function runWith(artifacts: Decl[]) {
  const a = await publishAgent(db, stub.base);
  const ids = await acceptJob(db, a);
  stub.set((req) => syncWith(req, artifacts));
  const r = await dispatchNode(deps, ids.nodeRunId);
  return { a, ids, r };
}

describe('14 REQ-001 产物入库', () => {
  it('调用成功后节点保持执行中、产物不可见；入库后 sha256 一致、节点与 Run 成功、冻结保持', async () => {
    const before = storedObjects();
    const { ids, r } = await runWith([png(), md()]);
    expect(r).toBe('processing');
    let s = await stateOf(db, ids);
    expect(s.inv?.status).toBe('SUCCEEDED');
    expect(s.lease?.status).toBe('RELEASED');
    expect(s.node.status).toBe('RUNNING');
    expect(s.node.outputText).toBe('已生成');
    expect(s.run.status).toBe('RUNNING');
    expect(s.job.status).toBe('RUNNING');
    const pending = await artifactsOf(ids.nodeRunId);
    expect(pending.map((x) => [x.ordinal, x.scanStatus, x.name])).toEqual([
      [0, 'PENDING', 'artifact-1.png'],
      [1, 'PENDING', '报告.md'],
    ]);
    expect(pending[0]!.ownerId).toBe(ids.ownerId);
    expect(await eventsOf(ids.runId)).toContain('node.artifacts_processing');
    expect(
      await db.outboxEvent.count({
        where: { topic: 'artifact-ingest', dedupKey: `artifact:${ids.nodeRunId}` },
      }),
    ).toBe(1);

    expect(await ingestArtifacts(deps, ids.nodeRunId)).toBe('succeeded');
    const done = await artifactsOf(ids.nodeRunId);
    expect(done.map((x) => x.scanStatus)).toEqual(['CLEAN', 'CLEAN']);
    expect(done[0]).toMatchObject({
      mimeType: 'image/png',
      size: PNG.length,
      width: 1,
      height: 1,
      sha256: createHash('sha256').update(PNG).digest('hex'),
    });
    expect(done[0]!.storageKey).toMatch(/^artifacts\/\d{4}\/\d{2}\/[0-9a-f-]{36}$/);
    const body = await deps.storage.get(done[1]!.storageKey!);
    const chunks: Buffer[] = [];
    for await (const c of body) chunks.push(c as Buffer);
    expect(Buffer.concat(chunks).toString('utf8')).toBe(MD);
    expect(storedObjects() - before).toBe(2);

    s = await stateOf(db, ids);
    expect(s.node.status).toBe('SUCCEEDED');
    expect(s.run.status).toBe('SUCCEEDED');
    expect(s.job.status).toBe('REVIEWING');
    expect(s.hold.status).toBe('HELD');
    const types = await eventsOf(ids.runId);
    expect(types.slice(-4)).toEqual([
      'artifact.created',
      'artifact.created',
      'node.completed',
      'run.succeeded',
    ]);
    const created = await db.runEvent.findMany({
      where: { runId: ids.runId, type: 'artifact.created' },
    });
    expect(created.map((e) => (e.payload as { artifactId: string }).artifactId)).toEqual(
      done.map((x) => x.id),
    );

    // 重复投递：不重复入库、不重复写事件
    expect(await ingestArtifacts(deps, ids.nodeRunId)).toBe('skipped');
    expect(await db.artifact.count()).toBe(2);
    expect(await eventsOf(ids.runId)).toEqual(types);
    expect(storedObjects() - before).toBe(2);
  });

  it('AT-23：指向私网的地址被拒绝（生产策略）：节点失败、Run 失败、冻结全部释放、产物不可见', async () => {
    const secure = { ...deps, client: new SafeHttpClient({ policy: SECURE_POLICY }) };
    const { ids, r } = await runWith([
      { type: 'image', mimeType: 'image/png', url: 'https://10.0.0.8/x.png' },
    ]);
    expect(r).toBe('processing');
    expect(await ingestArtifacts(secure, ids.nodeRunId)).toBe('rejected');
    const [art] = await artifactsOf(ids.nodeRunId);
    expect(art).toMatchObject({
      scanStatus: 'REJECTED',
      rejectCode: 'DOWNLOAD_FAILED',
      storageKey: null,
    });
    const s = await stateOf(db, ids);
    expect(s.node).toMatchObject({ status: 'FAILED', errorCode: 'ARTIFACT_REJECTED' });
    expect(s.run).toMatchObject({ status: 'FAILED', errorCode: 'ARTIFACT_REJECTED' });
    expect(s.job.status).toBe('FAILED');
    expect(s.hold).toMatchObject({ status: 'RELEASED', consumed: 0 });
  });

  it('声明 PNG 实为 HTML：被拒（CONTENT_MISMATCH），同节点其余产物作废、不入库', async () => {
    const before = storedObjects();
    const { ids } = await runWith([png('fake.png'), png()]);
    expect(await ingestArtifacts(deps, ids.nodeRunId)).toBe('rejected');
    const arts = await artifactsOf(ids.nodeRunId);
    expect(arts.map((x) => [x.scanStatus, x.rejectCode])).toEqual([
      ['REJECTED', 'CONTENT_MISMATCH'],
      ['REJECTED', 'NODE_CLOSED'],
    ]);
    expect(hits.get('/cat.png')).toBeUndefined();
    expect(storedObjects()).toBe(before);
    expect((await stateOf(db, ids)).run.status).toBe('FAILED');
  });

  it('超过 20 MB 被拒（TOO_LARGE）', async () => {
    const { ids } = await runWith([png('big.bin')]);
    expect(await ingestArtifacts(deps, ids.nodeRunId)).toBe('rejected');
    expect((await artifactsOf(ids.nodeRunId))[0]!.rejectCode).toBe('TOO_LARGE');
  });

  it('每次调用超过 10 个产物：直接失败、不计费，不写产物记录', async () => {
    const { ids, r } = await runWith(Array.from({ length: 11 }, () => png()));
    expect(r).toBe('failed');
    const s = await stateOf(db, ids);
    expect(s.inv?.status).toBe('SUCCEEDED');
    expect(s.node).toMatchObject({ status: 'FAILED', errorCode: 'ARTIFACT_REJECTED' });
    expect(s.run.status).toBe('FAILED');
    expect(s.hold).toMatchObject({ status: 'RELEASED', consumed: 0 });
    expect(await db.artifact.count()).toBe(0);
  });

  it('REQ-001.03：网络类失败退避重试，第 3 次成功即入库；一直失败则第 3 次后被拒；404 不重试', async () => {
    flakyFailures = 2;
    const { ids } = await runWith([png('flaky.png')]);
    await expect(ingestArtifacts(deps, ids.nodeRunId)).rejects.toBeInstanceOf(ArtifactRetryLater);
    await expect(ingestArtifacts(deps, ids.nodeRunId)).rejects.toBeInstanceOf(ArtifactRetryLater);
    expect(await ingestArtifacts(deps, ids.nodeRunId)).toBe('succeeded');
    expect((await artifactsOf(ids.nodeRunId))[0]).toMatchObject({
      scanStatus: 'CLEAN',
      attempts: 3,
    });

    await resetDatabase(db);
    hits.clear();
    const down = await runWith([png('down.png')]);
    await expect(ingestArtifacts(deps, down.ids.nodeRunId)).rejects.toBeInstanceOf(
      ArtifactRetryLater,
    );
    await expect(ingestArtifacts(deps, down.ids.nodeRunId)).rejects.toBeInstanceOf(
      ArtifactRetryLater,
    );
    expect(await ingestArtifacts(deps, down.ids.nodeRunId)).toBe('rejected');
    expect(hits.get('/down.png')).toBe(3);

    await resetDatabase(db);
    const gone = await runWith([png('gone.png')]);
    expect(await ingestArtifacts(deps, gone.ids.nodeRunId)).toBe('rejected');
  });

  it('产物处理中用户取消：Run 取消、不计费；之后的入库作废，不写入存储', async () => {
    const before = storedObjects();
    const { ids } = await runWith([png()]);
    await db.$transaction(async (tx) => {
      const run = (await runs.lockRun(tx, ids.runId))!;
      await runs.transition(tx, 'run', run.id, 'CANCEL_REQUESTED', {
        cancelRequestedAt: new Date(),
      });
      expect(await runs.cancelRun(tx, { ...run, status: 'CANCEL_REQUESTED' })).toBe('CANCELLED');
    });
    expect(await ingestArtifacts(deps, ids.nodeRunId)).toBe('skipped');
    expect((await artifactsOf(ids.nodeRunId))[0]).toMatchObject({
      scanStatus: 'REJECTED',
      rejectCode: 'NODE_CLOSED',
    });
    expect(hits.get('/cat.png')).toBeUndefined();
    expect(storedObjects()).toBe(before);
    const s = await stateOf(db, ids);
    expect(s.node.status).toBe('CANCELLED');
    expect(s.hold).toMatchObject({ status: 'RELEASED', consumed: 0 });
  });

  it('CR B-03：经取消接口的“取消中”窗口内入库：停止处理、剩余产物作废、按取消收尾，不计费、不留对象', async () => {
    const before = storedObjects();
    const { ids } = await runWith([png('slow.png'), md()]);
    const pending = ingestArtifacts(deps, ids.nodeRunId);
    await new Promise((r) => setTimeout(r, 100));
    // 与 API 取消相同：RUNNING → CANCEL_REQUESTED（不直接收尾）
    await db.$transaction(async (tx) => {
      const run = (await runs.lockRun(tx, ids.runId))!;
      await runs.transition(tx, 'run', run.id, 'CANCEL_REQUESTED', {
        cancelRequestedAt: new Date(),
      });
    });
    expect(await pending).toBe('cancelled');
    const arts = await artifactsOf(ids.nodeRunId);
    expect(arts.map((x) => [x.scanStatus, x.rejectCode])).toEqual([
      ['REJECTED', 'NODE_CLOSED'],
      ['REJECTED', 'NODE_CLOSED'],
    ]);
    expect(hits.get('/note.md')).toBeUndefined();
    expect(storedObjects()).toBe(before);
    const s = await stateOf(db, ids);
    expect(s.run.status).toBe('CANCELLED');
    expect(s.node.status).toBe('CANCELLED');
    expect(s.hold).toMatchObject({ status: 'RELEASED', consumed: 0 });

    // 取消请求在入库开始前已存在：一个都不下载
    await resetDatabase(db);
    hits.clear();
    const again = await runWith([png()]);
    await db.$transaction(async (tx) => {
      await runs.transition(tx, 'run', again.ids.runId, 'CANCEL_REQUESTED', {
        cancelRequestedAt: new Date(),
      });
    });
    expect(await ingestArtifacts(deps, again.ids.nodeRunId)).toBe('cancelled');
    expect(hits.get('/cat.png')).toBeUndefined();
    expect((await stateOf(db, again.ids)).run.status).toBe('CANCELLED');
  });

  it('CR B-02：并发投递时同一产物只有领取者下载；另一方不会以迟到的失败让 Run 失败', async () => {
    const { ids } = await runWith([png('once.png')]);
    const results = await Promise.all([
      ingestArtifacts(deps, ids.nodeRunId),
      ingestArtifacts(deps, ids.nodeRunId),
    ]);
    expect(results.sort()).toEqual(['pending', 'succeeded']);
    expect(hits.get('/once.png')).toBe(1);
    const s = await stateOf(db, ids);
    expect(s.run.status).toBe('SUCCEEDED');
    expect(s.hold.status).toBe('HELD');
  });

  it('CR 第 2 轮 B-01：并发方读到旧次数时认领失败后重新读取；第 2 次下载成功即入库，不会因版本错位被判失败', async () => {
    flakyFailures = 1;
    const { ids } = await runWith([png('flaky.png')]);
    // B 读到 attempts=0 后暂停，期间 A 认领、下载失败（503）、释放认领
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let paused = false;
    const bind = <T extends object>(t: T, k: string | symbol) => {
      const v = (t as Record<string | symbol, unknown>)[k];
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    };
    const artifactB = new Proxy(db.artifact, {
      get: (t, k) =>
        k === 'findFirst'
          ? async (args: Parameters<typeof db.artifact.findFirst>[0]) => {
              const r = await t.findFirst(args);
              if (!paused) {
                paused = true;
                await gate;
              }
              return r;
            }
          : bind(t, k),
    });
    const dbB = new Proxy(db, { get: (t, k) => (k === 'artifact' ? artifactB : bind(t, k)) });
    const pB = ingestArtifacts({ ...deps, db: dbB as typeof db }, ids.nodeRunId);
    await expect.poll(() => paused).toBe(true);
    await expect(ingestArtifacts(deps, ids.nodeRunId)).rejects.toBeInstanceOf(ArtifactRetryLater);
    release();
    expect(await pB).toBe('succeeded');
    expect(hits.get('/flaky.png')).toBe(2);
    expect((await artifactsOf(ids.nodeRunId))[0]).toMatchObject({
      scanStatus: 'CLEAN',
      attempts: 2,
    });
    expect((await stateOf(db, ids)).run.status).toBe('SUCCEEDED');
  });

  it('CR 第 2 轮 S-01：任何路径关闭节点（如恢复器直接取消）时，未入库的产物同事务作废', async () => {
    const { ids } = await runWith([png('cat.png'), md()]);
    await db.$transaction(async (tx) => {
      const run = (await runs.lockRun(tx, ids.runId))!;
      await runs.failRun(tx, run, { errorCode: 'X', message: '失败' });
    });
    const rows = await artifactsOf(ids.nodeRunId);
    expect(rows.map((r) => [r.scanStatus, r.rejectCode])).toEqual([
      ['REJECTED', 'NODE_CLOSED'],
      ['REJECTED', 'NODE_CLOSED'],
    ]);
  });

  it('CR 第 3 轮：第 3 次认领后中断（attempts=3、租约过期）：补投不再下载，产物被拒、Run 失败、冻结释放', async () => {
    const { ids } = await runWith([png('cat.png')]);
    await db.artifact.updateMany({
      where: { nodeRunId: ids.nodeRunId },
      data: { attempts: 3, leaseUntil: new Date(Date.now() - 1000) },
    });
    expect(await ingestArtifacts(deps, ids.nodeRunId)).toBe('rejected');
    expect(hits.get('/cat.png') ?? 0).toBe(0);
    expect((await artifactsOf(ids.nodeRunId))[0]).toMatchObject({
      scanStatus: 'REJECTED',
      rejectCode: 'DOWNLOAD_FAILED',
      attempts: 3,
    });
    const s = await stateOf(db, ids);
    expect(s.run.status).toBe('FAILED');
    expect(s.hold.status).toBe('RELEASED');
  });

  it('CR 第 3 轮：直接取消（cancelRun）时未入库的产物同事务作废', async () => {
    const { ids } = await runWith([png('cat.png')]);
    await db.run.update({ where: { id: ids.runId }, data: { status: 'CANCEL_REQUESTED' } });
    await db.$transaction(async (tx) => {
      const run = (await runs.lockRun(tx, ids.runId))!;
      await runs.cancelRun(tx, run);
      expect(
        (await tx.artifact.findMany({ where: { nodeRunId: ids.nodeRunId } })).map((r) => [
          r.scanStatus,
          r.rejectCode,
        ]),
      ).toEqual([['REJECTED', 'NODE_CLOSED']]);
    });
  });

  it('CR I-06：重复投递与并发消费下，持续失败的地址总下载次数不超过 3，之后被拒', async () => {
    const { ids } = await runWith([png('down.png')]);
    for (let i = 0; i < 4; i++)
      await Promise.allSettled([
        ingestArtifacts(deps, ids.nodeRunId),
        ingestArtifacts(deps, ids.nodeRunId),
      ]);
    expect(hits.get('/down.png')).toBe(3);
    expect((await artifactsOf(ids.nodeRunId))[0]).toMatchObject({
      scanStatus: 'REJECTED',
      rejectCode: 'DOWNLOAD_FAILED',
      attempts: 3,
    });
    expect((await stateOf(db, ids)).run.status).toBe('FAILED');
  });

  it('CR B-01：产物已全部入库但节点未推进（收尾中断）：恢复器补投，补投后完成收尾', async () => {
    const { ids } = await runWith([png()]);
    // 模拟“最后一个产物已 CLEAN、收尾未执行”的中间态
    await db.artifact.updateMany({
      where: { nodeRunId: ids.nodeRunId },
      data: {
        scanStatus: 'CLEAN',
        storageKey: `artifacts/2026/12/${ids.nodeRunId}`,
        mimeType: 'image/png',
        size: PNG.length,
        sha256: 'x',
        ingestedAt: new Date(),
      },
    });
    const old = new Date(Date.now() - 5 * 60_000);
    await db.$executeRaw`UPDATE node_runs SET updated_at = ${old} WHERE id = ${ids.nodeRunId}::uuid`;
    await db.outboxEvent.updateMany({
      where: { topic: 'artifact-ingest' },
      data: { status: 'SENT', createdAt: old },
    });
    expect((await recoverOnce(deps)).reingested).toBe(1);
    expect(await ingestArtifacts(deps, ids.nodeRunId)).toBe('succeeded');
    const s = await stateOf(db, ids);
    expect(s.node.status).toBe('SUCCEEDED');
    expect(s.run.status).toBe('SUCCEEDED');
  });

  it('CR I-07：每个产物入库、调用发出后立即通知（不必等整个任务结束）', async () => {
    const notified: string[] = [];
    const spy = { ...deps, notify: async (runId: string) => void notified.push(runId) };
    const a = await publishAgent(db, stub.base);
    const ids = await acceptJob(db, a);
    stub.set((req) => syncWith(req, [png(), md()]));
    expect(await dispatchNode(spy, ids.nodeRunId)).toBe('processing');
    expect(notified).toEqual([ids.runId]);
    expect(await ingestArtifacts(spy, ids.nodeRunId)).toBe('succeeded');
    expect(notified).toEqual([ids.runId, ids.runId, ids.runId]);
  });

  it('并发重复投递：每个产物只入库一次，输掉条件更新的一方删除自己写入的对象', async () => {
    const before = storedObjects();
    const { ids } = await runWith([png(), md()]);
    const results = await Promise.all([
      ingestArtifacts(deps, ids.nodeRunId),
      ingestArtifacts(deps, ids.nodeRunId),
    ]);
    expect(results).toContain('succeeded');
    expect((await artifactsOf(ids.nodeRunId)).map((x) => x.scanStatus)).toEqual(['CLEAN', 'CLEAN']);
    const types = await eventsOf(ids.runId);
    expect(types.filter((t) => t === 'artifact.created')).toHaveLength(2);
    expect(types.filter((t) => t === 'run.succeeded')).toHaveLength(1);
    expect(storedObjects() - before).toBe(2);
  });

  it('异步调用：轮询到成功结果后产物入库，Run 从等待外部结果到成功', async () => {
    const a = await publishAgent(db, stub.base, { mode: 'async' });
    const ids = await acceptJob(db, a);
    stub.set((req) => asyncAccepted(req));
    expect(await dispatchNode(deps, ids.nodeRunId)).toBe('accepted');
    const inv = (await stateOf(db, ids)).inv!;
    const posted = String(stub.requests.find((q) => q.method === 'POST')!.body!.invocationId);
    stub.set(() => taskStatus(posted, 'SUCCEEDED', { output: { text: '图', artifacts: [png()] } }));
    expect(await pollInvocation(deps, inv.id, 1)).toBe('processing');
    expect((await stateOf(db, ids)).run.status).toBe('WAITING_EXTERNAL');
    expect(await ingestArtifacts(deps, ids.nodeRunId)).toBe('succeeded');
    const s = await stateOf(db, ids);
    expect(s.node.status).toBe('SUCCEEDED');
    expect(s.run.status).toBe('SUCCEEDED');
  });

  it('恢复器补投长时间没有进展的产物入库（最近已有入库任务时不重复补投）', async () => {
    const { ids } = await runWith([png()]);
    expect((await recoverOnce(deps)).reingested).toBe(0);
    const old = new Date(Date.now() - 5 * 60_000);
    await db.artifact.updateMany({ where: { nodeRunId: ids.nodeRunId }, data: { updatedAt: old } });
    await db.$executeRaw`UPDATE artifacts SET updated_at = ${old} WHERE node_run_id = ${ids.nodeRunId}::uuid`;
    await db.outboxEvent.updateMany({
      where: { topic: 'artifact-ingest' },
      data: { status: 'SENT', createdAt: old },
    });
    expect((await recoverOnce(deps)).reingested).toBe(1);
    expect((await recoverOnce(deps)).reingested).toBe(0);
    expect(
      await db.outboxEvent.count({
        where: { dedupKey: { startsWith: `artifact:${ids.nodeRunId}:rec:` } },
      }),
    ).toBe(1);
  });
});
