import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ModelError } from '../src/model-adapters/errors.mjs';
import { createMockAdapter } from '../src/model-adapters/mock.mjs';
import { get, invocation, post, startService, waitTerminal } from './helpers.mjs';

/** 统计调用次数的 mock 适配器；failures 指定前几次调用抛出的错误。 */
function countingAdapter({ textFailures = [], imageFailures = [], imageDelayMs = 50 } = {}) {
  const inner = createMockAdapter({ imageDelayMs });
  const calls = { text: 0, image: 0 };
  return {
    calls,
    mode: 'mock',
    async generateText(task) {
      calls.text += 1;
      const f = textFailures.shift();
      if (f) throw f;
      await new Promise((r) => setTimeout(r, 30));
      return inner.generateText(task);
    },
    async generateImage(task) {
      calls.image += 1;
      const f = imageFailures.shift();
      if (f) throw f;
      return inner.generateImage(task);
    },
  };
}

const transient = () => new ModelError('MODEL_UNAVAILABLE', '模型服务暂时不可用（HTTP 503）', true);

describe('05 REQ-004 幂等与持久化', () => {
  it('同步：同键同输入重放同一结果，只调用一次模型；并发重复请求等待同一次执行', async () => {
    const adapter = countingAdapter();
    const svc = await startService({ adapter });
    try {
      const req = invocation({ prompt: '标语' });
      const [a, b] = await Promise.all([
        post(`${svc.url}/agents/copywriter/tasks`, req),
        post(`${svc.url}/agents/copywriter/tasks`, req),
      ]);
      const c = await post(`${svc.url}/agents/copywriter/tasks`, req);
      assert.equal(a.status, 200);
      assert.deepEqual(b.body, a.body);
      assert.deepEqual(c.body, a.body);
      assert.equal(adapter.calls.text, 1);
    } finally {
      await svc.close();
    }
  });

  it('同键不同输入、不同能力返回 409 IDEMPOTENCY_CONFLICT', async () => {
    const svc = await startService();
    try {
      const req = invocation({ prompt: 'A' });
      assert.equal((await post(`${svc.url}/agents/copywriter/tasks`, req)).status, 200);
      const diff = await post(`${svc.url}/agents/copywriter/tasks`, {
        ...req,
        input: { prompt: 'B' },
      });
      assert.equal(diff.status, 409);
      assert.equal(diff.body.invocationId, req.invocationId);
      assert.deepEqual(diff.body.error, {
        code: 'IDEMPOTENCY_CONFLICT',
        message: '同一 invocationId 已用于不同的输入',
        retryable: false,
      });
      assert.equal(
        (
          await post(`${svc.url}/agents/code/tasks`, {
            ...req,
            input: { prompt: 'A', language: 'go' },
          })
        ).status,
        409,
      );
      // 附件不同同样冲突
      const img = invocation({ prompt: 'cat' });
      assert.equal((await post(`${svc.url}/agents/image/tasks`, img)).status, 202);
      const withAtt = {
        ...img,
        attachments: [{ name: 'a.png', mimeType: 'image/png', url: 'https://x.example.com/a.png' }],
      };
      assert.equal((await post(`${svc.url}/agents/image/tasks`, withAtt)).status, 409);
    } finally {
      await svc.close();
    }
  });

  it('异步：执行中与完成后的重复 POST 返回同一 externalTaskId，只生成一次；可按 invocationId 查询', async () => {
    const adapter = countingAdapter({ imageDelayMs: 150 });
    const svc = await startService({ adapter });
    try {
      const req = invocation({ prompt: '小猫' });
      const first = await post(`${svc.url}/agents/image/tasks`, req);
      const during = await post(`${svc.url}/agents/image/tasks`, req);
      assert.equal(during.status, 202);
      assert.equal(during.body.externalTaskId, first.body.externalTaskId);
      await waitTerminal(`${svc.url}/agents/image/tasks/${first.body.externalTaskId}`);
      const after = await post(`${svc.url}/agents/image/tasks`, req);
      assert.equal(after.body.externalTaskId, first.body.externalTaskId);
      assert.equal(adapter.calls.image, 1);
      const byInv = await get(`${svc.url}/agents/image/tasks?invocationId=${req.invocationId}`);
      assert.equal(byInv.status, 200);
      assert.equal(byInv.body.externalTaskId, first.body.externalTaskId);
      assert.equal(byInv.body.status, 'SUCCEEDED');
      assert.equal(
        (await get(`${svc.url}/agents/image/tasks?invocationId=inv_unknown`)).status,
        404,
      );
    } finally {
      await svc.close();
    }
  });

  it('重启服务后已完成任务仍可查询，产物仍可下载', async () => {
    const first = await startService();
    const req = invocation({ prompt: '持久化' });
    const acc = await post(`${first.url}/agents/image/tasks`, req);
    await waitTerminal(`${first.url}/agents/image/tasks/${acc.body.externalTaskId}`);
    const sync = invocation({ prompt: '同步持久化' });
    const syncRes = await post(`${first.url}/agents/copywriter/tasks`, sync);
    await first.close();

    const second = await startService({ dataDir: first.dir });
    try {
      const status = await get(`${second.url}/agents/image/tasks/${acc.body.externalTaskId}`);
      assert.equal(status.body.status, 'SUCCEEDED');
      assert.equal((await fetch(status.body.output.artifacts[0].url)).status, 200);
      assert.equal(
        (await post(`${second.url}/agents/image/tasks`, req)).body.externalTaskId,
        acc.body.externalTaskId,
      );
      assert.deepEqual(
        (await post(`${second.url}/agents/copywriter/tasks`, sync)).body,
        syncRes.body,
      );
    } finally {
      await second.close();
    }
  });

  it('重启时恢复未完成的异步任务并执行到终态', async () => {
    // 第一个实例的图片生成永不结束，模拟执行中进程退出
    const hanging = {
      mode: 'mock',
      generateText: async () => ({ text: '' }),
      generateImage: (task) =>
        new Promise((_r, reject) =>
          task.signal.addEventListener('abort', () => reject(task.signal.reason), { once: true }),
        ),
    };
    const first = await startService({ adapter: hanging });
    const acc = await post(`${first.url}/agents/image/tasks`, invocation({ prompt: '中断' }));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(
      (await get(`${first.url}/agents/image/tasks/${acc.body.externalTaskId}`)).body.status,
      'RUNNING',
    );
    await first.close();

    const second = await startService({ dataDir: first.dir });
    try {
      const done = await waitTerminal(
        `${second.url}/agents/image/tasks/${acc.body.externalTaskId}`,
      );
      assert.equal(done.body.status, 'SUCCEEDED');
      assert.ok(second.logs.some((l) => l.includes('"resumedTasks":1')));
    } finally {
      await second.close();
    }
  });

  it('可重试的失败：同步不保留记录、异步记为 FAILED；同键重试重新执行并成功', async () => {
    const adapter = countingAdapter({ textFailures: [transient()], imageFailures: [transient()] });
    const svc = await startService({ adapter });
    try {
      const req = invocation({ prompt: '重试' });
      const r1 = await post(`${svc.url}/agents/copywriter/tasks`, req);
      assert.equal(r1.status, 503);
      assert.equal(r1.body.error.retryable, true);
      const r2 = await post(`${svc.url}/agents/copywriter/tasks`, req);
      assert.equal(r2.status, 200);
      assert.equal(adapter.calls.text, 2);

      const img = invocation({ prompt: '重试图片' });
      const acc = await post(`${svc.url}/agents/image/tasks`, img);
      const statusUrl = `${svc.url}/agents/image/tasks/${acc.body.externalTaskId}`;
      const failed = await waitTerminal(statusUrl);
      assert.equal(failed.body.status, 'FAILED');
      assert.equal(failed.body.error.retryable, true);
      const again = await post(`${svc.url}/agents/image/tasks`, img);
      assert.equal(again.body.externalTaskId, acc.body.externalTaskId);
      assert.equal((await waitTerminal(statusUrl)).body.status, 'SUCCEEDED');
      assert.equal(adapter.calls.image, 2);
    } finally {
      await svc.close();
    }
  });

  it('不可重试的失败按原样重放，不再调用模型', async () => {
    const adapter = countingAdapter({
      textFailures: [new ModelError('MODEL_REJECTED', '模型拒绝了请求（HTTP 400）', false)],
    });
    const svc = await startService({ adapter });
    try {
      const req = invocation({ prompt: '违规' });
      const r1 = await post(`${svc.url}/agents/copywriter/tasks`, req);
      const r2 = await post(`${svc.url}/agents/copywriter/tasks`, req);
      assert.equal(r1.status, 502);
      assert.deepEqual(r2, { ...r2, status: 502 });
      assert.deepEqual(r2.body, r1.body);
      assert.equal(adapter.calls.text, 1);
    } finally {
      await svc.close();
    }
  });

  it('过期清理删除记录与产物文件', async () => {
    const svc = await startService();
    try {
      const acc = await post(`${svc.url}/agents/image/tasks`, invocation({ prompt: '清理' }));
      const done = await waitTerminal(`${svc.url}/agents/image/tasks/${acc.body.externalTaskId}`);
      const url = done.body.output.artifacts[0].url;
      assert.equal((await fetch(url)).status, 200);
      assert.equal(svc.app.purge(Date.now() - 60_000), 0); // 未过期的不删
      assert.equal(svc.app.purge(Date.now() + 1), 1);
      assert.equal(
        (await get(`${svc.url}/agents/image/tasks/${acc.body.externalTaskId}`)).status,
        404,
      );
      assert.equal((await fetch(url)).status, 404); // 产物文件已删除
    } finally {
      await svc.close();
    }
  });
});
