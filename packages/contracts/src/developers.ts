import { z } from 'zod';
import { adminReasonSchema } from './admin-reason';
import { emailSchema, type Role } from './auth';

/** 06 REQ-002 / REQ-003：开发者申请与资料。 */

export const DEVELOPER_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'REVOKED'] as const;
export type DeveloperStatus = (typeof DEVELOPER_STATUSES)[number];

export const DEVELOPER_STATUS_LABELS: Record<DeveloperStatus, string> = {
  PENDING: '审核中',
  APPROVED: '已通过',
  REJECTED: '已驳回',
  REVOKED: '已撤销',
};

/**
 * 显示名唯一键：只由应用生成，近似 Unicode 完全大小写折叠（与语言环境无关）。
 * 先转大写再转小写，使 ß/SS、ﬁ/FI 等一对多映射归一；再把 ß（含大写 ẞ 转小写后的 ß）折叠为 ss、
 * 希腊词尾 sigma ς 折叠为 σ。
 */
export function developerNameKey(displayName: string): string {
  return displayName
    .normalize('NFC')
    .toUpperCase()
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .replace(/ς/g, 'σ')
    .normalize('NFC');
}

/** 按字符（码点）计长，避免中文与 emoji 计数偏差。 */
const chars = (min: number, max: number, label: string) =>
  z
    .string()
    .trim()
    .refine((v) => [...v].length >= min, `${label}至少 ${min} 个字符`)
    .refine((v) => [...v].length <= max, `${label}最多 ${max} 个字符`);

export const developerDisplayNameSchema = chars(2, 50, '显示名').refine(
  // 不允许控制字符，避免显示名伪装
  (v) => !/\p{Cc}/u.test(v),
  '显示名包含不允许的字符',
);
export const developerBioSchema = chars(0, 1000, '简介');
export const developerServiceIntroSchema = chars(10, 2000, '服务说明');

/** 联系邮箱可选；空字符串视为未填写（默认使用账号邮箱）。 */
const optionalContactEmail = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  emailSchema.optional(),
);

export const developerApplySchema = z.object({
  /** 表单加载时的用户 ID：与当前会话不一致时返回 409（防止切换账号后旧页面提交到新账号）。 */
  expectedUserId: z.uuid(),
  /** 重新申请时必填：表单加载时的申请版本，与当前版本不一致返回 409。首次申请不传。 */
  expectedRevision: z.number().int().min(1).optional(),
  displayName: developerDisplayNameSchema,
  bio: developerBioSchema.optional().default(''),
  contactEmail: optionalContactEmail,
  serviceIntro: developerServiceIntroSchema,
});
export type DeveloperApplyInput = z.input<typeof developerApplySchema>;

export const developerUpdateSchema = z
  .object({
    /** 表单加载时的资料 ID：与当前会话的资料不一致时返回 409（防止切换账号后旧页面写到新账号）。 */
    profileId: z.uuid(),
    displayName: developerDisplayNameSchema.optional(),
    bio: developerBioSchema.optional(),
    contactEmail: optionalContactEmail,
  })
  .refine(
    (v) => [v.displayName, v.bio, v.contactEmail].some((x) => x !== undefined),
    '至少修改一项',
  );
export type DeveloperUpdateInput = z.input<typeof developerUpdateSchema>;

export const developerReviewSchema = z
  .object({
    decision: z.enum(['APPROVE', 'REJECT']),
    /** 审核者看到的申请版本；申请在此期间被重新提交时返回 409。 */
    revision: z.number().int().min(1),
    /** 审核意见（申请人可见），同时作为审计理由（18 REQ-001：5–500 字符） */
    note: adminReasonSchema,
  })
  .refine((v) => v.decision === 'APPROVE' || v.note.length > 0, {
    path: ['note'],
    message: '驳回时必须填写审核意见',
  });
export type DeveloperReviewInput = z.input<typeof developerReviewSchema>;

export const developerListQuerySchema = z.object({
  status: z.enum(DEVELOPER_STATUSES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

/** 开发者资料（本人或审核者可见）。 */
export interface DeveloperProfileView {
  id: string;
  userId: string;
  displayName: string;
  bio: string;
  contactEmail: string;
  serviceIntro: string;
  status: DeveloperStatus;
  /** 申请版本，每次（重新）提交加一。 */
  revision: number;
  reviewNote: string | null;
  reviewedAt: string | null;
  submittedAt: string;
  updatedAt: string;
}

/** GET /developers/me 响应。 */
export interface DeveloperMe {
  /** 当前会话的用户 ID，前端据此确认页面数据属于谁。 */
  userId: string;
  profile: DeveloperProfileView | null;
  roles: Role[];
  /** 是否可以（再次）提交申请。 */
  canApply: boolean;
}

export interface DeveloperApplicationPage {
  items: DeveloperProfileView[];
  total: number;
  page: number;
  pageSize: number;
}
