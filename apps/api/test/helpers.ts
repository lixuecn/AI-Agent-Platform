import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from '@agent-studio/contracts';
import { resetDatabase } from '@agent-studio/database';
import { assertIsolatedRedis } from '../../../vitest.env.mjs';
import { AuthService } from '../src/auth/auth.service.js';
import { createApp } from '../src/bootstrap.js';
import { loadEnv, type Env } from '../src/config/env.js';
import { PrismaService } from '../src/infra/prisma.service.js';
import { RedisService } from '../src/infra/redis.service.js';
import { type LogMailTransport, MAIL_TRANSPORT } from '../src/mail/mail.service.js';

/** 测试专用 Redis（独立 db），避免与正在运行的开发 Worker 共享队列。 */
export function testRedisUrl(): string {
  return assertIsolatedRedis(process.env.REDIS_URL_TEST, process.env.REDIS_URL);
}

/** 使用测试库创建应用实例（不监听端口，供 supertest 使用）。文件存储使用临时目录。 */
export async function createTestApp(
  overrides: Record<string, string> = {},
): Promise<{ app: INestApplication; env: Env }> {
  const env = loadEnv({
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: process.env.DATABASE_URL_TEST,
    REDIS_URL: testRedisUrl(),
    STORAGE_DRIVER: 'local',
    STORAGE_LOCAL_DIR: mkdtempSync(path.join(os.tmpdir(), 'api-storage-')),
    MAIL_TRANSPORT: 'log',
    ...overrides,
  });
  const app = await createApp(env);
  return { app, env };
}

export const prismaOf = (app: INestApplication) => app.get(PrismaService).client;
export const redisOf = (app: INestApplication) => app.get(RedisService).client;
export const mailOf = (app: INestApplication) => app.get<LogMailTransport>(MAIL_TRANSPORT);

/** 申请重置密码的处理在后台执行，断言邮件前先等待其完成。 */
export async function forgot(app: INestApplication, email: string): Promise<request.Response> {
  const res = await request(app.getHttpServer())
    .post('/api/v1/auth/password/forgot')
    .send({ email });
  await app.get(AuthService).drainBackground();
  return res;
}

/** 每个用例前清空测试库、测试 Redis 与内存邮件。 */
export async function resetState(app: INestApplication): Promise<void> {
  await resetDatabase(prismaOf(app));
  await redisOf(app).flushdb();
  mailOf(app).messages.length = 0;
}

/** 从 Set-Cookie 中取指定 Cookie 的值。 */
export function cookieValue(
  setCookie: string[] | string | undefined,
  name: string,
): string | undefined {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  for (const c of list) {
    const [pair] = c.split(';');
    const [k, ...v] = pair!.split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return undefined;
}

export interface Client {
  /** 保存 Cookie 的 supertest agent。 */
  agent: ReturnType<typeof request.agent>;
  csrf: string;
  sid: string;
  userId: string;
  /** 带 CSRF 头的写请求。 */
  post: (url: string) => request.Test;
  patch: (url: string) => request.Test;
  put: (url: string) => request.Test;
}

function toClient(agent: ReturnType<typeof request.agent>, res: request.Response): Client {
  const setCookie = res.headers['set-cookie'] as unknown as string[];
  const csrf = cookieValue(setCookie, CSRF_COOKIE)!;
  const sid = cookieValue(setCookie, SESSION_COOKIE)!;
  return {
    agent,
    csrf,
    sid,
    userId: res.body.id as string,
    post: (url) => agent.post(url).set(CSRF_HEADER, csrf),
    patch: (url) => agent.patch(url).set(CSRF_HEADER, csrf),
    put: (url) => agent.put(url).set(CSRF_HEADER, csrf),
  };
}

export const DEFAULT_PASSWORD = 'Passw0rd123';

export async function registerUser(
  app: INestApplication,
  email: string,
  password = DEFAULT_PASSWORD,
): Promise<Client> {
  const agent = request.agent(app.getHttpServer());
  const res = await agent.post('/api/v1/auth/register').send({ email, password });
  if (res.status !== 201)
    throw new Error(`register failed: ${res.status} ${JSON.stringify(res.body)}`);
  return toClient(agent, res);
}

export async function loginUser(
  app: INestApplication,
  email: string,
  password = DEFAULT_PASSWORD,
): Promise<Client> {
  const agent = request.agent(app.getHttpServer());
  const res = await agent.post('/api/v1/auth/login').send({ email, password });
  if (res.status !== 200)
    throw new Error(`login failed: ${res.status} ${JSON.stringify(res.body)}`);
  return toClient(agent, res);
}
