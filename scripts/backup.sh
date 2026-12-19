#!/usr/bin/env bash
# Create a consistent custom-format PostgreSQL backup and prune old copies.
#
# Usage:
#   BACKUP_DATABASE_URL=postgresql:///klurien scripts/backup.sh
#   DATABASE_URL_UNPOOLED=... scripts/backup.sh        # loaded from the environment
#
# The DSN is never echoed. The dump is verified readable with pg_restore --list
# before it is retained.
set -euo pipefail

DSN="${BACKUP_DATABASE_URL:-${DATABASE_URL_UNPOOLED:-${DATABASE_URL:-}}}"
if [ -z "$DSN" ]; then
  echo "backup: set BACKUP_DATABASE_URL (or DATABASE_URL_UNPOOLED/DATABASE_URL)" >&2
  exit 2
fi
# Accept SQLAlchemy-style URLs without printing them.
DSN="${DSN/postgresql+psycopg:\/\//postgresql://}"
DSN="${DSN/postgres:\/\//postgresql://}"

DEST="${BACKUP_DIR:-./backups}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
mkdir -p "$DEST"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
FILE="$DEST/klurien-$STAMP.dump"

pg_dump --format=custom --no-owner --no-privileges --file="$FILE" "$DSN"
pg_restore --list "$FILE" >/dev/null

find "$DEST" -maxdepth 1 -name 'klurien-*.dump' -mtime +"$RETENTION_DAYS" -delete
echo "backup: wrote $FILE ($(du -h "$FILE" | cut -f1)); retention ${RETENTION_DAYS}d"
