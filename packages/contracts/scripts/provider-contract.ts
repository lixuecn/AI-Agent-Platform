import { parseArgs } from 'node:util';
import { runProviderContract } from '../src/provider-contract';

const USAGE = `用法：PROVIDER_TOKEN=<token> pnpm provider:contract <baseUrl> [选项]

对给定的服务方地址执行 Marketplace HTTP v1 协议一致性检查（只访问该地址）。

选项：
  --token <token>            访问凭据。推荐改用环境变量 PROVIDER_TOKEN：pnpm 会把命令行（含 Token）打印到日志
  --sync-capability <name>   同步能力名，默认 copywriter
  --async-capability <name>  异步能力名，默认 image
  --no-async                 跳过异步检查
  --sync-input <json>        同步任务输入，默认 {"prompt":"..."}
  --async-input <json>       异步任务输入，默认 {"prompt":"..."}
  --invalid-input <json>     应被拒绝的输入，默认 {"prompt":""}
  --allow-http               允许 http 产物地址（仅本地测试）
  --poll-timeout <seconds>   异步轮询时限，默认 60
  -h, --help                 显示本帮助`;

function fail(msg: string): never {
  console.error(`${msg}\n\n${USAGE}`);
  process.exit(2);
}

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      token: { type: 'string' },
      'sync-capability': { type: 'string' },
      'async-capability': { type: 'string' },
      'no-async': { type: 'boolean' },
      'sync-input': { type: 'string' },
      'async-input': { type: 'string' },
      'invalid-input': { type: 'string' },
      'allow-http': { type: 'boolean' },
      'poll-timeout': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}
const { values, positionals } = parsed;
if (values.help) {
  console.log(USAGE);
  process.exit(0);
}
if (positionals.length !== 1) fail('需要且只需要一个 baseUrl');
const token = values.token ?? process.env.PROVIDER_TOKEN;
if (!token) fail('缺少 --token（或环境变量 PROVIDER_TOKEN）');

const json = (name: string, v: string | undefined) => {
  if (v === undefined) return undefined;
  try {
    const o: unknown = JSON.parse(v);
    if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error();
    return o as Record<string, unknown>;
  } catch {
    return fail(`${name} 必须是 JSON 对象`);
  }
};
const pollSeconds = values['poll-timeout'] === undefined ? 60 : Number(values['poll-timeout']);
if (!Number.isFinite(pollSeconds) || pollSeconds <= 0) fail('--poll-timeout 必须是正数');

let results;
try {
  results = await runProviderContract({
    baseUrl: positionals[0]!,
    token,
    syncCapability: values['sync-capability'],
    asyncCapability: values['no-async'] ? null : values['async-capability'],
    syncInput: json('--sync-input', values['sync-input']),
    asyncInput: json('--async-input', values['async-input']),
    invalidInput: json('--invalid-input', values['invalid-input']),
    allowInsecureUrls: values['allow-http'] ?? false,
    pollTimeoutMs: pollSeconds * 1000,
  });
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}

for (const r of results) {
  const mark = r.ok ? '✓' : r.skipped ? '-' : '✗';
  console.log(`${mark} [${r.id}] ${r.name}${r.detail ? `：${r.detail}` : ''}`);
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 项通过`);
process.exit(failed.length ? 1 : 0);
