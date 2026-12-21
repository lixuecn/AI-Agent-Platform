import { z } from 'zod';

/** 开发者接口测试（09 REQ-004）。 */
export const AGENT_TEST_MODES = ['contract', 'sample'] as const;
export type AgentTestMode = (typeof AGENT_TEST_MODES)[number];
export const AGENT_TEST_MODE_LABELS: Record<AgentTestMode, string> = {
  contract: '契约测试（发布前置条件）',
  sample: '样例调用',
};
/** 每个 Agent 每分钟最多测试次数；同一 Agent 同时只能有一个测试在进行。 */
export const AGENT_TEST_RATE_PER_MINUTE = 5;
/** 样例输入的 JSON 体积上限。 */
export const AGENT_TEST_INPUT_MAX_BYTES = 16 * 1024;

export const runAgentTestSchema = z
  .object({
    mode: z.enum(AGENT_TEST_MODES, '请选择测试模式'),
    input: z
      .record(z.string(), z.unknown(), '样例输入必须是 JSON 对象')
      .refine(
        (v) => new TextEncoder().encode(JSON.stringify(v)).length <= AGENT_TEST_INPUT_MAX_BYTES,
        `样例输入不能超过 ${AGENT_TEST_INPUT_MAX_BYTES / 1024} KB`,
      ),
  })
  .strict();
export type RunAgentTestInput = z.infer<typeof runAgentTestSchema>;

export interface AgentTestItemView {
  id: string;
  name: string;
  status: 'passed' | 'failed' | 'skipped';
  detail?: string;
}

export interface AgentTestRecordView {
  id: string;
  mode: AgentTestMode;
  passed: boolean;
  /** 服务返回结果标注为模拟（mock）；未拿到结果为 null */
  simulated: boolean | null;
  draftRevision: number;
  /** 草稿在测试之后又修改过 */
  outdated: boolean;
  durationMs: number;
  items: AgentTestItemView[];
  request: unknown;
  response: unknown;
  createdAt: string;
}

/**
 * 按 inputSchema 预填样例输入：优先 examples[0]，其次 default，否则为必填的字符串字段填示例文字。
 */
export function sampleInputFor(schema: unknown): Record<string, unknown> {
  const s = (schema ?? {}) as {
    examples?: unknown[];
    default?: unknown;
    required?: string[];
    properties?: Record<string, { type?: unknown; default?: unknown; examples?: unknown[] }>;
  };
  const isObj = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === 'object' && !Array.isArray(v);
  if (Array.isArray(s.examples) && isObj(s.examples[0])) return s.examples[0];
  if (isObj(s.default)) return s.default;
  const out: Record<string, unknown> = {};
  for (const key of s.required ?? []) {
    const p = s.properties?.[key] ?? {};
    if (p.examples?.length) out[key] = p.examples[0];
    else if (p.default !== undefined) out[key] = p.default;
    else if (p.type === 'string') out[key] = '接口测试样例';
    else if (p.type === 'number' || p.type === 'integer') out[key] = 1;
    else if (p.type === 'boolean') out[key] = true;
    else if (p.type === 'array') out[key] = [];
    else if (p.type === 'object') out[key] = {};
  }
  return out;
}
