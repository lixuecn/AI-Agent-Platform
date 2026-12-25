#!/bin/sh
# 仅接受预建的空演练库。正式切换在核验后单独完成。
set -eu
: "${PGDATABASE:?}" "${1:?需要归档文件}"
case "$PGDATABASE" in *[!a-zA-Z0-9_]*) exit 2;; *_restore|*_restore_test) ;; *) echo '仅允许 _restore 或 _restore_test 后缀的演练库' >&2; exit 2;; esac
actual=$(psql -XAt -v ON_ERROR_STOP=1 -c "SELECT current_database() WHERE NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema')")
[ "$actual" = "$PGDATABASE" ] || { echo '目标不是指定空库' >&2; exit 1; }
pg_restore --exit-on-error --single-transaction --no-owner --no-acl --dbname="$PGDATABASE" "$1"
