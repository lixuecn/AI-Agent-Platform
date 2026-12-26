import { setTimeout as sleep } from 'node:timers/promises';
import { ModelError } from '../model-adapters/index.mjs';
import { validateImage } from '../model-adapters/image-validate.mjs';
import { describeError } from '../log.mjs';

/** 短暂故障重试 3 次（100 / 400 ms 退避）。 */
async function withRetry(fn) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= 2) throw err;
      await sleep(100 * 4 ** attempt);
    }
  }
}

/** 已生成（已付费）的图片不能再靠重新生成恢复：错误一律不可重试。 */
const PAID_LOST = {
  code: 'MODEL_OUTPUT_UNAVAILABLE',
  message: '图片已生成，但在保存结果前中断，请重新发起任务',
  retryable: false,
};

/**
 * 进程内异步执行队列（图片能力）。任务状态都在 SQLite 中：
 * - 进程重启后，未付费的 ACCEPTED / RUNNING 任务重新入队执行；
 * - 已付费（模型已确认生成）但未保存结果的任务标为不可重试失败，不再重新生成（CR R1）。
 * 所有结果写入都核对 attempt，过期的执行不会覆盖新执行。
 */
export function createImageRunner({
  store,
  artifacts,
  adapter,
  logger,
  concurrency,
  // 平台 20：状态写入成功后通知（发送签名回调）；进度片段（可选）
  onTransition = () => {},
  onProgress = () => {},
}) {
  const queue = [];
  const running = new Map(); // invocationId → AbortController
  let closed = false;

  /**
   * 持久写入（CR R2）：先重试 3 次；仍失败（数据库暂时不可写）时进入待写队列，
   * 每 2 秒补写直到成功，数据库恢复后无需重启即可收敛到终态。write 返回是否实际写入
   * （false 表示该次执行已过期），onSettled 收到该结果。
   */
  const pendingWrites = new Map(); // invocationId → { write, onSettled }
  let flushTimer;
  function flushPending() {
    for (const [id, w] of pendingWrites) {
      let written;
      try {
        written = w.write();
      } catch {
        continue;
      }
      pendingWrites.delete(id);
      w.onSettled(written);
    }
    if (pendingWrites.size === 0 && flushTimer) {
      clearInterval(flushTimer);
      flushTimer = undefined;
    }
  }
  async function durableWrite(invocationId, write, onSettled = () => {}) {
    try {
      onSettled(await withRetry(write));
    } catch (err) {
      logger.error('store write failed, will retry', { invocationId, ...describeError(err) });
      pendingWrites.set(invocationId, { write, onSettled });
      flushTimer ??= setInterval(flushPending, 2000);
      flushTimer.unref?.();
    }
  }

  const recordFailure = (invocationId, attempt, error) =>
    durableWrite(
      invocationId,
      () => store.fail(invocationId, attempt, { httpStatus: 200, error }),
      (written) => {
        if (written) onTransition(invocationId);
      },
    );
  /** 已付费的中断记为不可重试失败；进程在写入前退出时保留 paid=1，由下次启动处理。 */
  const failPaid = (invocationId, attempt) => recordFailure(invocationId, attempt, PAID_LOST);

  async function execute(invocationId) {
    const row = store.get(invocationId);
    if (!row || (row.status !== 'ACCEPTED' && row.status !== 'RUNNING') || !row.input_json) return;
    const { attempt } = row;
    if (row.paid) return await failPaid(invocationId, attempt);
    if (!store.setStatus(invocationId, attempt, 'RUNNING')) return;
    onTransition(invocationId);
    onProgress(invocationId, 0, '开始生成图片');
    const input = JSON.parse(row.input_json);
    const ac = new AbortController();
    running.set(invocationId, ac);
    const timeout = AbortSignal.timeout(row.timeout_seconds * 1000);
    const signal = AbortSignal.any([ac.signal, timeout]);
    const started = Date.now();
    let paid = false;
    // 生成接口确认成功即持久化“已付费”：同步重试（SQLite busy_timeout 已等待锁），
    // 仍失败时转入待写队列补写
    const onPaid = () => {
      if (paid) return;
      paid = true;
      for (let i = 0; i < 3; i++) {
        try {
          store.markPaid(invocationId, attempt);
          return;
        } catch (err) {
          if (i === 2) {
            logger.error('mark paid failed, will retry', { invocationId, ...describeError(err) });
            void durableWrite(`${invocationId}:paid`, () => store.markPaid(invocationId, attempt));
          }
        }
      }
    };

    let image;
    try {
      image = await adapter.generateImage({ ...input, signal, onPaid });
      onPaid();
      onProgress(invocationId, 1, '图片已生成，正在保存');
    } catch (err) {
      if (!(err instanceof ModelError))
        logger.error('image generation failed', { invocationId, ...describeError(err) });
      // 服务关闭导致的中止：未付费的保持 RUNNING，下次启动重新执行；已付费的不再重新生成
      if (ac.signal.aborted && closed) {
        if (paid) await failPaid(invocationId, attempt);
        return;
      }
      let error;
      if (paid || (err instanceof ModelError && !err.retryable && err.code !== 'CANCELLED'))
        error =
          err instanceof ModelError
            ? { code: err.code, message: err.message, retryable: false }
            : PAID_LOST;
      else if (timeout.aborted)
        error = { code: 'MODEL_TIMEOUT', message: '图片生成超时', retryable: true };
      else if (err instanceof ModelError)
        error = { code: err.code, message: err.message, retryable: err.retryable };
      else error = { code: 'INTERNAL_ERROR', message: '图片生成失败', retryable: true };
      await recordFailure(invocationId, attempt, error);
      return;
    }

    // 以下阶段图片已生成：失败都不可重试；保存与提交各自重试，提交不会触发重新生成
    const type = validateImage(image.data);
    if (!type) {
      await recordFailure(invocationId, attempt, {
        code: 'INVALID_MODEL_OUTPUT',
        message: '模型返回的图片无效或已损坏',
        retryable: false,
      });
      return;
    }
    let saved;
    try {
      saved = await withRetry(() => artifacts.save(image.data, type.ext));
    } catch (err) {
      logger.error('artifact save failed', { invocationId, ...describeError(err) });
      await recordFailure(invocationId, attempt, {
        code: 'ARTIFACT_STORE_FAILED',
        message: '图片已生成但保存失败',
        retryable: false,
      });
      return;
    }
    const result = {
      httpStatus: 200,
      artifactFile: saved.file,
      usage: { durationMs: Date.now() - started },
      output: {
        text: '图片已生成',
        artifacts: [
          {
            type: 'image',
            mimeType: saved.mimeType,
            file: saved.file,
            name: `image.${type.ext}`,
            size: saved.size,
          },
        ],
        ...(adapter.mode === 'mock' ? { simulated: true } : {}),
      },
    };
    // 提交结果：暂时写不进去时进入待写队列持续补写；确认执行已过期（未写入）才删除文件
    await durableWrite(
      invocationId,
      () => store.succeed(invocationId, attempt, result),
      (committed) => {
        if (!committed) artifacts.remove(saved.file);
        else onTransition(invocationId);
      },
    );
  }

  function pump() {
    while (!closed && running.size < concurrency && queue.length > 0) {
      const id = queue.shift();
      if (running.has(id)) continue;
      const p = execute(id).catch((err) => logger.error('runner error', describeError(err)));
      running.set(id, running.get(id) ?? new AbortController());
      p.finally(() => {
        running.delete(id);
        pump();
      });
    }
  }

  return {
    enqueue(invocationId) {
      if (closed || queue.includes(invocationId) || running.has(invocationId)) return;
      queue.push(invocationId);
      pump();
    },
    /** 启动时恢复未完成的任务（已付费的在 execute 中记为不可重试失败）。 */
    resume(capability) {
      const rows = store.pending(capability);
      for (const r of rows) this.enqueue(r.invocation_id);
      return rows.length;
    },
    /** 平台 20 远程取消：移出队列并中止执行中的生成（状态由调用方先写为 CANCELLED）。 */
    cancel(invocationId) {
      const i = queue.indexOf(invocationId);
      if (i >= 0) queue.splice(i, 1);
      running.get(invocationId)?.abort();
    },
    /** 待补写的数量（测试与观测用）。 */
    pendingWriteCount: () => pendingWrites.size,
    flushPending,
    async close() {
      closed = true;
      flushPending();
      clearInterval(flushTimer);
      queue.length = 0;
      for (const ac of running.values()) ac.abort();
      const deadline = Date.now() + 5000;
      while (running.size > 0 && Date.now() < deadline) await sleep(20);
    },
  };
}
