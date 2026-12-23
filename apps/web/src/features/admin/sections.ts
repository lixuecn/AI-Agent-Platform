/** 18 管理后台分区：路径、菜单名与所需权限（与接口共用 ADMIN_PERMISSIONS）。 */
import {
  ADMIN_PERMISSIONS,
  type AdminPermission,
  hasAdminPermission,
  type Role,
} from '@agent-studio/contracts';

export interface AdminSection {
  /** /admin 下的相对路径 */
  path: string;
  label: string;
  permission: AdminPermission;
}

export const ADMIN_SECTIONS: AdminSection[] = [
  { path: 'users', label: '用户', permission: 'users' },
  { path: 'developers', label: '开发者审核', permission: 'review' },
  { path: 'agents', label: 'Agent 审核', permission: 'review' },
  { path: 'runs', label: '执行查询', permission: 'operations' },
  { path: 'unknown', label: '未知结果', permission: 'operations' },
  { path: 'health', label: '健康', permission: 'operations' },
  { path: 'credits', label: '积分', permission: 'credits' },
  { path: 'manual', label: '人工处理', permission: 'cases' },
  { path: 'reports', label: '举报', permission: 'cases' },
  { path: 'alerts', label: '告警', permission: 'operations' },
  { path: 'audit', label: '审计', permission: 'audit' },
];

export const sectionRoles = (s: AdminSection): readonly Role[] => ADMIN_PERMISSIONS[s.permission];

export const visibleSections = (roles: readonly string[] | undefined) =>
  ADMIN_SECTIONS.filter((s) => hasAdminPermission(roles ?? [], s.permission));

export const adminPath = (section: string, query?: Record<string, string>) =>
  `/admin/${section}${query ? `?${new URLSearchParams(query).toString()}` : ''}`;
