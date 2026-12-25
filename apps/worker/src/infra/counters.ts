/**
 * 进程内计数器（19 CR B-I02）：服务方拒绝平台凭据的事件，覆盖同步调用（invoke）与状态查询（status，含核对时的查询）。
 * 状态查询遭拒时没有 HTTP 尝试记录可统计，因此在发生处计数，由 Prometheus 以 increase() 计算窗口内次数。
 */
export type CredentialPhase = 'invoke' | 'status';
const rejections: Record<CredentialPhase, number> = { invoke: 0, status: 0 };

export function recordCredentialRejection(phase: CredentialPhase): void {
  rejections[phase]++;
}

export function counterLines(): string[] {
  return [
    '# TYPE studio_credential_rejections_total counter',
    ...(Object.keys(rejections) as CredentialPhase[]).map(
      (p) => 'studio_credential_rejections_total{phase="' + p + '"} ' + rejections[p],
    ),
  ];
}
