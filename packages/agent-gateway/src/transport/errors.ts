/** 受控出站的失败原因（09 REQ-001）。 */
export type OutboundErrorCode =
  /** 协议、端口、用户信息等不符合出站策略 */
  | 'URL_REJECTED'
  /** 解析出的地址属于禁止网段 */
  | 'ADDRESS_REJECTED'
  | 'DNS_FAILED'
  | 'CONNECT_FAILED'
  | 'TIMEOUT'
  /** 3xx：不跟随重定向，视为协议错误 */
  | 'REDIRECT'
  | 'RESPONSE_TOO_LARGE'
  /** 连接重置、读取中断等 */
  | 'NETWORK_ERROR'
  | 'ABORTED';

export class OutboundError extends Error {
  constructor(
    readonly code: OutboundErrorCode,
    message: string,
    /** 请求是否已完整发出：已发出时对方可能已经执行（结果不明） */
    readonly requestSent: boolean,
  ) {
    super(message);
    this.name = 'OutboundError';
  }
}
