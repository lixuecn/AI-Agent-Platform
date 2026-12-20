import { pathToFileURL } from 'node:url';
import { createApp } from './app.mjs';
import { ConfigError, loadConfig } from './config.mjs';
import { createLogger, describeError } from './log.mjs';

// 入口：读取环境变量启动服务（PRD §9.3：容器内监听 0.0.0.0:3005）
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const logger = createLogger();
  let config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      logger.error('invalid configuration', { reason: err.message });
      process.exit(1);
    }
    throw err;
  }
  const app = createApp(config, { logger });
  await app.start();
  let stopping = false;
  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    logger.info('shutting down', { signal });
    try {
      await app.close();
    } catch (err) {
      logger.error('shutdown error', describeError(err));
    }
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop('SIGTERM'));
  process.on('SIGINT', () => void stop('SIGINT'));
}

export { createApp, loadConfig };
