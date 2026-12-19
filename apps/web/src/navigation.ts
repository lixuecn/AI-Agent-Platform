/** 主导航（PRD §6，中文标签）。 */
import type { Role } from '@agent-studio/contracts';

export interface NavItem {
  path: string;
  label: string;
  /** 需要登录（02 REQ-002.03）。 */
  auth?: boolean;
  /** 需要角色；导航中仅对具备该角色的用户显示。 */
  role?: Role;
}

export const NAV_ITEMS: NavItem[] = [
  { path: '/dashboard', label: '工作台', auth: true },
  { path: '/agents', label: 'Agent 市场' },
  { path: '/my/agents', label: '我的 Agent', auth: true },
  { path: '/jobs', label: '任务中心', auth: true },
  { path: '/workflows', label: '工作流', auth: true },
  { path: '/account/credits', label: '积分账户', auth: true },
  { path: '/admin', label: '管理后台', auth: true, role: 'ADMIN' },
];

/** PRD §6 中尚未实现的路由，先显示“建设中”。 */
const IMPLEMENTED = new Set(['/account/credits']);

export const PLACEHOLDER_ROUTES: NavItem[] = [
  ...NAV_ITEMS.filter((item) => !IMPLEMENTED.has(item.path)),
  { path: '/agents/:id', label: 'Agent 详情' },
  { path: '/my/agents/:id/edit', label: 'Agent 配置', auth: true },
  { path: '/jobs/new', label: '发布任务', auth: true },
  { path: '/jobs/:id', label: '任务详情', auth: true },
  { path: '/runs/:id', label: '执行详情', auth: true },
  { path: '/admin/*', label: '管理后台', auth: true, role: 'ADMIN' },
];
