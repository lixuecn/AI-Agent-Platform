import { Fragment, type ReactNode } from 'react';
import { Alert, Button } from 'antd';
import { Navigate, useLocation } from 'react-router-dom';
import type { Role } from '@agent-studio/contracts';
import { ErrorState, Forbidden, Loading } from '../../components/state';
import { loginPathFor } from './return-to';
import { hasRole, useSession } from './session';

/**
 * 需要登录：未登录跳转 /login?returnTo=<原路径>。
 * 子树按用户 ID 设 key：换号（含其他标签页换号后会话重取）时整体重新挂载，已挂载页面不会继续显示
 * 上一个用户的查询结果（17 CR S3-1：移除缓存不会重置已挂载观察者手里的数据）。
 */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { user, isLoading, error, refetch } = useSession();
  const location = useLocation();
  if (isLoading) return <Loading />;
  if (!user) {
    if (error) return <ErrorState error={error} />;
    return <Navigate to={loginPathFor(location.pathname + location.search)} replace />;
  }
  return (
    <>
      {/* 已确认身份后的后台校验失败（网络、5xx）不卸载页面，保留未提交的内容；确认 401 或换号时才清理（17 CR G7） */}
      {error && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 16 }}
          data-testid="session-check-failed"
          title="暂时无法确认登录状态"
          description="页面内容已保留；网络恢复后会自动重新确认，也可以手动重试。"
          action={
            <Button size="small" onClick={() => void refetch()}>
              重试
            </Button>
          }
        />
      )}
      <Fragment key={user.id}>{children}</Fragment>
    </>
  );
}

/** 需要任一角色：无权限显示 Forbidden（前端隐藏不能替代后端校验）。 */
export function RequireRole({ roles, children }: { roles: readonly Role[]; children: ReactNode }) {
  const { user } = useSession();
  const allowed = roles.some((r) => hasRole(user, r));
  return <RequireAuth>{allowed ? children : <Forbidden />}</RequireAuth>;
}
