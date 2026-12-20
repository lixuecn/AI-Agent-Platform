import { ToolError } from './errors';

/** 短暂故障的进程内重试间隔（毫秒）。导出为可变数组，测试可缩短。 */
export const TRANSIENT_RETRY_DELAYS_MS = [200, 800];

/** 对可重试的 ToolError 按退避间隔重试；中止后不再重试，等待期间响应中止。 */
export async function retryTransient<T>(fn: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const delay = TRANSIENT_RETRY_DELAYS_MS[attempt];
      if (!(err instanceof ToolError) || !err.retryable || delay === undefined || signal.aborted)
        throw err;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, delay);
        signal.addEventListener('abort', done, { once: true });
        function done() {
          clearTimeout(timer);
          signal.removeEventListener('abort', done);
          resolve();
        }
      });
    }
  }
}
