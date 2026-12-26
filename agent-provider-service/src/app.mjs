import { createServer } from 'node:http';
import { createArtifactStore } from './artifacts/store.mjs';
import { checkBearer } from './auth/bearer.mjs';
import { failureBody, HttpError, PROTOCOL_VERSION, requestIdOf, sendJson } from './http.mjs';
import { createImageRunner } from './jobs/runner.mjs';
import { openStore } from './jobs/store.mjs';
import { createLogger, describeError } from './log.mjs';
import { createModelAdapter } from './model-adapters/index.mjs';
import { createArtifactHandler } from './routes/artifacts.mjs';
import { createLegacyHandler } from './routes/legacy.mjs';
import { CAPABILITIES, createTaskHandlers } from './routes/tasks.mjs';
import { createNotifier } from './webhooks/notifier.mjs';

const TASKS_RE = /^\/agents\/([a-z][a-z0-9-]*)\/tasks(?:\/([A-Za-z0-9_-]{1,200})(\/cancel)?)?$/;
const ARTIFACT_RE = /^\/artifacts\/([^/]+)$/;

/**
 * 组装示例服务。返回 { server, start(), close() }；测试可注入 logger 与模型适配器。
 * @param {ReturnType<import('./config.mjs').loadConfig>} config
 */
export function createApp(config, deps = {}) {
  const logger = deps.logger ?? createLogger();
  const adapter = deps.adapter ?? createModelAdapter(config, deps.adapterOptions);
  const store = openStore(config.dataDir);
  let publicBaseUrl = config.publicBaseUrl ?? `http://localhost:${config.port || 3005}`;
  const artifacts = createArtifactStore({
    dataDir: config.dataDir,
    secret: config.artifactSecret,
    publicBaseUrl: () => publicBaseUrl,
    ttlSeconds: config.artifactUrlTtlSeconds,
  });
  const notifier = createNotifier({ config: config.webhook, logger });
  // 回调发送需要把存储的结果转为协议结构，tasks 在 runner 之后创建，用间接引用
  let present = (row) => row;
  const runner = createImageRunner({
    store,
    artifacts,
    adapter,
    logger,
    concurrency: config.imageConcurrency,
    onTransition: (id) => notifier.emit(store.get(id), present),
    onProgress: (id, n, text) => notifier.delta(store.get(id), n, text),
  });
  const tasks = createTaskHandlers({
    store,
    artifacts,
    adapter,
    runner,
    logger,
    notifier,
    allowInsecureAttachmentUrls: config.allowInsecureAttachmentUrls,
  });
  present = tasks.presentOutput;
  const legacy = createLegacyHandler({ adapter });
  const artifactHandler = createArtifactHandler({ artifacts });

  function requireAuth(req) {
    if (!checkBearer(req.headers.authorization, config.token))
      throw new HttpError(401, 'UNAUTHORIZED', '缺少或无效的访问凭据', false, {
        'www-authenticate': 'Bearer',
      });
  }

  async function route(req, res, url) {
    const { pathname } = url;
    if (pathname === '/health' && (req.method === 'GET' || req.method === 'HEAD'))
      return sendJson(res, 200, { status: 'ok', protocolVersion: PROTOCOL_VERSION });

    const art = ARTIFACT_RE.exec(pathname);
    if (art && (req.method === 'GET' || req.method === 'HEAD'))
      return artifactHandler(req, res, art[1], url.searchParams);

    const m = TASKS_RE.exec(pathname);
    if (m) {
      const [, capability, externalTaskId, cancel] = m;
      requireAuth(req);
      if (!CAPABILITIES[capability]) throw new HttpError(404, 'CAPABILITY_NOT_FOUND', '能力不存在');
      if (cancel) {
        if (req.method !== 'POST')
          throw new HttpError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法');
        return tasks.cancel(res, capability, externalTaskId);
      }
      if (!externalTaskId && req.method === 'POST') return tasks.create(req, res, capability);
      if (req.method === 'GET') {
        if (externalTaskId) return tasks.status(res, capability, externalTaskId);
        return tasks.statusByInvocation(res, capability, url.searchParams.get('invocationId'));
      }
      throw new HttpError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法');
    }

    if (pathname === '/api/copywriter') {
      requireAuth(req);
      if (req.method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法');
      return legacy(req, res);
    }
    throw new HttpError(404, 'NOT_FOUND', '接口不存在');
  }

  const server = createServer(async (req, res) => {
    const started = Date.now();
    const requestId = requestIdOf(req);
    if (requestId) res.setHeader('x-request-id', requestId);
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
      await route(req, res, url);
    } catch (err) {
      if (err instanceof HttpError) {
        if (!res.headersSent)
          sendJson(
            res,
            err.status,
            failureBody(err.invocationId, err.code, err.message, err.retryable),
            err.headers,
          );
      } else {
        logger.error('unhandled error', { requestId, ...describeError(err) });
        if (!res.headersSent)
          sendJson(res, 500, failureBody(null, 'INTERNAL_ERROR', '服务内部错误', true));
        else res.destroy();
      }
    } finally {
      logger.info('request', {
        method: req.method,
        path: url?.pathname ?? '?',
        status: res.statusCode,
        durationMs: Date.now() - started,
        ...(requestId ? { requestId } : {}),
      });
    }
  });
  server.headersTimeout = 30_000;
  server.requestTimeout = 60_000;

  let purgeTimer;
  /** 删除超过保留期（默认 7 天）的幂等记录与产物文件。 */
  function purge(cutoff = Date.now() - config.retentionDays * 86_400_000) {
    const files = store.purge(cutoff);
    for (const f of files) artifacts.remove(f);
    if (files.length) logger.info('purged expired invocations', { count: files.length });
    return files.length;
  }

  return {
    server,
    store,
    runner,
    notifier,
    purge,
    async start() {
      purge();
      purgeTimer = setInterval(purge, 86_400_000);
      purgeTimer.unref();
      const resumed = runner.resume('image');
      await new Promise((resolve) => server.listen(config.port, config.host, resolve));
      const { port } = server.address();
      if (!config.publicBaseUrl) publicBaseUrl = `http://localhost:${port}`;
      logger.info('listening', {
        host: config.host,
        port,
        mode: adapter.mode,
        resumedTasks: resumed,
        webhook: notifier.enabled,
      });
      return { port, url: `http://127.0.0.1:${port}` };
    },
    async close() {
      clearInterval(purgeTimer);
      const closed = new Promise((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();
      await closed;
      await runner.close();
      await notifier.drain();
      store.close();
    },
  };
}
