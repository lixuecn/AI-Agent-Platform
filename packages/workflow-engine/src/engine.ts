import {
  type AgentNodeData,
  isAgentNode,
  type WorkflowDefinition,
  type WorkflowNode,
} from '@agent-studio/contracts';

/** 服务节点在编排中的状态（与 NodeRun 状态一致）。 */
export type NodeState =
  | 'PENDING'
  | 'READY'
  | 'RUNNING'
  | 'WAITING_EXTERNAL'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'SKIPPED'
  | 'CANCELLED';

const TERMINAL: readonly NodeState[] = ['SUCCEEDED', 'FAILED', 'SKIPPED', 'CANCELLED'];
export const isTerminalNode = (s: NodeState) => TERMINAL.includes(s);
/** 未成功的终态：必需节点处于这些状态即阻断下游、Run 失败 */
const UNSUCCESSFUL: readonly NodeState[] = ['FAILED', 'SKIPPED', 'CANCELLED'];

export interface CompiledAgent {
  id: string;
  data: AgentNodeData;
  /** 直接依赖的服务节点（穿过开始、并行、汇聚节点） */
  deps: string[];
}

export interface CompiledWorkflow {
  /** 服务节点，按拓扑顺序 */
  agents: CompiledAgent[];
  /** End 的直接上游服务节点：最终输出 */
  outputs: string[];
}

/**
 * 编译（已通过结构校验的）定义：只保留服务节点，结构节点（Start/Parallel/Merge/End）折叠为依赖关系。
 * Merge 的语义由此自然得到：其后的节点依赖汇聚前的全部服务节点。
 */
export function compileWorkflow(def: WorkflowDefinition): CompiledWorkflow {
  const byId = new Map(def.nodes.map((n) => [n.id, n]));
  const inc = new Map<string, string[]>(def.nodes.map((n) => [n.id, []]));
  for (const e of def.edges) inc.get(e.target)?.push(e.source);
  const memo = new Map<string, string[]>();
  const agentDeps = (id: string): string[] => {
    const hit = memo.get(id);
    if (hit) return hit;
    const set = new Set<string>();
    for (const s of inc.get(id) ?? []) {
      const src = byId.get(s) as WorkflowNode;
      if (isAgentNode(src)) set.add(s);
      else for (const d of agentDeps(s)) set.add(d);
    }
    const r = [...set].sort();
    memo.set(id, r);
    return r;
  };
  // 拓扑顺序（依赖在前）
  const agents: CompiledAgent[] = [];
  const placed = new Set<string>();
  const pending = def.nodes.filter(isAgentNode);
  while (pending.length > 0) {
    const i = pending.findIndex((n) => agentDeps(n.id).every((d) => placed.has(d)));
    if (i < 0) throw new Error('工作流存在环，无法编译');
    const n = pending.splice(i, 1)[0]!;
    agents.push({ id: n.id, data: n.data, deps: agentDeps(n.id) });
    placed.add(n.id);
  }
  const end = def.nodes.find((n) => n.type === 'end');
  return { agents, outputs: end ? agentDeps(end.id) : [] };
}

export interface StepResult {
  /** 依赖已全部满足、应进入 READY 的节点 */
  ready: string[];
  /** 应标记 SKIPPED 的节点（必需上游未成功） */
  skip: string[];
  /** 停止派发：应标记 CANCELLED 的待执行节点（Run 失败中或已超时，与失败无依赖关系） */
  cancel: string[];
  /** 首个未成功的必需节点（Run 失败的原因）；超时等非节点原因为 null */
  failedNode: string | null;
  /** Run 是否在失败中（必需节点未成功或已中止）：不再产生 READY */
  failing: boolean;
  /** 全部服务节点终态后的结论 */
  done: 'succeeded' | 'failed' | null;
}

/**
 * 计算下一步（15 REQ-004.01 / 04.03，纯函数）。规则：
 * - 等待中的节点：必需依赖 FAILED 或任一依赖 SKIPPED（失败的下游，含经过可选节点）→ SKIPPED；
 *   任一依赖未终态 → 继续等待；否则 → READY
 *   （可选依赖失败不阻断，下游按映射默认值取值）；
 * - 任一必需节点未成功（或 `abort` 中止）→ 失败中：不再产生 READY，与失败无关的等待节点 CANCELLED；
 * - 全部终态：必需节点都成功 → succeeded，否则 failed。
 * 跳过与取消在一次计算内级联到不动点。
 */
export function nextStep(
  wf: CompiledWorkflow,
  states: Record<string, NodeState>,
  opts: { abort?: boolean } = {},
): StepResult {
  const s = { ...states };
  const ready: string[] = [];
  const skip: string[] = [];
  const cancel: string[] = [];
  const required = (id: string) => wf.agents.find((a) => a.id === id)?.data.required !== false;
  const firstFailed = () =>
    wf.agents.find((a) => a.data.required !== false && UNSUCCESSFUL.includes(s[a.id] ?? 'PENDING'))
      ?.id ?? null;
  /** Run 失败的根因：优先真正 FAILED 的必需节点，SKIPPED / CANCELLED 只作防御性回退（R5-I02） */
  const rootFailed = () =>
    wf.agents.find((a) => a.data.required !== false && s[a.id] === 'FAILED')?.id ?? firstFailed();
  /**
   * 被失败阻断（R5-I04）：沿依赖传播失败原因——必需依赖 FAILED，或任一依赖已 SKIPPED（它本身就在失败的下游，
   * 可选也一样）。依赖被“停止派发”取消（CANCELLED）不算阻断：与失败无关，下游同样按取消处理。
   */
  const blockedBy = (deps: string[]) =>
    deps.some((d) => s[d] === 'SKIPPED' || (required(d) && s[d] === 'FAILED'));

  let changed = true;
  while (changed) {
    changed = false;
    const failing = !!opts.abort || firstFailed() !== null;
    for (const a of wf.agents) {
      if ((s[a.id] ?? 'PENDING') !== 'PENDING') continue;
      if (blockedBy(a.deps)) {
        s[a.id] = 'SKIPPED';
        skip.push(a.id);
        changed = true;
        continue;
      }
      if (failing) {
        s[a.id] = 'CANCELLED';
        cancel.push(a.id);
        changed = true;
        continue;
      }
      if (a.deps.every((d) => isTerminalNode(s[d] ?? 'PENDING'))) {
        s[a.id] = 'READY';
        ready.push(a.id);
        changed = true;
      }
    }
  }
  const failedNode = rootFailed();
  const failing = !!opts.abort || failedNode !== null;
  const allDone = wf.agents.every((a) => isTerminalNode(s[a.id] ?? 'PENDING'));
  return {
    ready,
    skip,
    cancel,
    failedNode,
    failing,
    done: allDone ? (failing ? 'failed' : 'succeeded') : null,
  };
}

/**
 * 整次 Run 总期限（REQ-004.05）：min(关键路径上节点超时之和, 上限)。
 * `timeoutOf` 返回节点的生效超时（毫秒）。
 */
export function workflowDeadlineMs(
  wf: CompiledWorkflow,
  timeoutOf: (nodeId: string) => number,
  maxMs: number,
): number {
  const finish = new Map<string, number>();
  for (const a of wf.agents) {
    const start = Math.max(0, ...a.deps.map((d) => finish.get(d) ?? 0));
    finish.set(a.id, start + timeoutOf(a.id));
  }
  return Math.min(Math.max(0, ...finish.values()), maxMs);
}
