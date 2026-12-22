/** 主导航（PRD §6，中文标签；06 REQ-006）。 */
import { MANAGEMENT_ROLES, type Role } from '@agent-studio/contracts';

export interface NavItem {
  path: string;
  label: string;
  /** 需要登录（02 REQ-002.03）。 */
  auth?: boolean;
  /** 需要任一角色：路由无权限显示 Forbidden，导航只对具备角色的用户显示。 */
  roles?: readonly Role[];
  /** 仅控制导航显示（页面本身登录即可访问，如开发者中心的申请表单）。 */
  showFor?: readonly Role[];
}

export const NAV_ITEMS: NavItem[] = [
  { path: '/dashboard', label: '工作台', auth: true },
  { path: '/agents', label: 'Agent 市场' },
  { path: '/jobs', label: 'Jobs 大厅', auth: true },
  { path: '/workflows', label: '工作流', auth: true },
  { path: '/developer', label: '开发者中心', auth: true, showFor: ['DEVELOPER'] },
  { path: '/account/credits', label: '积分账户', auth: true },
  { path: '/admin', label: '管理后台', auth: true, roles: MANAGEMENT_ROLES },
];

/** 导航项是否对当前用户显示。 */
export function isNavVisible(item: NavItem, roles: readonly Role[] | undefined): boolean {
  const need = item.roles ?? item.showFor;
  return !need || need.some((r) => roles?.includes(r));
}

/** 已实现的页面（其余先显示“建设中”）。 */
const IMPLEMENTED = new Set([
  '/dashboard',
  '/account/credits',
  '/developer',
  '/agents',
  '/jobs',
  '/workflows',
]);

const DEVELOPER_ONLY: readonly Role[] = ['DEVELOPER'];

/** 开发者中心的子入口（06 REQ-004）；ready=false 显示“即将上线”。 */
export const DEVELOPER_LINKS: (NavItem & { desc: string; ready: boolean })[] = [
  {
    path: '/developer/agents',
    label: '我的服务',
    desc: '管理已注册的 Agent 服务与版本',
    auth: true,
    roles: DEVELOPER_ONLY,
    ready: true,
  },
  {
    path: '/developer/agents/register',
    label: '注册服务',
    desc: '填写 Endpoint、能力与价格，提交审核',
    auth: true,
    roles: DEVELOPER_ONLY,
    ready: true,
  },
  {
    path: '/developer/invocations',
    label: '调用记录',
    desc: '查看平台对你服务的调用与错误',
    auth: true,
    roles: DEVELOPER_ONLY,
    ready: true,
  },
  {
    path: '/developer/rewards',
    label: '贡献奖励',
    desc: '查看服务被使用获得的积分奖励',
    auth: true,
    roles: DEVELOPER_ONLY,
    ready: true,
  },
  {
    path: '/docs/agent-protocol',
    label: '接入文档',
    desc: 'Marketplace HTTP v1 协议与示例服务',
    ready: true,
  },
];

/** 07：开发者服务页面（需要 DEVELOPER 角色）。 */
export const DEVELOPER_AGENT_ROUTES = {
  list: '/developer/agents',
  register: '/developer/agents/register',
  settings: '/developer/agents/:id/settings',
  monitor: '/developer/agents/:id/monitor',
  /** 10：调用记录 */
  invocations: '/developer/invocations',
  /** 11：贡献奖励 */
  rewards: '/developer/rewards',
} as const;

export const PLACEHOLDER_ROUTES: NavItem[] = [
  ...NAV_ITEMS.filter((item) => !IMPLEMENTED.has(item.path)),
  ...DEVELOPER_LINKS.filter((l) => !l.ready),
  { path: '/admin/*', label: '管理后台', auth: true, roles: MANAGEMENT_ROLES },
];

/** 13：任务（需要登录）。 */
export const JOB_ROUTES = {
  list: '/jobs',
  create: '/jobs/new',
  detail: '/jobs/:id',
  /** 14：单次执行（Run）详情 */
  run: '/runs/:id',
} as const;

/** 15：工作流模板（需要登录，与主导航一致）。 */
export const WORKFLOW_ROUTES = { list: '/workflows' } as const;

/** 12：公开市场（游客可访问）。 */
export const MARKET_ROUTES = { list: '/agents', detail: '/agents/:id' } as const;

/** 已删除的旧路径 → 新路径（06 REQ-006）。 */
export const LEGACY_REDIRECTS: { path: string; to: string }[] = [
  { path: '/my/agents', to: '/developer/agents' },
  { path: '/my/agents/*', to: '/developer/agents' },
];
