import type { Logger } from 'pino';

export interface Closable {
  name: string;
  close: () => Promise<unknown>;
}

/**
 * 优雅退出（01 REQ-003.02）：依次关闭资源（Worker 先停止领取并等待处理中任务），
 * 超时则以退出码 1 强制退出。
 */
export function installShutdown(
  resources: Closable[],
  opts: { timeoutMs: number; logger: Logger; exit?: (code: number) => void },
): (signal: string) => Promise<void> {
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    opts.logger.info({ signal }, 'shutting down');
    const timer = setTimeout(() => {
      opts.logger.error('shutdown timed out, forcing exit');
      exit(1);
    }, opts.timeoutMs);
    timer.unref();
    try {
      for (const r of resources) {
        await r.close();
        opts.logger.info({ resource: r.name }, 'closed');
      }
      clearTimeout(timer);
      exit(0);
    } catch (err) {
      opts.logger.error({ err }, 'shutdown failed');
      exit(1);
    }
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
  return shutdown;
}
