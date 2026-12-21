/** 队列名常量（PRD FR-07：初期 agent-jobs 与 workflow-jobs）。 */
export const QueueName = {
  SYSTEM_SMOKE: 'system-smoke',
  AGENT_JOBS: 'agent-jobs',
  WORKFLOW_JOBS: 'workflow-jobs',
  /** 10：受控健康探测（PRD FR-09） */
  AGENT_HEALTH: 'agent-health',
} as const;

export type QueueName = (typeof QueueName)[keyof typeof QueueName];

export interface SmokeJobData {
  id: string;
  echo: string;
}

export const smokeResultKey = (id: string): string => `smoke:${id}`;

/**
 * agent-health 队列：调度 tick（补漏：找出已到期的 Agent）与单个 Agent 某个探测周期的探测。
 * `due` 是该周期的到期时间（ISO），任务以它认领周期，同一周期只会探测一次。
 */
export type AgentHealthJobData = { kind: 'tick' } | { kind: 'probe'; agentId: string; due: string };

/** 探测任务的稳定 jobId：同一 Agent 同一周期只入队一次。 */
export const healthProbeJobId = (agentId: string, due: Date): string =>
  `probe-${agentId}-${due.getTime()}`;
