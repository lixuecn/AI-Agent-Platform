import { CREDIT_LEDGER_TYPE_LABELS, type CreditLedgerType } from '@agent-studio/contracts';

export { CREDIT_LEDGER_TYPE_LABELS };

export const LEDGER_TYPE_COLORS: Record<CreditLedgerType, string> = {
  GRANT_SIGNUP: 'green',
  ADMIN_ADJUST: 'gold',
  HOLD: 'blue',
  SETTLE: 'magenta',
  RELEASE: 'cyan',
  REVERSAL: 'default',
};

const fmt = new Intl.NumberFormat('zh-CN');

export function formatCredits(n: number): string {
  return fmt.format(n);
}

/** 带符号的变动额；0 显示为 —。 */
export function formatDelta(n: number): string {
  if (n === 0) return '—';
  return `${n > 0 ? '+' : '−'}${fmt.format(Math.abs(n))}`;
}
