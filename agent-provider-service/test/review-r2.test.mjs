import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { openStore } from '../src/jobs/store.mjs';
import { validateImage } from '../src/model-adapters/image-validate.mjs';
import { mockPng } from '../src/model-adapters/png.mjs';
import { createOpenAICompatibleAdapter } from '../src/model-adapters/openai-compatible.mjs';
import { get, invocation, post, startService, waitTerminal } from './helpers.mjs';

/** 05 Codex 回归第 1 轮：已付费阶段持久化、过期执行与清理。 */

const liveCfg = {
  provider: 'openai-compatible',
  baseUrl: 'https://model.example.com/v1',
  apiKey: 'sk-test-key-0123456789',
  textModel: 'text-x',
  imageModel: 'dall-e-3',
  timeoutMs: 60_000,
  imageDownloadHosts: ['cdn.example.com'],
};

function urlImageAdapter(downloadImpl) {
  const counter = { generations: 0 };
  const fetchImpl = async () => {
    counter.generations += 1;
    return Response.json({ data: [{ url: 'https://cdn.example.com/a.png' }] });
  };
  return { counter, adapter: createOpenAICompatibleAdapter(liveCfg, { fetchImpl, downloadImpl }) };
}

async function waitFor(cond, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const hangingDownload = (_url, { signal }) =>
  new Promise((_r, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
  );

describe('05 CR 回归 R1：已付费阶段', () => {
  it('下载期间服务关停：记为不可重试失败；重启后不重新生成', async () => {
    const { counter, adapter } = urlImageAdapter(hangingDownload);
    const first = await startService({ adapter });
    const req = invocation({ prompt: '关停' });
    const acc = await post(`${first.url}/agents/image/tasks`, req);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(counter.generations, 1);
    await first.close();

    const { counter: c2, adapter: a2 } = urlImageAdapter(async () => new Response('x'));
    const second = await startService({ dataDir: first.dir, adapter: a2 });
    try {
      const status = await waitTerminal(
        `${second.url}/agents/image/tasks/${acc.body.externalTaskId}`,
      );
      assert.equal(status.body.status, 'FAILED');
      assert.equal(status.body.error.code, 'MODEL_OUTPUT_UNAVAILABLE');
      assert.equal(status.body.error.retryable, false);
      await post(`${second.url}/agents/image/tasks`, req);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(c2.generations, 0);
    } finally {
      await second.close();
    }
  });

  it('进程崩溃遗留的已付费 RUNNING 任务：启动时记为不可重试失败，不重新生成', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'provider-'));
    const store = openStore(dir);
    const { row } = store.reserve({
      invocationId: 'inv_crash',
      capability: 'image',
      digest: 'd',
      input: { prompt: 'x', size: '1024x1024' },
      timeoutSeconds: 60,
      initialStatus: 'ACCEPTED',
    });
    assert.equal(store.setStatus('inv_crash', row.attempt, 'RUNNING'), true);
    assert.equal(store.markPaid('inv_crash', row.attempt), true);
    store.close();

    const { counter, adapter } = urlImageAdapter(async () => new Response('x'));
    const svc = await startService({ dataDir: dir, adapter });
    try {
      const status = await waitTerminal(`${svc.url}/agents/image/tasks/${row.external_task_id}`);
      assert.equal(status.body.status, 'FAILED');
      assert.equal(status.body.error.retryable, false);
      assert.equal(counter.generations, 0);
    } finally {
      await svc.close();
    }
  });

  it('结果提交与失败记录都暂时写不进去：保留文件持续补写，数据库恢复后无需重启即成功；不重新生成', async () => {
    let generations = 0;
    const adapter = {
      mode: 'mock',
      generateText: async () => ({ text: '' }),
      async generateImage(task) {
        generations += 1;
        task.onPaid?.();
        return { data: mockPng('commit') };
      },
    };
    const svc = await startService({ adapter });
    const { store } = svc.app;
    const real = { succeed: store.succeed, fail: store.fail };
    const down = () => {
      throw new Error('database is locked');
    };
    store.succeed = down;
    store.fail = down;
    try {
      const req = invocation({ prompt: '提交失败' });
      const acc = await post(`${svc.url}/agents/image/tasks`, req);
      const statusUrl = `${svc.url}/agents/image/tasks/${acc.body.externalTaskId}`;
      await waitFor(() => svc.app.runner.pendingWriteCount() === 1);
      assert.equal((await get(statusUrl)).body.status, 'RUNNING');
      assert.equal(readdirSync(path.join(svc.dir, 'artifacts')).length, 1); // 文件保留
      // 数据库恢复：补写成功
      store.succeed = real.succeed;
      store.fail = real.fail;
      svc.app.runner.flushPending();
      const done = await get(statusUrl);
      assert.equal(done.body.status, 'SUCCEEDED');
      assert.equal((await fetch(done.body.output.artifacts[0].url)).status, 200);
      assert.equal(svc.app.runner.pendingWriteCount(), 0);
      await post(`${svc.url}/agents/image/tasks`, req);
      assert.equal(generations, 1);
    } finally {
      Object.assign(store, real);
      await svc.close();
    }
  });

  it('已付费标记暂时写不进去：转入补写，持久化后重启不重新生成', async () => {
    const { counter, adapter } = urlImageAdapter(hangingDownload);
    const first = await startService({ adapter });
    const { store } = first.app;
    const realMark = store.markPaid;
    let failures = 6; // 同步 3 次 + 补写前的 3 次重试
    store.markPaid = (...args) => {
      if (failures-- > 0) throw new Error('database is locked');
      return realMark(...args);
    };
    let acc;
    try {
      acc = await post(`${first.url}/agents/image/tasks`, invocation({ prompt: '标记失败' }));
      await waitFor(() => first.app.runner.pendingWriteCount() === 1, 5000);
      first.app.runner.flushPending();
      assert.equal(first.app.runner.pendingWriteCount(), 0);
      assert.equal(store.getByTask(acc.body.externalTaskId).paid, 1);
    } finally {
      store.markPaid = realMark;
      await first.close();
    }

    const { counter: c2, adapter: a2 } = urlImageAdapter(async () => new Response('x'));
    const second = await startService({ dataDir: first.dir, adapter: a2 });
    try {
      const status = await waitTerminal(
        `${second.url}/agents/image/tasks/${acc.body.externalTaskId}`,
      );
      assert.equal(status.body.error.retryable, false);
      assert.equal(counter.generations + c2.generations, 1);
    } finally {
      await second.close();
    }
  });
});

describe('05 CR 回归 R2：图片完整性校验', () => {
  const SAMPLE = {
    jpeg: Buffer.from(
      '/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAACKADAAQAAAABAAAACAAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgACAAIAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAf/aAAwDAQACEQMRAD8AKKKKAP/Z',
      'base64',
    ),
    lossy: Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64'),
    lossless: Buffer.from('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==', 'base64'),
    alpha: Buffer.from(
      'UklGRkoAAABXRUJQVlA4WAoAAAAQAAAAAAAAAAAAQUxQSAwAAAARBxAR/Q9ERP8DAABWUDggGAAAABQBAJ0BKgEAAQAAAP4AAA3AAP7mtQAAAA==',
      'base64',
    ),
  };

  it('合法的 PNG、JPEG、WebP（有损、无损、VP8X+Alpha）通过并返回尺寸', () => {
    assert.deepEqual(validateImage(mockPng('ok', 64)), {
      mimeType: 'image/png',
      ext: 'png',
      width: 64,
      height: 64,
    });
    assert.equal(validateImage(SAMPLE.jpeg)?.width, 8);
    for (const k of ['lossy', 'lossless', 'alpha'])
      assert.equal(validateImage(SAMPLE[k])?.ext, 'webp', k);
  });

  it('截断或损坏的图片被拒绝', () => {
    const png = mockPng('bad', 32);
    const badCrc = Buffer.from(png);
    badCrc[40] ^= 0xff;
    const bad = [
      ['只有 JPEG 文件头', Buffer.from([0xff, 0xd8, 0xff])],
      ['JPEG 截掉 EOI 与扫描数据', SAMPLE.jpeg.subarray(0, SAMPLE.jpeg.length - 40)],
      ['PNG 截断', png.subarray(0, png.length - 20)],
      ['PNG CRC 错误', badCrc],
      ['PNG 签名 + 部分 IHDR', Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')],
      ['WebP 只有 RIFF 头', SAMPLE.lossy.subarray(0, 16)],
      ['WebP 长度不一致', Buffer.concat([SAMPLE.lossy, Buffer.alloc(4)])],
      ['不是图片', Buffer.from('hello')],
    ];
    for (const [name, buf] of bad) assert.equal(validateImage(buf), null, name);
  });

  it('live 适配器拒绝损坏图片：INVALID_MODEL_OUTPUT 不可重试', async () => {
    const fetchImpl = async () =>
      Response.json({ data: [{ b64_json: Buffer.from([0xff, 0xd8, 0xff]).toString('base64') }] });
    const adapter = createOpenAICompatibleAdapter(liveCfg, { fetchImpl });
    await assert.rejects(
      adapter.generateImage({
        prompt: 'x',
        size: '1024x1024',
        signal: new AbortController().signal,
      }),
      (e) => e.code === 'INVALID_MODEL_OUTPUT' && e.retryable === false,
    );
  });
});

describe('05 CR 回归 R1：过期执行与清理', () => {
  it('过期的 attempt 不能覆盖重新执行后的结果', () => {
    const store = openStore(mkdtempSync(path.join(os.tmpdir(), 'provider-')));
    try {
      const base = {
        invocationId: 'inv_a',
        capability: 'copywriter',
        digest: 'd',
        input: {},
        timeoutSeconds: 60,
        initialStatus: 'RUNNING',
      };
      const { row } = store.reserve(base);
      store.fail('inv_a', row.attempt, {
        httpStatus: 503,
        error: { code: 'MODEL_UNAVAILABLE', message: 'x', retryable: true },
      });
      const again = store.reserve(base);
      assert.equal(again.kind, 'new');
      assert.equal(again.row.attempt, row.attempt + 1);
      assert.equal(
        store.succeed('inv_a', row.attempt, {
          httpStatus: 200,
          output: { text: 'old', artifacts: [] },
        }),
        false,
      );
      assert.equal(
        store.succeed('inv_a', again.row.attempt, {
          httpStatus: 200,
          output: { text: 'new', artifacts: [] },
        }),
        true,
      );
      assert.equal(JSON.parse(store.get('inv_a').output_json).text, 'new');
      // 终态后不能再被改写
      assert.equal(
        store.fail('inv_a', again.row.attempt, {
          httpStatus: 500,
          error: { code: 'X', message: 'x', retryable: false },
        }),
        false,
      );
    } finally {
      store.close();
    }
  });

  it('清理只删除终态记录，执行中的任务保留', async () => {
    const svc = await startService({ adapter: urlImageAdapter(hangingDownload).adapter });
    try {
      const acc = await post(`${svc.url}/agents/image/tasks`, invocation({ prompt: '运行中' }));
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(svc.app.purge(Date.now() + 60_000), 0);
      assert.equal(
        (await get(`${svc.url}/agents/image/tasks/${acc.body.externalTaskId}`)).body.status,
        'RUNNING',
      );
    } finally {
      await svc.close();
    }
  });
});
