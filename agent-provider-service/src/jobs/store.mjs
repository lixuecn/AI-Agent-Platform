import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * 幂等与任务持久化（REQ-004，DES-004）：文件型 SQLite（DATA_DIR/provider.db），
 * 以 invocationId（= Idempotency-Key）为主键，记录输入摘要、状态与结果。重启后仍可查询。
 *
 * - attempt：每次（重新）执行加 1；结果写入同时核对 attempt 与非终态，过期的执行不能覆盖新执行。
 * - paid：外部模型已确认生成成功（已计费）。此后任何中断都不再重新生成（CR R1）。
 */
export function openStore(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'provider.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS invocations (
      invocation_id    TEXT PRIMARY KEY,
      external_task_id TEXT NOT NULL UNIQUE,
      capability       TEXT NOT NULL,
      input_digest     TEXT NOT NULL,
      input_json       TEXT,
      timeout_seconds  INTEGER NOT NULL,
      status           TEXT NOT NULL CHECK (status IN ('ACCEPTED','RUNNING','SUCCEEDED','FAILED','CANCELLED')),
      attempt          INTEGER NOT NULL DEFAULT 1,
      paid             INTEGER NOT NULL DEFAULT 0,
      http_status      INTEGER,
      output_json      TEXT,
      error_json       TEXT,
      usage_json       TEXT,
      artifact_file    TEXT,
      created_at       INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS invocations_status ON invocations (status);
    CREATE INDEX IF NOT EXISTS invocations_updated ON invocations (updated_at);
  `);
  // 早期版本的数据库补列
  const cols = new Set(
    db
      .prepare('PRAGMA table_info(invocations)')
      .all()
      .map((c) => c.name),
  );
  if (!cols.has('attempt'))
    db.exec('ALTER TABLE invocations ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1');
  if (!cols.has('paid'))
    db.exec('ALTER TABLE invocations ADD COLUMN paid INTEGER NOT NULL DEFAULT 0');
  // 早期版本的状态约束不含 CANCELLED（平台 20 远程取消）：SQLite 不能修改 CHECK，按原列重建表
  const ddl = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'invocations'")
    .get().sql;
  if (!ddl.includes("'CANCELLED'")) {
    db.exec('BEGIN');
    try {
      db.exec(`ALTER TABLE invocations RENAME TO invocations_old;
        ${ddl.replace("'FAILED')", "'FAILED','CANCELLED')")};
        INSERT INTO invocations SELECT * FROM invocations_old;
        DROP TABLE invocations_old;
        CREATE INDEX IF NOT EXISTS invocations_status ON invocations (status);
        CREATE INDEX IF NOT EXISTS invocations_updated ON invocations (updated_at);`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  const ACTIVE = "status IN ('ACCEPTED','RUNNING')";
  const q = {
    insert: db.prepare(`INSERT INTO invocations
      (invocation_id, external_task_id, capability, input_digest, input_json, timeout_seconds, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (invocation_id) DO NOTHING`),
    get: db.prepare('SELECT * FROM invocations WHERE invocation_id = ?'),
    getByTask: db.prepare('SELECT * FROM invocations WHERE external_task_id = ?'),
    restart: db.prepare(`UPDATE invocations SET status = ?, input_json = ?, timeout_seconds = ?,
      attempt = attempt + 1, paid = 0, http_status = NULL, output_json = NULL, error_json = NULL,
      usage_json = NULL, updated_at = ? WHERE invocation_id = ?`),
    setStatus: db.prepare(
      `UPDATE invocations SET status = ?, updated_at = ? WHERE invocation_id = ? AND attempt = ? AND ${ACTIVE}`,
    ),
    markPaid: db.prepare(
      `UPDATE invocations SET paid = 1, updated_at = ? WHERE invocation_id = ? AND attempt = ? AND ${ACTIVE}`,
    ),
    succeed:
      db.prepare(`UPDATE invocations SET status = 'SUCCEEDED', http_status = ?, output_json = ?,
      usage_json = ?, artifact_file = ?, input_json = NULL, updated_at = ?
      WHERE invocation_id = ? AND attempt = ? AND ${ACTIVE}`),
    fail: db.prepare(`UPDATE invocations SET status = 'FAILED', http_status = ?, error_json = ?,
      input_json = CASE WHEN ? THEN input_json ELSE NULL END, updated_at = ?
      WHERE invocation_id = ? AND attempt = ? AND ${ACTIVE}`),
    cancel: db.prepare(`UPDATE invocations SET status = 'CANCELLED', error_json = ?, input_json = NULL,
      updated_at = ? WHERE invocation_id = ? AND ${ACTIVE}`),
    pending: db.prepare(
      `SELECT * FROM invocations WHERE ${ACTIVE} AND capability = ? ORDER BY created_at`,
    ),
    expired: db.prepare(
      "SELECT artifact_file FROM invocations WHERE status IN ('SUCCEEDED','FAILED','CANCELLED') AND updated_at < ?",
    ),
    purge: db.prepare(
      "DELETE FROM invocations WHERE status IN ('SUCCEEDED','FAILED','CANCELLED') AND updated_at < ?",
    ),
  };

  const now = () => Date.now();

  return {
    /**
     * 原子地占用或读取幂等记录：
     * - new：首次请求，或上次失败可重试（同一 externalTaskId、attempt + 1 重新执行）；
     * - existing：同键同输入，返回记录；
     * - conflict：同键不同输入（409）。
     */
    reserve({ invocationId, capability, digest, input, timeoutSeconds, initialStatus }) {
      const t = now();
      const r = q.insert.run(
        invocationId,
        `task_${randomUUID()}`,
        capability,
        digest,
        JSON.stringify(input),
        timeoutSeconds,
        initialStatus,
        t,
        t,
      );
      const row = q.get.get(invocationId);
      if (r.changes === 1) return { kind: 'new', row };
      if (row.capability !== capability || row.input_digest !== digest)
        return { kind: 'conflict', row };
      const err = row.error_json ? JSON.parse(row.error_json) : null;
      if (row.status === 'FAILED' && err?.retryable) {
        q.restart.run(initialStatus, JSON.stringify(input), timeoutSeconds, t, invocationId);
        return { kind: 'new', row: q.get.get(invocationId) };
      }
      return { kind: 'existing', row };
    },
    /** 接管上次进程中断时遗留的同步执行记录（attempt + 1）。 */
    restart(invocationId, status, input, timeoutSeconds) {
      q.restart.run(status, JSON.stringify(input), timeoutSeconds, now(), invocationId);
      return q.get.get(invocationId);
    },
    get: (invocationId) => q.get.get(invocationId),
    getByTask: (externalTaskId) => q.getByTask.get(externalTaskId),
    setStatus: (invocationId, attempt, status) =>
      q.setStatus.run(status, now(), invocationId, attempt).changes === 1,
    markPaid: (invocationId, attempt) => q.markPaid.run(now(), invocationId, attempt).changes === 1,
    /** 写入成功结果；该次执行已过期（attempt 变化或已终态）时返回 false 且不写入。 */
    succeed(invocationId, attempt, { httpStatus, output, usage, artifactFile = null }) {
      return (
        q.succeed.run(
          httpStatus,
          JSON.stringify(output),
          JSON.stringify(usage ?? null),
          artifactFile,
          now(),
          invocationId,
          attempt,
        ).changes === 1
      );
    },
    /** 记录失败。可重试的失败保留输入，同键重试时重新执行。过期的执行返回 false。 */
    fail(invocationId, attempt, { httpStatus, error }) {
      return (
        q.fail.run(
          httpStatus,
          JSON.stringify(error),
          error.retryable ? 1 : 0,
          now(),
          invocationId,
          attempt,
        ).changes === 1
      );
    },
    /** 按请求取消执行中的任务（平台 20 远程取消）；已终态的不变，返回是否实际取消。 */
    cancel(invocationId) {
      const error = { code: 'CANCELLED', message: '任务已按请求取消', retryable: false };
      return q.cancel.run(JSON.stringify(error), now(), invocationId).changes === 1;
    },
    pending: (capability) => q.pending.all(capability),
    /** 删除终态且最后更新早于 cutoff 的记录（执行中的不删），返回其产物文件名以便清理。 */
    purge(cutoff) {
      const rows = q.expired.all(cutoff);
      q.purge.run(cutoff);
      return rows.map((r) => r.artifact_file).filter(Boolean);
    },
    close: () => db.close(),
  };
}
