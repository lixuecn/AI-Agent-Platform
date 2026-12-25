import pg from 'pg';

const password = process.env.RUNTIME_PASSWORD;
if (!/^[a-f0-9]{64}$/i.test(password ?? ''))
  throw Error('RUNTIME_PASSWORD 必须是 32 字节随机十六进制');
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
try {
  await db.query('BEGIN');
  const { rowCount } = await db.query(`SELECT 1 FROM users u WHERE 'DEVELOPER' = ANY(u.roles)
    AND NOT EXISTS (SELECT 1 FROM developer_profiles p WHERE p.user_id=u.id AND p.status='APPROVED') LIMIT 1`);
  if (rowCount) throw Error('存在未获批开发者角色，停止上线');
  const existing = await db.query("SELECT 1 FROM pg_roles WHERE rolname='studio_runtime'");
  if (!existing.rowCount) await db.query('CREATE ROLE studio_runtime LOGIN');
  await db.query(
    `ALTER ROLE studio_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`,
  );
  await db.query(`REVOKE CREATE ON SCHEMA public FROM PUBLIC, studio_runtime;
    GRANT USAGE ON SCHEMA public TO studio_runtime;
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM studio_runtime;
    GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO studio_runtime;
    REVOKE ALL ON _prisma_migrations FROM studio_runtime;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO studio_runtime;`);
  const unsafe = await db.query(`SELECT 1 FROM pg_tables WHERE schemaname='public' AND
    (tableowner='studio_runtime' OR has_table_privilege('studio_runtime',quote_ident(schemaname)||'.'||quote_ident(tablename),'TRUNCATE')) LIMIT 1`);
  if (unsafe.rowCount) throw Error('应用角色存在超额权限');
  await db.query('COMMIT');
} finally {
  await db.end();
}
