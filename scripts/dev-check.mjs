#!/usr/bin/env node
// 启动 dev 前检查 PostgreSQL 与 Redis 端口可达（01 REQ-007）。
import net from 'node:net';
import { existsSync } from 'node:fs';
import { config } from 'dotenv';

if (existsSync('.env')) config({ path: '.env', quiet: true });

function target(url, fallbackPort) {
  try {
    const u = new URL(url);
    return { host: u.hostname || 'localhost', port: Number(u.port) || fallbackPort };
  } catch {
    return { host: 'localhost', port: fallbackPort };
  }
}

function reachable({ host, port }, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

const checks = [
  ['PostgreSQL', target(process.env.DATABASE_URL ?? '', 5432)],
  ['Redis', target(process.env.REDIS_URL ?? '', 6379)],
];

if (!existsSync('.env')) console.warn('提示：未找到 .env，请先执行 cp .env.example .env');

let failed = false;
for (const [name, t] of checks) {
  const ok = await reachable(t);
  console.log(`${ok ? '✓' : '✗'} ${name} ${t.host}:${t.port}`);
  if (!ok) failed = true;
}
if (failed) {
  console.error('\n依赖未就绪。可执行：brew services start postgresql@16 redis，或 docker compose -f infra/docker-compose.yml up -d');
  process.exit(1);
}
