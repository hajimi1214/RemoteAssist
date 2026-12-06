package identity

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log"
	"log/slog"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestOpenPostgresErrorsDoNotExposeConnectionDetails(t *testing.T) {
	const secret = "synthetic-postgres-secret-sentinel"
	tests := []struct {
		name string
		url  string
	}{
		{
			name: "malformed URL",
			url:  "postgres://synthetic:" + secret + "@%zz/synthetic_db",
		},
		{
			name: "invalid driver configuration",
			url:  "postgres://synthetic:" + secret + "@127.0.0.1/synthetic_db?datestyle=" + secret,
		},
		{
			name: "invalid connection timeout",
			url:  "postgres://synthetic:" + secret + "@127.0.0.1/synthetic_db?connect_timeout=" + secret,
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			// Each failure happens before a socket is opened or credentials are sent.
			db, err := OpenPostgres(context.Background(), test.url)
			if db != nil {
				_ = db.Close()
				t.Fatal("invalid connection configuration returned a database")
			}
			if err == nil {
				t.Fatal("invalid connection configuration was accepted")
			}
			if errors.Unwrap(err) == nil {
				t.Fatal("database connection failure lost its original cause")
			}
			if test.name == "malformed URL" {
				var parseError *url.Error
				if !errors.As(err, &parseError) {
					t.Fatal("database connection failure lost its URL error type")
				}
			}

			var standardLog, structuredLog bytes.Buffer
			log.New(&standardLog, "", 0).Print(err)
			slog.New(slog.NewJSONHandler(&structuredLog, nil)).Error("identity store initialization failed", "error", err)
			for _, output := range []string{err.Error(), fmt.Sprintf("%v %+v", err, err), standardLog.String(), structuredLog.String()} {
				if strings.Contains(output, secret) || strings.Contains(output, test.url) {
					t.Error("database connection failure exposed synthetic connection details")
				}
			}
		})
	}
}

func TestOpenPostgresPreservesContextFailureCauses(t *testing.T) {
	for _, test := range []struct {
		name     string
		deadline bool
		want     error
	}{
		{name: "canceled", want: context.Canceled},
		{name: "deadline exceeded", deadline: true, want: context.DeadlineExceeded},
	} {
		t.Run(test.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			if test.deadline {
				cancel()
				ctx, cancel = context.WithDeadline(context.Background(), time.Unix(0, 0))
			} else {
				cancel()
			}
			defer cancel()
			db, err := OpenPostgres(ctx, "postgres://synthetic:synthetic-test-password@127.0.0.1/synthetic_db?sslmode=disable")
			if db != nil {
				_ = db.Close()
				t.Fatal("expired context returned a database")
			}
			if !errors.Is(err, test.want) {
				t.Fatal("database connection failure lost its context cause")
			}
		})
	}
}
