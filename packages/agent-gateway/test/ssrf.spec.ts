import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  isAddressAllowed,
  OutboundError,
  SafeHttpClient,
  SECURE_POLICY,
  type HostLookup,
} from '../src';

const DEV = { allowInsecure: true };
const PUBLIC = '93.184.216.34';

const lookupOf =
  (map: Record<string, string[]>): HostLookup =>
  async (host) => {
    const addrs = map[host];
    if (!addrs) throw new Error('ENOTFOUND');
    return addrs.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };

async function rejection(p: Promise<unknown>): Promise<OutboundError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(OutboundError);
  return err as OutboundError;
}

const get = (client: SafeHttpClient, url: string, maxBytes = 1024 * 1024) =>
  client.request({ method: 'GET', url, timeoutMs: 3000, maxBytes });

let server: http.Server;
let port: number;
let hits = 0;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    hits += 1;
    if (req.url === '/redirect') {
      res.writeHead(302, { location: 'http://10.0.0.1/admin' });
      res.end();
    } else if (req.url === '/big') {
      res.writeHead(200);
      res.end(Buffer.alloc(4096, 97));
    } else if (req.url === '/stream') {
      // 不声明长度、持续输出：必须按实际读取量截断
      res.writeHead(200);
      const timer = setInterval(() => res.write(Buffer.alloc(1024, 98)), 5);
      res.on('close', () => clearInterval(timer));
    } else if (req.url === '/slow') {
      setTimeout(() => res.end('late'), 2000);
    } else if (req.url === '/reset') {
      res.writeHead(200, { 'content-length': '100' });
      res.write('partial');
      setTimeout(() => res.socket?.destroy(), 20);
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, method: req.method }));
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe('09 REQ-001 受控出站：地址策略（AT-28）', () => {
  const secure = new SafeHttpClient({
    policy: SECURE_POLICY,
    lookup: lookupOf({
      localhost: ['127.0.0.1'],
      'mixed.test': [PUBLIC, '10.1.2.3'],
      'v6private.test': ['fd12::1'],
      'mapped.test': ['::ffff:192.168.1.1'],
    }),
  });

  it.each([
    ['file:///etc/passwd', 'URL_REJECTED'],
    ['gopher://agent.example.com/', 'URL_REJECTED'],
    ['ftp://agent.example.com/', 'URL_REJECTED'],
    ['http://agent.example.com/', 'URL_REJECTED'],
    ['https://user:pass@agent.example.com/', 'URL_REJECTED'],
    ['https://agent.example.com:8443/', 'URL_REJECTED'],
    ['https://localhost/', 'ADDRESS_REJECTED'],
    ['https://127.0.0.1/', 'ADDRESS_REJECTED'],
    ['https://0.0.0.0/', 'ADDRESS_REJECTED'],
    ['https://[::1]/', 'ADDRESS_REJECTED'],
    ['https://[::]/', 'ADDRESS_REJECTED'],
    // 十进制、八进制、十六进制写法：URL 规范化后都是 127.0.0.1
    ['https://2130706433/', 'ADDRESS_REJECTED'],
    ['https://0177.0.0.1/', 'ADDRESS_REJECTED'],
    ['https://0x7f.0x0.0x0.0x1/', 'ADDRESS_REJECTED'],
    ['https://0x7f000001/', 'ADDRESS_REJECTED'],
    ['https://10.0.0.1/', 'ADDRESS_REJECTED'],
    ['https://172.16.5.5/', 'ADDRESS_REJECTED'],
    ['https://192.168.1.1/', 'ADDRESS_REJECTED'],
    ['https://100.64.0.1/', 'ADDRESS_REJECTED'],
    ['https://169.254.169.254/latest/meta-data/', 'ADDRESS_REJECTED'],
    ['https://224.0.0.1/', 'ADDRESS_REJECTED'],
    ['https://[fd00:ec2::254]/', 'ADDRESS_REJECTED'],
    ['https://[fe80::1]/', 'ADDRESS_REJECTED'],
    ['https://[fc00::1]/', 'ADDRESS_REJECTED'],
    ['https://[::ffff:127.0.0.1]/', 'ADDRESS_REJECTED'],
    ['https://[::ffff:a9fe:a9fe]/', 'ADDRESS_REJECTED'],
    ['https://mixed.test/', 'ADDRESS_REJECTED'],
    ['https://v6private.test/', 'ADDRESS_REJECTED'],
    ['https://mapped.test/', 'ADDRESS_REJECTED'],
    ['https://unknown.test/', 'DNS_FAILED'],
  ])('%s → %s，且未发出请求', async (url, code) => {
    const before = hits;
    const err = await rejection(get(secure, url));
    expect(err.code).toBe(code);
    expect(err.requestSent).toBe(false);
    expect(hits).toBe(before);
  });

  it('开发模式放行回环与私有网段，但 metadata、链路本地、未指定地址仍然拒绝', () => {
    expect(isAddressAllowed('127.0.0.1', DEV)).toBe(true);
    expect(isAddressAllowed('192.168.1.10', DEV)).toBe(true);
    expect(isAddressAllowed('::1', DEV)).toBe(true);
    expect(isAddressAllowed('169.254.169.254', DEV)).toBe(false);
    expect(isAddressAllowed('169.254.1.1', DEV)).toBe(false);
    expect(isAddressAllowed('fd00:ec2::254', DEV)).toBe(false);
    expect(isAddressAllowed('::ffff:169.254.169.254', DEV)).toBe(false);
    expect(isAddressAllowed('0.0.0.0', DEV)).toBe(false);
    expect(isAddressAllowed('100.64.0.1', DEV)).toBe(false);
    expect(isAddressAllowed(PUBLIC, SECURE_POLICY)).toBe(true);
    expect(isAddressAllowed('127.0.0.1', SECURE_POLICY)).toBe(false);
  });
});

describe('09 REQ-001 受控出站：连接与响应', () => {
  it('DNS 重绑定：只解析一次并固定连接地址（第二次解析会返回别的地址，不会被使用）', async () => {
    let calls = 0;
    const client = new SafeHttpClient({
      policy: DEV,
      lookup: async () => {
        calls += 1;
        return [{ address: calls === 1 ? '127.0.0.1' : '10.255.255.1', family: 4 }];
      },
    });
    const res = await get(client, `http://rebind.test:${port}/ok`);
    expect(res.status).toBe(200);
    expect(calls).toBe(1);
  });

  it('302（指向私网）不跟随，作为协议错误', async () => {
    const client = new SafeHttpClient({ policy: DEV });
    const err = await rejection(get(client, `http://127.0.0.1:${port}/redirect`));
    expect(err.code).toBe('REDIRECT');
    expect(err.requestSent).toBe(true);
  });

  it('超大响应：声明长度超限与流式超限都被截断拒绝', async () => {
    const client = new SafeHttpClient({ policy: DEV });
    expect((await rejection(get(client, `http://127.0.0.1:${port}/big`, 1024))).code).toBe(
      'RESPONSE_TOO_LARGE',
    );
    expect((await rejection(get(client, `http://127.0.0.1:${port}/stream`, 8192))).code).toBe(
      'RESPONSE_TOO_LARGE',
    );
  });

  it('超时、连接失败、读取中断分别归类；连接失败时请求未发出', async () => {
    const client = new SafeHttpClient({ policy: DEV });
    const slow = await rejection(
      client.request({
        method: 'GET',
        url: `http://127.0.0.1:${port}/slow`,
        timeoutMs: 200,
        maxBytes: 1024,
      }),
    );
    expect(slow).toMatchObject({ code: 'TIMEOUT', requestSent: true });
    const closed = await rejection(get(client, 'http://127.0.0.1:1/'));
    expect(closed).toMatchObject({ code: 'CONNECT_FAILED', requestSent: false });
    const reset = await rejection(get(client, `http://127.0.0.1:${port}/reset`));
    expect(reset).toMatchObject({ code: 'NETWORK_ERROR', requestSent: true });
  });

  it('POST 携带请求体；取消信号中止请求', async () => {
    const client = new SafeHttpClient({ policy: DEV });
    const res = await client.request({
      method: 'POST',
      url: `http://127.0.0.1:${port}/ok`,
      headers: { 'content-type': 'application/json' },
      body: '{}',
      timeoutMs: 3000,
      maxBytes: 1024,
    });
    expect(JSON.parse(res.body.toString())).toEqual({ ok: true, method: 'POST' });
    const ac = new AbortController();
    const p = client.request({
      method: 'GET',
      url: `http://127.0.0.1:${port}/slow`,
      timeoutMs: 3000,
      maxBytes: 1024,
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 50);
    expect((await rejection(p)).code).toBe('ABORTED');
  });

  it('CR：DNS 解析受总时限与取消约束，超时或取消后解析完成也不会发出请求', async () => {
    const slowLookup: HostLookup = () =>
      new Promise((r) => setTimeout(() => r([{ address: '127.0.0.1', family: 4 }]), 300));
    const client = new SafeHttpClient({ policy: DEV, lookup: slowLookup });
    const before = hits;
    const timedOut = await rejection(
      client.request({
        method: 'POST',
        url: `http://slow-dns.test:${port}/ok`,
        body: '{}',
        timeoutMs: 100,
        maxBytes: 1024,
      }),
    );
    expect(timedOut).toMatchObject({ code: 'TIMEOUT', requestSent: false });
    const ac = new AbortController();
    const p = client.request({
      method: 'POST',
      url: `http://slow-dns.test:${port}/ok`,
      body: '{}',
      timeoutMs: 3000,
      maxBytes: 1024,
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 30);
    expect(await rejection(p)).toMatchObject({ code: 'ABORTED', requestSent: false });
    await new Promise((r) => setTimeout(r, 400));
    expect(hits).toBe(before);
  });

  it('CR：连接建立后（请求写入期间）被重置，视为可能已发出', async () => {
    const net = await import('node:net');
    const dropper = net.createServer((socket) => socket.destroy());
    await new Promise<void>((r) => dropper.listen(0, '127.0.0.1', r));
    const dropPort = (dropper.address() as AddressInfo).port;
    try {
      const client = new SafeHttpClient({ policy: DEV });
      const err = await rejection(
        client.request({
          method: 'POST',
          url: `http://127.0.0.1:${dropPort}/run`,
          body: 'x'.repeat(4096),
          timeoutMs: 3000,
          maxBytes: 1024,
        }),
      );
      expect(err).toMatchObject({ code: 'NETWORK_ERROR', requestSent: true });
    } finally {
      await new Promise<void>((r) => dropper.close(() => r()));
    }
  });
});

let hasOpenssl = true;
try {
  execFileSync('openssl', ['version'], { stdio: 'ignore' });
} catch {
  hasOpenssl = false;
}

describe.skipIf(!hasOpenssl)('09 REQ-001 受控出站：HTTPS 固定地址仍按原主机名校验证书', () => {
  let tls: https.Server;
  let tlsPort: number;
  let cert: string;
  beforeAll(async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gw-tls-'));
    const key = path.join(dir, 'k.pem');
    const crt = path.join(dir, 'c.pem');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        key,
        '-out',
        crt,
        '-days',
        '1',
        '-subj',
        '/CN=agent.test',
        '-addext',
        'subjectAltName=DNS:agent.test',
      ],
      { stdio: 'ignore' },
    );
    cert = readFileSync(crt, 'utf8');
    tls = https.createServer({ key: readFileSync(key), cert }, (_req, res) => res.end('secure'));
    await new Promise<void>((r) => tls.listen(0, '127.0.0.1', r));
    tlsPort = (tls.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => tls.close(() => r())));

  it('agent.test 解析到已校验地址后连接成功；证书主机名不符时失败', async () => {
    const client = new SafeHttpClient({
      policy: DEV,
      ca: cert,
      lookup: lookupOf({ 'agent.test': ['127.0.0.1'], 'other.test': ['127.0.0.1'] }),
    });
    const ok = await get(client, `https://agent.test:${tlsPort}/`);
    expect(ok.body.toString()).toBe('secure');
    const err = await rejection(get(client, `https://other.test:${tlsPort}/`));
    expect(err.code).toBe('CONNECT_FAILED');
  });
});
