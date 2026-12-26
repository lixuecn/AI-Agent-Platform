import { createHash } from 'node:crypto';
import { ModelError } from '../model-adapters/index.mjs';
import { describeError } from '../log.mjs';
import { failureBody, HttpError, PROTOCOL_VERSION, readJson, sendJson } from '../http.mjs';
import { INPUT_VALIDATORS, validateEnvelope } from '../validate.mjs';

/** 能力定义：copywriter、code 同步执行；image 异步受理（REQ-003）。 */
export const CAPABILITIES = {
  copywriter: { mode: 'sync' },
  code: { mode: 'sync' },
  image: { mode: 'async' },
};

const POLL_AFTER_MS = 2000;

function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.keys(v)
      .filter((k) => v[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(',')}}`;
  return JSON.stringify(v);
}

/** 输入摘要：同一 invocationId 下能力、输入与附件任一不同即为冲突（REQ-004）。 */
const digestOf = (capability, input, attachments) =>
  createHash('sha256').update(canonical({ capability, input, attachments })).digest('hex');

const modelFailure = (err) =>
  err instanceof ModelError
    ? { code: err.code, message: err.message, retryable: err.retryable }
    : { code: 'INTERNAL_ERROR', message: '服务内部错误', retryable: true };

/** 失败对应的 HTTP 状态：可重试的模型故障 503，模型拒绝 502，其余 500。 */
const failureStatus = (error) =>
  error.code === 'INTERNAL_ERROR' ? 500 : error.retryable ? 503 : 502;

export function createTaskHandlers({
  store,
  artifacts,
  adapter,
  runner,
  logger,
  notifier,
  allowInsecureAttachmentUrls = false,
}) {
  const inflight = new Map(); // 本进程正在执行的同步调用：invocationId → Promise

  /** 把存储的 output 转为协议结构：产物文件换成新签发的短期下载地址。 */
  function presentOutput(row) {
    const output = JSON.parse(row.output_json);
    return {
      ...output,
      artifacts: output.artifacts.map(({ file, ...a }) => ({
        ...a,
        url: artifacts.signedUrl(file),
      })),
    };
  }

  function statusBody(row) {
    const base = {
      protocolVersion: PROTOCOL_VERSION,
      invocationId: row.invocation_id,
      externalTaskId: row.external_task_id,
      status: row.status,
      updatedAt: new Date(row.updated_at).toISOString(),
    };
    if (row.status === 'SUCCEEDED') {
      const usage = row.usage_json ? JSON.parse(row.usage_json) : null;
      return { ...base, output: presentOutput(row), ...(usage ? { usage } : {}) };
    }
    if (row.status === 'FAILED' || row.status === 'CANCELLED')
      return { ...base, error: JSON.parse(row.error_json) };
    return base;
  }

  function acceptedBody(row) {
    return {
      protocolVersion: PROTOCOL_VERSION,
      invocationId: row.invocation_id,
      externalTaskId: row.external_task_id,
      status: 'ACCEPTED',
      pollAfterMs: POLL_AFTER_MS,
    };
  }

  /** 已记录的同步结果按原样重放。 */
  function replaySync(res, row) {
    if (row.status === 'SUCCEEDED') {
      const usage = row.usage_json ? JSON.parse(row.usage_json) : null;
      return sendJson(res, 200, {
        protocolVersion: PROTOCOL_VERSION,
        invocationId: row.invocation_id,
        status: 'SUCCEEDED',
        output: presentOutput(row),
        ...(usage ? { usage } : {}),
      });
    }
    const error = JSON.parse(row.error_json);
    return sendJson(
      res,
      row.http_status ?? failureStatus(error),
      failureBody(row.invocation_id, error.code, error.message, error.retryable),
    );
  }

  async function runSync(capability, invocationId, attempt, input, timeoutSeconds) {
    const started = Date.now();
    try {
      const { text } = await adapter.generateText({
        kind: capability,
        ...input,
        signal: AbortSignal.timeout(Math.min(timeoutSeconds, 600) * 1000),
      });
      store.succeed(invocationId, attempt, {
        httpStatus: 200,
        output: { text, artifacts: [], ...(adapter.mode === 'mock' ? { simulated: true } : {}) },
        usage: { durationMs: Date.now() - started },
      });
    } catch (err) {
      const error = modelFailure(err);
      if (!(err instanceof ModelError))
        logger.error('sync task failed', { invocationId, ...describeError(err) });
      // 失败记录保留输入摘要：可重试的失败在同键同输入重试时重新执行（store.reserve），
      // 同键不同输入仍返回 409；不可重试的失败按原样重放
      store.fail(invocationId, attempt, { httpStatus: failureStatus(error), error });
    }
  }

  return {
    /** POST /agents/:capability/tasks */
    async create(req, res, capability) {
      const def = CAPABILITIES[capability];
      const body = await readJson(req);
      const key = req.headers['idempotency-key'];
      const env = validateEnvelope(body, typeof key === 'string' ? key : undefined, {
        allowInsecureAttachmentUrls,
      });
      let input;
      try {
        input = INPUT_VALIDATORS[capability](env.input);
      } catch (err) {
        if (err instanceof HttpError) err.invocationId = env.invocationId;
        throw err;
      }
      const reservation = store.reserve({
        invocationId: env.invocationId,
        capability,
        digest: digestOf(capability, env.input, env.attachments),
        input,
        timeoutSeconds: env.timeoutSeconds,
        initialStatus: def.mode === 'async' ? 'ACCEPTED' : 'RUNNING',
      });
      if (reservation.kind === 'conflict') {
        const e = new HttpError(
          409,
          'IDEMPOTENCY_CONFLICT',
          '同一 invocationId 已用于不同的输入',
          false,
        );
        e.invocationId = env.invocationId;
        throw e;
      }
      let row = reservation.row;

      if (def.mode === 'async') {
        if (reservation.kind === 'new') runner.enqueue(row.invocation_id);
        // 执行中或已完成的重复请求都返回同一受理结果；结果通过状态查询获取
        return sendJson(res, 202, acceptedBody(row));
      }

      if (reservation.kind === 'existing') {
        if (row.status !== 'RUNNING') return replaySync(res, row);
        const pending = inflight.get(row.invocation_id);
        if (pending) {
          // 同进程内并发的重复请求：等待同一次执行，返回同一结果
          await pending;
          return replaySync(res, store.get(row.invocation_id));
        }
        // 记录为 RUNNING 但本进程没有在执行：上次进程中断，接管并重新执行
        row = store.restart(row.invocation_id, 'RUNNING', input, env.timeoutSeconds);
      }

      const p = runSync(capability, row.invocation_id, row.attempt, input, env.timeoutSeconds);
      inflight.set(row.invocation_id, p);
      try {
        await p;
      } finally {
        inflight.delete(row.invocation_id);
      }
      return replaySync(res, store.get(row.invocation_id));
    },

    /** GET /agents/:capability/tasks/:externalTaskId */
    status(res, capability, externalTaskId) {
      const row = store.getByTask(externalTaskId);
      if (!row || row.capability !== capability)
        throw new HttpError(404, 'TASK_NOT_FOUND', '任务不存在');
      return sendJson(res, 200, statusBody(row));
    },

    /**
     * POST /agents/:capability/tasks/:externalTaskId/cancel（平台 20 远程取消，PRD §8.1）：
     * 执行中的异步任务改为 CANCELLED 并中止生成；已终态的保持不变。都返回当前状态（取消是请求，平台再查询确认）。
     */
    cancel(res, capability, externalTaskId) {
      const row = store.getByTask(externalTaskId);
      if (!row || row.capability !== capability)
        throw new HttpError(404, 'TASK_NOT_FOUND', '任务不存在');
      if (CAPABILITIES[capability].mode !== 'async')
        throw new HttpError(409, 'NOT_CANCELLABLE', '同步任务不支持取消', false);
      if (store.cancel(row.invocation_id)) {
        runner.cancel(row.invocation_id);
        logger.info('task cancelled', { invocationId: row.invocation_id });
        notifier?.emit(store.get(row.invocation_id), presentOutput);
      }
      return sendJson(res, 200, statusBody(store.get(row.invocation_id)));
    },

    /** 回调用：把存储的 output 转为协议结构 */
    presentOutput,

    /** GET /agents/:capability/tasks?invocationId=：首个受理响应丢失时按 invocationId 核对（REQ-004）。 */
    statusByInvocation(res, capability, invocationId) {
      const row = invocationId ? store.get(invocationId) : undefined;
      if (!row || row.capability !== capability)
        throw new HttpError(404, 'TASK_NOT_FOUND', '任务不存在');
      return sendJson(res, 200, statusBody(row));
    },
  };
}
