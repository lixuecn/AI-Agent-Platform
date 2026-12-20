import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import type { Role } from '@agent-studio/contracts';
import { ErrorState, Forbidden, Loading } from '../../components/state';
import { loginPathFor } from './return-to';
import { hasRole, useSession } from './session';

/** 需要登录：未登录跳转 /login?returnTo=<原路径>。 */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { user, isLoading, error } = useSession();
  const location = useLocation();
  if (isLoading) return <Loading />;
  if (error) return <ErrorState error={error} />;
  if (!user) return <Navigate to={loginPathFor(location.pathname + location.search)} replace />;
  return <>{children}</>;
}

/** 需要任一角色：无权限显示 Forbidden（前端隐藏不能替代后端校验）。 */
export function RequireRole({ roles, children }: { roles: readonly Role[]; children: ReactNode }) {
  const { user } = useSession();
  const allowed = roles.some((r) => hasRole(user, r));
  return <RequireAuth>{allowed ? children : <Forbidden />}</RequireAuth>;
}
