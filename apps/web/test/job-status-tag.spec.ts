import { describe, expect, it } from 'vitest';
import { jobStatusTag } from '../src/features/jobs/labels';

describe('13 任务状态标签（CR 第 3 轮 N-05）', () => {
  it('执行中而当前 Run 结果待核对或取消中时，显示 Run 的状态', () => {
    expect(jobStatusTag('RUNNING', 'UNKNOWN_OUTCOME').label).toBe('结果待核对');
    expect(jobStatusTag('RUNNING', 'CANCEL_REQUESTED').label).not.toBe(
      jobStatusTag('RUNNING', 'RUNNING').label,
    );
  });

  it('其他情况按任务状态显示', () => {
    expect(jobStatusTag('RUNNING', 'RUNNING').label).toBe('执行中');
    expect(jobStatusTag('REVIEWING', 'SUCCEEDED').label).toBe('待验收');
    expect(jobStatusTag('QUEUED', null).label).toBe('排队中');
  });
});
