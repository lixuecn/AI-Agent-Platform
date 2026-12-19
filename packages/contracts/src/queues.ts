/** 队列名常量（PRD FR-07：初期 agent-jobs 与 workflow-jobs）。 */
export const QueueName = {
  SYSTEM_SMOKE: 'system-smoke',
  AGENT_JOBS: 'agent-jobs',
  WORKFLOW_JOBS: 'workflow-jobs',
} as const;

export type QueueName = (typeof QueueName)[keyof typeof QueueName];

export interface SmokeJobData {
  id: string;
  echo: string;
}

export const smokeResultKey = (id: string): string => `smoke:${id}`;
