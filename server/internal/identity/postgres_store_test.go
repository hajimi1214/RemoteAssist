package identity

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"io"
	"net/url"
	"strings"
	"testing"
	"time"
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

type rowCapture struct {
	query    string
	args     []driver.NamedValue
	values   []driver.Value
	queryErr error
	calls    int
}

type rowCaptureConnector struct{ capture *rowCapture }

func (c rowCaptureConnector) Connect(context.Context) (driver.Conn, error) {
	return rowCaptureConn{capture: c.capture}, nil
}

func (c rowCaptureConnector) Driver() driver.Driver { return rowCaptureDriver{capture: c.capture} }

type rowCaptureDriver struct{ capture *rowCapture }

func (d rowCaptureDriver) Open(string) (driver.Conn, error) {
	return rowCaptureConn{capture: d.capture}, nil
}

type rowCaptureConn struct{ capture *rowCapture }

func (rowCaptureConn) Prepare(string) (driver.Stmt, error) {
	return nil, errors.New("prepare unsupported")
}
func (rowCaptureConn) Close() error              { return nil }
func (rowCaptureConn) Begin() (driver.Tx, error) { return nil, errors.New("transaction unsupported") }
func (c rowCaptureConn) QueryContext(_ context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	c.capture.calls++
	c.capture.query = query
	c.capture.args = append([]driver.NamedValue(nil), args...)
	if c.capture.queryErr != nil {
		return nil, c.capture.queryErr
	}
	return rowCaptureRows{values: c.capture.values}, nil
}

type rowCaptureRows struct{ values []driver.Value }

func (r rowCaptureRows) Columns() []string {
	columns := make([]string, len(r.values))
	return columns
}
func (rowCaptureRows) Close() error { return nil }
func (r rowCaptureRows) Next(dest []driver.Value) error {
	if r.values == nil {
		return io.EOF
	}
	copy(dest, r.values)
	r.values = nil
	return nil
}

func TestPostgresLiveDevicePairUsesOneScopedQuery(t *testing.T) {
	now := time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)
	capture := &rowCapture{values: []driver.Value{
		nil,
		"host-id", "owner-id", "Host", "host-fingerprint", "Windows", "1.0", "", now, now,
		"controller-id", "owner-id", "Controller", "controller-fingerprint", "Windows", "1.0", "", now, now,
	}}
	db := sql.OpenDB(rowCaptureConnector{capture: capture})
	t.Cleanup(func() { _ = db.Close() })

	store := NewPostgresStore(db)
	service, err := NewService(store, ServiceConfig{
		AccessSecret: strings.Repeat("a", 32), RefreshSecret: strings.Repeat("b", 32), Now: func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}
	host, controller, err := service.LiveDevicePair(context.Background(), "owner-id", "host-id", "controller-id")
	if err != nil || host.ID != "host-id" || controller.ID != "controller-id" {
		t.Fatalf("live pair = host:%q controller:%q err:%v", host.ID, controller.ID, err)
	}
	if capture.calls != 1 || len(capture.args) != 3 || capture.args[0].Value != "owner-id" || capture.args[1].Value != "host-id" || capture.args[2].Value != "controller-id" {
		t.Fatalf("live pair query count/args = %d %#v", capture.calls, capture.args)
	}
	if !strings.Contains(capture.query, "LEFT JOIN devices h") || !strings.Contains(capture.query, "h.revoked_at IS NULL") || !strings.Contains(capture.query, "c.revoked_at IS NULL") {
		t.Fatalf("live pair query does not keep both device revocation checks: %s", capture.query)
	}

	capture.values[1] = ""
	if _, _, err := service.LiveDevicePair(context.Background(), "owner-id", "host-id", "controller-id"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing active device error = %v, want ErrNotFound", err)
	}
	capture.values[0] = now
	if _, _, err := service.LiveDevicePair(context.Background(), "owner-id", "host-id", "controller-id"); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("disabled account error = %v, want ErrUnauthorized", err)
	}
	capture.queryErr = errors.New("database unavailable")
	if _, _, err := service.LiveDevicePair(context.Background(), "owner-id", "host-id", "controller-id"); err == nil || err.Error() != "database unavailable" {
		t.Fatalf("query failure = %v, want database error", err)
	}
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
