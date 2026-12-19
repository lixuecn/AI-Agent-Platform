import { LogoutOutlined, SettingOutlined } from '@ant-design/icons';
import { useMutation } from '@tanstack/react-query';
import { App, Button, Dropdown, Space } from 'antd';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api-client';
import { errorMessage } from './form';
import { useSession } from './session';
import { UserAvatar } from './UserAvatar';

/** 页头用户区：已登录显示头像、昵称和菜单；未登录显示登录/注册。 */
export function UserMenu() {
  const { user, isLoading } = useSession();
  const { message } = App.useApp();
  const logout = useMutation({
    mutationFn: () => api.post('/auth/logout'),
    // 整页跳转回首页：彻底清空内存中属于该用户的缓存，也避免当前页面的登录守卫在跳转完成前抢先重定向到登录页
    onSuccess: () => window.location.assign('/'),
    // 失败时会话仍有效，不能假装已退出
    onError: (err) => message.error(`退出失败：${errorMessage(err)}，请重试`),
  });

  if (isLoading) return null;
  if (!user) {
    return (
      <Space>
        <Link to="/login">
          <Button type="text" shape="round">
            登录
          </Button>
        </Link>
        <Link to="/register">
          <Button type="primary" shape="round">
            注册
          </Button>
        </Link>
      </Space>
    );
  }
  return (
    <Dropdown
      menu={{
        items: [
          {
            key: 'profile',
            icon: <SettingOutlined />,
            label: <Link to="/account/profile">个人设置</Link>,
          },
          { type: 'divider' },
          {
            key: 'logout',
            icon: <LogoutOutlined />,
            label: '退出登录',
            danger: true,
            onClick: () => logout.mutate(),
          },
        ],
      }}
    >
      <Button className="user-chip" aria-label="用户菜单" data-testid="user-menu">
        <Space>
          <UserAvatar user={user} size={28} />
          <span data-testid="header-nickname" style={{ fontWeight: 500 }}>
            {user.nickname}
          </span>
        </Space>
      </Button>
    </Dropdown>
  );
}
