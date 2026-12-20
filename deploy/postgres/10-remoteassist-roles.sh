#!/bin/sh
set -eu

target_database="${REMOTEASSIST_TARGET_DATABASE:-${POSTGRES_DB:?POSTGRES_DB is required}}"
require_empty="${REMOTEASSIST_REQUIRE_EMPTY:-0}"
: "${POSTGRES_USER:?POSTGRES_USER is required}"
: "${MIGRATION_DB_USER:?MIGRATION_DB_USER is required}"
: "${MIGRATION_DB_PASSWORD:?MIGRATION_DB_PASSWORD is required}"
: "${SIGNALING_DB_USER:?SIGNALING_DB_USER is required}"
: "${SIGNALING_DB_PASSWORD:?SIGNALING_DB_PASSWORD is required}"

if [ "$POSTGRES_USER" = "$MIGRATION_DB_USER" ] ||
   [ "$POSTGRES_USER" = "$SIGNALING_DB_USER" ] ||
   [ "$MIGRATION_DB_USER" = "$SIGNALING_DB_USER" ]; then
	printf '%s\n' 'PostgreSQL bootstrap, migration and signaling roles must be distinct.' >&2
	exit 1
fi

export REMOTEASSIST_TARGET_DATABASE="$target_database"
export REMOTEASSIST_REQUIRE_EMPTY="$require_empty"
psql --no-password --username="$POSTGRES_USER" --dbname="$target_database" \
	--set ON_ERROR_STOP=on --single-transaction <<'SQL'
\getenv bootstrap_user POSTGRES_USER
\getenv migration_user MIGRATION_DB_USER
\getenv migration_password MIGRATION_DB_PASSWORD
\getenv signaling_user SIGNALING_DB_USER
\getenv signaling_password SIGNALING_DB_PASSWORD
\getenv target_database REMOTEASSIST_TARGET_DATABASE
\getenv require_empty REMOTEASSIST_REQUIRE_EMPTY
SELECT set_config('remoteassist.require_empty', :'require_empty', true);

DO $admin$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND rolsuper) THEN
        RAISE EXCEPTION 'PostgreSQL role provisioning requires the cluster bootstrap superuser';
    END IF;
END
$admin$;

DO $scope$
BEGIN
    IF current_setting('remoteassist.require_empty') = '1' AND EXISTS (
        SELECT 1
        FROM pg_class AS c
        JOIN pg_namespace AS n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r', 'p', 'S', 'v', 'm', 'f', 'c')
    ) THEN
        RAISE EXCEPTION 'Restore target must be an empty RemoteAssist database';
    END IF;
    IF EXISTS (
        SELECT 1
        FROM pg_namespace
        WHERE nspname NOT IN ('public', 'information_schema')
          AND nspname !~ '^pg_(catalog|toast(_temp_[0-9]+)?|temp_[0-9]+)$'
    ) THEN
        RAISE EXCEPTION 'Role provisioning requires a dedicated RemoteAssist database without other application schemas';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_largeobject_metadata) THEN
        RAISE EXCEPTION 'Role provisioning requires a dedicated RemoteAssist database without large objects';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_collation WHERE collnamespace = 'public'::regnamespace) OR
       EXISTS (SELECT 1 FROM pg_conversion WHERE connamespace = 'public'::regnamespace) OR
       EXISTS (SELECT 1 FROM pg_operator WHERE oprnamespace = 'public'::regnamespace) OR
       EXISTS (SELECT 1 FROM pg_opclass WHERE opcnamespace = 'public'::regnamespace) OR
       EXISTS (SELECT 1 FROM pg_opfamily WHERE opfnamespace = 'public'::regnamespace) OR
       EXISTS (SELECT 1 FROM pg_ts_config WHERE cfgnamespace = 'public'::regnamespace) OR
       EXISTS (SELECT 1 FROM pg_ts_dict WHERE dictnamespace = 'public'::regnamespace) OR
       EXISTS (SELECT 1 FROM pg_ts_parser WHERE prsnamespace = 'public'::regnamespace) OR
       EXISTS (SELECT 1 FROM pg_ts_template WHERE tmplnamespace = 'public'::regnamespace) OR
       EXISTS (SELECT 1 FROM pg_statistic_ext WHERE stxnamespace = 'public'::regnamespace) THEN
        RAISE EXCEPTION 'Role provisioning requires public schema to contain only RemoteAssist objects';
    END IF;
    IF EXISTS (
        SELECT 1
        FROM pg_class AS c
        JOIN pg_namespace AS n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r', 'p', 'S', 'v', 'm', 'f', 'c', 'i', 'I')
          AND c.relname NOT IN (
              'users', 'devices', 'refresh_tokens', 'remote_sessions', 'audit_logs', 'schema_migrations',
              'users_pkey', 'users_username_key', 'users_email_key',
              'devices_pkey', 'devices_user_id_device_fingerprint_key',
              'refresh_tokens_pkey', 'refresh_tokens_token_hash_key',
              'remote_sessions_pkey', 'audit_logs_pkey', 'schema_migrations_pkey',
              'idx_devices_user_id', 'idx_devices_last_seen_at', 'idx_refresh_tokens_user_id',
              'idx_refresh_tokens_active_device',
              'idx_remote_sessions_host_device_id', 'idx_audit_logs_user_id',
              'idx_users_username_lower_unique', 'idx_users_email_lower_unique'
          )
    ) THEN
        RAISE EXCEPTION 'Role provisioning requires public schema to contain only RemoteAssist tables';
    END IF;
    IF EXISTS (
        SELECT 1
        FROM pg_proc AS p
        JOIN pg_namespace AS n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
    ) THEN
        RAISE EXCEPTION 'Role provisioning requires public schema to contain no application routines';
    END IF;
    IF EXISTS (
        SELECT 1
        FROM pg_type AS t
        JOIN pg_namespace AS n ON n.oid = t.typnamespace
        WHERE n.nspname = 'public'
          AND t.typrelid = 0
          AND t.typcategory <> 'A'
    ) THEN
        RAISE EXCEPTION 'Role provisioning requires public schema to contain no standalone custom types';
    END IF;
END
$scope$;

SELECT format(
    'CREATE ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD %L',
    :'migration_user', :'migration_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'migration_user')
\gexec
SELECT format(
    'ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD %L',
    :'migration_user', :'migration_password')
\gexec

SELECT format(
    'CREATE ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD %L',
    :'signaling_user', :'signaling_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'signaling_user')
\gexec
SELECT format(
    'ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD %L',
    :'signaling_user', :'signaling_password')
\gexec

GRANT CONNECT ON DATABASE :"target_database" TO :"migration_user", :"signaling_user";
ALTER DATABASE :"target_database" OWNER TO :"bootstrap_user";
REVOKE CREATE, TEMPORARY ON DATABASE :"target_database" FROM PUBLIC;
REVOKE CREATE, TEMPORARY ON DATABASE :"target_database" FROM :"migration_user", :"signaling_user";
ALTER SCHEMA public OWNER TO :"migration_user";
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO :"migration_user";
GRANT USAGE ON SCHEMA public TO :"signaling_user";
REVOKE CREATE ON SCHEMA public FROM :"signaling_user";
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC;
SELECT format('REVOKE ALL PRIVILEGES ON TYPE %I.%I FROM PUBLIC, %I', n.nspname, t.typname, :'signaling_user')
FROM pg_type AS t
JOIN pg_namespace AS n ON n.oid = t.typnamespace
WHERE n.nspname = 'public'
  AND t.typtype <> 'p'
  AND t.typcategory <> 'A'
\gexec
ALTER DEFAULT PRIVILEGES FOR ROLE :"migration_user" IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE :"migration_user" IN SCHEMA public REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE :"migration_user" IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE :"migration_user" REVOKE ALL ON TABLES FROM PUBLIC, :"signaling_user";
ALTER DEFAULT PRIVILEGES FOR ROLE :"migration_user" REVOKE ALL ON SEQUENCES FROM PUBLIC, :"signaling_user";
ALTER DEFAULT PRIVILEGES FOR ROLE :"migration_user" REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, :"signaling_user";
ALTER DEFAULT PRIVILEGES FOR ROLE :"migration_user" REVOKE ALL ON TYPES FROM PUBLIC, :"signaling_user";
ALTER DEFAULT PRIVILEGES FOR ROLE :"migration_user" IN SCHEMA public REVOKE ALL ON TABLES FROM :"signaling_user";
ALTER DEFAULT PRIVILEGES FOR ROLE :"migration_user" IN SCHEMA public REVOKE ALL ON SEQUENCES FROM :"signaling_user";
ALTER DEFAULT PRIVILEGES FOR ROLE :"migration_user" IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM :"signaling_user";
ALTER DEFAULT PRIVILEGES FOR ROLE :"migration_user" IN SCHEMA public REVOKE ALL ON TYPES FROM :"signaling_user";
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;

SELECT format('REVOKE %s (%I) ON TABLE %I.%I FROM PUBLIC', privilege.privilege, a.attname, n.nspname, c.relname)
FROM pg_class AS c
JOIN pg_namespace AS n ON n.oid = c.relnamespace
JOIN pg_attribute AS a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('REFERENCES')) AS privilege(privilege)
WHERE n.nspname = 'public'
  AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
\gexec
SELECT format('REVOKE %s (%I) ON TABLE %I.%I FROM %I', privilege.privilege, a.attname, n.nspname, c.relname, :'signaling_user')
FROM pg_class AS c
JOIN pg_namespace AS n ON n.oid = c.relnamespace
JOIN pg_attribute AS a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('REFERENCES')) AS privilege(privilege)
WHERE n.nspname = 'public'
  AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
\gexec

SELECT format(
    'ALTER %s %I.%I OWNER TO %I',
    CASE c.relkind
        WHEN 'r' THEN 'TABLE'
        WHEN 'p' THEN 'TABLE'
        WHEN 'S' THEN 'SEQUENCE'
        WHEN 'v' THEN 'VIEW'
        WHEN 'm' THEN 'MATERIALIZED VIEW'
        WHEN 'f' THEN 'FOREIGN TABLE'
    END,
    n.nspname, c.relname, :'migration_user')
FROM pg_class AS c
JOIN pg_namespace AS n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')
\gexec

SELECT format('REVOKE ALL PRIVILEGES ON TABLE %I.%I FROM %I', schemaname, tablename, :'signaling_user')
FROM pg_tables
WHERE schemaname = 'public'
\gexec
SELECT format('REVOKE ALL PRIVILEGES ON SEQUENCE %I.%I FROM %I', sequence_schema, sequence_name, :'signaling_user')
FROM information_schema.sequences
WHERE sequence_schema = 'public'
\gexec

SELECT format('GRANT SELECT ON TABLE %I.%I TO %I', schemaname, tablename, :'signaling_user')
FROM pg_tables
WHERE schemaname = 'public'
  AND tablename IN ('users', 'devices', 'refresh_tokens', 'schema_migrations')
\gexec
SELECT format('GRANT INSERT (id, username, email, password_hash, created_at, updated_at, disabled_at) ON TABLE %I.%I TO %I', schemaname, tablename, :'signaling_user')
FROM pg_tables
WHERE schemaname = 'public' AND tablename = 'users'
\gexec
SELECT format('GRANT INSERT (id, user_id, token_hash, expires_at, revoked_at, created_at) ON TABLE %I.%I TO %I', schemaname, tablename, :'signaling_user')
FROM pg_tables
WHERE schemaname = 'public' AND tablename = 'refresh_tokens'
\gexec
SELECT format('GRANT INSERT (id, user_id, device_name, device_fingerprint, os_name, app_version, note, last_seen_at, created_at, revoked_at) ON TABLE %I.%I TO %I', schemaname, tablename, :'signaling_user')
FROM pg_tables
WHERE schemaname = 'public' AND tablename = 'devices'
\gexec
SELECT format('GRANT INSERT (id, user_id, device_id, event_type, metadata_json, created_at) ON TABLE %I.%I TO %I', schemaname, tablename, :'signaling_user')
FROM pg_tables
WHERE schemaname = 'public' AND tablename = 'audit_logs'
\gexec
SELECT format('GRANT UPDATE (revoked_at) ON TABLE %I.%I TO %I', schemaname, tablename, :'signaling_user')
FROM pg_tables
WHERE schemaname = 'public' AND tablename = 'refresh_tokens'
\gexec
SELECT format('GRANT UPDATE (access_token_version) ON TABLE %I.%I TO %I', schemaname, tablename, :'signaling_user')
FROM pg_tables
WHERE schemaname = 'public' AND tablename = 'users'
  AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = pg_tables.schemaname
        AND table_name = pg_tables.tablename
        AND column_name = 'access_token_version'
  )
\gexec
SELECT format('GRANT UPDATE (device_name, os_name, app_version, note, last_seen_at, revoked_at) ON TABLE %I.%I TO %I', schemaname, tablename, :'signaling_user')
FROM pg_tables
WHERE schemaname = 'public' AND tablename = 'devices'
\gexec

SELECT set_config('remoteassist.migration_user', :'migration_user', true);
SELECT set_config('remoteassist.signaling_user', :'signaling_user', true);
DO $verify$
DECLARE
    migration_oid oid;
    signaling_oid oid;
    public_schema_owner oid;
BEGIN
    SELECT oid INTO migration_oid FROM pg_roles WHERE rolname = current_setting('remoteassist.migration_user', true);
    SELECT oid INTO signaling_oid FROM pg_roles WHERE rolname = current_setting('remoteassist.signaling_user', true);
    IF migration_oid IS NULL OR signaling_oid IS NULL THEN
        RAISE EXCEPTION 'RemoteAssist database roles were not created';
    END IF;
    IF EXISTS (
        SELECT 1 FROM pg_roles
        WHERE oid IN (migration_oid, signaling_oid)
          AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR rolinherit)
    ) THEN
        RAISE EXCEPTION 'RemoteAssist database roles have unexpected cluster privileges';
    END IF;
    IF EXISTS (
        SELECT 1 FROM pg_auth_members
        WHERE roleid IN (migration_oid, signaling_oid) OR member IN (migration_oid, signaling_oid)
    ) THEN
        RAISE EXCEPTION 'RemoteAssist database roles must not inherit or grant membership';
    END IF;
    SELECT nspowner INTO public_schema_owner FROM pg_namespace WHERE nspname = 'public';
    IF public_schema_owner IS DISTINCT FROM migration_oid OR NOT has_schema_privilege(migration_oid, 'public', 'CREATE') THEN
        RAISE EXCEPTION 'Migration role must own the public application schema';
    END IF;
    IF has_schema_privilege(signaling_oid, 'public', 'CREATE') OR
       has_database_privilege(signaling_oid, current_database(), 'CREATE') OR
       has_database_privilege(signaling_oid, current_database(), 'TEMPORARY') THEN
        RAISE EXCEPTION 'Signaling role retains DDL privileges';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_database WHERE datname = current_database() AND datdba = signaling_oid) THEN
        RAISE EXCEPTION 'Signaling role must not own the application database';
    END IF;
END
$verify$;
SQL
