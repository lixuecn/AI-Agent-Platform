import { z } from 'zod';

/**
 * 价格表（03 DES-003）。单价单位为积分：
 * - models：`provider/model` → 每 1000 输入 / 输出 Token 的积分
 * - images：`provider/model` → 每次生成的积分
 * - tools：工具 ID → 每次调用的积分
 * 未出现在价格表中的模型或工具视为不可用，防止零成本调用。
 */
const price = z.number().finite().nonnegative();

export const priceTableSchema = z.object({
  models: z
    .record(z.string().min(1), z.object({ inputPer1k: price, outputPer1k: price }))
    .default({}),
  images: z.record(z.string().min(1), price).default({}),
  tools: z.record(z.string().min(1), price).default({}),
});

export type PriceTable = z.infer<typeof priceTableSchema>;

export const USAGE_KINDS = ['LLM', 'IMAGE', 'TOOL'] as const;
export type UsageKind = (typeof USAGE_KINDS)[number];

export interface UsageInput {
  kind: UsageKind;
  provider: string;
  /** LLM / IMAGE 为模型名；TOOL 为工具 ID。 */
  model?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  /** IMAGE / TOOL 的调用次数，缺省 1。 */
  units?: number;
}

export class PriceNotConfiguredError extends Error {
  constructor(public readonly priceKey: string) {
    super(`未配置单价：${priceKey}`);
    this.name = 'PriceNotConfiguredError';
  }
}

/** 价格表中的查找键。 */
export function priceKeyOf(usage: Pick<UsageInput, 'kind' | 'provider' | 'model'>): string {
  if (usage.kind === 'TOOL') return usage.model || usage.provider;
  return `${usage.provider}/${usage.model ?? ''}`;
}

function nonNegInt(n: number | undefined, fallback: number): number {
  const v = n ?? fallback;
  if (!Number.isInteger(v) || v < 0) throw new RangeError(`用量必须是非负整数：${v}`);
  return v;
}

/** 向上取整；先按 1e-9 修正浮点误差，避免 0.1 × 3 这类结果被多计 1 积分。 */
function ceilCredits(x: number): number {
  return Math.ceil(Math.round(x * 1e9) / 1e9);
}

/** 按价格表计算单条用量的积分（03 REQ-004.02）：单条向上取整为整数。 */
export function calcCredits(table: PriceTable, usage: UsageInput): number {
  const key = priceKeyOf(usage);
  if (usage.kind === 'LLM') {
    const p = table.models[key];
    if (!p) throw new PriceNotConfiguredError(key);
    const input = nonNegInt(usage.inputTokens, 0);
    const output = nonNegInt(usage.outputTokens, 0);
    return ceilCredits((input * p.inputPer1k + output * p.outputPer1k) / 1000);
  }
  const unit = usage.kind === 'IMAGE' ? table.images[key] : table.tools[key];
  if (unit === undefined) throw new PriceNotConfiguredError(key);
  return ceilCredits(nonNegInt(usage.units, 1) * unit);
}
