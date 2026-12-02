package identity

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"net/url"
	"strings"
	"testing"
)

func TestPostgresCreateUserDoesNotInsertRole(t *testing.T) {
	capture := &execCapture{}
	db := sql.OpenDB(execCaptureConnector{capture: capture})
	t.Cleanup(func() { _ = db.Close() })

	store := NewPostgresStore(db)
	if err := store.CreateUser(context.Background(), User{
		ID:           "user-id",
		Username:     "example",
		Email:        "example@example.test",
		PasswordHash: "hash",
		Role:         "admin",
	}); err != nil {
		t.Fatal(err)
	}

	if strings.Contains(strings.ToLower(capture.query), "role") || strings.Contains(capture.query, "$8") {
		t.Fatalf("CreateUser SQL permits setting an account role: %s", capture.query)
	}
	if len(capture.args) != 7 {
		t.Fatalf("CreateUser passed %d SQL arguments, want 7", len(capture.args))
	}
	if capture.args[0].Value != "user-id" || capture.args[1].Value != "example" {
		t.Fatalf("CreateUser passed unexpected arguments: %#v", capture.args)
	}
}

type execCapture struct {
	query string
	args  []driver.NamedValue
}

type execCaptureConnector struct{ capture *execCapture }

func (c execCaptureConnector) Connect(context.Context) (driver.Conn, error) {
	return execCaptureConn{capture: c.capture}, nil
}

func (c execCaptureConnector) Driver() driver.Driver { return execCaptureDriver{capture: c.capture} }

type execCaptureDriver struct{ capture *execCapture }

func (d execCaptureDriver) Open(string) (driver.Conn, error) {
	return execCaptureConn{capture: d.capture}, nil
}

type execCaptureConn struct{ capture *execCapture }

func (execCaptureConn) Prepare(string) (driver.Stmt, error) {
	return nil, errors.New("prepare unsupported")
}
func (execCaptureConn) Close() error              { return nil }
func (execCaptureConn) Begin() (driver.Tx, error) { return nil, errors.New("transaction unsupported") }
func (c execCaptureConn) ExecContext(_ context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	c.capture.query = query
	c.capture.args = append([]driver.NamedValue(nil), args...)
	return driver.RowsAffected(1), nil
}

func TestWithDefaultPostgresConnectTimeout(t *testing.T) {
	tests := []struct {
		name        string
		input       string
		wantScheme  string
		wantHost    string
		wantUser    string
		wantPass    string
		wantDB      string
		wantSSL     string
		wantTimeout string
	}{
		{
			name:        "adds bounded default and preserves URL components",
			input:       "postgres://remoteassist:private%40password@postgres:5432/remoteassist?sslmode=disable",
			wantScheme:  "postgres",
			wantHost:    "postgres:5432",
			wantUser:    "remoteassist",
			wantPass:    "private@password",
			wantDB:      "/remoteassist",
			wantSSL:     "disable",
			wantTimeout: "2",
		},
		{
			name:        "preserves explicit operator timeout",
			input:       "postgresql://user:secret@db.example.test/app?connect_timeout=7&sslmode=require",
			wantScheme:  "postgresql",
			wantHost:    "db.example.test",
			wantUser:    "user",
			wantPass:    "secret",
			wantDB:      "/app",
			wantSSL:     "require",
			wantTimeout: "7",
		},
		{
			name:        "replaces unbounded zero timeout",
			input:       "postgres://user:secret@db.example.test/app?connect_timeout=0",
			wantScheme:  "postgres",
			wantHost:    "db.example.test",
			wantUser:    "user",
			wantPass:    "secret",
			wantDB:      "/app",
			wantTimeout: "2",
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			parsed, err := url.Parse(withDefaultPostgresConnectTimeout(test.input))
			if err != nil {
				t.Fatal(err)
			}
			if parsed.Scheme != test.wantScheme || parsed.Host != test.wantHost || parsed.User.Username() != test.wantUser || parsed.Path != test.wantDB {
				t.Fatalf("URL components changed: %#v", parsed)
			}
			password, hasPassword := parsed.User.Password()
			if !hasPassword || password != test.wantPass {
				t.Fatalf("password changed while adding timeout")
			}
			query := parsed.Query()
			if query.Get("connect_timeout") != test.wantTimeout || query.Get("sslmode") != test.wantSSL {
				t.Fatalf("query parameters = %#v", query)
			}
		})
	}
}
