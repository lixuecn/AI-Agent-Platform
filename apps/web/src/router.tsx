import type { ReactNode } from 'react';
import { createBrowserRouter, Navigate, type RouteObject } from 'react-router-dom';
import { RequireAuth, RequireRole } from './features/auth/guards';
import { AppLayout } from './layouts/AppLayout';
import { MANAGEMENT_ROLES } from '@agent-studio/contracts';
import {
  DEVELOPER_AGENT_ROUTES,
  JOB_ROUTES,
  LEGACY_REDIRECTS,
  MARKET_ROUTES,
  type NavItem,
  PLACEHOLDER_ROUTES,
  WORKFLOW_ROUTES,
} from './navigation';
import { ADMIN_SECTIONS, sectionRoles } from './features/admin/sections';
import { AdminAgents } from './pages/admin/Agents';
import { AdminAlerts } from './pages/admin/Alerts';
import { AdminAudit } from './pages/admin/Audit';
import { AdminCredits } from './pages/admin/Credits';
import { AdminDevelopers } from './pages/admin/Developers';
import { AdminHealth } from './pages/admin/Health';
import { AdminIndex, AdminLayout } from './pages/admin/AdminLayout';
import { AdminManual } from './pages/admin/Manual';
import { AdminReports } from './pages/admin/Reports';
import { AdminRuns } from './pages/admin/Runs';
import { AdminUnknown } from './pages/admin/Unknown';
import { AdminUsers } from './pages/admin/Users';
import { AgentList } from './pages/developer/agents/AgentList';
import { AgentMonitor } from './pages/developer/agents/AgentMonitor';
import { AgentSettings } from './pages/developer/agents/AgentSettings';
import { RegisterAgent } from './pages/developer/agents/RegisterAgent';
import { DeveloperCenter } from './pages/developer/DeveloperCenter';
import { Invocations } from './pages/developer/Invocations';
import { Rewards } from './pages/developer/Rewards';
import { AgentProtocolDocs } from './pages/docs/AgentProtocol';
import { ForgotPassword } from './pages/auth/ForgotPassword';
import { Login } from './pages/auth/Login';
import { Register } from './pages/auth/Register';
import { ResetPassword } from './pages/auth/ResetPassword';
import { ComingSoon } from './pages/ComingSoon';
import { Credits } from './pages/Credits';
import { Dashboard } from './pages/dashboard/Dashboard';
import { Home } from './pages/Home';
import { JobDetail } from './pages/jobs/JobDetail';
import { RunDetail } from './pages/runs/RunDetail';
import { JobList } from './pages/jobs/JobList';
import { NewJob } from './pages/jobs/NewJob';
import { AgentDetail } from './pages/market/AgentDetail';
import { Market } from './pages/market/Market';
import { NotFound } from './pages/NotFound';
import { Profile } from './pages/Profile';
import { Workflows } from './pages/workflows/Workflows';

/** 18：管理后台分区页面（路径与权限见 ADMIN_SECTIONS） */
const ADMIN_PAGES: Record<string, ReactNode> = {
  users: <AdminUsers />,
  developers: <AdminDevelopers />,
  agents: <AdminAgents />,
  runs: <AdminRuns />,
  unknown: <AdminUnknown />,
  health: <AdminHealth />,
  credits: <AdminCredits />,
  manual: <AdminManual />,
  reports: <AdminReports />,
  alerts: <AdminAlerts />,
  audit: <AdminAudit />,
};

function guard(item: Pick<NavItem, 'auth' | 'roles'>, element: ReactNode): ReactNode {
  if (item.roles) return <RequireRole roles={item.roles}>{element}</RequireRole>;
  if (item.auth) return <RequireAuth>{element}</RequireAuth>;
  return element;
}

export const routes: RouteObject[] = [
  {
    element: <AppLayout />,
    children: [
      { index: true, element: <Home /> },
      { path: '/login', element: <Login /> },
      { path: '/register', element: <Register /> },
      { path: '/forgot-password', element: <ForgotPassword /> },
      { path: '/reset-password', element: <ResetPassword /> },
      { path: '/dashboard', element: guard({ auth: true }, <Dashboard />) },
      { path: '/account/profile', element: guard({ auth: true }, <Profile />) },
      { path: '/account/credits', element: guard({ auth: true }, <Credits />) },
      { path: '/developer', element: guard({ auth: true }, <DeveloperCenter />) },
      { path: '/docs/agent-protocol', element: <AgentProtocolDocs /> },
      { path: MARKET_ROUTES.list, element: <Market /> },
      { path: MARKET_ROUTES.detail, element: <AgentDetail /> },
      { path: JOB_ROUTES.list, element: guard({ auth: true }, <JobList />) },
      { path: JOB_ROUTES.create, element: guard({ auth: true }, <NewJob />) },
      { path: JOB_ROUTES.detail, element: guard({ auth: true }, <JobDetail />) },
      { path: JOB_ROUTES.run, element: guard({ auth: true }, <RunDetail />) },
      { path: WORKFLOW_ROUTES.list, element: guard({ auth: true }, <Workflows />) },
      ...[
        { path: DEVELOPER_AGENT_ROUTES.list, page: <AgentList /> },
        { path: DEVELOPER_AGENT_ROUTES.register, page: <RegisterAgent /> },
        { path: DEVELOPER_AGENT_ROUTES.settings, page: <AgentSettings /> },
        { path: DEVELOPER_AGENT_ROUTES.monitor, page: <AgentMonitor /> },
        { path: DEVELOPER_AGENT_ROUTES.invocations, page: <Invocations /> },
        { path: DEVELOPER_AGENT_ROUTES.rewards, page: <Rewards /> },
      ].map((r) => ({ path: r.path, element: guard({ roles: ['DEVELOPER'] }, r.page) })),
      {
        path: '/admin',
        element: guard({ roles: MANAGEMENT_ROLES }, <AdminLayout />),
        children: [
          { index: true, element: <AdminIndex /> },
          ...ADMIN_SECTIONS.map((s) => ({
            path: s.path,
            element: guard({ roles: sectionRoles(s) }, ADMIN_PAGES[s.path]),
          })),
        ],
      },
      ...LEGACY_REDIRECTS.map((r) => ({ path: r.path, element: <Navigate to={r.to} replace /> })),
      ...PLACEHOLDER_ROUTES.map((r) => ({
        path: r.path,
        element: guard(r, <ComingSoon title={r.label} />),
      })),
      { path: '*', element: <NotFound /> },
    ],
  },
];

export const createRouter = () => createBrowserRouter(routes);
