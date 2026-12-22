import { type MappingValue, parseMappingPath } from '@agent-studio/contracts';
import type { NodeState } from './engine';

export interface UpstreamOutput {
  status: NodeState;
  /** 输出文本（超出存库上限时由调用方先读回） */
  text: string | null;
  /** 已入库（CLEAN）产物 ID，按序 */
  artifactIds: string[];
}

export interface MappingContext {
  jobInput: Record<string, unknown>;
  nodes: Record<string, UpstreamOutput>;
}

export type ResolvedInput =
  | {
      ok: true;
      /** 发送给服务的输入（不含产物字段） */
      input: Record<string, unknown>;
      /** 产物字段：发送前由 Worker 换成短期读取地址（不放进输入，避免把用户数据当作产物引用） */
      artifacts: { key: string; artifactIds: string[] }[];
    }
  | { ok: false; key: string; message: string };

const MISSING = Symbol('missing');

function dig(value: unknown, fields: string[]): unknown {
  let cur: unknown = value;
  for (const f of fields) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return MISSING;
    if (!Object.prototype.hasOwnProperty.call(cur, f)) return MISSING;
    cur = (cur as Record<string, unknown>)[f];
  }
  return cur === undefined ? MISSING : cur;
}

/**
 * 按映射计算节点输入（15 REQ-004.02）：只取映射声明的字段，不把全部上游上下文发给服务。
 * - 路径只取白名单形式（定义已校验，这里仍按同一解析器处理，不 eval）；
 * - 上游节点未成功（可选节点失败或跳过）：有默认值取默认值，否则映射目标缺失 → MAPPING_UNRESOLVED（R5-I03）；
 * - 上游成功但字段缺失（job.input 缺字段、文本不是 JSON、JSON 无该字段）：有默认值取默认值，否则 MAPPING_UNRESOLVED。
 */
export function resolveInput(
  mapping: Record<string, MappingValue>,
  ctx: MappingContext,
): ResolvedInput {
  const input: Record<string, unknown> = {};
  const artifacts: { key: string; artifactIds: string[] }[] = [];
  for (const [key, value] of Object.entries(mapping)) {
    if (typeof value === 'object' && 'literal' in value) {
      input[key] = value.literal ?? null;
      continue;
    }
    const path = typeof value === 'string' ? value : value.path;
    const hasDefault = typeof value === 'object' && 'default' in value;
    const fallback = hasDefault ? (value as { default?: unknown }).default : undefined;
    const p = parseMappingPath(path);
    if (!p) return { ok: false, key, message: `映射 ${key} 的路径不在允许的字段路径内` };

    let got: unknown;
    if (p.source === 'job') {
      got = dig(ctx.jobInput, p.fields);
    } else {
      const up = ctx.nodes[p.nodeId];
      if (!up || up.status !== 'SUCCEEDED') {
        // 上游未成功（可选节点）：只能用声明的默认值；未声明默认值即映射目标缺失（REQ-004.02/04.03）
        if (hasDefault) {
          input[key] = fallback ?? null;
          continue;
        }
        return {
          ok: false,
          key,
          message: `映射 ${key} 的来源节点 ${p.nodeId} 未成功且没有声明默认值`,
        };
      }
      if (p.kind === 'artifacts') {
        artifacts.push({ key, artifactIds: up.artifactIds });
        continue;
      }
      if (p.kind === 'text') got = up.text ?? MISSING;
      else {
        try {
          got = up.text === null ? MISSING : dig(JSON.parse(up.text), p.fields);
        } catch {
          got = MISSING;
        }
      }
    }
    if (got === MISSING) {
      if (hasDefault) {
        input[key] = fallback ?? null;
        continue;
      }
      return { ok: false, key, message: `映射 ${key} 的来源 ${path} 没有值` };
    }
    input[key] = got;
  }
  return { ok: true, input, artifacts };
}
