import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CHALLENGE_FILE_MAX_BYTES,
  FileStubOwnershipProbe,
  ProbeError,
  SystemOwnershipProbe,
} from '../src/verification/ownership-probe.js';

const URL_ = 'https://agent.example.com/.well-known/agent-marketplace-challenge.txt';

describe('08 DES-001 系统探测', () => {
  it('DNS：分段 TXT 记录拼接；没有记录返回空；其他错误为探测失败', async () => {
    const probe = new SystemOwnershipProbe({
      resolveTxt: async () => [['agent-marketplace-', 'verification=abc'], ['other']],
    });
    expect(await probe.txtRecords('x')).toEqual(['agent-marketplace-verification=abc', 'other']);
    const none = new SystemOwnershipProbe({
      resolveTxt: async () => {
        throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' });
      },
    });
    expect(await none.txtRecords('x')).toEqual([]);
    const broken = new SystemOwnershipProbe({
      resolveTxt: async () => {
        throw Object.assign(new Error('timeout'), { code: 'ETIMEOUT' });
      },
    });
    await expect(broken.txtRecords('x')).rejects.toBeInstanceOf(ProbeError);
  });

  it('HTTP：重定向、非 200、超过 4 KB 都失败；正常返回去掉首尾空白', async () => {
    const respond = (res: Response) => new SystemOwnershipProbe({ get: async () => res });
    await expect(
      respond(
        new Response(null, { status: 302, headers: { location: 'https://evil.example.com' } }),
      ).challengeFile(URL_),
    ).rejects.toThrow(/重定向/);
    await expect(respond(new Response('x', { status: 404 })).challengeFile(URL_)).rejects.toThrow(
      /HTTP 404/,
    );
    await expect(
      respond(new Response('a'.repeat(CHALLENGE_FILE_MAX_BYTES + 1))).challengeFile(URL_),
    ).rejects.toThrow(/过大/);
    expect(await respond(new Response('  value\n')).challengeFile(URL_)).toBe('value');
  });

  it('HTTP：解析到私网或回环地址时拒绝且不发起连接（SSRF 防护）', async () => {
    for (const address of ['10.0.0.8', '127.0.0.1', '169.254.169.254', '::1']) {
      const probe = new SystemOwnershipProbe({
        lookup: async () => [{ address, family: address.includes(':') ? 6 : 4 }],
      });
      await expect(probe.challengeFile(URL_)).rejects.toThrow(/不安全/);
    }
    // 非 https 地址同样拒绝
    await expect(
      new SystemOwnershipProbe().challengeFile('http://agent.example.com/x'),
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
