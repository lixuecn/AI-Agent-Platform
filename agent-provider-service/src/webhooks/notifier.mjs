import { createHmac } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { describeError } from '../log.mjs';

/** 重投间隔：第 1 次失败后 1 秒、第 2 次后 3 秒、第 3 次后 9 秒，之后放弃（平台仍会轮询兜底） */
const RETRY_DELAYS_MS = [1000, 3000, 9000];
const REQUEST_TIMEOUT_MS = 10_000;
const ORDINAL = { RUNNING: 1, DELTA: 2, SUCCEEDED: 9, FAILED: 9, CANCELLED: 9 };
const TYPE = {
  RUNNING: 'invocation.running',
  SUCCEEDED: 'invocation.succeeded',
  FAILED: 'invocation.failed',
  CANCELLED: 'invocation.cancelled',
};

/** 签名：HMAC-SHA256(回调密钥, timestamp + "." + eventId + "." + 原始请求体)，头 X-Signature: v1=<hex>。 */
export function sign(secret, timestamp, eventId, body) {
  return `v1=${createHmac('sha256', secret).update(`${timestamp}.${eventId}.${body}`).digest('hex')}`;
}

/** 平台要求重投的响应：409（受理结果尚未写入）、429、5xx；其他 4xx 说明事件被拒绝，不再重投 */
const retryable = (status) => status === 409 || status === 429 || status >= 500;

/**
 * 签名回调发送（平台 20，PRD §8.6）。配置了 PLATFORM_WEBHOOK_URL 与 PLATFORM_WEBHOOK_SECRET 才启用。
 * 只为异步任务发送：状态变为 RUNNING、终态，以及可选的进度片段（PLATFORM_WEBHOOK_DELTAS=true）。
 * 序号 = 执行次数 × 10 + 阶段，事件 ID 由任务与阶段确定，重投沿用同一 ID（平台按 ID 去重）。
 * 发送失败有限退避重投后放弃，不影响任务本身；平台以状态查询兜底。
 */
export function createNotifier({ config, logger }) {
  if (!config) return { enabled: false, emit() {}, delta() {}, async drain() {} };
  const inflight = new Set();

  async function post(event) {
    const body = JSON.stringify(event);
    for (let i = 0; ; i++) {
      let status = 0;
      try {
        const timestamp = String(Math.floor(Date.now() / 1000));
        const res = await fetch(config.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-event-id': event.eventId,
            'x-timestamp': timestamp,
            'x-signature': sign(config.secret, timestamp, event.eventId, body),
          },
          body,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          redirect: 'manual',
        });
        status = res.status;
        await res.body?.cancel();
        if (res.ok) return true;
      } catch (err) {
        logger.warn('webhook send error', { eventId: event.eventId, ...describeError(err) });
      }
      if ((status && !retryable(status)) || i >= RETRY_DELAYS_MS.length) {
        logger.warn('webhook dropped', { eventId: event.eventId, status });
        return false;
      }
      await sleep(RETRY_DELAYS_MS[i]);
    }
  }

  function send(event) {
    const p = post(event).finally(() => inflight.delete(p));
    inflight.add(p);
  }

  const base = (row, stage) => ({
    protocolVersion: 'marketplace-http-v1',
    eventId: `evt_${row.external_task_id}_${row.attempt}_${stage.toLowerCase()}`,
    invocationId: row.invocation_id,
    externalTaskId: row.external_task_id,
    sequence: row.attempt * 10 + ORDINAL[stage],
  });

  return {
    enabled: true,
    deltas: config.deltas,
    /** 状态变化后发送（row 为最新记录；present 把存储的 output 转为协议结构） */
    emit(row, present) {
      const type = TYPE[row.status];
      if (!type) return;
      const event = { ...base(row, row.status), type, status: row.status };
      if (row.status === 'RUNNING' || row.status === 'ACCEPTED') event.status = 'RUNNING';
      if (row.status === 'SUCCEEDED') event.output = present(row);
      if (row.status === 'FAILED' || row.status === 'CANCELLED')
        event.error = JSON.parse(row.error_json);
      send(event);
    },
    /** 进度片段（仅 PLATFORM_WEBHOOK_DELTAS=true）；n 区分同一次执行内的多个片段 */
    delta(row, n, text) {
      if (!config.deltas) return;
      const event = {
        ...base(row, 'DELTA'),
        eventId: `evt_${row.external_task_id}_${row.attempt}_delta_${n}`,
        sequence: row.attempt * 10 + ORDINAL.DELTA + n,
        type: 'invocation.delta',
        status: 'RUNNING',
        delta: { text },
      };
      send(event);
    },
    /** 等待在途发送结束（关闭与测试用） */
    async drain() {
      await Promise.allSettled([...inflight]);
    },
  };
}
