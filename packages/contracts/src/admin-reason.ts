import { z } from 'zod';

/** 管理写操作的理由（REQ-001：5–500 字符） */
export const ADMIN_REASON_MIN = 5;
export const ADMIN_REASON_MAX = 500;
export const adminReasonSchema = z
  .string()
  .trim()
  .min(ADMIN_REASON_MIN, `请填写理由（至少 ${ADMIN_REASON_MIN} 个字符）`)
  .max(ADMIN_REASON_MAX, `理由最多 ${ADMIN_REASON_MAX} 个字符`);
export const adminReasonBodySchema = z.object({ reason: adminReasonSchema }).strict();
