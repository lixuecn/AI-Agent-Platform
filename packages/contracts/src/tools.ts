/** 04 工具注册中心：前后端共享的类型。 */
export const TOOL_RISK_LEVELS = ['LOW', 'MEDIUM', 'HIGH'] as const;
export type ToolRiskLevel = (typeof TOOL_RISK_LEVELS)[number];

export const TOOL_RISK_LABELS: Record<ToolRiskLevel, string> = {
  LOW: '低风险',
  MEDIUM: '中风险',
  HIGH: '高风险',
};

/** 工具 ID：`<域>.<动作>`，小写。 */
export const TOOL_ID_PATTERN = /^[a-z][a-z0-9]*\.[a-z][a-z0-9_]*$/;

export const TOOL_TIMEOUT_MAX_MS = 120_000;

/** 工具网关错误码（返回给运行时，不是 HTTP 错误）。 */
export const ToolErrorCode = {
  TOOL_NOT_AUTHORIZED: 'TOOL_NOT_AUTHORIZED',
  TOOL_INVALID_ARGS: 'TOOL_INVALID_ARGS',
  TOOL_TIMEOUT: 'TOOL_TIMEOUT',
  TOOL_PROVIDER_ERROR: 'TOOL_PROVIDER_ERROR',
  TOOL_EXECUTION_FAILED: 'TOOL_EXECUTION_FAILED',
  RUN_CANCELLED: 'RUN_CANCELLED',
  BUDGET_EXCEEDED: 'BUDGET_EXCEEDED',
} as const;
export type ToolErrorCode = (typeof ToolErrorCode)[keyof typeof ToolErrorCode];

/** GET /api/v1/tools 的列表项。 */
export interface ToolSummary {
  id: string;
  version: number;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  riskLevel: ToolRiskLevel;
  /** 单次调用的参考积分；未配置单价时为 null（此时工具不可用）。 */
  referenceCredits: number | null;
}
