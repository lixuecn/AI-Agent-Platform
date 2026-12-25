#!/bin/sh
set -eu
for script in infra/backup/*.sh infra/egress/*.sh infra/checks/*.sh; do bash -n "$script"; done
node --input-type=module <<'JS'
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const doc=JSON.parse(readFileSync('infra/docs/openapi.json'));
const ids=new Set();
for(const [path,ops] of Object.entries(doc.paths)){
  assert(!path.startsWith('/dev/'));
  for(const op of Object.values(ops)){
    assert(!ids.has(op.operationId),op.operationId);
    ids.add(op.operationId);
    const names=op.parameters.map(p=>p.in+':'+p.name);
    assert.equal(new Set(names).size,names.length,path);
    for(const [,name] of path.matchAll(/\{(\w+)\}/g))assert(names.includes('path:'+name));
  }
}
console.log(ids.size+' operations');
JS
# trace.mjs（19 CR B-I06）：五个阶段齐全且关联一致才通过；缺阶段、jobId 不一致都失败；只输出白名单字段
full='{"msg":"job accepted","jobId":"j","runId":"r","requestId":"q0","time":1,"secret":"hidden"}
{"msg":"dispatch claimed","jobId":"j","runId":"r","nodeId":"n","requestId":"q1","time":2,"invocationId":"target"}
{"msg":"invocation sending","jobId":"j","runId":"r","nodeId":"n","requestId":"q1","time":3,"invocationId":"target"}
{"msg":"invocation sending","jobId":"j","runId":"r","nodeId":"n","requestId":"q9","time":3,"invocationId":"other"}
{"msg":"invocation polling","jobId":"j","runId":"r","nodeId":"n","requestId":"q2","time":4,"invocationId":"target","pollNo":1}
{"msg":"artifact ingest processed","jobId":"j","runId":"r","nodeId":"n","requestId":"q3","time":5,"invocationId":"target"}'
trace=$(echo "$full" | node infra/checks/trace.mjs target --expect async-image)
for stage in 'job accepted' 'dispatch claimed' 'invocation sending' 'invocation polling' 'artifact ingest processed'; do
  echo "$trace" | grep -q "$stage"
done
if echo "$trace" | grep -Eq 'hidden|other'; then exit 1; fi
if echo "$full" | grep -v 'artifact ingest' | node infra/checks/trace.mjs target --expect async-image >/dev/null 2>&1; then exit 1; fi
echo "$full" | grep -v 'artifact ingest' | node infra/checks/trace.mjs target --expect async >/dev/null
if echo "$full" | sed 's/"jobId":"j","runId":"r","nodeId":"n","requestId":"q2"/"jobId":"x","runId":"r","nodeId":"n","requestId":"q2"/' \
  | node infra/checks/trace.mjs target --expect async-image >/dev/null 2>&1; then exit 1; fi
# 反向样例（19 CR R2-I02）：关键标识全部缺失、为 null、轮询次数非正，都必须失败
must_fail_trace(){ if echo "$1" | node infra/checks/trace.mjs target --expect async-image >/dev/null 2>&1; then echo "trace 应失败：$2" >&2; exit 1; fi; }
must_fail_trace "$(echo "$full" | sed 's/"nodeId":"n",//')" '删除全部 nodeId'
must_fail_trace "$(echo "$full" | sed 's/"jobId":"j"/"jobId":null/')" 'jobId 全部为 null'
must_fail_trace "$(echo "$full" | sed 's/"requestId":"q0",//')" '受理阶段缺 requestId'
must_fail_trace "$(echo "$full" | sed 's/"pollNo":1/"pollNo":0/')" 'pollNo 为 0'
must_fail_trace "$(echo "$full" | sed 's/"nodeId":"n","requestId":"q2"/"nodeId":"m","requestId":"q2"/')" 'nodeId 不一致'
# 19 CR R3-I01：Worker 阶段不允许用 req.id 代替 requestId（逐阶段替换）
for stage in 'dispatch claimed' 'invocation sending' 'invocation polling' 'artifact ingest processed'; do
  must_fail_trace "$(echo "$full" | sed "/\"msg\":\"$stage\".*\"invocationId\":\"target\"/s/\"requestId\":\"\(q[0-9]\)\"/\"req\":{\"id\":\"\1\"}/")" "$stage 只有 req.id"
done
# 19 CR R3-I02：多次轮询时任一条缺 runId 或 runId 为 null 都必须失败，不能被按 runId 过滤掉
poll2='{"msg":"invocation polling","jobId":"j","nodeId":"n","requestId":"q4","time":4.5,"invocationId":"target","pollNo":2}'
must_fail_trace "$full
$poll2" '第二条轮询缺 runId'
must_fail_trace "$full
$(echo "$poll2" | sed 's/"jobId":"j"/"jobId":"j","runId":null/')" '第二条轮询 runId 为 null'
must_fail_trace "$(echo "$full" | sed 's/"runId":"r","nodeId":"n","requestId":"q2"/"nodeId":"n","requestId":"q2"/')
$(echo "$poll2" | sed 's/"jobId":"j"/"jobId":"j","runId":"r"/')" '首条轮询缺 runId'
must_fail_trace "$full
$(echo "$poll2" | sed 's/"jobId":"j"/"jobId":"j","runId":"r2"/')" '轮询指向另一个 runId'
# 多次轮询且标识齐全时通过
echo "$full
$(echo "$poll2" | sed 's/"jobId":"j"/"jobId":"j","runId":"r"/')" | node infra/checks/trace.mjs target --expect async-image >/dev/null
# 受理阶段的 requestId 允许取 HTTP 日志的 req.id
echo "$full" | sed 's/"requestId":"q0"/"req":{"id":"q0"}/' | node infra/checks/trace.mjs target --expect async-image >/dev/null
echo trace ok
