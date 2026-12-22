/** 队列名常量（PRD FR-09）。13 起改用 PRD 队列名，原 agent-jobs / workflow-jobs 删除（未被使用）。 */
export const QueueName = {
  SYSTEM_SMOKE: 'system-smoke',
  /** 10：受控健康探测 */
  AGENT_HEALTH: 'agent-health',
  /** 10：调用指标按小时回算 */
  AGENT_METRICS: 'agent-metrics',
  /** 13：派发与调用外部 Agent（含技术重试） */
  AGENT_DISPATCH: 'agent-dispatch',
  /** 13：异步任务状态轮询 */
  AGENT_STATUS: 'agent-status',
  /** 13：恢复与核对扫描 */
  JOB_RECOVERY: 'job-recovery',
  /** 14：产物下载入库（13 投递，14 消费） */
  ARTIFACT_INGEST: 'artifact-ingest',
  /** 14：运行事件保留清理（每日） */
  EVENTS_RETENTION: 'events-retention',
  /** 16：验收后结算与奖励对账 */
  SETTLEMENT: 'settlement',
  /** 16：待验收提醒与超期转人工 */
  REVIEW_REMINDER: 'review-reminder',
  /** 16：评分统计（每 10 分钟） */
  RATING_ROLLUP: 'rating-rollup',
  /** 15：工作流编排（DAG 编排器，唯一推进者） */
  WORKFLOW_CONTROL: 'workflow-control',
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
