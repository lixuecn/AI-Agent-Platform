import {
  type AgentInvocationStatus,
  JOB_STATUS_LABELS,
  type JobStatus,
  type NodeRunStatus,
  RUN_STATUS_LABELS,
  type RunEventType,
  type RunStatus,
} from '@agent-studio/contracts';

export { JOB_STATUS_LABELS, RUN_STATUS_LABELS };

export const JOB_STATUS_COLORS: Record<JobStatus, string> = {
  QUEUED: 'default',
  RUNNING: 'processing',
  REVIEWING: 'gold',
  COMPLETED: 'success',
  FAILED: 'error',
  CANCELLED: 'default',
  DISPUTED: 'warning',
};

export const RUN_STATUS_COLORS: Record<RunStatus, string> = {
  QUEUED: 'default',
  RUNNING: 'processing',
  WAITING_EXTERNAL: 'processing',
  RETRY_WAIT: 'warning',
  CANCEL_REQUESTED: 'warning',
  UNKNOWN_OUTCOME: 'orange',
  SUCCEEDED: 'success',
  FAILED: 'error',
  CANCELLED: 'default',
};

export const NODE_STATUS_LABELS: Record<NodeRunStatus, string> = {
  PENDING: '等待中',
  READY: '待派发',
  RUNNING: '执行中',
  WAITING_EXTERNAL: '服务方处理中',
  SUCCEEDED: '已完成',
  FAILED: '失败',
  SKIPPED: '已跳过',
  CANCELLED: '已取消',
  WAITING_CONFIRMATION: '等待确认更换服务',
};

export const INVOCATION_STATUS_LABELS: Record<AgentInvocationStatus, string> = {
  PREPARED: '已准备',
  SENT: '已发送',
  RETRY_WAIT: '等待重试',
  ACCEPTED: '已受理',
  SUCCEEDED: '成功',
  FAILED: '失败',
  CANCELLED: '已取消',
  UNKNOWN: '结果不明',
};

export const EVENT_LABELS: Record<RunEventType, string> = {
  'job.queued': '任务已受理，排队中',
  'assignment.accepted': '服务已接单',
  'node.ready': '节点待派发',
  'run.started': '开始执行',
  'node.started': '节点开始执行',
  'invocation.sent': '已向服务方发送请求',
  'invocation.accepted': '服务方已受理（异步）',
  'invocation.waiting': '等待服务方完成',
  'invocation.retrying': '暂时失败，稍后重试',
  'invocation.uncertain': '结果不明，等待核对',
  'node.completed': '节点完成',
  'node.failed': '节点失败',
  'node.cancelled': '节点已取消',
  'node.skipped': '上游未完成，节点已跳过',
  'run.cancel_requested': '已请求取消',
  'run.succeeded': '执行完成，等待验收',
  'run.failed': '执行失败',
  'run.cancelled': '已取消',
  'run.unknown_outcome': '结果待核对',
  'credit.updated': '积分冻结变化',
  'invocation.late_result': '收到迟到的结果（仅记录）',
  'node.artifacts_processing': '服务方已返回结果，产物处理中',
  'artifact.created': '产物已入库',
  'job.reviewing': '部分交付，等待验收',
  'job.completed': '验收通过，已结算',
  'job.rejected': '成果被拒绝',
  'job.closed': '人工处理：全额退还',
  'job.redo': '已重做，新的执行已开始',
  'invocation.reconciled': '人工核对结果',
  'invocation.cancel_sent': '取消请求',
  'message.delta': '服务方推送的实时内容',
  'message.delta_truncated': '实时内容超过上限',
  'node.switched': '服务失败，已自动更换服务',
  'node.switch_requested': '服务失败，等待确认更换服务',
  'node.switch_resolved': '更换服务请求已处理',
};

export const HOLD_STATUS_LABELS: Record<string, string> = {
  HELD: '冻结中',
  SETTLED: '已结算',
  RELEASED: '已释放',
};

/**
 * 任务状态标签：任务停在“执行中”而当前 Run 结果待核对或取消中时，优先显示 Run 的状态（CR 第 3 轮 N-05）。
 */
export function jobStatusTag(
  status: JobStatus,
  runStatus: RunStatus | null,
): { label: string; color: string } {
  if (status === 'RUNNING' && (runStatus === 'UNKNOWN_OUTCOME' || runStatus === 'CANCEL_REQUESTED'))
    return { label: RUN_STATUS_LABELS[runStatus], color: RUN_STATUS_COLORS[runStatus] };
  return { label: JOB_STATUS_LABELS[status], color: JOB_STATUS_COLORS[status] };
}
