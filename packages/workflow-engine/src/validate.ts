import {
  isAgentNode,
  NODE_ID_RE,
  parseMappingPath,
  WORKFLOW_LIMITS,
  type WorkflowDefinition,
  workflowDefinitionSchema,
  type WorkflowNode,
  type WorkflowValidationError,
} from '@agent-studio/contracts';

export type ValidationResult =
  | { ok: true; definition: WorkflowDefinition; errors: [] }
  | { ok: false; definition: WorkflowDefinition | null; errors: WorkflowValidationError[] };

/**
 * 结构校验（15 REQ-001.02）：先按 Schema 解析，再检查全部结构规则并返回全部错误（不在第一个错误处停止）。
 * 规则：节点数 ≤ 20、ID 合法且唯一、唯一 Start / End、Start 无入边、End 无出边、无悬空与重复边、无环、
 * 每个节点从 Start 可达且能到达 End、Parallel 出边 ≥ 2、Merge 入边 ≥ 2、至少一个服务节点、
 * 映射只用白名单路径且只引用上游服务节点、常量大小受限。
 */
export function validateWorkflow(input: unknown): ValidationResult {
  const parsed = workflowDefinitionSchema.safeParse(input);
  if (!parsed.success)
    return {
      ok: false,
      definition: null,
      errors: parsed.error.issues.map((i) => ({
        code: 'SCHEMA_INVALID',
        message: `${i.path.join('.') || '(根)'}：${i.message}`,
      })),
    };
  const def = parsed.data as WorkflowDefinition;
  const errors: WorkflowValidationError[] = [];
  const add = (e: WorkflowValidationError) => errors.push(e);

  if (def.nodes.length > WORKFLOW_LIMITS.maxNodes)
    add({
      code: 'TOO_MANY_NODES',
      message: `节点数 ${def.nodes.length} 超过上限 ${WORKFLOW_LIMITS.maxNodes}`,
    });

  // ID：格式与唯一（节点与边分别唯一）
  const byId = new Map<string, WorkflowNode>();
  for (const n of def.nodes) {
    if (!NODE_ID_RE.test(n.id))
      add({ code: 'INVALID_ID', nodeId: n.id, message: `节点 ID “${n.id}” 格式不正确` });
    if (byId.has(n.id))
      add({ code: 'DUPLICATE_ID', nodeId: n.id, message: `节点 ID “${n.id}” 重复` });
    else byId.set(n.id, n);
  }
  const edgeIds = new Set<string>();
  for (const e of def.edges) {
    if (edgeIds.has(e.id))
      add({ code: 'DUPLICATE_ID', edgeId: e.id, message: `连线 ID “${e.id}” 重复` });
    edgeIds.add(e.id);
  }

  const starts = def.nodes.filter((n) => n.type === 'start');
  const ends = def.nodes.filter((n) => n.type === 'end');
  if (starts.length !== 1)
    add({ code: 'START_COUNT', message: `必须有且只有一个开始节点（当前 ${starts.length} 个）` });
  if (ends.length !== 1)
    add({ code: 'END_COUNT', message: `必须有且只有一个结束节点（当前 ${ends.length} 个）` });
  if (!def.nodes.some(isAgentNode)) add({ code: 'NO_AGENT', message: '至少需要一个服务节点' });
  // 全部可选的工作流没有明确的成功条件（全部失败也会“成功”）：至少一个必需节点（CR 第 2 轮 R2-I03）
  else if (!def.nodes.some((n) => isAgentNode(n) && n.data.required !== false))
    add({ code: 'NO_REQUIRED_AGENT', message: '至少需要一个必需的服务节点' });

  // 连线：悬空、重复、自环
  const out = new Map<string, string[]>();
  const inc = new Map<string, string[]>();
  for (const n of byId.keys()) {
    out.set(n, []);
    inc.set(n, []);
  }
  const pairs = new Set<string>();
  for (const e of def.edges) {
    const missing = [e.source, e.target].filter((id) => !byId.has(id));
    if (missing.length > 0) {
      add({
        code: 'DANGLING_EDGE',
        edgeId: e.id,
        message: `连线 ${e.id} 指向不存在的节点：${missing.join('、')}`,
      });
      continue;
    }
    const pair = `${e.source}\u0000${e.target}`;
    if (pairs.has(pair)) {
      add({ code: 'DUPLICATE_EDGE', edgeId: e.id, message: `连线 ${e.id} 与已有连线重复` });
      continue;
    }
    pairs.add(pair);
    out.get(e.source)!.push(e.target);
    inc.get(e.target)!.push(e.source);
  }

  for (const n of def.nodes) {
    if (byId.get(n.id) !== n) continue;
    const o = out.get(n.id)!.length;
    const i = inc.get(n.id)!.length;
    if (n.type === 'start' && i > 0)
      add({ code: 'START_HAS_INCOMING', nodeId: n.id, message: '开始节点不能有入边' });
    if (n.type === 'end' && o > 0)
      add({ code: 'END_HAS_OUTGOING', nodeId: n.id, message: '结束节点不能有出边' });
    if (n.type === 'parallel' && o < 2)
      add({ code: 'PARALLEL_FANOUT', nodeId: n.id, message: `并行节点至少 2 条出边（当前 ${o}）` });
    if (n.type === 'merge' && i < 2)
      add({ code: 'MERGE_FANIN', nodeId: n.id, message: `汇聚节点至少 2 条入边（当前 ${i}）` });
  }

  // 环：Kahn 拓扑排序，剩余节点都在环上或依赖环
  const indeg = new Map([...inc].map(([k, v]) => [k, v.length]));
  const queue = [...indeg].filter(([, d]) => d === 0).map(([k]) => k);
  const order: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    order.push(id);
    for (const t of out.get(id)!) {
      indeg.set(t, indeg.get(t)! - 1);
      if (indeg.get(t) === 0) queue.push(t);
    }
  }
  const cyclic = [...byId.keys()].filter((id) => !order.includes(id));
  for (const id of cyclic) add({ code: 'CYCLE', nodeId: id, message: `节点 ${id} 处于环中` });

  // 可达：从 Start 正向可达，且能反向到达 End
  if (starts.length === 1) {
    const seen = reach(starts[0]!.id, out);
    for (const id of byId.keys())
      if (!seen.has(id))
        add({ code: 'UNREACHABLE', nodeId: id, message: `节点 ${id} 从开始节点不可达` });
  }
  if (ends.length === 1) {
    const seen = reach(ends[0]!.id, inc);
    for (const id of byId.keys())
      if (!seen.has(id))
        add({ code: 'DEAD_END', nodeId: id, message: `节点 ${id} 无法到达结束节点` });
  }

  // 映射：白名单路径、只引用上游服务节点（祖先），常量大小受限
  for (const n of def.nodes) {
    if (!isAgentNode(n) || byId.get(n.id) !== n) continue;
    const keys = Object.entries(n.data.inputMapping);
    if (keys.length > WORKFLOW_LIMITS.maxMappingKeys)
      add({
        code: 'MAPPING_INVALID',
        nodeId: n.id,
        message: `映射键最多 ${WORKFLOW_LIMITS.maxMappingKeys} 个`,
      });
    const ancestors = reach(n.id, inc);
    ancestors.delete(n.id);
    for (const [key, value] of keys) {
      if (typeof value === 'object' && 'literal' in value) {
        const size = Buffer.byteLength(JSON.stringify(value.literal ?? null) ?? 'null', 'utf8');
        if (size > WORKFLOW_LIMITS.maxLiteralBytes)
          add({
            code: 'LITERAL_TOO_LARGE',
            nodeId: n.id,
            key,
            message: `常量映射 ${key} 超过 ${WORKFLOW_LIMITS.maxLiteralBytes} 字节`,
          });
        continue;
      }
      const path = typeof value === 'string' ? value : value.path;
      const p = parseMappingPath(path);
      if (!p) {
        add({
          code: 'MAPPING_INVALID',
          nodeId: n.id,
          key,
          message: `映射 ${key} 的路径“${path.slice(0, 80)}”不在允许的字段路径内`,
        });
        continue;
      }
      if (p.source !== 'node') continue;
      const src = byId.get(p.nodeId);
      if (!src || !isAgentNode(src) || !ancestors.has(p.nodeId))
        add({
          code: 'MAPPING_NOT_UPSTREAM',
          nodeId: n.id,
          key,
          message: `映射 ${key} 引用的节点 ${p.nodeId} 不是该节点的上游服务节点`,
        });
    }
  }

  return errors.length === 0
    ? { ok: true, definition: def, errors: [] }
    : { ok: false, definition: def, errors };
}

function reach(from: string, adj: Map<string, string[]>): Set<string> {
  const seen = new Set<string>([from]);
  const stack = [from];
  while (stack.length > 0) {
    for (const t of adj.get(stack.pop()!) ?? []) {
      if (seen.has(t)) continue;
      seen.add(t);
      stack.push(t);
    }
  }
  return seen;
}
