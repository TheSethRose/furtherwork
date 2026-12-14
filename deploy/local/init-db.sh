#!/bin/bash
# Runs once, when the postgres image first creates the data volume.
# Owner role: migrations only. App role: table data only, for web and worker.
set -euo pipefail

psql -v ON_ERROR_STOP=1 --no-psqlrc --quiet --single-transaction \
  --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
-- Keep the statements below, which hold passwords, out of the server log.
set log_statement = 'none';
set log_min_error_statement = 'panic';
\getenv owner_password OWNER_PASSWORD
\getenv app_password APP_PASSWORD

create role furtherwork_owner login nosuperuser nocreatedb nocreaterole
  noreplication nobypassrls password :'owner_password';
create role furtherwork_app login nosuperuser nocreatedb nocreaterole
  noreplication nobypassrls password :'app_password';

-- The database owner also owns the public schema (pg_database_owner).
alter database furtherwork owner to furtherwork_owner;
revoke all on database furtherwork from public;
grant connect on database furtherwork to furtherwork_app;
revoke all on schema public from public;
grant usage on schema public to furtherwork_app;

set role furtherwork_owner;
-- Same table the migration runner creates if absent. Made here, before the
-- default privileges, so the app can read the ledger but not change it.
create table public.schema_migrations (
  version integer primary key,
  name text not null,
  checksum text not null,
  applied_at timestamptz not null default now()
);
grant select on public.schema_migrations to furtherwork_app;

alter default privileges in schema public
  grant select, insert, update, delete on tables to furtherwork_app;
alter default privileges in schema public
  grant usage, select on sequences to furtherwork_app;
SQL
