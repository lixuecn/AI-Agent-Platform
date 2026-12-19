import { UserOutlined } from '@ant-design/icons';
import { Avatar } from 'antd';
import type { UserSummary } from '@agent-studio/contracts';

/** 未上传头像时显示默认图标（02 REQ-004.03）。 */
export function UserAvatar({
  user,
  size,
}: {
  user: Pick<UserSummary, 'avatarUrl' | 'nickname'>;
  size?: number;
}) {
  return (
    <Avatar
      size={size}
      src={user.avatarUrl ?? undefined}
      icon={<UserOutlined />}
      alt={`${user.nickname} 的头像`}
    />
  );
}
