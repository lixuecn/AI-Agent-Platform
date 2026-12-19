import type { UserSummary } from '@agent-studio/contracts';

interface UserLike {
  id: string;
  email: string;
  nickname: string;
  avatarKey: string | null;
  roles: UserSummary['roles'];
  status: UserSummary['status'];
  createdAt: Date;
}

/** 字段白名单序列化（02 REQ-004.01）：绝不输出密码哈希等内部字段。 */
export function toUserSummary(user: UserLike): UserSummary {
  return {
    id: user.id,
    email: user.email,
    nickname: user.nickname,
    // key 末段随每次上传变化，作为缓存版本号
    avatarUrl: user.avatarKey
      ? `/api/v1/users/${user.id}/avatar?v=${user.avatarKey.split('/').pop()}`
      : null,
    roles: user.roles,
    status: user.status,
    createdAt: user.createdAt.toISOString(),
  };
}
