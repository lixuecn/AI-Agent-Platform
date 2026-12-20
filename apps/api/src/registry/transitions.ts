import type { AgentStatus, DraftStatus } from '@agent-studio/contracts';

/** 未发布过的 Agent 的整体状态随草稿状态变化（PRD §4.4）。 */
export const UNPUBLISHED_STATUSES: readonly AgentStatus[] = [
  'DRAFT',
  'VERIFYING',
  'IN_REVIEW',
  'REJECTED',
];

/** 可以编辑草稿的草稿状态（审核中、验证中不能改）。 */
export const EDITABLE_DRAFT: readonly DraftStatus[] = ['CLEAN', 'EDITING', 'REJECTED'];
/** 可以提交审核的草稿状态（CLEAN 表示没有待发布的修改）。 */
export const SUBMITTABLE_DRAFT: readonly DraftStatus[] = ['EDITING', 'REJECTED'];

/** 未发布 Agent 的整体状态与草稿状态对应关系。 */
export function unpublishedStatusFor(draft: DraftStatus): AgentStatus {
  switch (draft) {
    case 'VERIFYING':
      return 'VERIFYING';
    case 'IN_REVIEW':
      return 'IN_REVIEW';
    case 'REJECTED':
      return 'REJECTED';
    default:
      return 'DRAFT';
  }
}

/** 开发者与管理员触发的整体状态转换（条件更新的 from 集合）。 */
export const STATUS_TRANSITIONS = {
  pause: { from: ['PUBLISHED'], to: 'PAUSED' },
  resume: { from: ['PAUSED'], to: 'PUBLISHED' },
  disable: {
    from: ['DRAFT', 'VERIFYING', 'IN_REVIEW', 'REJECTED', 'PUBLISHED', 'PAUSED'],
    to: 'DISABLED',
  },
} as const satisfies Record<string, { from: readonly AgentStatus[]; to: AgentStatus }>;
