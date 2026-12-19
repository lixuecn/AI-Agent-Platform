import type { Role, UserStatus } from '@agent-studio/contracts';

/** 守卫解析出的当前用户与会话。 */
export interface AuthUser {
  id: string;
  email: string;
  nickname: string;
  avatarKey: string | null;
  roles: Role[];
  status: UserStatus;
  createdAt: Date;
  sessionId: string;
}

export interface AuthedRequest {
  user?: AuthUser;
  ip?: string;
  headers: Record<string, string | string[] | undefined>;
  cookies?: Record<string, string | undefined>;
  method: string;
}
