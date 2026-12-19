export interface RetryOptions {
  /** 总时长上限（01 REQ-003.01：30 秒）。 */
  totalTimeoutMs: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  onRetry?: (attempt: number, err: unknown, nextDelayMs: number) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export class StartupTimeoutError extends Error {
  constructor() {
    super('startup deadline exceeded');
    this.name = 'StartupTimeoutError';
  }
}

/** 给单次尝试加上剩余时间上限：卡住不返回的探测也不会让启动无限等待。 */
function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new StartupTimeoutError()), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** 指数退避重试，直到成功或超过总时长；每次尝试都受剩余时间约束。 */
export async function retryWithBackoff<T>(fn: () => Promise<T>, opts: RetryOptions): Promise<T> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const deadline = now() + opts.totalTimeoutMs;
  let delay = opts.initialDelayMs ?? 500;
  const maxDelay = opts.maxDelayMs ?? 5000;
  let lastError: unknown;
  for (let attempt = 1; ; attempt++) {
    const budget = deadline - now();
    if (budget <= 0) throw lastError ?? new StartupTimeoutError();
    try {
      return await withDeadline(fn(), budget);
    } catch (err) {
      lastError = err;
      const remaining = deadline - now();
      if (remaining <= 0) throw err;
      const wait = Math.min(delay, maxDelay, remaining);
      opts.onRetry?.(attempt, err, wait);
      await sleep(wait);
      delay *= 2;
    }
  }
}
