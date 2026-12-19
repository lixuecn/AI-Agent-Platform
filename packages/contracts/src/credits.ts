import { z } from 'zod';

/** 03 积分账户：前后端共享的类型与查询参数。 */
export const CREDIT_LEDGER_TYPES = [
  'GRANT_SIGNUP',
  'ADMIN_ADJUST',
  'HOLD',
  'SETTLE',
  'RELEASE',
  'REVERSAL',
] as const;
export type CreditLedgerType = (typeof CREDIT_LEDGER_TYPES)[number];

export const CREDIT_LEDGER_TYPE_LABELS: Record<CreditLedgerType, string> = {
  GRANT_SIGNUP: '注册赠送',
  ADMIN_ADJUST: '管理员调整',
  HOLD: '任务冻结',
  SETTLE: '任务消耗',
  RELEASE: '冻结释放',
  REVERSAL: '冲正',
};

export const CREDITS_PAGE_SIZE = 20;

export interface CreditAccountSummary {
  available: number;
  held: number;
  /** 累计消费：Σ SETTLE 消耗。 */
  totalConsumed: number;
}

export interface CreditLedgerEntry {
  id: string;
  type: CreditLedgerType;
  deltaAvailable: number;
  deltaHeld: number;
  jobId: string | null;
  reason: string | null;
  createdAt: string;
}

export interface Paginated<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

/** 日期范围用带时区的 ISO 时间，前端按本地日的起止换算，避免服务端时区歧义。 */
const isoDateTime = z.iso.datetime({ offset: true });

const dateRange = {
  from: isoDateTime.optional(),
  to: isoDateTime.optional(),
};

export const creditLedgerQuerySchema = z
  .object({
    type: z.enum(CREDIT_LEDGER_TYPES).optional(),
    ...dateRange,
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(CREDITS_PAGE_SIZE),
  })
  .refine((q) => !q.from || !q.to || new Date(q.from) <= new Date(q.to), {
    path: ['to'],
    message: '结束时间不能早于开始时间',
  });
export type CreditLedgerQuery = z.infer<typeof creditLedgerQuerySchema>;

export const USAGE_GROUP_BY = ['model', 'job'] as const;
export type UsageGroupBy = (typeof USAGE_GROUP_BY)[number];

export const creditUsageQuerySchema = z
  .object({
    groupBy: z.enum(USAGE_GROUP_BY).default('model'),
    ...dateRange,
  })
  .refine((q) => !q.from || !q.to || new Date(q.from) <= new Date(q.to), {
    path: ['to'],
    message: '结束时间不能早于开始时间',
  });
export type CreditUsageQuery = z.infer<typeof creditUsageQuerySchema>;

export interface CreditUsageGroup {
  /** groupBy=model 时为 `provider/model`；groupBy=job 时为任务 ID（无任务的用量为 null）。 */
  key: string | null;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  credits: number;
}
