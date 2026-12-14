#!/bin/sh
# Furtherwork release entrypoint. One image, six commands:
#   web, worker, migrate, bootstrap-admin, check-storage, diagnostics
#
# Every command ends in `exec`, so the process the container started is the
# process that receives SIGTERM/SIGINT and shuts down in its own order. The web
# server stops accepting connections and the worker finishes its current job
# and releases its lease before the container exits.
set -eu

APP_DIR=${APP_DIR:-/app}
# No outbound telemetry, in any command or child process.
NEXT_TELEMETRY_DISABLED=1
export NEXT_TELEMETRY_DISABLED
PORT=${PORT:-3000}
LISTEN_HOST=${LISTEN_HOST:-0.0.0.0}
export PORT LISTEN_HOST

log() {
  printf '%s\n' "$*" >&2
}

usage() {
  cat >&2 <<'USAGE'
Usage: entrypoint.sh <command>

  web              check storage and schema, then serve the web app
  worker           run the background worker until SIGTERM/SIGINT
  migrate          apply pending database migrations
  bootstrap-admin  create the first administrator once (reads a password on stdin)
  check-storage    verify the attachment directory is writable
  diagnostics      print version, schema, and storage status
USAGE
  exit 64
}

check_storage() {
  cd "$APP_DIR"
  bun scripts/check-storage.ts
}

# Read-only startup check: the ledger must record exactly the migrations in
# this image. A version skew fails here instead of serving wrong data.
check_schema() {
  cd "$APP_DIR"
  bun -e '
const postgres = (await import("postgres")).default;
const { assertSchemaCompatible, loadMigrations, readDatabaseUrl } = await import("@furtherwork/db");
let sql;
try {
  sql = postgres(readDatabaseUrl(process.env), { max: 1, onnotice: () => {} });
  await assertSchemaCompatible(sql, await loadMigrations(process.env.MIGRATIONS_DIR));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Schema check failed");
  process.exit(1);
} finally {
  if (sql) {
    await sql.end({ timeout: 5 }).catch(() => {});
  }
}
'
}

command_web() {
  check_storage
  check_schema
  cd "$APP_DIR/apps/web"
  exec bunx next start -H "$LISTEN_HOST" -p "$PORT"
}

command_worker() {
  check_storage
  cd "$APP_DIR"
  exec bun apps/worker/src/main.ts
}

command_migrate() {
  cd "$APP_DIR"
  exec bun scripts/migrate.ts
}

command_bootstrap_admin() {
  cd "$APP_DIR"
  exec bun scripts/bootstrap-admin.ts "$@"
}

command_check_storage() {
  check_storage
  log "Attachment storage is writable"
}

command_diagnostics() {
  printf 'furtherwork %s\n' "${FURTHERWORK_VERSION:-0.1.1}"
  printf 'protocol 1\n'
  printf 'maintenance %s\n' "${MAINTENANCE_MODE:-false}"
  printf 'listen %s:%s\n' "$LISTEN_HOST" "$PORT"
  printf 'runtime %s\n' "$(bun --version 2>/dev/null || echo unknown)"
  if check_storage 2>/dev/null; then
    printf 'storage ok\n'
  else
    printf 'storage failed\n'
  fi
  if check_schema 2>/dev/null; then
    printf 'schema ok\n'
  else
    printf 'schema pending or incompatible\n'
  fi
}

subcommand=${1:-}
if [ $# -gt 0 ]; then
  shift
fi
case "$subcommand" in
  web) command_web ;;
  worker) command_worker ;;
  migrate) command_migrate ;;
  bootstrap-admin) command_bootstrap_admin "$@" ;;
  check-storage) command_check_storage ;;
  diagnostics) command_diagnostics ;;
  help | --help | -h) usage ;;
  *) usage ;;
esac
