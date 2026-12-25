import pino from 'pino';
import { expect, it } from 'vitest';
import { alertCredential } from '../src/execution/deps.js';
import { counterLines } from '../src/infra/counters.js';

const value = (phase: string) =>
  Number(
    counterLines()
      .find((l) => l.startsWith(`studio_credential_rejections_total{phase="${phase}"}`))!
      .split(' ')[1],
  );

it('19 CR B-I02：状态查询遭拒（首次受理 202 后轮询 401/403）也计入凭据被拒指标', () => {
  const logger = pino({ level: 'silent' });
  const ctx = { agentId: 'a', agentVersionId: 'v', invocationId: 'i' };
  const before = { invoke: value('invoke'), status: value('status') };
  alertCredential(
    logger,
    { kind: 'failed', credentialAlert: true, code: 'AGENT_UNAUTHORIZED' },
    {
      ...ctx,
      phase: 'status',
    },
  );
  alertCredential(logger, { kind: 'failed', credentialAlert: true }, { ...ctx, phase: 'invoke' });
  // 非凭据失败与成功不计
  alertCredential(logger, { kind: 'failed', credentialAlert: false }, { ...ctx, phase: 'status' });
  alertCredential(logger, { kind: 'succeeded' }, { ...ctx, phase: 'status' });
  expect(value('status')).toBe(before.status + 1);
  expect(value('invoke')).toBe(before.invoke + 1);
});
