package identity

import (
	"net/url"
	"testing"
)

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
