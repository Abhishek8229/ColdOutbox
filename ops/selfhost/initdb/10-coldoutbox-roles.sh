#!/bin/sh
# ColdOutbox first start (S09): runs once, when the database volume is empty.
# Creates three roles and the application database:
#   owner    owns the schema and runs migrations (no superuser, no BYPASSRLS)
#   runtime  used by the API and worker: data access only, bound by row security
#   backup   read-only, may bypass row security so a backup holds every workspace
# Passwords come from the Compose environment and are never written to the log.
# Executable in git; if a checkout loses the bit, the entrypoint sources it, so
# no shell options are changed here.
set -e

: "${COLDOUTBOX_DB_NAME:?}" "${COLDOUTBOX_DB_OWNER_USER:?}" "${COLDOUTBOX_DB_OWNER_PASSWORD:?}"
: "${COLDOUTBOX_DB_RUNTIME_USER:?}" "${COLDOUTBOX_DB_RUNTIME_PASSWORD:?}"
: "${COLDOUTBOX_DB_BACKUP_USER:?}" "${COLDOUTBOX_DB_BACKUP_PASSWORD:?}"

psql -v ON_ERROR_STOP=1 --no-psqlrc --username "$POSTGRES_USER" --dbname postgres \
  -v db="$COLDOUTBOX_DB_NAME" \
  -v owner="$COLDOUTBOX_DB_OWNER_USER" -v owner_password="$COLDOUTBOX_DB_OWNER_PASSWORD" \
  -v runtime="$COLDOUTBOX_DB_RUNTIME_USER" -v runtime_password="$COLDOUTBOX_DB_RUNTIME_PASSWORD" \
  -v backup="$COLDOUTBOX_DB_BACKUP_USER" -v backup_password="$COLDOUTBOX_DB_BACKUP_PASSWORD" <<'SQL'
set log_statement = 'none';
set log_min_duration_statement = -1;
create role :"owner" with login nosuperuser nocreatedb nocreaterole noreplication nobypassrls password :'owner_password';
create role :"runtime" with login nosuperuser nocreatedb nocreaterole noreplication nobypassrls noinherit password :'runtime_password';
create role :"backup" with login nosuperuser nocreatedb nocreaterole noreplication bypassrls password :'backup_password';
grant pg_read_all_data to :"backup";
create database :"db" owner :"owner" encoding 'UTF8';
revoke all on database :"db" from public;
grant connect on database :"db" to :"runtime", :"backup";
revoke temporary on database :"db" from :"runtime";
SQL
