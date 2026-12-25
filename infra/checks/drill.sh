#!/bin/bash
# 在全新、临时的 PostgreSQL 集群和 Redis 进程中演练，绝不指向用户现有数据库。
set -euo pipefail
umask 077
work=$(mktemp -d)
export PGHOST=127.0.0.1 PGPORT=35419 PGUSER=postgres PGDATABASE=studio_test BACKUP_DIR="$work/backup"
export PGPASSWORD=$(openssl rand -hex 32) RUNTIME_PASSWORD=$(openssl rand -hex 32)
export REDIS_URL=redis://127.0.0.1:36419/0 PORT=33119
export CREDENTIALS_MASTER_KEY=$(openssl rand -base64 32) STORAGE_LOCAL_DIR="$work/files"
export DATABASE_URL="postgresql://postgres:$PGPASSWORD@$PGHOST:$PGPORT/$PGDATABASE"
export NODE_ENV=test LOG_LEVEL=warn MAIL_TRANSPORT=log
printf '%s\n' "$PGPASSWORD" > "$work/pass"
initdb --no-locale -E UTF8 -U postgres -A scram-sha-256 --pwfile="$work/pass" -D "$work/pg" > "$work/init.log"
pg_ctl -D "$work/pg" -l "$work/pg.log" -o "-h 127.0.0.1 -k $work -p $PGPORT" -w start
cleanup(){
  for pid in "${api:-}" "${redis:-}"; do if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; fi; done
  pg_ctl -D "$work/pg" -m fast -w stop
  echo "临时演练目录 $work"
}
trap cleanup EXIT
redis-server --port 36419 --bind 127.0.0.1 --dir "$work" --save '' >"$work/redis.log" &
redis=$!
createdb studio_test
createdb studio_restore_test
pnpm db:deploy >"$work/deploy.log"
pnpm db:seed
node packages/database/scripts/grant-runtime.mjs
DATABASE_URL="postgresql://studio_runtime:$RUNTIME_PASSWORD@$PGHOST:$PGPORT/$PGDATABASE" node --input-type=module <<'JS'
import {createPrismaClient,credits} from './packages/database/dist/index.js';
const p=createPrismaClient(process.env.DATABASE_URL);
const u=await p.user.create({data:{email:'restore@example.com',passwordHash:'disabled',nickname:'演练'}});
await credits.openAccount(p,u.id,127);
await p.$disconnect();
JS
file=$(infra/backup/backup.sh)
export PGDATABASE=studio_restore_test
export DATABASE_URL="postgresql://postgres:$PGPASSWORD@$PGHOST:$PGPORT/$PGDATABASE"
infra/backup/restore.sh "$BACKUP_DIR/$file"
test "$(psql -XAt -c 'select sum(available) from credit_accounts')" = 127
if infra/backup/restore.sh "$BACKUP_DIR/$file"; then exit 1; fi
node packages/database/scripts/grant-runtime.mjs
export DATABASE_URL="postgresql://studio_runtime:$RUNTIME_PASSWORD@$PGHOST:$PGPORT/$PGDATABASE"
node packages/database/scripts/check-restore.mjs
kill -0 "$redis"
node apps/api/dist/main.js >"$work/api.log" 2>&1 &
api=$!
curl -fsS --retry 12 --retry-connrefused --retry-delay 1 http://127.0.0.1:33119/api/v1/health
kill -0 "$api"
echo
