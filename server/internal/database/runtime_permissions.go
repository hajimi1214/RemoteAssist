package database

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
)

// GrantRuntimePermissions replaces existing grants on the application tables
// with the minimum column-level access used by the signaling runtime.
func GrantRuntimePermissions(ctx context.Context, db *sql.DB, role string) error {
	statements, err := runtimePermissionStatements(role)
	if err != nil {
		return err
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin runtime permission update: %w", err)
	}
	defer tx.Rollback()
	var configuredRole string
	if err := tx.QueryRowContext(ctx, `SELECT set_config('remoteassist.runtime_role', $1, true)`, role).Scan(&configuredRole); err != nil {
		return fmt.Errorf("configure runtime role for ACL reset: %w", err)
	}
	for _, statement := range statements {
		if _, err := tx.ExecContext(ctx, statement); err != nil {
			return fmt.Errorf("apply runtime permissions: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit runtime permissions: %w", err)
	}
	return nil
}

func runtimePermissionStatements(role string) ([]string, error) {
	quotedRole, err := quotePostgresIdentifier(role)
	if err != nil {
		return nil, err
	}
	return []string{
		runtimeRevokeColumnACLStatement,
		`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM ` + quotedRole,
		`REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM ` + quotedRole,
		`REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, ` + quotedRole,
		`REVOKE CREATE ON SCHEMA public FROM ` + quotedRole,
		`GRANT USAGE ON SCHEMA public TO ` + quotedRole,
		`GRANT SELECT ON TABLE public.users, public.refresh_tokens, public.devices, public.schema_migrations TO ` + quotedRole,
		`GRANT INSERT (id, username, email, password_hash, created_at, updated_at, disabled_at) ON TABLE public.users TO ` + quotedRole,
		`GRANT UPDATE (access_token_version) ON TABLE public.users TO ` + quotedRole,
		`GRANT INSERT (id, user_id, device_id, token_hash, expires_at, revoked_at, created_at) ON TABLE public.refresh_tokens TO ` + quotedRole,
		`GRANT UPDATE (device_id, revoked_at) ON TABLE public.refresh_tokens TO ` + quotedRole,
		`GRANT INSERT (id, user_id, device_name, device_fingerprint, os_name, app_version, note, last_seen_at, created_at, revoked_at) ON TABLE public.devices TO ` + quotedRole,
		`GRANT UPDATE (device_name, os_name, app_version, note, last_seen_at, revoked_at) ON TABLE public.devices TO ` + quotedRole,
		`GRANT INSERT (id, user_id, device_id, event_type, metadata_json, created_at) ON TABLE public.audit_logs TO ` + quotedRole,
		runtimeRevokeTypeACLStatement,
	}, nil
}

// VerifyRuntimePermissions fails closed unless the current connection has the
// restricted signaling role expected by the deployment.
func VerifyRuntimePermissions(ctx context.Context, db *sql.DB) error {
	var isSuperuser, canCreateDatabase, canCreateRole, canReplicate, bypassRLS bool
	var hasRoleMembership, canCreateInDatabase, canCreateTemporary, canCreateInPublicSchema bool
	var canInsertRole, canUpdateRole bool
	err := db.QueryRowContext(ctx, runtimeRoleAttributesQuery).Scan(
		&isSuperuser,
		&canCreateDatabase,
		&canCreateRole,
		&canReplicate,
		&bypassRLS,
		&hasRoleMembership,
		&canCreateInDatabase,
		&canCreateTemporary,
		&canCreateInPublicSchema,
		&canInsertRole,
		&canUpdateRole,
	)
	if err != nil {
		return fmt.Errorf("verify runtime database role: %w", err)
	}
	if isSuperuser || canCreateDatabase || canCreateRole || canReplicate || bypassRLS {
		return fmt.Errorf("runtime database role has elevated PostgreSQL role attributes")
	}
	if hasRoleMembership {
		return fmt.Errorf("runtime database role must not participate in role membership or grants")
	}
	if canCreateInDatabase || canCreateInPublicSchema {
		return fmt.Errorf("runtime database role must not have CREATE on the database or public schema")
	}
	if canCreateTemporary {
		return fmt.Errorf("runtime database role must not have TEMPORARY on the database")
	}
	if canInsertRole || canUpdateRole {
		return fmt.Errorf("runtime database role must not insert or update users.role")
	}
	var schemaCreateViolation string
	err = db.QueryRowContext(ctx, runtimeSchemaCreateCheckQuery).Scan(&schemaCreateViolation)
	if err != nil && err != sql.ErrNoRows {
		return fmt.Errorf("verify runtime schema CREATE privileges: %w", err)
	}
	if err == nil {
		return fmt.Errorf("runtime database role must not have CREATE on schema %s", schemaCreateViolation)
	}
	var ownedObject string
	err = db.QueryRowContext(ctx, runtimeOwnershipCheckQuery).Scan(&ownedObject)
	if err != nil && err != sql.ErrNoRows {
		return fmt.Errorf("verify runtime database object ownership: %w", err)
	}
	if err == nil {
		return fmt.Errorf("runtime database role must not own the database, approved schema, or application object %s", ownedObject)
	}

	var aclViolation string
	err = db.QueryRowContext(ctx, runtimeACLCheckQuery).Scan(&aclViolation)
	if err != nil && err != sql.ErrNoRows {
		return fmt.Errorf("verify runtime table and column ACLs: %w", err)
	}
	if err == nil {
		return fmt.Errorf("runtime database role has an unexpected relation ACL: %s", aclViolation)
	}
	var defaultACLViolation string
	err = db.QueryRowContext(ctx, runtimeDefaultACLCheckQuery).Scan(&defaultACLViolation)
	if err != nil && err != sql.ErrNoRows {
		return fmt.Errorf("verify runtime default privileges: %w", err)
	}
	if err == nil {
		return fmt.Errorf("runtime default privileges could grant unexpected access: %s", defaultACLViolation)
	}

	var missingPrivilege string
	err = db.QueryRowContext(ctx, runtimeRequiredPermissionsQuery).Scan(&missingPrivilege)
	if err != nil && err != sql.ErrNoRows {
		return fmt.Errorf("verify required runtime database permissions: %w", err)
	}
	if err == nil {
		return fmt.Errorf("runtime database role is missing required permission: %s", missingPrivilege)
	}

	var deleteSchema, deleteTable string
	err = db.QueryRowContext(ctx, runtimeDeletePrivilegeQuery).Scan(&deleteSchema, &deleteTable)
	if err != nil && err != sql.ErrNoRows {
		return fmt.Errorf("verify runtime delete privileges: %w", err)
	}
	if err == nil {
		return fmt.Errorf("runtime database role must not have DELETE on %s.%s", deleteSchema, deleteTable)
	}
	return nil
}

const runtimeRoleAttributesQuery = `
SELECT r.rolsuper,
       r.rolcreatedb,
       r.rolcreaterole,
       r.rolreplication,
       r.rolbypassrls,
       EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid OR m.roleid = r.oid),
       has_database_privilege(r.oid, current_database(), 'CREATE'),
       has_database_privilege(r.oid, current_database(), 'TEMPORARY'),
       has_schema_privilege(r.oid, 'public', 'CREATE'),
       has_column_privilege(r.oid, 'public.users', 'role', 'INSERT'),
       has_column_privilege(r.oid, 'public.users', 'role', 'UPDATE')
FROM pg_roles r
WHERE r.rolname = current_user`

const runtimeSchemaCreateCheckQuery = `
SELECT n.nspname
FROM pg_namespace n
CROSS JOIN LATERAL (SELECT oid FROM pg_roles WHERE rolname = current_user) r
WHERE has_schema_privilege(r.oid, n.oid, 'CREATE')
LIMIT 1`

const runtimeOwnershipCheckQuery = `
WITH runtime_role AS (
    SELECT oid FROM pg_roles WHERE rolname = current_user
), owned_objects AS (
    SELECT 'current database'::text AS object_name
    FROM pg_database d
    WHERE d.datname = current_database()
      AND d.datdba = (SELECT oid FROM runtime_role)
    UNION ALL
    SELECT 'public schema'::text
    FROM pg_namespace n
    WHERE n.nspname = 'public'
      AND n.nspowner = (SELECT oid FROM runtime_role)
    UNION ALL
    SELECT format('unapproved schema %I', n.nspname)
    FROM pg_namespace n
    WHERE n.nspname NOT IN ('public', 'information_schema')
      AND n.nspname !~ '^pg_(catalog|toast(_temp_[0-9]+)?|temp_[0-9]+)$'
    UNION ALL
    SELECT format('%I.%I', n.nspname, c.relname)
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
      AND c.relowner = (SELECT oid FROM runtime_role)
    UNION ALL
    SELECT format('%I.%I', n.nspname, p.proname)
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proowner = (SELECT oid FROM runtime_role)
    UNION ALL
    SELECT format('%I.%I', n.nspname, t.typname)
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public'
      AND t.typowner = (SELECT oid FROM runtime_role)
      AND t.typtype <> 'p'
)
SELECT object_name FROM owned_objects ORDER BY object_name LIMIT 1`

const runtimeACLCheckQuery = `
WITH runtime_role AS (
    SELECT oid FROM pg_roles WHERE rolname = current_user
), relation_acl AS (
    SELECT c.relname,
           c.relkind,
           NULL::text AS column_name,
           'table'::text AS acl_level,
           acl.grantee,
           acl.privilege_type,
           acl.is_grantable
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(c.relacl) acl
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    UNION ALL
    SELECT c.relname,
           c.relkind,
           a.attname,
           'column'::text,
           acl.grantee,
           acl.privilege_type,
           acl.is_grantable
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid
    CROSS JOIN LATERAL aclexplode(a.attacl) acl
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND a.attnum > 0
      AND NOT a.attisdropped
    UNION ALL
    SELECT p.proname,
           'f'::"char",
           NULL::text,
           'routine'::text,
           acl.grantee,
           acl.privilege_type,
           acl.is_grantable
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
    WHERE n.nspname = 'public'
    UNION ALL
    SELECT t.typname,
           't'::"char",
           NULL::text,
           'type'::text,
           acl.grantee,
           acl.privilege_type,
           acl.is_grantable
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    CROSS JOIN LATERAL aclexplode(COALESCE(t.typacl, acldefault('T', t.typowner))) acl
    WHERE n.nspname = 'public'
      AND t.typcategory <> 'A'
)
SELECT format('%s %s on public.%s%s',
              CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE 'runtime role' END,
              acl.privilege_type,
              acl.relname,
              CASE WHEN acl.column_name IS NULL THEN '' ELSE '.' || acl.column_name END)
FROM relation_acl acl
WHERE (acl.grantee = 0 OR acl.grantee = (SELECT oid FROM runtime_role))
  AND (
      acl.grantee = 0
      OR acl.is_grantable
      OR acl.acl_level = 'routine'
      OR acl.acl_level = 'type'
      OR acl.relkind = 'S'
      OR (
          acl.acl_level = 'table'
          AND NOT (acl.privilege_type = 'SELECT' AND acl.relname IN ('users', 'refresh_tokens', 'devices', 'schema_migrations'))
      )
      OR (
          acl.acl_level = 'column'
          AND NOT (
              (acl.privilege_type = 'INSERT' AND (
                  (acl.relname = 'users' AND acl.column_name IN ('id', 'username', 'email', 'password_hash', 'created_at', 'updated_at', 'disabled_at'))
                  OR (acl.relname = 'refresh_tokens' AND acl.column_name IN ('id', 'user_id', 'device_id', 'token_hash', 'expires_at', 'revoked_at', 'created_at'))
                  OR (acl.relname = 'devices' AND acl.column_name IN ('id', 'user_id', 'device_name', 'device_fingerprint', 'os_name', 'app_version', 'note', 'last_seen_at', 'created_at', 'revoked_at'))
                  OR (acl.relname = 'audit_logs' AND acl.column_name IN ('id', 'user_id', 'device_id', 'event_type', 'metadata_json', 'created_at'))
              ))
              OR (acl.privilege_type = 'UPDATE' AND (
                  (acl.relname = 'users' AND acl.column_name IN ('access_token_version'))
                  OR
                  (acl.relname = 'refresh_tokens' AND acl.column_name IN ('device_id', 'revoked_at'))
                  OR (acl.relname = 'devices' AND acl.column_name IN ('device_name', 'os_name', 'app_version', 'note', 'last_seen_at', 'revoked_at'))
              ))
          )
      )
  )
LIMIT 1`

const runtimeDefaultACLCheckQuery = `
WITH runtime_role AS (
    SELECT oid FROM pg_roles WHERE rolname = current_user
), default_acl AS (
    SELECT d.defaclobjtype,
           COALESCE(n.nspname, '<all schemas>') AS schema_name,
           acl.grantee,
           acl.privilege_type,
           acl.is_grantable
    FROM pg_default_acl d
    LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
    JOIN pg_roles creator ON creator.oid = d.defaclrole
    CROSS JOIN LATERAL aclexplode(d.defaclacl) acl
    WHERE creator.rolname = current_user
       OR (
           d.defaclnamespace = 0
           OR n.nspname = 'public'
       ) AND has_schema_privilege(creator.oid, 'public', 'CREATE')
)
SELECT format('%s %s on %s for %s',
              CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE 'runtime role' END,
              acl.privilege_type,
              acl.schema_name,
              acl.defaclobjtype)
FROM default_acl acl
WHERE (acl.grantee = 0 OR acl.grantee = (SELECT oid FROM runtime_role))
LIMIT 1`

const runtimeRevokeColumnACLStatement = `
DO $remoteassist$
DECLARE
    relation RECORD;
    column_list TEXT;
    target_role TEXT := current_setting('remoteassist.runtime_role');
BEGIN
    FOR relation IN
        SELECT n.nspname AS schema_name, c.relname AS relation_name, c.oid AS relation_oid
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
    LOOP
        SELECT string_agg(format('%I', a.attname), ', ' ORDER BY a.attnum)
        INTO column_list
        FROM pg_attribute a
        WHERE a.attrelid = relation.relation_oid
          AND a.attnum > 0
          AND NOT a.attisdropped;
        IF column_list IS NOT NULL THEN
            EXECUTE format(
                'REVOKE ALL PRIVILEGES (%s) ON TABLE %I.%I FROM %I',
                column_list,
                relation.schema_name,
                relation.relation_name,
                target_role
            );
        END IF;
    END LOOP;
END
$remoteassist$`

const runtimeRevokeTypeACLStatement = `
DO $remoteassist$
DECLARE
    object_record RECORD;
    target_role TEXT := current_setting('remoteassist.runtime_role');
BEGIN
    FOR object_record IN
        SELECT n.nspname AS schema_name, t.typname AS type_name
        FROM pg_type t
        JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname = 'public'
          AND t.typtype <> 'p'
          AND t.typcategory <> 'A'
    LOOP
        EXECUTE format('REVOKE ALL PRIVILEGES ON TYPE %I.%I FROM PUBLIC, %I', object_record.schema_name, object_record.type_name, target_role);
    END LOOP;
END
$remoteassist$`

const runtimeRequiredPermissionsQuery = `
WITH required(privilege, granted) AS (
    SELECT 'public schema USAGE', has_schema_privilege(current_user, 'public', 'USAGE')
    UNION ALL SELECT 'users SELECT', has_table_privilege(current_user, 'public.users', 'SELECT')
    UNION ALL SELECT 'refresh_tokens SELECT', has_table_privilege(current_user, 'public.refresh_tokens', 'SELECT')
    UNION ALL SELECT 'devices SELECT', has_table_privilege(current_user, 'public.devices', 'SELECT')
    UNION ALL SELECT 'schema_migrations SELECT', has_table_privilege(current_user, 'public.schema_migrations', 'SELECT')
    UNION ALL SELECT 'users INSERT id', has_column_privilege(current_user, 'public.users', 'id', 'INSERT')
    UNION ALL SELECT 'users INSERT username', has_column_privilege(current_user, 'public.users', 'username', 'INSERT')
    UNION ALL SELECT 'users INSERT email', has_column_privilege(current_user, 'public.users', 'email', 'INSERT')
    UNION ALL SELECT 'users INSERT password_hash', has_column_privilege(current_user, 'public.users', 'password_hash', 'INSERT')
    UNION ALL SELECT 'users INSERT created_at', has_column_privilege(current_user, 'public.users', 'created_at', 'INSERT')
    UNION ALL SELECT 'users INSERT updated_at', has_column_privilege(current_user, 'public.users', 'updated_at', 'INSERT')
    UNION ALL SELECT 'users INSERT disabled_at', has_column_privilege(current_user, 'public.users', 'disabled_at', 'INSERT')
    UNION ALL SELECT 'users UPDATE access_token_version', has_column_privilege(current_user, 'public.users', 'access_token_version', 'UPDATE')
    UNION ALL SELECT 'refresh_tokens INSERT id', has_column_privilege(current_user, 'public.refresh_tokens', 'id', 'INSERT')
    UNION ALL SELECT 'refresh_tokens INSERT user_id', has_column_privilege(current_user, 'public.refresh_tokens', 'user_id', 'INSERT')
    UNION ALL SELECT 'refresh_tokens INSERT device_id', has_column_privilege(current_user, 'public.refresh_tokens', 'device_id', 'INSERT')
    UNION ALL SELECT 'refresh_tokens INSERT token_hash', has_column_privilege(current_user, 'public.refresh_tokens', 'token_hash', 'INSERT')
    UNION ALL SELECT 'refresh_tokens INSERT expires_at', has_column_privilege(current_user, 'public.refresh_tokens', 'expires_at', 'INSERT')
    UNION ALL SELECT 'refresh_tokens INSERT revoked_at', has_column_privilege(current_user, 'public.refresh_tokens', 'revoked_at', 'INSERT')
    UNION ALL SELECT 'refresh_tokens INSERT created_at', has_column_privilege(current_user, 'public.refresh_tokens', 'created_at', 'INSERT')
    UNION ALL SELECT 'devices INSERT id', has_column_privilege(current_user, 'public.devices', 'id', 'INSERT')
    UNION ALL SELECT 'devices INSERT user_id', has_column_privilege(current_user, 'public.devices', 'user_id', 'INSERT')
    UNION ALL SELECT 'devices INSERT device_name', has_column_privilege(current_user, 'public.devices', 'device_name', 'INSERT')
    UNION ALL SELECT 'devices INSERT device_fingerprint', has_column_privilege(current_user, 'public.devices', 'device_fingerprint', 'INSERT')
    UNION ALL SELECT 'devices INSERT os_name', has_column_privilege(current_user, 'public.devices', 'os_name', 'INSERT')
    UNION ALL SELECT 'devices INSERT app_version', has_column_privilege(current_user, 'public.devices', 'app_version', 'INSERT')
    UNION ALL SELECT 'devices INSERT note', has_column_privilege(current_user, 'public.devices', 'note', 'INSERT')
    UNION ALL SELECT 'devices INSERT last_seen_at', has_column_privilege(current_user, 'public.devices', 'last_seen_at', 'INSERT')
    UNION ALL SELECT 'devices INSERT created_at', has_column_privilege(current_user, 'public.devices', 'created_at', 'INSERT')
    UNION ALL SELECT 'devices INSERT revoked_at', has_column_privilege(current_user, 'public.devices', 'revoked_at', 'INSERT')
    UNION ALL SELECT 'audit_logs INSERT id', has_column_privilege(current_user, 'public.audit_logs', 'id', 'INSERT')
    UNION ALL SELECT 'audit_logs INSERT user_id', has_column_privilege(current_user, 'public.audit_logs', 'user_id', 'INSERT')
    UNION ALL SELECT 'audit_logs INSERT device_id', has_column_privilege(current_user, 'public.audit_logs', 'device_id', 'INSERT')
    UNION ALL SELECT 'audit_logs INSERT event_type', has_column_privilege(current_user, 'public.audit_logs', 'event_type', 'INSERT')
    UNION ALL SELECT 'audit_logs INSERT metadata_json', has_column_privilege(current_user, 'public.audit_logs', 'metadata_json', 'INSERT')
    UNION ALL SELECT 'audit_logs INSERT created_at', has_column_privilege(current_user, 'public.audit_logs', 'created_at', 'INSERT')
    UNION ALL SELECT 'refresh_tokens UPDATE revoked_at', has_column_privilege(current_user, 'public.refresh_tokens', 'revoked_at', 'UPDATE')
    UNION ALL SELECT 'refresh_tokens UPDATE device_id', has_column_privilege(current_user, 'public.refresh_tokens', 'device_id', 'UPDATE')
    UNION ALL SELECT 'devices UPDATE device_name', has_column_privilege(current_user, 'public.devices', 'device_name', 'UPDATE')
    UNION ALL SELECT 'devices UPDATE os_name', has_column_privilege(current_user, 'public.devices', 'os_name', 'UPDATE')
    UNION ALL SELECT 'devices UPDATE app_version', has_column_privilege(current_user, 'public.devices', 'app_version', 'UPDATE')
    UNION ALL SELECT 'devices UPDATE note', has_column_privilege(current_user, 'public.devices', 'note', 'UPDATE')
    UNION ALL SELECT 'devices UPDATE last_seen_at', has_column_privilege(current_user, 'public.devices', 'last_seen_at', 'UPDATE')
    UNION ALL SELECT 'devices UPDATE revoked_at', has_column_privilege(current_user, 'public.devices', 'revoked_at', 'UPDATE')
)
SELECT privilege FROM required WHERE NOT granted ORDER BY privilege LIMIT 1`

const runtimeDeletePrivilegeQuery = `
SELECT n.nspname, c.relname
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
  AND has_table_privilege(current_user, c.oid, 'DELETE')
LIMIT 1`

func quotePostgresIdentifier(identifier string) (string, error) {
	if identifier == "" || strings.ContainsRune(identifier, '\x00') || len([]byte(identifier)) > 63 {
		return "", fmt.Errorf("PostgreSQL role name must be nonempty and at most 63 UTF-8 bytes")
	}
	return `"` + strings.ReplaceAll(identifier, `"`, `""`) + `"`, nil
}
