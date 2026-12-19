import type { ReactNode } from 'react';
import { createBrowserRouter, type RouteObject } from 'react-router-dom';
import { RequireAuth, RequireRole } from './features/auth/guards';
import { AppLayout } from './layouts/AppLayout';
import { type NavItem, PLACEHOLDER_ROUTES } from './navigation';
import { ForgotPassword } from './pages/auth/ForgotPassword';
import { Login } from './pages/auth/Login';
import { Register } from './pages/auth/Register';
import { ResetPassword } from './pages/auth/ResetPassword';
import { ComingSoon } from './pages/ComingSoon';
import { Credits } from './pages/Credits';
import { Home } from './pages/Home';
import { NotFound } from './pages/NotFound';
import { Profile } from './pages/Profile';

function guard(item: Pick<NavItem, 'auth' | 'role'>, element: ReactNode): ReactNode {
  if (item.role) return <RequireRole role={item.role}>{element}</RequireRole>;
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
      { path: '/account/profile', element: guard({ auth: true }, <Profile />) },
      { path: '/account/credits', element: guard({ auth: true }, <Credits />) },
      ...PLACEHOLDER_ROUTES.map((r) => ({
        path: r.path,
        element: guard(r, <ComingSoon title={r.label} />),
      })),
      { path: '*', element: <NotFound /> },
    ],
  },
];

export const createRouter = () => createBrowserRouter(routes);
