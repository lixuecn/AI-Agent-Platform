#!/bin/sh
# 独立目录存放同一数据库的每日归档；成功校验归档后才轮换。
set -eu
umask 077
: "${PGDATABASE:?}" "${BACKUP_DIR:?}"
case "$PGDATABASE" in *[!A-Za-z0-9_]*) exit 2;; esac
mkdir -p "$BACKUP_DIR"
cd "$BACKUP_DIR"
file="$PGDATABASE-$(date -u +%Y%m%d).dump"
tmp=$(mktemp .backup.XXXXXX)
trap 'rm -f "$tmp"' EXIT
pg_dump --format=custom --no-owner --no-acl --file="$tmp"
pg_restore --list "$tmp" >/dev/null
mv "$tmp" "$file"
set -- "$PGDATABASE"-????????.dump
while [ "$#" -gt 7 ]; do rm -- "$1"; shift; done
printf '%s\n' "$file"
