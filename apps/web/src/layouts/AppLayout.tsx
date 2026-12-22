import { ThunderboltFilled } from '@ant-design/icons';
import { Layout } from 'antd';
import { Link, NavLink, Outlet, useLocation } from 'react-router-dom';
import { HealthBadge } from '../components/HealthBadge';
import { useSession } from '../features/auth/session';
import { UserMenu } from '../features/auth/UserMenu';
import { CreditsBadge } from '../features/credits/CreditsBadge';
import { NotificationBell } from '../features/reviews/NotificationBell';
import { isNavVisible, NAV_ITEMS } from '../navigation';

const { Header, Content, Footer } = Layout;

function activeKey(pathname: string): string | undefined {
  // 选中最长匹配前缀的导航项
  return [...NAV_ITEMS]
    .sort((a, b) => b.path.length - a.path.length)
    .find((item) => pathname === item.path || pathname.startsWith(`${item.path}/`))?.path;
}

/** 固定的模糊彩色光斑背景。 */
function Backdrop() {
  return (
    <div className="app-backdrop" aria-hidden>
      <span className="b1" />
      <span className="b2" />
      <span className="b3" />
      <span className="b4" />
      <span className="b5" />
    </div>
  );
}

export function AppLayout() {
  const { pathname } = useLocation();
  const selected = activeKey(pathname);
  const { user } = useSession();
  // 角色入口只对具备角色的用户显示（后端仍会校验）
  const items = NAV_ITEMS.filter((item) => isNavVisible(item, user?.roles));
  return (
    <Layout style={{ minHeight: '100vh', background: 'transparent' }}>
      <Backdrop />
      <div className="app-shell">
        <Header className="app-header">
          <Link to="/" className="brand">
            <span className="brand-mark" aria-hidden>
              <ThunderboltFilled />
            </span>
            <span className="brand-text">Agent Studio</span>
          </Link>
          <nav aria-label="主导航" className="pill-nav">
            {items.map((item) => (
              <NavLink
                key={item.path}
                to={item.path}
                className={item.path === selected ? 'active' : undefined}
                aria-current={item.path === selected ? 'page' : undefined}
              >
                {item.label}
              </NavLink>
            ))}
          </nav>
          <div className="header-right">
            {/* 按用户 ID 分键：换号时重新挂载；两个同级组件的 key 必须互不相同（17 CR G8） */}
            {user && <NotificationBell key={`notifications-${user.id}`} />}
            {user && <CreditsBadge key={`credits-${user.id}`} />}
            <UserMenu />
          </div>
        </Header>
        <Content className="app-content">
          <Outlet />
        </Content>
        <Footer className="app-footer">
          <span>
            © {new Date().getFullYear()} Agent Studio
            <span className="footer-slogan"> · 让 AI Agent 为你完成任务</span>
          </span>
          <HealthBadge />
        </Footer>
      </div>
    </Layout>
  );
}
