package database

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCaseInsensitiveUserIdentityMigrationPreflightsAndAddsUniqueIndexes(t *testing.T) {
	files, err := Files()
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 5 || files[0] != "migrations/001_init.sql" || files[1] != "migrations/002_user_roles.sql" || files[2] != "migrations/003_case_insensitive_user_identity.sql" || files[3] != "migrations/004_device_bound_refresh_tokens.sql" || files[4] != "migrations/005_access_token_version.sql" {
		t.Fatalf("unexpected migration order: %#v", files)
	}
	sql, err := migrationFS.ReadFile(files[2])
	if err != nil {
		t.Fatal(err)
	}
	mirroredSQL, err := os.ReadFile(filepath.Join("..", "..", "migrations", filepath.Base(files[2])))
	if err != nil {
		t.Fatal(err)
	}
	if string(mirroredSQL) != string(sql) {
		t.Fatal("inspection mirror differs from embedded migration source")
	}
	text := string(sql)
	for _, required := range []string{
		"GROUP BY lower(username)",
		"GROUP BY lower(email)",
		"case-insensitive duplicate usernames exist",
		"case-insensitive duplicate emails exist",
		"idx_users_username_lower_unique",
		"idx_users_email_lower_unique",
	} {
		if !strings.Contains(text, required) {
			t.Errorf("migration 003 missing %q", required)
		}
	}
	deviceTokenSQL, err := migrationFS.ReadFile(files[3])
	if err != nil {
		t.Fatal(err)
	}
	mirroredDeviceTokenSQL, err := os.ReadFile(filepath.Join("..", "..", "migrations", filepath.Base(files[3])))
	if err != nil {
		t.Fatal(err)
	}
	if string(deviceTokenSQL) != string(mirroredDeviceTokenSQL) {
		t.Fatal("device-bound refresh-token migration mirror differs from embedded migration source")
	}
	deviceTokenText := string(deviceTokenSQL)
	for _, required := range []string{
		"ADD COLUMN IF NOT EXISTS device_id TEXT REFERENCES devices(id) ON DELETE CASCADE",
		"idx_refresh_tokens_active_device",
		"ON refresh_tokens (user_id, device_id)",
	} {
		if !strings.Contains(deviceTokenText, required) {
			t.Errorf("migration 004 missing %q", required)
		}
	}
	accessTokenVersionSQL, err := migrationFS.ReadFile(files[4])
	if err != nil {
		t.Fatal(err)
	}
	mirroredAccessTokenVersionSQL, err := os.ReadFile(filepath.Join("..", "..", "migrations", filepath.Base(files[4])))
	if err != nil {
		t.Fatal(err)
	}
	if string(accessTokenVersionSQL) != string(mirroredAccessTokenVersionSQL) {
		t.Fatal("access-token-version migration mirror differs from embedded migration source")
	}
	if !strings.Contains(strings.ToLower(string(accessTokenVersionSQL)), "add column if not exists access_token_version integer not null default 0") {
		t.Error("migration 005 must add the backward-compatible default access-token version")
	}
}

func TestMigrationContainsRequiredTablesAndSensitiveExclusions(t *testing.T) {
	files, err := Files()
	if err != nil {
		t.Fatal(err)
	}
	if len(files) == 0 {
		t.Fatal("expected migrations")
	}
	content, err := migrationFS.ReadFile(files[0])
	if err != nil {
		t.Fatal(err)
	}
	sql := strings.ToLower(string(content))
	for _, table := range []string{"users", "devices", "refresh_tokens", "remote_sessions", "audit_logs"} {
		if !strings.Contains(sql, "create table if not exists "+table) {
			t.Fatalf("missing table %s", table)
		}
	}
	for _, prohibited := range []string{"screen_content", "screenshot", "keyboard_content", "turn_secret", "plain_password"} {
		if strings.Contains(sql, prohibited) {
			t.Fatalf("migration contains prohibited field %s", prohibited)
		}
	}
}
