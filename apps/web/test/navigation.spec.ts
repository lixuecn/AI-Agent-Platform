import { describe, expect, it } from 'vitest';
import type { Role } from '@agent-studio/contracts';
import {
  isNavVisible,
  JOB_ROUTES,
  LEGACY_REDIRECTS,
  MARKET_ROUTES,
  NAV_ITEMS,
  PLACEHOLDER_ROUTES,
  WORKFLOW_ROUTES,
} from '../src/navigation';

const labels = (roles?: Role[]) =>
  NAV_ITEMS.filter((i) => isNavVisible(i, roles)).map((i) => i.label);

describe('06 REQ-006 主导航', () => {
  it('按 PRD §6 排列，普通用户看不到开发者中心与管理后台', () => {
    expect(NAV_ITEMS.map((i) => i.label)).toEqual([
      '工作台',
      'Agent 市场',
      'Jobs 大厅',
      '工作流',
      '开发者中心',
      '积分账户',
      '管理后台',
    ]);
    expect(labels(['USER'])).toEqual(['工作台', 'Agent 市场', 'Jobs 大厅', '工作流', '积分账户']);
    expect(labels(undefined)).not.toContain('开发者中心');
  });

  it('开发者可见开发者中心；审核员、运维、管理员可见管理后台', () => {
    expect(labels(['USER', 'DEVELOPER'])).toContain('开发者中心');
    expect(labels(['USER', 'DEVELOPER'])).not.toContain('管理后台');
    for (const r of ['REVIEWER', 'OPERATOR', 'ADMIN'] as const)
      expect(labels(['USER', r])).toContain('管理后台');
  });

  it('删除旧的我的 Agent 入口，旧路径重定向到 /developer/agents', () => {
    const paths = [...NAV_ITEMS, ...PLACEHOLDER_ROUTES].map((i) => i.path);
    expect(paths.some((p) => p.startsWith('/my/'))).toBe(false);
    expect(LEGACY_REDIRECTS).toContainEqual({ path: '/my/agents', to: '/developer/agents' });
    // 07 起 /developer/agents 是真实页面，不再是占位路由
    expect(PLACEHOLDER_ROUTES.some((r) => r.path.startsWith('/developer/agents'))).toBe(false);
  });

  it('12：/agents 与 /agents/:id 是公开的真实页面，不再是占位路由', () => {
    expect(PLACEHOLDER_ROUTES.some((r) => r.path.startsWith('/agents'))).toBe(false);
    expect(MARKET_ROUTES).toEqual({ list: '/agents', detail: '/agents/:id' });
  });

  it('13：/jobs、/jobs/new、/jobs/:id 是真实页面（需要登录），不再是占位路由', () => {
    expect(PLACEHOLDER_ROUTES.some((r) => r.path.startsWith('/jobs'))).toBe(false);
    expect(JOB_ROUTES).toEqual({
      list: '/jobs',
      create: '/jobs/new',
      detail: '/jobs/:id',
      run: '/runs/:id',
    });
    expect(NAV_ITEMS.find((i) => i.path === '/jobs')?.auth).toBe(true);
  });

  it('14：/runs/:id 是真实页面，不是占位路由', () => {
    expect(PLACEHOLDER_ROUTES.some((r) => r.path.startsWith('/runs'))).toBe(false);
  });

  it('15：/workflows 是真实页面，不是占位路由', () => {
    expect(PLACEHOLDER_ROUTES.some((r) => r.path.startsWith('/workflows'))).toBe(false);
    expect(WORKFLOW_ROUTES.list).toBe('/workflows');
  });
});
