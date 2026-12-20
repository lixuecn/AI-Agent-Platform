import assert from 'node:assert/strict';
import { chmodSync, rmSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ModelError } from '../src/model-adapters/errors.mjs';
import { createOpenAICompatibleAdapter } from '../src/model-adapters/openai-compatible.mjs';
import { mockPng } from '../src/model-adapters/png.mjs';
import {
  isAllowedHost,
  isBlockedAddress,
  safeGet,
  UnsafeUrlError,
} from '../src/model-adapters/safe-download.mjs';
import { get, invocation, post, startService, TOKEN, waitTerminal } from './helpers.mjs';

/** 05 Codex CR 第 1 轮回归测试。 */

const liveCfg = (over = {}) => ({
  provider: 'openai-compatible',
  baseUrl: 'https://model.example.com/v1',
  apiKey: 'sk-test-key-0123456789',
  textModel: 'text-x',
  imageModel: 'dall-e-3',
  timeoutMs: 60_000,
  imageDownloadHosts: [],
  ...over,
});

/** 等待中止后以中止原因拒绝的 fetch（模拟迟迟不返回响应头的模型）。 */
const hangingFetch = (_url, init) =>
  new Promise((_r, reject) =>
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }),
  );

describe('05 CR R1 幂等记录', () => {
  it('同步可重试失败后保留输入摘要：同键换输入返回 409，同键同输入重新执行', async () => {
    let fail = true;
    const adapter = {
      mode: 'mock',
      async generateText() {
        if (fail) {
          fail = false;
          throw new ModelError('MODEL_UNAVAILABLE', '模型服务暂时不可用（HTTP 503）', true);
        }
        return { text: 'ok' };
      },
      generateImage: async () => ({ data: mockPng('x') }),
    };
    const svc = await startService({ adapter });
    try {
      const req = invocation({ prompt: 'A' });
      assert.equal((await post(`${svc.url}/agents/copywriter/tasks`, req)).status, 503);
      // 失败后可按 invocationId 核对
      const status = await get(
        `${svc.url}/agents/copywriter/tasks?invocationId=${req.invocationId}`,
      );
      assert.equal(status.body.status, 'FAILED');
      assert.equal(status.body.error.retryable, true);
      assert.equal(
        (await post(`${svc.url}/agents/copywriter/tasks`, { ...req, input: { prompt: 'B' } }))
          .status,
        409,
      );
      assert.equal(
        (
          await post(`${svc.url}/agents/code/tasks`, {
            ...req,
            input: { prompt: 'A', language: 'go' },
          })
        ).status,
        409,
      );
      const again = await post(`${svc.url}/agents/copywriter/tasks`, req);
      assert.equal(again.status, 200);
      assert.equal(again.body.output.text, 'ok');
    } finally {
      await svc.close();
    }
  });
});

describe('05 CR R1 live 适配器错误分类', () => {
  it('协议时限短于模型时限：超时为可重试的 MODEL_TIMEOUT（不是不可重试的取消），同键重试可成功', async () => {
    let hang = true;
    const fetchImpl = async (url, init) => {
      if (hang) return hangingFetch(url, init);
      return Response.json({ choices: [{ message: { content: '迟到的文案' } }] });
    };
    const svc = await startService({
      adapter: createOpenAICompatibleAdapter(liveCfg(), { fetchImpl }),
    });
    try {
      const req = invocation({ prompt: 'x' }, { limits: { timeoutSeconds: 1 } });
      const r1 = await post(`${svc.url}/agents/copywriter/tasks`, req);
      assert.equal(r1.status, 503);
      assert.deepEqual(r1.body.error, {
        code: 'MODEL_TIMEOUT',
        message: '模型响应超时',
        retryable: true,
      });
      hang = false;
      const r2 = await post(`${svc.url}/agents/copywriter/tasks`, req);
      assert.equal(r2.status, 200);
      assert.equal(r2.body.output.text, '迟到的文案');
    } finally {
      await svc.close();
    }
  });

  it('主动取消仍为不可重试的 CANCELLED', async () => {
    const adapter = createOpenAICompatibleAdapter(liveCfg(), { fetchImpl: hangingFetch });
    const ac = new AbortController();
    const p = adapter.generateText({ kind: 'copywriter', prompt: 'x', signal: ac.signal });
    ac.abort();
    await assert.rejects(
      p,
      (e) => e instanceof ModelError && e.code === 'CANCELLED' && e.retryable === false,
    );
  });

  it('图片生成成功后取不回：未配置下载白名单、下载失败、正文中断均不可重试，且同键不重复生成', async () => {
    let generations = 0;
    let mode = 'url';
    const fetchImpl = async () => {
      generations += 1;
      if (mode === 'url')
        return Response.json({ data: [{ url: 'https://cdn.example.com/a.png' }] });
      // 2xx 后正文中断
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('{"data":[{"b64_'));
          },
          pull(c) {
            c.error(new TypeError('terminated'));
          },
        }),
      );
    };
    const cases = [
      ['未配置白名单', liveCfg(), undefined, 'INVALID_MODEL_OUTPUT'],
      [
        '下载 503',
        liveCfg({ imageDownloadHosts: ['cdn.example.com'] }),
        async () => new Response('busy', { status: 503 }),
        'MODEL_OUTPUT_UNAVAILABLE',
      ],
      [
        '下载连接失败',
        liveCfg({ imageDownloadHosts: ['cdn.example.com'] }),
        async () => {
          throw new TypeError('socket hang up');
        },
        'MODEL_OUTPUT_UNAVAILABLE',
      ],
      [
        '下载重定向',
        liveCfg({ imageDownloadHosts: ['cdn.example.com'] }),
        async () => new Response(null, { status: 302, headers: { location: 'https://x' } }),
        'INVALID_MODEL_OUTPUT',
      ],
    ];
    for (const [name, cfg, downloadImpl, code] of cases) {
      mode = 'url';
      generations = 0;
      const svc = await startService({
        adapter: createOpenAICompatibleAdapter(cfg, { fetchImpl, downloadImpl }),
      });
      try {
        const req = invocation({ prompt: name });
        const acc = await post(`${svc.url}/agents/image/tasks`, req);
        const done = await waitTerminal(`${svc.url}/agents/image/tasks/${acc.body.externalTaskId}`);
        assert.equal(done.body.status, 'FAILED', name);
        assert.equal(done.body.error.code, code, name);
        assert.equal(done.body.error.retryable, false, name);
        assert.equal(
          (await post(`${svc.url}/agents/image/tasks`, req)).body.externalTaskId,
          acc.body.externalTaskId,
        );
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(generations, 1, `${name}：同键重试不应再次生成`);
      } finally {
        await svc.close();
      }
    }
    mode = 'broken';
    const adapter = createOpenAICompatibleAdapter(liveCfg(), { fetchImpl });
    await assert.rejects(
      adapter.generateImage({
        prompt: 'x',
        size: '1024x1024',
        signal: new AbortController().signal,
      }),
      (e) => e instanceof ModelError && e.retryable === false,
    );
  });

  it('文本生成 2xx 后正文中断仍可重试（重新生成成本低，不涉及已付费产物）', async () => {
    const fetchImpl = async () =>
      new Response(
        new ReadableStream({
          pull(c) {
            c.error(new TypeError('terminated'));
          },
        }),
      );
    const adapter = createOpenAICompatibleAdapter(liveCfg(), { fetchImpl });
    await assert.rejects(
      adapter.generateText({
        kind: 'copywriter',
        prompt: 'x',
        signal: new AbortController().signal,
      }),
      (e) => e instanceof ModelError && e.code === 'MODEL_UNAVAILABLE' && e.retryable === true,
    );
  });
});

describe('05 CR R1 图片 URL 安全下载', () => {
  it('地址黑名单与白名单', () => {
    for (const a of [
      '127.0.0.1',
      '10.0.0.1',
      '169.254.169.254',
      '192.168.1.1',
      '::1',
      '::ffff:127.0.0.1',
      'fd00::1',
      'x',
    ])
      assert.equal(isBlockedAddress(a), true, a);
    for (const a of ['8.8.8.8', '2606:4700:4700::1111'])
      assert.equal(isBlockedAddress(a), false, a);
    assert.equal(isAllowedHost('a.cdn.example.com', ['.example.com']), true);
    assert.equal(isAllowedHost('example.com', ['.example.com']), false);
    assert.equal(isAllowedHost('evilexample.com', ['.example.com']), false);
  });

  it('非 https、带凭据、不在白名单、解析到内网的地址在连接前被拒绝', async () => {
    let lookups = 0;
    const lookup = async () => {
      lookups += 1;
      return [
        { address: '8.8.8.8', family: 4 },
        { address: '169.254.169.254', family: 4 },
      ];
    };
    const allowHosts = ['cdn.example.com'];
    for (const url of [
      'http://cdn.example.com/a',
      'https://u:p@cdn.example.com/a',
      'https://other.example.com/a',
      'https://127.0.0.1/a',
    ])
      await assert.rejects(
        safeGet(url, { allowHosts: [...allowHosts, '127.0.0.1'], lookup }),
        UnsafeUrlError,
        url,
      );
    assert.equal(lookups, 0);
    await assert.rejects(safeGet('https://cdn.example.com/a', { allowHosts, lookup }), /非公网/);
    assert.equal(lookups, 1);
  });
});

describe('05 CR R1 请求校验与产物下载', () => {
  it('缺少 Idempotency-Key、非法附件返回 400；合法 https 附件通过', async () => {
    const svc = await startService();
    try {
      const u = `${svc.url}/agents/copywriter/tasks`;
      const noKey = await fetch(u, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify(invocation({ prompt: 'x' })),
      });
      assert.equal(noKey.status, 400);
      assert.match((await noKey.json()).error.message, /Idempotency-Key/);
      const att = (a) => invocation({ prompt: 'x' }, { attachments: a });
      for (const a of [
        [null],
        [{ name: 'a.png', mimeType: 'image/png', url: 'http://files.example.com/a.png' }],
        [{ name: 'a.png', mimeType: 'image/png', url: 'not a url' }],
        [{ mimeType: 'image/png', url: 'https://files.example.com/a.png' }],
        [
          {
            name: 'a.png',
            mimeType: 'image/png',
            url: 'https://files.example.com/a.png',
            size: -1,
          },
        ],
      ]) {
        const r = await post(u, att(a));
        assert.equal(r.status, 400, JSON.stringify(a));
        assert.equal(r.body.error.code, 'INVALID_REQUEST');
      }
      const ok = await post(
        u,
        att([
          {
            name: 'a.png',
            mimeType: 'image/png',
            url: 'https://files.example.com/a.png',
            size: 10,
          },
        ]),
      );
      assert.equal(ok.status, 200);
    } finally {
      await svc.close();
    }
  });

  it('ALLOW_INSECURE_ATTACHMENT_URLS=true 时允许 http 附件（本地测试模式）', async () => {
    const svc = await startService({ env: { ALLOW_INSECURE_ATTACHMENT_URLS: 'true' } });
    try {
      const r = await post(
        `${svc.url}/agents/copywriter/tasks`,
        invocation(
          { prompt: 'x' },
          { attachments: [{ name: 'a', mimeType: 'text/plain', url: 'http://localhost:9000/a' }] },
        ),
      );
      assert.equal(r.status, 200);
    } finally {
      await svc.close();
    }
  });

  it('签名有效但文件已被删除：返回 404，服务不崩溃', async () => {
    const svc = await startService();
    try {
      const acc = await post(`${svc.url}/agents/image/tasks`, invocation({ prompt: 'x' }));
      const done = await waitTerminal(`${svc.url}/agents/image/tasks/${acc.body.externalTaskId}`);
      const url = done.body.output.artifacts[0].url;
      const file = new URL(url).pathname.split('/').pop();
      rmSync(path.join(svc.dir, 'artifacts', file));
      assert.equal((await fetch(url)).status, 404);
      assert.equal((await get(`${svc.url}/health`)).status, 200);
    } finally {
      await svc.close();
    }
  });

  it('图片已生成但落盘持续失败：FAILED ARTIFACT_STORE_FAILED，不可重试', async () => {
    const svc = await startService();
    const dir = path.join(svc.dir, 'artifacts');
    try {
      chmodSync(dir, 0o500);
      const acc = await post(`${svc.url}/agents/image/tasks`, invocation({ prompt: 'x' }));
      const done = await waitTerminal(
        `${svc.url}/agents/image/tasks/${acc.body.externalTaskId}`,
        10_000,
      );
      assert.equal(done.body.status, 'FAILED');
      assert.deepEqual(done.body.error, {
        code: 'ARTIFACT_STORE_FAILED',
        message: '图片已生成但保存失败',
        retryable: false,
      });
    } finally {
      chmodSync(dir, 0o700);
      await svc.close();
    }
  });
});
