import type { ToolErrorCode, UsageInput } from '@agent-studio/contracts';

/** 调用记录回调（REQ-002.06）。持久化实现由 07 注入；参数摘要已脱敏并截断。 */
export interface ToolCallRecorder {
  /** 执行前被拒绝（取消、未授权、参数错误、预算不足）。 */
  rejected(e: {
    callId: string;
    toolId: string;
    code: ToolErrorCode;
    reason: string;
  }): void | Promise<void>;
  started(e: {
    callId: string;
    toolId: string;
    toolVersion: number;
    argsSummary: string;
    idempotencyKey: string | null;
  }): void | Promise<void>;
  succeeded(e: {
    callId: string;
    toolId: string;
    durationMs: number;
    usage: UsageInput | null;
    cached: boolean;
    truncated: boolean;
  }): void | Promise<void>;
  failed(e: {
    callId: string;
    toolId: string;
    durationMs: number;
    code: ToolErrorCode;
    message: string;
    retryable: boolean;
  }): void | Promise<void>;
  /**
   * 结算异常与后台结算结局（R1-04），可选。恢复契约：
   * - billing_failed：工具已成功且结果已保存，但记账失败；实现方必须持久化 (usage, usageKey) 并以同一键重试记账（幂等）。
   * - store_failed：副作用已发生、已记账，但幂等结果未保存；租约到期后的相同调用会重新执行。
   * - ownership_lost：占用已被另一调用接管，本次结果丢弃、不记账（接管者以同一 usageKey 记账）。
   * - side_effect_failed：工具失败，但外部付费操作已发生且无法在重试时复用（usage 为该次成本）；
   *   实现方持久化用于对账与平台成本统计，不向用户计费；占用已释放，相同调用可重试。
   * - store_and_billing_failed：副作用已发生，结果未保存且记账失败；实现方必须持久化 (usage, usageKey) 重试记账，结果不可重放。
   * - completed / released：后台结算正常完成 / 底层失败后释放占用。
   * - release_failed：底层失败但释放占用失败，占用在租约到期后自然失效（期间相同调用返回“正在执行”）。
   */
  settlement?(e: ToolSettlementEvent): void | Promise<void>;
}

export interface ToolSettlementEvent {
  callId: string;
  toolId: string;
  idempotencyKey: string;
  usageKey: string;
  outcome:
    | 'completed'
    | 'released'
    | 'release_failed'
    | 'billing_failed'
    | 'store_failed'
    | 'store_and_billing_failed'
    | 'ownership_lost'
    | 'side_effect_failed';
  usage: UsageInput | null;
}

export const noopRecorder: ToolCallRecorder = {
  rejected: () => undefined,
  started: () => undefined,
  succeeded: () => undefined,
  failed: () => undefined,
};
