import { z } from 'zod';

/**
 * 15 跨服务固定工作流（PRD §11.4、FR-11）。
 * 定义只描述结构与映射；结构规则（唯一 Start、可达 End、无环、映射只引用上游等）由
 * `@agent-studio/workflow-engine` 的校验器统一判定并返回全部错误。
 */

export const WORKFLOW_LIMITS = {
  /** 每个工作流的节点数上限（待确认 3） */
  maxNodes: 20,
  /** 整次 Run 总期限上限（REQ-004.05，可由 WORKFLOW_MAX_TIMEOUT_MS 覆盖） */
  maxTimeoutMs: 30 * 60_000,
  /** 每个 Agent 节点的映射键数上限 */
  maxMappingKeys: 20,
  /** 常量映射值序列化后的最大字节数 */
  maxLiteralBytes: 4096,
} as const;

export const WORKFLOW_NODE_TYPES = ['start', 'agent', 'parallel', 'merge', 'end'] as const;
export type WorkflowNodeType = (typeof WORKFLOW_NODE_TYPES)[number];

export const WORKFLOW_NODE_TYPE_LABELS: Record<WorkflowNodeType, string> = {
  start: '开始',
  agent: '服务',
  parallel: '并行',
  merge: '汇聚',
  end: '结束',
};

const NODE_ID = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const FIELD = '[A-Za-z_][A-Za-z0-9_]{0,63}';
const NODE_REF = '[A-Za-z][A-Za-z0-9_-]{0,39}';

/**
 * 映射白名单路径（REQ-001.01）：只允许以下形式，不 eval、不支持模板表达式：
 * - `job.input.<字段>[.<字段>…]`
 * - `nodes.<id>.output.text`
 * - `nodes.<id>.output.json.<字段>[.<字段>…]`（把上游输出文本按 JSON 解析后取字段）
 * - `nodes.<id>.artifacts`（上游已入库产物的短期读取地址列表）
 */
export const MAPPING_PATH_RE = new RegExp(
  `^(?:job\\.input(?:\\.${FIELD})+|nodes\\.(${NODE_REF})\\.(?:output\\.text|output\\.json(?:\\.${FIELD})+|artifacts))$`,
);

/** 解析映射路径；不在白名单内返回 null。 */
export function parseMappingPath(
  path: string,
):
  | { source: 'job'; fields: string[] }
  | { source: 'node'; nodeId: string; kind: 'text' | 'json' | 'artifacts'; fields: string[] }
  | null {
  const m = MAPPING_PATH_RE.exec(path);
  if (!m) return null;
  const parts = path.split('.');
  if (parts[0] === 'job') return { source: 'job', fields: parts.slice(2) };
  const nodeId = m[1]!;
  if (parts[2] === 'artifacts') return { source: 'node', nodeId, kind: 'artifacts', fields: [] };
  if (parts[3] === 'text') return { source: 'node', nodeId, kind: 'text', fields: [] };
  return { source: 'node', nodeId, kind: 'json', fields: parts.slice(4) };
}

/** 映射值：白名单路径 | `{literal}` 常量 | `{path, default}`（上游可选节点未成功时使用默认值）。 */
export const mappingValueSchema = z.union([
  z.string().max(300),
  z.object({ literal: z.unknown() }).strict(),
  z.object({ path: z.string().max(300), default: z.unknown().optional() }).strict(),
]);
export type MappingValue = z.infer<typeof mappingValueSchema>;

const capabilityId = z.string().regex(/^[a-z]+(\.[a-z_]+)+$/, '能力 ID 格式不正确');

export const agentNodeDataSchema = z
  .object({
    /** 展示名称 */
    label: z.string().trim().min(1).max(40).optional(),
    capabilityId,
    /** 固定服务（可选）：不填则报价时按能力匹配取第一名 */
    agentId: z.string().uuid().optional(),
    agentVersion: z.number().int().min(1).optional(),
    /** 必需节点失败阻断下游、Run 失败；可选节点失败时下游使用映射声明的默认值 */
    required: z.boolean().default(true),
    inputMapping: z.record(z.string().regex(new RegExp(`^${FIELD}$`)), mappingValueSchema),
    /** 是否把任务附件发给该节点（默认不发，最小化外发） */
    attachments: z.boolean().default(false),
    /** 节点超时（秒）：与服务声明的超时取较小者 */
    timeoutSeconds: z.number().int().min(1).max(1800).optional(),
  })
  .strict();
export type AgentNodeData = z.output<typeof agentNodeDataSchema>;

const position = z.object({ x: z.number().finite(), y: z.number().finite() });

const structuralData = z
  .object({ label: z.string().trim().min(1).max(40).optional() })
  .strict()
  .default({});
const structural = <T extends 'start' | 'parallel' | 'merge' | 'end'>(type: T) =>
  z.object({ id: z.string(), type: z.literal(type), position, data: structuralData });

export const workflowNodeSchema = z.discriminatedUnion('type', [
  z.object({ id: z.string(), type: z.literal('agent'), position, data: agentNodeDataSchema }),
  structural('start'),
  structural('parallel'),
  structural('merge'),
  structural('end'),
]);

export interface WorkflowNode {
  id: string;
  type: WorkflowNodeType;
  position: { x: number; y: number };
  data: AgentNodeData | { label?: string };
}
export interface WorkflowAgentNode extends WorkflowNode {
  type: 'agent';
  data: AgentNodeData;
}

export const workflowEdgeSchema = z.object({
  id: z.string(),
  source: z.string(),
  target: z.string(),
});
export type WorkflowEdge = z.infer<typeof workflowEdgeSchema>;

export const workflowDefinitionSchema = z.object({
  schemaVersion: z.literal(1),
  name: z.string().trim().min(1).max(100),
  description: z.string().max(1000).optional(),
  nodes: z.array(workflowNodeSchema).max(200),
  edges: z.array(workflowEdgeSchema).max(400),
});
export interface WorkflowDefinition {
  schemaVersion: 1;
  name: string;
  description?: string;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
}

export const isAgentNode = (n: WorkflowNode): n is WorkflowAgentNode => n.type === 'agent';
export const NODE_ID_RE = NODE_ID;

export const WORKFLOW_ERROR_CODES = [
  'SCHEMA_INVALID',
  'TOO_MANY_NODES',
  'DUPLICATE_ID',
  'INVALID_ID',
  'START_COUNT',
  'END_COUNT',
  'START_HAS_INCOMING',
  'END_HAS_OUTGOING',
  'DANGLING_EDGE',
  'DUPLICATE_EDGE',
  'CYCLE',
  'UNREACHABLE',
  'DEAD_END',
  'PARALLEL_FANOUT',
  'MERGE_FANIN',
  'MAPPING_INVALID',
  'MAPPING_NOT_UPSTREAM',
  'LITERAL_TOO_LARGE',
  'NO_AGENT',
  'NO_REQUIRED_AGENT',
] as const;
export type WorkflowErrorCode = (typeof WORKFLOW_ERROR_CODES)[number];

export interface WorkflowValidationError {
  code: WorkflowErrorCode;
  nodeId?: string;
  edgeId?: string;
  /** 映射键（MAPPING_*） */
  key?: string;
  message: string;
}

// ───────────── 内置模板（REQ-002.02） ─────────────

export interface WorkflowTemplate {
  /** 内置模板的稳定键（种子按它幂等） */
  key: string;
  definition: WorkflowDefinition;
}

/** 文案 → 图片（PRD §14.1 演示；§11.4 示例的能力版） */
export const COPY_IMAGE_TEMPLATE: WorkflowTemplate = {
  key: 'copy-image',
  definition: {
    schemaVersion: 1,
    name: '文案 → 图片',
    description: '先根据主题写营销文案，再按文案生成配图。',
    nodes: [
      { id: 'start', type: 'start', position: { x: 160, y: 0 }, data: {} },
      {
        id: 'copy',
        type: 'agent',
        position: { x: 160, y: 120 },
        data: {
          label: '营销文案',
          capabilityId: 'text.copywrite',
          required: true,
          attachments: true,
          inputMapping: { prompt: 'job.input.prompt' },
        },
      },
      {
        id: 'image',
        type: 'agent',
        position: { x: 160, y: 240 },
        data: {
          label: '配图生成',
          capabilityId: 'image.generate',
          required: true,
          attachments: false,
          inputMapping: { prompt: 'nodes.copy.output.text' },
        },
      },
      { id: 'end', type: 'end', position: { x: 160, y: 360 }, data: {} },
    ],
    edges: [
      { id: 'e1', source: 'start', target: 'copy' },
      { id: 'e2', source: 'copy', target: 'image' },
      { id: 'e3', source: 'image', target: 'end' },
    ],
  },
};

/** 营销素材（PRD §4.3）：N1 调研 ∥ N2 竞品 → N3 文案 → N4 图片 → N5 检查汇总 */
export const MARKETING_TEMPLATE: WorkflowTemplate = {
  key: 'marketing-assets',
  definition: {
    schemaVersion: 1,
    name: '营销素材',
    description: '品牌调研与竞品分析并行，汇聚后写文案、生成图片，最后检查汇总。',
    nodes: [
      { id: 'start', type: 'start', position: { x: 240, y: 0 }, data: {} },
      { id: 'fork', type: 'parallel', position: { x: 240, y: 90 }, data: {} },
      {
        id: 'research',
        type: 'agent',
        position: { x: 80, y: 180 },
        data: {
          label: '品牌调研',
          capabilityId: 'text.research',
          required: true,
          attachments: true,
          inputMapping: { prompt: 'job.input.prompt' },
        },
      },
      {
        id: 'analysis',
        type: 'agent',
        position: { x: 400, y: 180 },
        data: {
          label: '竞品分析',
          capabilityId: 'text.analysis',
          required: true,
          attachments: false,
          inputMapping: { prompt: 'job.input.prompt' },
        },
      },
      { id: 'join', type: 'merge', position: { x: 240, y: 270 }, data: {} },
      {
        id: 'copy',
        type: 'agent',
        position: { x: 240, y: 360 },
        data: {
          label: '营销文案',
          capabilityId: 'text.copywrite',
          required: true,
          attachments: false,
          inputMapping: {
            prompt: 'job.input.prompt',
            research: 'nodes.research.output.text',
            analysis: 'nodes.analysis.output.text',
          },
        },
      },
      {
        id: 'image',
        type: 'agent',
        position: { x: 240, y: 450 },
        data: {
          label: '图片生成',
          capabilityId: 'image.generate',
          required: true,
          attachments: false,
          inputMapping: { prompt: 'nodes.copy.output.text' },
        },
      },
      {
        id: 'review',
        type: 'agent',
        position: { x: 240, y: 540 },
        data: {
          label: '检查汇总',
          capabilityId: 'text.review',
          required: true,
          attachments: false,
          inputMapping: {
            prompt: 'nodes.copy.output.text',
            images: 'nodes.image.artifacts',
          },
        },
      },
      { id: 'end', type: 'end', position: { x: 240, y: 630 }, data: {} },
    ],
    edges: [
      { id: 'e1', source: 'start', target: 'fork' },
      { id: 'e2', source: 'fork', target: 'research' },
      { id: 'e3', source: 'fork', target: 'analysis' },
      { id: 'e4', source: 'research', target: 'join' },
      { id: 'e5', source: 'analysis', target: 'join' },
      { id: 'e6', source: 'join', target: 'copy' },
      { id: 'e7', source: 'copy', target: 'image' },
      { id: 'e8', source: 'copy', target: 'review' },
      { id: 'e9', source: 'image', target: 'review' },
      { id: 'e10', source: 'review', target: 'end' },
    ],
  },
};

export const WORKFLOW_TEMPLATES: readonly WorkflowTemplate[] = [
  COPY_IMAGE_TEMPLATE,
  MARKETING_TEMPLATE,
];

// ───────────── 查询视图（REQ-002.03） ─────────────

export interface WorkflowNodeInfo {
  id: string;
  label: string;
  capabilityId: string;
  capabilityName: string;
  required: boolean;
  /** 当前可匹配候选数（固定服务时为 1 或 0） */
  candidateCount: number;
  /** 参考服务费区间（不含平台费）；无候选为 null */
  priceRange: { min: number; max: number } | null;
  /** 候选池是否扫描完整（false 时候选数与区间只覆盖已扫描部分） */
  candidatesComplete: boolean;
}

export interface WorkflowSummaryView {
  id: string;
  key: string | null;
  name: string;
  description: string | null;
  builtin: boolean;
  version: number;
  nodeCount: number;
  capabilities: string[];
}

export interface WorkflowDetailView extends WorkflowSummaryView {
  versionId: string;
  definition: WorkflowDefinition;
  nodes: WorkflowNodeInfo[];
  /** 参考总报价区间（服务费之和 + 平台费）；任一节点无候选为 null */
  totalRange: { min: number; max: number } | null;
  feeRuleVersion: number;
}

/** 运行图：冻结的工作流版本（Run 快照里附带） */
export interface RunWorkflowView {
  workflowId: string;
  versionId: string;
  version: number;
  name: string;
  definition: WorkflowDefinition;
  /** 最终输出节点（End 的直接上游服务节点） */
  outputNodeIds: string[];
  deadlineAt: string | null;
}
