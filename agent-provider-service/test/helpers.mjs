import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.mjs';
import { loadConfig } from '../src/config.mjs';

export const TOKEN = 'test-token-0123456789abcdef';

/** 启动一个使用临时数据目录的服务实例；logs 收集全部日志行。 */
export async function startService({ env = {}, dataDir, adapter } = {}) {
  const dir = dataDir ?? mkdtempSync(path.join(os.tmpdir(), 'provider-'));
  const logs = [];
  const config = loadConfig({
    AGENT_SERVICE_TOKEN: TOKEN,
    PORT: '0',
    HOST: '127.0.0.1',
    DATA_DIR: dir,
    MOCK_IMAGE_DELAY_MS: '50',
    ...env,
  });
  const app = createApp(config, {
    logger: {
      info: (m, f) => logs.push(JSON.stringify({ m, ...f })),
      warn: () => {},
      error: (m, f) => logs.push(JSON.stringify({ m, ...f })),
    },
    ...(adapter ? { adapter } : {}),
  });
  const { url } = await app.start();
  return { app, url, dir, logs, close: () => app.close() };
}

let seq = 0;
export function invocation(input, over = {}) {
  seq += 1;
  return {
    protocolVersion: 'marketplace-http-v1',
    jobId: 'job_1',
    runId: 'run_1',
    nodeId: 'node_1',
    invocationId: `inv_${process.pid}_${seq}_${Date.now()}`,
    agentVersion: 1,
    input,
    attachments: [],
    limits: { timeoutSeconds: 60 },
    callback: null,
    ...over,
  };
}

export async function post(url, body, { token = TOKEN, headers = {} } = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body?.invocationId ? { 'idempotency-key': body.invocationId } : {}),
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
}

export async function get(url, { token = TOKEN } = {}) {
  const res = await fetch(url, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
}

/** 轮询状态直到终态。 */
export async function waitTerminal(url, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const r = await get(url);
    if (['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(r.body?.status)) return r;
    if (Date.now() > deadline) throw new Error(`not terminal: ${JSON.stringify(r.body)}`);
    await new Promise((res) => setTimeout(res, 30));
  }
}
