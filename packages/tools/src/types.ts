import type { ZodType } from 'zod';
import { z } from 'zod';
import {
  type ArtifactDescriptor,
  TOOL_ID_PATTERN,
  TOOL_RISK_LEVELS,
  TOOL_TIMEOUT_MAX_MS,
  type ToolRiskLevel,
  type UsageInput,
} from '@agent-studio/contracts';

/** 传给工具实现的执行上下文（由网关构造，工具不接触授权与计费）。 */
export interface ToolExecContext {
  userId: string;
  runId: string;
  nodeId: string;
  /** 运行取消或超时时触发。 */
  signal: AbortSignal;
  /**
   * 同一幂等键的中间结果检查点（仅有副作用且带幂等键的调用提供）。
   * 用于“外部付费操作已完成、后续步骤失败”的场景：重试时读取检查点复用结果，不再重复付费调用（04 CR）。
   */
  checkpoint?: ToolCheckpoint;
  /**
   * 外部付费操作已完成时调用（可重复调用，只记第一次）。此后执行失败、超时或取消，且没有可复用的
   * 检查点时，网关把错误标为不可自动重试（再执行就会重复付费），并以 side_effect_failed 结算事件
   * 上报该成本供对账（不向用户计费）（04 重开）。
   */
  markPaid?(usage: UsageInput): void;
}

/** 检查点数据：二进制内容与少量元数据。 */
export interface ToolCheckpointData {
  data: Uint8Array;
  meta: Record<string, string | number | boolean>;
}

export interface ToolCheckpoint {
  /**
   * 读取之前保存的检查点；没有时返回 null。
   * 存储不可用时抛出可重试的 ToolError：不能当作“没有”，否则会重复执行付费操作（04 重开 R1）。
   */
  load(): Promise<ToolCheckpointData | null>;
  /** 保存检查点；失败（存储不可用、占用已被接管）时返回 false，不抛出。 */
  save(value: ToolCheckpointData): Promise<boolean>;
}

export interface ToolResult<O> {
  output: O;
  artifacts?: ArtifactDescriptor[];
  /** 实际用量；缺省按定义的 usage(args) 计。 */
  usage?: UsageInput;
}

/** 工具定义（04 DES-001）。input/output 用 Zod 描述，对外以 JSON Schema 暴露。 */
export interface ToolDefinition<I = unknown, O = unknown> {
  id: string;
  version: number;
  name: string;
  description: string;
  riskLevel: ToolRiskLevel;
  timeoutMs: number;
  hasSideEffects: boolean;
  input: ZodType<I>;
  output: ZodType<O>;
  /** 计费用量（执行前用于预算检查），单价来自 03 价格版本。 */
  usage(args: I): UsageInput;
  /** 调用记录用的参数摘要：自由文本只保留长度等元数据（缺省为参数本身，再按键名脱敏）。 */
  summarizeArgs?(args: I): unknown;
  execute(args: I, ctx: ToolExecContext): Promise<ToolResult<O>>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyToolDefinition = ToolDefinition<any, any>;

/** 定义元数据校验（REQ-001.01）。 */
export const toolMetaSchema = z.object({
  id: z.string().regex(TOOL_ID_PATTERN, '工具 ID 必须是 <域>.<动作> 的小写形式'),
  version: z.number().int().positive(),
  name: z.string().min(1).max(64),
  description: z.string().min(1).max(1000),
  riskLevel: z.enum(TOOL_RISK_LEVELS),
  timeoutMs: z.number().int().positive().max(TOOL_TIMEOUT_MAX_MS),
  hasSideEffects: z.boolean(),
});

export function defineTool<I, O>(def: ToolDefinition<I, O>): ToolDefinition<I, O> {
  return def;
}
