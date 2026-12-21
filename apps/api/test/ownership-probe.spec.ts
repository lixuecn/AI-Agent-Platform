import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SafeHttpClient, SECURE_POLICY } from '@agent-studio/agent-gateway';
import {
  CHALLENGE_FILE_MAX_BYTES,
  FileStubOwnershipProbe,
  ProbeError,
  SystemOwnershipProbe,
} from '../src/verification/ownership-probe.js';

const URL_ = 'https://agent.example.com/.well-known/agent-marketplace-challenge.txt';

let server: http.Server;
let base: string;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/redirect') res.writeHead(302, { location: 'https://evil.example.com' }).end();
    else if (req.url === '/big') res.writeHead(200).end('a'.repeat(CHALLENGE_FILE_MAX_BYTES + 1));
    else if (req.url === '/ok') res.writeHead(200).end('  value\n');
    else res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe('08 DES-001 系统探测', () => {
  it('DNS：分段 TXT 记录拼接；没有记录返回空；其他错误为探测失败', async () => {
    const client = new SafeHttpClient({ policy: SECURE_POLICY });
    const probe = new SystemOwnershipProbe({
      client,
      resolveTxt: async () => [['agent-marketplace-', 'verification=abc'], ['other']],
    });
    expect(await probe.txtRecords('x')).toEqual(['agent-marketplace-verification=abc', 'other']);
    const none = new SystemOwnershipProbe({
      client,
      resolveTxt: async () => {
        throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' });
      },
    });
    expect(await none.txtRecords('x')).toEqual([]);
    const broken = new SystemOwnershipProbe({
      client,
      resolveTxt: async () => {
        throw Object.assign(new Error('timeout'), { code: 'ETIMEOUT' });
      },
    });
    await expect(broken.txtRecords('x')).rejects.toBeInstanceOf(ProbeError);
  });

  it('HTTP：重定向、非 200、超过 4 KB 都失败；正常返回去掉首尾空白', async () => {
    const probe = new SystemOwnershipProbe({
      client: new SafeHttpClient({ policy: { allowInsecure: true } }),
    });
    await expect(probe.challengeFile(`${base}/redirect`)).rejects.toThrow(/重定向/);
    await expect(probe.challengeFile(`${base}/missing`)).rejects.toThrow(/HTTP 404/);
    await expect(probe.challengeFile(`${base}/big`)).rejects.toThrow(/过大/);
    expect(await probe.challengeFile(`${base}/ok`)).toBe('value');
  });

  it('HTTP：解析到私网或回环地址时拒绝且不发起连接（SSRF 防护）', async () => {
    for (const address of ['10.0.0.8', '127.0.0.1', '169.254.169.254', '::1']) {
      const probe = new SystemOwnershipProbe({
        client: new SafeHttpClient({
          policy: SECURE_POLICY,
          lookup: async () => [{ address, family: address.includes(':') ? 6 : 4 }],
        }),
      });
      await expect(probe.challengeFile(URL_)).rejects.toThrow(/不安全/);
    }
    // 非 https 地址同样拒绝
    await expect(
      new SystemOwnershipProbe({
        client: new SafeHttpClient({ policy: SECURE_POLICY }),
      }).challengeFile('http://agent.example.com/x'),
    ).rejects.toThrow(/不安全/);
  });
});

describe('08 文件桩（仅非生产）', () => {
  it('每次读取文件；未配置的地址视为 404', async () => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'stub-')), 'stub.json');
    const probe = new FileStubOwnershipProbe(file);
    expect(await probe.txtRecords('a')).toEqual([]);
    writeFileSync(file, JSON.stringify({ dns: { a: ['v'] }, http: { [URL_]: ' body ' } }));
    expect(await probe.txtRecords('a')).toEqual(['v']);
    expect(await probe.challengeFile(URL_)).toBe('body');
    await expect(probe.challengeFile('https://x.example.com/')).rejects.toThrow(/404/);
  });
});
