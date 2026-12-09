package database

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"io"
	"strings"
	"testing"
)

func TestRuntimePermissionStatementsUseQuotedRoleAndLeastPrivilege(t *testing.T) {
	statements, err := runtimePermissionStatements(`runtime"role`)
	if err != nil {
		t.Fatal(err)
	}
	if len(statements) != 15 {
		t.Fatalf("runtime permission statement count=%d, want 15", len(statements))
	}
	if !strings.Contains(statements[0], `REVOKE ALL PRIVILEGES (%s) ON TABLE`) || !strings.Contains(statements[0], `current_setting('remoteassist.runtime_role')`) {
		t.Fatalf("column-level ACLs are not reset for every public relation: %q", statements[0])
	}
	if !strings.Contains(statements[1], `ON ALL TABLES IN SCHEMA public`) {
		t.Fatalf("existing table permissions are not revoked from the public schema: %q", statements[1])
	}
	for _, statement := range statements[1 : len(statements)-1] {
		if !strings.HasSuffix(statement, `"runtime""role"`) {
			t.Errorf("role identifier was not safely quoted in %q", statement)
		}
	}
	if !strings.Contains(statements[len(statements)-1], `REVOKE ALL PRIVILEGES ON TYPE %I.%I FROM PUBLIC, %I`) || !strings.Contains(statements[len(statements)-1], `current_setting('remoteassist.runtime_role')`) || !strings.Contains(statements[len(statements)-1], `t.typcategory <> 'A'`) {
		t.Fatalf("type ACLs are not reset for every public type: %q", statements[len(statements)-1])
	}
	joined := strings.Join(statements, "\n")
	for _, required := range []string{
		`GRANT USAGE ON SCHEMA public`,
		`GRANT SELECT ON TABLE public.users, public.refresh_tokens, public.devices, public.schema_migrations`,
		`GRANT INSERT (id, username, email, password_hash, created_at, updated_at, disabled_at) ON TABLE public.users`,
		`GRANT UPDATE (access_token_version) ON TABLE public.users`,
		`GRANT INSERT (id, user_id, device_id, token_hash, expires_at, revoked_at, created_at) ON TABLE public.refresh_tokens`,
		`GRANT UPDATE (device_id, revoked_at) ON TABLE public.refresh_tokens`,
		`GRANT UPDATE (device_name, os_name, app_version, note, last_seen_at, revoked_at) ON TABLE public.devices`,
		`GRANT INSERT (id, user_id, device_id, event_type, metadata_json, created_at) ON TABLE public.audit_logs`,
		`REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, "runtime""role"`,
	} {
		if !strings.Contains(joined, required) {
			t.Errorf("runtime grants missing %q", required)
		}
	}
	if !strings.Contains(runtimeACLCheckQuery, `(acl.relname = 'users' AND acl.column_name IN ('access_token_version'))`) {
		t.Error("runtime ACL verification must allow only the access_token_version users column")
	}
	for _, forbidden := range []string{
		`GRANT INSERT ON TABLE public.refresh_tokens`,
		`GRANT UPDATE ON TABLE public.refresh_tokens`,
		`GRANT UPDATE ON TABLE public.users`,
		`GRANT UPDATE (role, access_token_version) ON TABLE public.users`,
		`GRANT INSERT (id, user_id, token_hash, expires_at, revoked_at, created_at) ON TABLE public.refresh_tokens`,
		`GRANT UPDATE (token_hash, user_id, expires_at, created_at) ON TABLE public.refresh_tokens`,
	} {
		if strings.Contains(joined, forbidden) {
			t.Errorf("runtime refresh-token grants unexpectedly contain %q", forbidden)
		}
	}
	for _, forbidden := range []string{"GRANT ALL", "DELETE", "remote_sessions"} {
		if strings.Contains(joined, forbidden) {
			t.Errorf("runtime grants unexpectedly contain %q", forbidden)
		}
	}
}

func TestVerifyRuntimePermissionsAcceptsLeastPrivilegeRole(t *testing.T) {
	state := newRuntimePermissionCheckState()
	db := openRuntimePermissionCheckDB(t, state)
	if err := VerifyRuntimePermissions(context.Background(), db); err != nil {
		t.Fatal(err)
	}
	if len(state.queries) != 7 {
		t.Fatalf("verification ran %d queries, want role, schema CREATE, ownership, ACL/default ACL, required-access, and DELETE checks", len(state.queries))
	}
	for _, required := range []string{
		`r.rolbypassrls`,
		`m.member = r.oid OR m.roleid = r.oid`,
		`has_database_privilege(r.oid, current_database(), 'CREATE')`,
		`has_database_privilege(r.oid, current_database(), 'TEMPORARY')`,
		`has_schema_privilege(r.oid, 'public', 'CREATE')`,
		`has_schema_privilege(r.oid, n.oid, 'CREATE')`,
		`FROM pg_namespace n`,
		`FROM pg_default_acl d`,
		`has_schema_privilege(creator.oid, 'public', 'CREATE')`,
		`has_column_privilege(r.oid, 'public.users', 'role', 'INSERT')`,
		`has_column_privilege(r.oid, 'public.users', 'role', 'UPDATE')`,
		`has_schema_privilege(r.oid, n.oid, 'CREATE')`,
		`d.datdba = (SELECT oid FROM runtime_role)`,
		`n.nspowner = (SELECT oid FROM runtime_role)`,
		`n.nspname NOT IN ('public', 'information_schema')`,
		`n.nspname !~ '^pg_(catalog|toast(_temp_[0-9]+)?|temp_[0-9]+)$'`,
		`c.relowner = (SELECT oid FROM runtime_role)`,
		`p.proowner = (SELECT oid FROM runtime_role)`,
		`p.pronamespace`,
		`t.typowner = (SELECT oid FROM runtime_role)`,
		`t.typtype <> 'p'`,
		`aclexplode(c.relacl)`,
		`aclexplode(a.attacl)`,
		`aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner)))`,
		`aclexplode(COALESCE(t.typacl, acldefault('T', t.typowner)))`,
		`t.typcategory <> 'A'`,
		`OR acl.acl_level = 'type'`,
		`FROM pg_proc p`,
		`FROM pg_default_acl d`,
		`OR acl.acl_level = 'routine'`,
		`acl.grantee = 0`,
		`acl.is_grantable`,
		`acl.privilege_type = 'INSERT'`,
		`acl.privilege_type = 'UPDATE'`,
		`acl.relkind = 'S'`,
		`'users INSERT disabled_at'`,
		`'audit_logs INSERT id'`,
		`'audit_logs INSERT user_id'`,
		`'audit_logs INSERT device_id'`,
		`'audit_logs INSERT event_type'`,
		`'audit_logs INSERT metadata_json'`,
		`'audit_logs INSERT created_at'`,
		`'refresh_tokens UPDATE revoked_at'`,
		`'refresh_tokens UPDATE device_id'`,
		`'users UPDATE access_token_version'`,
		`'devices UPDATE note'`,
		`has_table_privilege(current_user, c.oid, 'DELETE')`,
	} {
		if !strings.Contains(strings.Join(state.queries, "\n"), required) {
			t.Errorf("online permission checks are missing %q", required)
		}
	}
	if strings.Contains(strings.Join(state.queries, "\n"), "t.typelem = 0") || strings.Contains(strings.Join(state.queries, "\n"), "t.typrelid = 0") {
		t.Error("ownership verification must include array and composite types")
	}
}

func TestVerifyRuntimePermissionsFailsClosed(t *testing.T) {
	tests := []struct {
		name         string
		attribute    int
		missing      string
		owner        string
		schemaCreate string
		acl          string
		defaultACL   string
		deleteSchema string
		deleteTable  string
		wantErr      string
	}{
		{name: "superuser", attribute: 0, wantErr: "elevated PostgreSQL role attributes"},
		{name: "role membership", attribute: 5, wantErr: "must not participate in role membership or grants"},
		{name: "database create", attribute: 6, wantErr: "CREATE on the database or public schema"},
		{name: "database temporary table", attribute: 7, wantErr: "TEMPORARY on the database"},
		{name: "public schema create", attribute: 8, wantErr: "CREATE on the database or public schema"},
		{name: "pg_catalog schema create", attribute: -1, schemaCreate: "pg_catalog", wantErr: "must not have CREATE on schema pg_catalog"},
		{name: "information_schema create", attribute: -1, schemaCreate: "information_schema", wantErr: "must not have CREATE on schema information_schema"},
		{name: "users role insert", attribute: 9, wantErr: "insert or update users.role"},
		{name: "users role update", attribute: 10, wantErr: "insert or update users.role"},
		{name: "database owner", attribute: -1, owner: "current database", wantErr: "must not own the database, approved schema, or application object"},
		{name: "public schema owner", attribute: -1, owner: "public schema", wantErr: "must not own the database, approved schema, or application object"},
		{name: "unapproved schema exists", attribute: -1, owner: `unapproved schema "pganalytics"`, wantErr: "must not own the database, approved schema, or application object"},
		{name: "public table owner", attribute: -1, owner: "public.users", wantErr: "must not own the database, approved schema, or application object"},
		{name: "public sequence owner", attribute: -1, owner: "public.users_id_seq", wantErr: "must not own the database, approved schema, or application object"},
		{name: "public function owner", attribute: -1, owner: "public.lookup_user", wantErr: "must not own the database, approved schema, or application object"},
		{name: "public procedure owner", attribute: -1, owner: "public.rotate_tokens", wantErr: "must not own the database, approved schema, or application object"},
		{name: "public aggregate owner", attribute: -1, owner: "public.token_count", wantErr: "must not own the database, approved schema, or application object"},
		{name: "public domain owner", attribute: -1, owner: "public.email_address", wantErr: "must not own the database, approved schema, or application object"},
		{name: "public enum owner", attribute: -1, owner: "public.device_state", wantErr: "must not own the database, approved schema, or application object"},
		{name: "users role INSERT ACL", attribute: -1, acl: "runtime role INSERT on public.users.role", wantErr: "unexpected relation ACL"},
		{name: "password hash UPDATE ACL", attribute: -1, acl: "runtime role UPDATE on public.users.password_hash", wantErr: "unexpected relation ACL"},
		{name: "remote sessions SELECT ACL", attribute: -1, acl: "runtime role SELECT on public.remote_sessions", wantErr: "unexpected relation ACL"},
		{name: "PUBLIC table SELECT ACL", attribute: -1, acl: "PUBLIC SELECT on public.users", wantErr: "unexpected relation ACL"},
		{name: "PUBLIC function EXECUTE ACL", attribute: -1, acl: "PUBLIC EXECUTE on public.lookup_user", wantErr: "unexpected relation ACL"},
		{name: "runtime function EXECUTE ACL", attribute: -1, acl: "runtime role EXECUTE on public.lookup_user", wantErr: "unexpected relation ACL"},
		{name: "PUBLIC custom type USAGE ACL", attribute: -1, acl: "PUBLIC USAGE on public.restore_guard", wantErr: "unexpected relation ACL"},
		{name: "TRUNCATE ACL", attribute: -1, acl: "runtime role TRUNCATE on public.devices", wantErr: "unexpected relation ACL"},
		{name: "grant option ACL", attribute: -1, acl: "runtime role grant option on public.devices", wantErr: "unexpected relation ACL"},
		{name: "PUBLIC default table grants", attribute: -1, defaultACL: "PUBLIC INSERT on <all schemas> for r", wantErr: "runtime default privileges could grant unexpected access"},
		{name: "runtime default function grants", attribute: -1, defaultACL: "runtime role EXECUTE on public for f", wantErr: "runtime default privileges could grant unexpected access"},
		{name: "missing required column grant", attribute: -1, missing: "devices INSERT device_name", wantErr: "missing required permission"},
		{name: "missing user token-version grant", attribute: -1, missing: "users UPDATE access_token_version", wantErr: "missing required permission"},
		{name: "missing audit log column grant", attribute: -1, missing: "audit_logs INSERT metadata_json", wantErr: "missing required permission"},
		{name: "table delete", attribute: -1, deleteSchema: "public", deleteTable: "devices", wantErr: "must not have DELETE on public.devices"},
	}
	for _, testCase := range tests {
		t.Run(testCase.name, func(t *testing.T) {
			state := newRuntimePermissionCheckState()
			if testCase.attribute >= 0 {
				state.roleAttributes[testCase.attribute] = true
			}
			state.missingPrivilege = testCase.missing
			state.ownerViolation = testCase.owner
			state.schemaCreateViolation = testCase.schemaCreate
			state.aclViolation = testCase.acl
			state.defaultACLViolation = testCase.defaultACL
			state.deleteSchema = testCase.deleteSchema
			state.deleteTable = testCase.deleteTable
			db := openRuntimePermissionCheckDB(t, state)
			err := VerifyRuntimePermissions(context.Background(), db)
			if err == nil || !strings.Contains(err.Error(), testCase.wantErr) {
				t.Fatalf("VerifyRuntimePermissions() error=%v, want substring %q", err, testCase.wantErr)
			}
		})
	}
}

func TestQuotePostgresIdentifierRejectsInvalidLengthAndNul(t *testing.T) {
	for _, identifier := range []string{"", strings.Repeat("x", 64), "bad\x00role"} {
		if _, err := quotePostgresIdentifier(identifier); err == nil {
			t.Errorf("quotePostgresIdentifier(%q) succeeded; want error", identifier)
		}
	}
}

type runtimePermissionCheckState struct {
	roleAttributes        []bool
	missingPrivilege      string
	ownerViolation        string
	schemaCreateViolation string
	aclViolation          string
	defaultACLViolation   string
	deleteSchema          string
	deleteTable           string
	queries               []string
}

func newRuntimePermissionCheckState() *runtimePermissionCheckState {
	return &runtimePermissionCheckState{roleAttributes: make([]bool, 11)}
}

func openRuntimePermissionCheckDB(t *testing.T, state *runtimePermissionCheckState) *sql.DB {
	t.Helper()
	db := sql.OpenDB(runtimePermissionCheckConnector{state: state})
	t.Cleanup(func() { _ = db.Close() })
	return db
}

type runtimePermissionCheckConnector struct{ state *runtimePermissionCheckState }

func (c runtimePermissionCheckConnector) Connect(context.Context) (driver.Conn, error) {
	return runtimePermissionCheckConn{state: c.state}, nil
}

func (c runtimePermissionCheckConnector) Driver() driver.Driver {
	return runtimePermissionCheckDriver{state: c.state}
}

type runtimePermissionCheckDriver struct{ state *runtimePermissionCheckState }

func (d runtimePermissionCheckDriver) Open(string) (driver.Conn, error) {
	return runtimePermissionCheckConn{state: d.state}, nil
}

type runtimePermissionCheckConn struct{ state *runtimePermissionCheckState }

func (runtimePermissionCheckConn) Prepare(string) (driver.Stmt, error) {
	return nil, errors.New("prepare unsupported")
}
func (runtimePermissionCheckConn) Close() error { return nil }
func (runtimePermissionCheckConn) Begin() (driver.Tx, error) {
	return nil, errors.New("transaction unsupported")
}
func (c runtimePermissionCheckConn) QueryContext(_ context.Context, query string, _ []driver.NamedValue) (driver.Rows, error) {
	c.state.queries = append(c.state.queries, query)
	switch {
	case strings.Contains(query, "FROM pg_roles r"):
		values := make([]driver.Value, len(c.state.roleAttributes))
		for index, value := range c.state.roleAttributes {
			values[index] = value
		}
		return &permissionCheckRows{columns: []string{"superuser", "createdb", "createrole", "replication", "bypassrls", "membership", "database_create", "database_temporary", "schema_create", "user_role_insert", "user_role_update"}, values: [][]driver.Value{values}}, nil
	case strings.Contains(query, "WITH required(privilege, granted) AS"):
		if c.state.missingPrivilege == "" {
			return &permissionCheckRows{columns: []string{"privilege"}}, nil
		}
		return &permissionCheckRows{columns: []string{"privilege"}, values: [][]driver.Value{{c.state.missingPrivilege}}}, nil
	case query == runtimeSchemaCreateCheckQuery:
		if c.state.schemaCreateViolation == "" {
			return &permissionCheckRows{columns: []string{"schema"}}, nil
		}
		return &permissionCheckRows{columns: []string{"schema"}, values: [][]driver.Value{{c.state.schemaCreateViolation}}}, nil
	case query == runtimeOwnershipCheckQuery:
		if c.state.ownerViolation == "" {
			return &permissionCheckRows{columns: []string{"object"}}, nil
		}
		return &permissionCheckRows{columns: []string{"object"}, values: [][]driver.Value{{c.state.ownerViolation}}}, nil
	case query == runtimeACLCheckQuery:
		if c.state.aclViolation == "" {
			return &permissionCheckRows{columns: []string{"violation"}}, nil
		}
		return &permissionCheckRows{columns: []string{"violation"}, values: [][]driver.Value{{c.state.aclViolation}}}, nil
	case query == runtimeDefaultACLCheckQuery:
		if c.state.defaultACLViolation == "" {
			return &permissionCheckRows{columns: []string{"violation"}}, nil
		}
		return &permissionCheckRows{columns: []string{"violation"}, values: [][]driver.Value{{c.state.defaultACLViolation}}}, nil
	case query == runtimeDeletePrivilegeQuery:
		if c.state.deleteSchema == "" {
			return &permissionCheckRows{columns: []string{"schema", "table"}}, nil
		}
		return &permissionCheckRows{columns: []string{"schema", "table"}, values: [][]driver.Value{{c.state.deleteSchema, c.state.deleteTable}}}, nil
	default:
		return nil, errors.New("unexpected permission verification query")
	}
}

type permissionCheckRows struct {
	columns []string
	values  [][]driver.Value
	index   int
}

func (r *permissionCheckRows) Columns() []string { return r.columns }
func (*permissionCheckRows) Close() error        { return nil }
func (r *permissionCheckRows) Next(dest []driver.Value) error {
	if r.index >= len(r.values) {
		return io.EOF
	}
	copy(dest, r.values[r.index])
	r.index++
	return nil
}
