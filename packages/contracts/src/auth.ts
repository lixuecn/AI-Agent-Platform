import { z } from 'zod';

/** 02 REQ-001 / REQ-004：前后端共用的账户校验规则。 */

/** 06 REQ-001.01：一个用户可同时持有多个角色。 */
export const ROLES = ['USER', 'DEVELOPER', 'REVIEWER', 'OPERATOR', 'ADMIN'] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_LABELS: Record<Role, string> = {
  USER: '普通用户',
  DEVELOPER: 'Agent 开发者',
  REVIEWER: '审核员',
  OPERATOR: '运维',
  ADMIN: '管理员',
};

/** 可进入管理后台的角色（具体操作由后端按角色再判定）。 */
export const MANAGEMENT_ROLES = [
  'ADMIN',
  'REVIEWER',
  'OPERATOR',
] as const satisfies readonly Role[];

export const USER_STATUSES = ['ACTIVE', 'DISABLED'] as const;
export type UserStatus = (typeof USER_STATUSES)[number];

export const emailSchema = z
  .string()
  .trim()
  .max(254, '邮箱过长')
  .pipe(z.email('邮箱格式不正确'))
  .transform((v) => v.toLowerCase());

export const passwordSchema = z
  .string()
  .min(8, '密码至少 8 位')
  .max(128, '密码最多 128 位')
  .regex(/[A-Za-z]/, '密码需包含字母')
  .regex(/[0-9]/, '密码需包含数字');

export const nicknameSchema = z
  .string()
  .trim()
  .min(1, '昵称不能为空')
  .max(32, '昵称最多 32 个字符');

export const registerSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
  nickname: nicknameSchema.optional(),
});
export type RegisterInput = z.input<typeof registerSchema>;

export const loginSchema = z.object({
  email: emailSchema,
  // 登录不校验强度，只限制长度，避免泄露规则差异
  password: z.string().min(1, '请输入密码').max(128),
});
export type LoginInput = z.input<typeof loginSchema>;

export const forgotPasswordSchema = z.object({ email: emailSchema });
export type ForgotPasswordInput = z.input<typeof forgotPasswordSchema>;

export const resetPasswordSchema = z.object({
  token: z.string().min(1).max(256),
  newPassword: passwordSchema,
});
export type ResetPasswordInput = z.input<typeof resetPasswordSchema>;

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, '请输入当前密码').max(128),
  newPassword: passwordSchema,
});
export type ChangePasswordInput = z.input<typeof changePasswordSchema>;

export const updateProfileSchema = z.object({ nickname: nicknameSchema });
export type UpdateProfileInput = z.input<typeof updateProfileSchema>;

/** GET /users/me 响应（字段白名单，不含密码哈希）。 */
export interface UserSummary {
  id: string;
  email: string;
  nickname: string;
  avatarUrl: string | null;
  roles: Role[];
  status: UserStatus;
  createdAt: string;
  /** 可用积分，仅 GET /users/me 返回（03 REQ-007.01）。 */
  availableCredits?: number;
}

/** CSRF 双提交 Cookie 与请求头名称（02 REQ-002.04）。 */
export const CSRF_COOKIE = 'csrf_token';
export const CSRF_HEADER = 'X-CSRF-Token';
export const SESSION_COOKIE = 'sid';

export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
export const AVATAR_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
