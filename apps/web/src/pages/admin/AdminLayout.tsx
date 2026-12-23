import { Card, Flex, Menu, Typography } from 'antd';
import { Navigate, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { Forbidden } from '../../components/state';
import { useSession } from '../../features/auth/session';
import { useReconcileWatcher } from '../../features/admin/api';
import { visibleSections } from '../../features/admin/sections';
import { usePageTitle } from '../../lib/use-page-title';

/**
 * 管理后台布局（18 DES-005）：菜单只列出当前角色有权限的分区（与接口权限矩阵一致）；
 * 直接访问无权限分区的网址由分区路由显示“无权限”。
 */
export function AdminLayout() {
  usePageTitle('管理后台');
  // 核对生效晚于提交：在布局上跟踪，切换分区不中断（CR 第二批 R2-I01）
  useReconcileWatcher();
  const { user } = useSession();
  const location = useLocation();
  const navigate = useNavigate();
  const sections = visibleSections(user?.roles);
  const current = location.pathname.split('/')[2] ?? '';

  return (
    <Flex gap={20} align="flex-start" wrap>
      <Card className="glass" size="small" style={{ width: 200, flex: 'none' }}>
        <Typography.Text strong style={{ display: 'block', padding: '4px 12px 8px' }}>
          管理后台
        </Typography.Text>
        <Menu
          mode="inline"
          style={{ border: 'none', background: 'transparent' }}
          selectedKeys={[current]}
          aria-label="管理后台菜单"
          items={sections.map((s) => ({ key: s.path, label: s.label }))}
          onClick={({ key }) => void navigate(`/admin/${key}`)}
        />
      </Card>
      <div style={{ flex: 1, minWidth: 0 }}>
        <Outlet />
      </div>
    </Flex>
  );
}

/** /admin：进入第一个有权限的分区 */
export function AdminIndex() {
  const { user } = useSession();
  const first = visibleSections(user?.roles)[0];
  return first ? <Navigate to={`/admin/${first.path}`} replace /> : <Forbidden />;
}
