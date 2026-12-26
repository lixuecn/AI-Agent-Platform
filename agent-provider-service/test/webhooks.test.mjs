import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, describe, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, ConfigError } from '../src/config.mjs';
import { openStore } from '../src/jobs/store.mjs';
import { get, invocation, post, startService, TOKEN, waitTerminal } from './helpers.mjs';

const SECRET = 'whsec_test_secret_0123456789';

/** 模拟平台回调接收端：验签并记录事件；可指定前几次返回的状态码。 */
async function startReceiver({ failFirst = [] } = {}) {
  const events = [];
  const responses = [...failFirst];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const ts = req.headers['x-timestamp'];
      const id = req.headers['x-event-id'];
      const expected = `v1=${createHmac('sha256', SECRET).update(`${ts}.${id}.${raw}`).digest('hex')}`;
      const status = responses.shift() ?? 200;
      events.push({
        id,
        valid: expected === req.headers['x-signature'],
        body: JSON.parse(raw),
        status,
      });
      res.writeHead(status).end('{}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    events,
    url: `http://127.0.0.1:${server.address().port}/api/v1/webhooks/agent/a1`,
    close: () => new Promise((r) => server.close(r)),
  };
}

const waitFor = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe('签名回调配置（平台 20）', () => {
  const base = { AGENT_SERVICE_TOKEN: TOKEN };
  test('地址与密钥必须同时配置', () => {
    assert.throws(
      () => loadConfig({ ...base, PLATFORM_WEBHOOK_URL: 'http://x.test/h' }),
      ConfigError,
    );
    assert.throws(() => loadConfig({ ...base, PLATFORM_WEBHOOK_SECRET: SECRET }), ConfigError);
    assert.equal(loadConfig(base).webhook, null);
  });
  test('生产环境必须 https', () => {
    assert.throws(
      () =>
        loadConfig({
          ...base,
          NODE_ENV: 'production',
          PUBLIC_BASE_URL: 'https://agent.example.com',
          PLATFORM_WEBHOOK_URL: 'http://platform.example.com/api/v1/webhooks/agent/a1',
          PLATFORM_WEBHOOK_SECRET: SECRET,
        }),
      /https/,
    );
  });
});

describe('异步任务发送签名回调', () => {
  let receiver;
  let svc;
  before(async () => {
    receiver = await startReceiver();
    svc = await startService({
      env: {
        PLATFORM_WEBHOOK_URL: receiver.url,
        PLATFORM_WEBHOOK_SECRET: SECRET,
        PLATFORM_WEBHOOK_DELTAS: 'true',
      },
    });
  });
  after(async () => {
    await svc.close();
    await receiver.close();
  });

  test('RUNNING、进度片段与成功终态，签名有效、序号递增', async () => {
    const body = invocation({ prompt: '一只猫' });
    const r = await post(`${svc.url}/agents/image/tasks`, body);
    assert.equal(r.status, 202);
    const taskUrl = `${svc.url}/agents/image/tasks/${r.body.externalTaskId}`;
    await waitTerminal(taskUrl);
    await waitFor(() => receiver.events.some((e) => e.body.type === 'invocation.succeeded'));
    await svc.app.notifier.drain();
    const mine = receiver.events.filter((e) => e.body.invocationId === body.invocationId);
    assert.ok(mine.every((e) => e.valid));
    const types = mine.map((e) => e.body.type);
    assert.ok(types.includes('invocation.running'));
    assert.ok(types.includes('invocation.delta'));
    const done = mine.find((e) => e.body.type === 'invocation.succeeded').body;
    assert.equal(done.externalTaskId, r.body.externalTaskId);
    assert.equal(done.status, 'SUCCEEDED');
    assert.equal(done.output.artifacts.length, 1);
    const running = mine.find((e) => e.body.type === 'invocation.running').body;
    assert.ok(done.sequence > running.sequence);
    // 事件 ID 只含安全字符（平台按 ID 去重）
    for (const e of mine) assert.match(e.id, /^[A-Za-z0-9._:-]+$/);
  });

  test('同步任务不发送回调', async () => {
    const before = receiver.events.length;
    const r = await post(`${svc.url}/agents/copywriter/tasks`, invocation({ prompt: '标语' }));
    assert.equal(r.status, 200);
    await svc.app.notifier.drain();
    assert.equal(receiver.events.length, before);
  });
});

describe('回调发送失败时有限重投', () => {
  test('409 后按退避重投同一事件 ID，最终成功', async () => {
    const receiver = await startReceiver({ failFirst: [409] });
    const svc = await startService({
      env: { PLATFORM_WEBHOOK_URL: receiver.url, PLATFORM_WEBHOOK_SECRET: SECRET },
    });
    try {
      const r = await post(`${svc.url}/agents/image/tasks`, invocation({ prompt: '狗' }));
      await waitTerminal(`${svc.url}/agents/image/tasks/${r.body.externalTaskId}`);
      await svc.app.notifier.drain();
      const first = receiver.events[0];
      assert.equal(first.status, 409);
      const again = receiver.events.filter((e) => e.id === first.id);
      assert.equal(again.length, 2);
      assert.equal(again[1].status, 200);
    } finally {
      await svc.close();
      await receiver.close();
    }
  });

  test('400 等拒绝不重投', async () => {
    const receiver = await startReceiver({ failFirst: [400, 400, 400] });
    const svc = await startService({
      env: { PLATFORM_WEBHOOK_URL: receiver.url, PLATFORM_WEBHOOK_SECRET: SECRET },
    });
    try {
      const r = await post(`${svc.url}/agents/image/tasks`, invocation({ prompt: '鱼' }));
      await waitTerminal(`${svc.url}/agents/image/tasks/${r.body.externalTaskId}`);
      await svc.app.notifier.drain();
      const ids = receiver.events.map((e) => e.id);
      assert.equal(new Set(ids).size, ids.length);
    } finally {
      await svc.close();
      await receiver.close();
    }
  });
});

describe('取消接口（平台 20 远程取消）', () => {
  test('执行中的异步任务取消后为 CANCELLED，并发送取消回调', async () => {
    const receiver = await startReceiver();
    const svc = await startService({
      env: {
        MOCK_IMAGE_DELAY_MS: '2000',
        PLATFORM_WEBHOOK_URL: receiver.url,
        PLATFORM_WEBHOOK_SECRET: SECRET,
      },
    });
    try {
      const body = invocation({ prompt: '慢图' });
      const r = await post(`${svc.url}/agents/image/tasks`, body);
      const id = r.body.externalTaskId;
      const c = await post(`${svc.url}/agents/image/tasks/${id}/cancel`, {});
      assert.equal(c.status, 200);
      assert.equal(c.body.status, 'CANCELLED');
      assert.equal(c.body.error.code, 'CANCELLED');
      const s = await get(`${svc.url}/agents/image/tasks/${id}`);
      assert.equal(s.body.status, 'CANCELLED');
      // 生成被中止后不会覆盖为成功
      await new Promise((res) => setTimeout(res, 300));
      assert.equal((await get(`${svc.url}/agents/image/tasks/${id}`)).body.status, 'CANCELLED');
      await svc.app.notifier.drain();
      assert.ok(
        receiver.events.some(
          (e) => e.body.type === 'invocation.cancelled' && e.body.invocationId === body.invocationId,
        ),
      );
      // 重复取消：保持 CANCELLED，不再发送
      const n = receiver.events.length;
      const again = await post(`${svc.url}/agents/image/tasks/${id}/cancel`, {});
      assert.equal(again.body.status, 'CANCELLED');
      await svc.app.notifier.drain();
      assert.equal(receiver.events.length, n);
    } finally {
      await svc.close();
      await receiver.close();
    }
  });

  test('已完成的任务取消后保持原状态；需要认证；同步能力与不存在的任务被拒绝', async () => {
    const svc = await startService();
    try {
      const r = await post(`${svc.url}/agents/image/tasks`, invocation({ prompt: '快图' }));
      const id = r.body.externalTaskId;
      await waitTerminal(`${svc.url}/agents/image/tasks/${id}`);
      const c = await post(`${svc.url}/agents/image/tasks/${id}/cancel`, {});
      assert.equal(c.body.status, 'SUCCEEDED');
      assert.equal(
        (await post(`${svc.url}/agents/image/tasks/${id}/cancel`, {}, { token: null })).status,
        401,
      );
      assert.equal((await post(`${svc.url}/agents/image/tasks/task_none/cancel`, {})).status, 404);
      const res = await fetch(`${svc.url}/agents/image/tasks/${id}/cancel`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      assert.equal(res.status, 405);
    } finally {
      await svc.close();
    }
  });
});

describe('旧数据库升级', () => {
  test('状态约束不含 CANCELLED 的旧表会被重建并保留数据', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'provider-old-'));
    const db = new DatabaseSync(path.join(dir, 'provider.db'));
    db.exec(`CREATE TABLE invocations (
      invocation_id TEXT PRIMARY KEY, external_task_id TEXT NOT NULL UNIQUE, capability TEXT NOT NULL,
      input_digest TEXT NOT NULL, input_json TEXT, timeout_seconds INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('ACCEPTED','RUNNING','SUCCEEDED','FAILED')),
      attempt INTEGER NOT NULL DEFAULT 1, paid INTEGER NOT NULL DEFAULT 0, http_status INTEGER,
      output_json TEXT, error_json TEXT, usage_json TEXT, artifact_file TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO invocations VALUES ('inv_old','task_old','image','d','{}',60,'RUNNING',1,0,NULL,NULL,NULL,NULL,NULL,1,1);`);
    db.close();
    const store = openStore(dir);
    try {
      assert.equal(store.get('inv_old').status, 'RUNNING');
      assert.equal(store.cancel('inv_old'), true);
      assert.equal(store.get('inv_old').status, 'CANCELLED');
    } finally {
      store.close();
    }
  });
});
