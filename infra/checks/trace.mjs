// 按 invocationId 从限定时间窗口的 JSON 日志中串起一次执行的各阶段（19 REQ-004）。
// 受理时还没有 invocationId，按 runId 关联。只输出白名单字段，不输出正文或密钥。
//
// 用法：node infra/checks/trace.mjs <invocationId> [--expect <profile>] < logs.jsonl
// profile 决定必须出现的阶段（19 CR B-I06：任一阶段缺失、关联不一致均以非 0 退出）：
//   async-image  受理、派发认领、发送、轮询、产物入库（异步图片任务）
//   async        受理、派发认领、发送、轮询（异步纯文本）
//   sync-image   受理、派发认领、发送、产物入库（同步返回产物）
//   sync         受理、派发认领、发送（同步纯文本，默认）
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

const ACCEPTED = 'job accepted';
const CLAIMED = 'dispatch claimed';
const SENDING = 'invocation sending';
const POLLING = 'invocation polling';
const INGEST = 'artifact ingest processed';
const PROFILES = {
  'async-image': [ACCEPTED, CLAIMED, SENDING, POLLING, INGEST],
  async: [ACCEPTED, CLAIMED, SENDING, POLLING],
  'sync-image': [ACCEPTED, CLAIMED, SENDING, INGEST],
  sync: [ACCEPTED, CLAIMED, SENDING],
};
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { expect: { type: 'string', default: 'sync' } },
});
const id = positionals[0];
if (!id) throw new Error('需要 invocationId');
const expected = PROFILES[values.expect];
if (!expected)
  throw new Error(`未知的 --expect：${values.expect}（可选 ${Object.keys(PROFILES).join('、')}）`);
const stages = new Set(Object.values(PROFILES).flat());

// 19 CR R3：先收集，再校验，最后才按 runId 关联——目标调用的每条 Worker 记录都要过必填校验，不能因缺 runId 被提前过滤。
const accepted = [];
const target = [];
for await (const line of createInterface({ input: process.stdin })) {
  let row;
  try {
    row = JSON.parse(line);
  } catch {
    continue;
  }
  if (!stages.has(row?.msg)) continue;
  const { time, msg, jobId, runId, nodeId, invocationId, pollNo } = row;
  // 受理日志由 HTTP 请求上下文输出，requestId 可取 pino-http 的 req.id；Worker 日志必须自带 requestId（R3-I01）
  if (msg === ACCEPTED)
    accepted.push({ time, msg, requestId: row.requestId ?? row.req?.id, jobId, runId });
  else if (invocationId === id)
    target.push({
      time,
      msg,
      requestId: row.requestId,
      jobId,
      runId,
      nodeId,
      invocationId,
      pollNo,
    });
}

const problems = [];
const isId = (v) => typeof v === 'string' && v.length > 0;
// 必填标识先于一致性检查（R2-I02）：全部缺失时集合只有一个 undefined，不能算“一致”
for (const r of target) {
  for (const key of ['requestId', 'jobId', 'runId', 'nodeId'])
    if (!isId(r[key])) problems.push(`${r.msg} 缺少 ${key}`);
  if (r.msg === POLLING && !(Number.isInteger(r.pollNo) && r.pollNo > 0))
    problems.push('轮询日志的 pollNo 须为正整数');
}
const runs = new Set(target.map((r) => r.runId).filter(isId));
if (runs.size !== 1) problems.push(`该调用应关联恰好一个 runId，实际 ${runs.size} 个`);
const [runId] = runs;
const acceptedOfRun = accepted.filter((r) => r.runId === runId);
for (const r of acceptedOfRun)
  for (const key of ['requestId', 'jobId'])
    if (!isId(r[key])) problems.push(`${r.msg} 缺少 ${key}`);
const chain = [...acceptedOfRun, ...target].sort((a, b) => a.time - b.time);
for (const r of chain) console.log(JSON.stringify(r));

const jobIds = new Set(chain.map((r) => r.jobId).filter(isId));
if (jobIds.size > 1) problems.push(`jobId 不一致：${[...jobIds].join(',')}`);
const nodeIds = new Set(target.map((r) => r.nodeId).filter(isId));
if (nodeIds.size > 1) problems.push(`nodeId 不一致：${[...nodeIds].join(',')}`);
const present = new Set(chain.map((r) => r.msg));
const missing = expected.filter((s) => !present.has(s));
if (missing.length) problems.push(`缺少阶段：${missing.join('、')}`);

if (problems.length) {
  for (const p of problems) console.error(p);
  process.exitCode = 1;
}
