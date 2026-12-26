import { describe, expect, it } from 'vitest';
import {
  AGENT_INVOCATION_STATUSES,
  ASSIGNMENT_STATUSES,
  canTransition,
  JOB_STATUSES,
  NODE_RUN_STATUSES,
  pollDelayMs,
  retryDelayMs,
  RUN_STATUSES,
  runEventPayloadSchema,
  sourcesOf,
  STATE_MACHINES,
  type StateMachineName,
} from '../src';

const STATUSES: Record<StateMachineName, readonly string[]> = {
  job: JOB_STATUSES,
  run: RUN_STATUSES,
  nodeRun: NODE_RUN_STATUSES,
  invocation: AGENT_INVOCATION_STATUSES,
  assignment: ASSIGNMENT_STATUSES,
};

/** PRD §4.4 期望的转移（穷举对照：表外的每一对都必须被拒绝）。 */
const EXPECTED: Record<StateMachineName, string[]> = {
  job: [
    'QUEUED>RUNNING',
    'QUEUED>FAILED',
    'QUEUED>CANCELLED',
    'RUNNING>REVIEWING',
    'RUNNING>FAILED',
    'RUNNING>CANCELLED',
    'REVIEWING>COMPLETED',
    'REVIEWING>DISPUTED',
    'REVIEWING>RUNNING',
    'REVIEWING>FAILED',
    // 16：重做回到排队（新 Run）
    'REVIEWING>QUEUED',
    'DISPUTED>COMPLETED',
    'DISPUTED>FAILED',
    'FAILED>QUEUED',
    'CANCELLED>QUEUED',
  ],
  run: [
    'QUEUED>RUNNING',
    'QUEUED>CANCELLED',
    'QUEUED>FAILED',
    'RUNNING>WAITING_EXTERNAL',
    'RUNNING>RETRY_WAIT',
    'RUNNING>CANCEL_REQUESTED',
    'RUNNING>UNKNOWN_OUTCOME',
    'RUNNING>SUCCEEDED',
    'RUNNING>FAILED',
    'WAITING_EXTERNAL>CANCEL_REQUESTED',
    'WAITING_EXTERNAL>UNKNOWN_OUTCOME',
    'WAITING_EXTERNAL>SUCCEEDED',
    'WAITING_EXTERNAL>FAILED',
    'WAITING_EXTERNAL>RUNNING',
    'RETRY_WAIT>RUNNING',
    'RETRY_WAIT>CANCELLED',
    'RETRY_WAIT>FAILED',
    'RETRY_WAIT>UNKNOWN_OUTCOME',
    'CANCEL_REQUESTED>CANCELLED',
    'CANCEL_REQUESTED>UNKNOWN_OUTCOME',
    'UNKNOWN_OUTCOME>SUCCEEDED',
    'UNKNOWN_OUTCOME>FAILED',
    'UNKNOWN_OUTCOME>CANCELLED',
  ],
  nodeRun: [
    'PENDING>READY',
    'PENDING>SKIPPED',
    'PENDING>CANCELLED',
    'READY>RUNNING',
    'READY>FAILED',
    'READY>CANCELLED',
    'READY>WAITING_CONFIRMATION',
    'RUNNING>WAITING_EXTERNAL',
    'RUNNING>SUCCEEDED',
    'RUNNING>FAILED',
    'RUNNING>CANCELLED',
    'RUNNING>READY',
    'RUNNING>WAITING_CONFIRMATION',
    'WAITING_EXTERNAL>SUCCEEDED',
    'WAITING_EXTERNAL>FAILED',
    'WAITING_EXTERNAL>CANCELLED',
    'WAITING_EXTERNAL>READY',
    'WAITING_EXTERNAL>WAITING_CONFIRMATION',
    // 21：确认更换 → READY，不更换 → FAILED，取消 → CANCELLED
    'WAITING_CONFIRMATION>READY',
    'WAITING_CONFIRMATION>FAILED',
    'WAITING_CONFIRMATION>CANCELLED',
  ],
  invocation: [
    'PREPARED>SENT',
    'PREPARED>CANCELLED',
    'PREPARED>FAILED',
    'SENT>ACCEPTED',
    'SENT>SUCCEEDED',
    'SENT>FAILED',
    'SENT>UNKNOWN',
    'SENT>RETRY_WAIT',
    'RETRY_WAIT>SENT',
    'RETRY_WAIT>CANCELLED',
    'RETRY_WAIT>FAILED',
    'RETRY_WAIT>UNKNOWN',
    'ACCEPTED>SUCCEEDED',
    'ACCEPTED>FAILED',
    'ACCEPTED>CANCELLED',
    'ACCEPTED>UNKNOWN',
    'UNKNOWN>SUCCEEDED',
    'UNKNOWN>FAILED',
  ],
  assignment: [
    'PROPOSED>ACCEPTED',
    'PROPOSED>DECLINED',
    'PROPOSED>EXPIRED',
    'PROPOSED>CANCELLED',
    'ACCEPTED>DISPATCHED',
    'ACCEPTED>CANCELLED',
    'DISPATCHED>CANCELLED',
    // 21：故障切换时旧派单被替换
    'ACCEPTED>REPLACED',
    'DISPATCHED>REPLACED',
  ],
};

const TERMINAL: Record<StateMachineName, string[]> = {
  job: ['COMPLETED'],
  run: ['SUCCEEDED', 'FAILED', 'CANCELLED'],
  nodeRun: ['SUCCEEDED', 'FAILED', 'SKIPPED', 'CANCELLED'],
  invocation: ['SUCCEEDED', 'FAILED', 'CANCELLED'],
  assignment: ['DECLINED', 'EXPIRED', 'CANCELLED', 'REPLACED'],
};

describe('13 REQ-004 状态机', () => {
  for (const m of Object.keys(STATE_MACHINES) as StateMachineName[]) {
    it(`${m}：穷举所有状态对，只有表内转移被允许`, () => {
      const allowed = new Set(EXPECTED[m]);
      for (const from of STATUSES[m])
        for (const to of STATUSES[m])
          expect(canTransition(m, from, to), `${m} ${from}>${to}`).toBe(
            allowed.has(`${from}>${to}`),
          );
      // 转移表覆盖每个状态
      expect(Object.keys(STATE_MACHINES[m]).sort()).toEqual([...STATUSES[m]].sort());
    });

    it(`${m}：终态不可离开，sourcesOf 与表一致`, () => {
      for (const t of TERMINAL[m])
        for (const to of STATUSES[m]) expect(canTransition(m, t, to)).toBe(false);
      for (const to of STATUSES[m]) {
        const expected = STATUSES[m].filter((f) => EXPECTED[m].includes(`${f}>${to}`));
        expect(sourcesOf(m, to).sort()).toEqual([...expected].sort());
      }
    });
  }

  it('未知状态一律拒绝', () => {
    expect(canTransition('run', 'NOPE', 'RUNNING')).toBe(false);
    expect(sourcesOf('run', 'NOPE')).toEqual([]);
  });
});

describe('13 重试与轮询退避', () => {
  it('retryDelayMs：指数增长带抖动，服务方 Retry-After 优先，上限 60 s', () => {
    expect(retryDelayMs(1, undefined, () => 0.5)).toBe(1000);
    expect(retryDelayMs(2, undefined, () => 0.5)).toBe(2000);
    expect(retryDelayMs(2, undefined, () => 0)).toBe(1600);
    expect(retryDelayMs(2, undefined, () => 1)).toBe(2400);
    expect(retryDelayMs(1, 5000)).toBe(5000);
    expect(retryDelayMs(1, 600_000)).toBe(60_000);
    expect(retryDelayMs(30, undefined, () => 1)).toBe(60_000);
  });

  it('pollDelayMs：建议值按次数 1.5 倍增长，夹在 1–60 s', () => {
    expect(pollDelayMs(2000, 1)).toBe(2000);
    expect(pollDelayMs(2000, 2)).toBe(3000);
    expect(pollDelayMs(100, 1)).toBe(1000);
    expect(pollDelayMs(2000, 50)).toBe(60_000);
  });
});

describe('13 REQ-011 事件载荷', () => {
  it('只允许摘要字段：外部原始响应、凭据等额外字段被拒绝', () => {
    expect(runEventPayloadSchema.safeParse({ status: 'RUNNING', attemptNo: 1 }).success).toBe(true);
    expect(runEventPayloadSchema.safeParse({ raw: { token: 'x' } }).success).toBe(false);
    expect(runEventPayloadSchema.safeParse({ message: 'x'.repeat(501) }).success).toBe(false);
  });
});
