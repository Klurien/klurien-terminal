#!/usr/bin/env bash
# Restore a Klurien backup into an EMPTY scratch database and verify it.
#
# Usage:
#   createdb klurien_restore_test
#   scripts/restore_verify.sh /path/to/klurien-....dump postgresql:///klurien_restore_test
#
# Refuses to run against anything that is not clearly a scratch database, so a
# mistyped production URL cannot be overwritten.
set -euo pipefail

FILE="${1:?usage: restore_verify.sh <backup.dump> [restore_database_url]}"
DSN="${2:-${RESTORE_DATABASE_URL:-}}"
if [ -z "$DSN" ]; then
  echo "restore: pass a scratch database URL or set RESTORE_DATABASE_URL" >&2
  exit 2
fi
DSN="${DSN/postgresql+psycopg:\/\//postgresql://}"
DSN="${DSN/postgres:\/\//postgresql://}"

if [ ! -f "$FILE" ]; then
  echo "restore: backup file not found: $FILE" >&2
  exit 2
fi

DBNAME="$(psql "$DSN" -tAc 'select current_database()')"
case "$DBNAME" in
  *_restore_test|*_scratch) ;;
  *)
    echo "restore: refusing to write into '$DBNAME' (name must end in _restore_test or _scratch)" >&2
    exit 2
    ;;
esac

if [ "$(psql "$DSN" -tAc "select to_regclass('public.users') is not null")" = "t" ]; then
  echo "restore: refusing to restore into non-empty database '$DBNAME'" >&2
  exit 2
fi

pg_restore --no-owner --no-privileges --exit-on-error -d "$DSN" "$FILE"

echo "restore: integrity checks"
psql "$DSN" -v ON_ERROR_STOP=1 -tA <<'SQL'
select 'latest_migration=' || version from schema_migrations order by version desc limit 1;
select 'migrations=' || count(*) from schema_migrations;
select 'users=' || count(*) from users;
select 'wallet_links=' || count(*) from wallet_links;
select 'order_intents=' || count(*) from order_intents;
select 'execution_alerts=' || count(*) from execution_alerts;
select 'network_constraint=' || pg_get_constraintdef(oid)
  from pg_constraint
  where conrelid = 'order_intents'::regclass and conname = 'order_intents_network_check';
SQL

echo "restore: ok ($DBNAME from $FILE)"
