package main

import (
	"bytes"
	"errors"
	"net"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

const databaseFailureHelperEnv = "REMOTEASSIST_DATABASE_FAILURE_TEST_HELPER"

// TestMainRejectsDatabaseStartupFailure verifies that a configured database
// failing its startup connection prevents signaling from starting.
func TestMainRejectsDatabaseStartupFailure(t *testing.T) {
	if os.Getenv(databaseFailureHelperEnv) == "1" {
		main()
		return
	}

	endpoint, err := net.ListenTCP("tcp", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatalf("listen on synthetic PostgreSQL endpoint: %v", err)
	}
	if err := endpoint.SetDeadline(time.Now().Add(sigtermProcessTimeout)); err != nil {
		_ = endpoint.Close()
		t.Fatal("set synthetic PostgreSQL accept deadline")
	}
	acceptCh := make(chan error, 1)
	go func() {
		conn, err := endpoint.Accept()
		if err == nil {
			err = conn.Close()
		}
		acceptCh <- err
	}()
	endpointReaped := false
	defer func() {
		_ = endpoint.Close()
		if endpointReaped {
			return
		}
		select {
		case <-acceptCh:
			endpointReaped = true
		case <-time.After(sigtermCleanupTimeout):
			t.Error("failed to stop synthetic PostgreSQL endpoint")
		}
	}()

	const passwordSentinel = "synthetic-db-startup-failure-sentinel"
	// Disable SSL negotiation so the controlled endpoint's one accepted
	// connection fails during PostgreSQL startup.
	databaseURL := "postgres://synthetic:" + passwordSentinel + "@" + endpoint.Addr().String() + "/synthetic_startup_db?connect_timeout=2&sslmode=disable"
	child := exec.Command(os.Args[0], "-test.run=^TestMainRejectsDatabaseStartupFailure$")
	child.Env = []string{
		databaseFailureHelperEnv + "=1",
		"SIGNALING_ADDR=127.0.0.1:0",
		"DATABASE_URL=" + databaseURL,
		"JWT_SECRET=" + sigtermSyntheticSecret,
		"REFRESH_TOKEN_SECRET=" + sigtermRefreshSecret,
		"LOCAL_ADMIN_SEED_FILE=",
		"TLS_CERT_FILE=",
		"TLS_KEY_FILE=",
		"TURN_URLS=",
		"TURN_SECRET=",
		"STUN_URLS=",
		"TRUSTED_PROXY_CIDRS=",
		"PUBLIC_BASE_URL=http://127.0.0.1",
	}
	var stdout, stderr bytes.Buffer
	child.Stdout = &stdout
	child.Stderr = &stderr
	if err := child.Start(); err != nil {
		t.Fatalf("start isolated signaling subprocess: %v", err)
	}

	waitCh := make(chan error, 1)
	go func() { waitCh <- child.Wait() }()
	childReaped := false
	defer func() {
		if childReaped {
			return
		}
		_ = child.Process.Kill()
		select {
		case <-waitCh:
			childReaped = true
		case <-time.After(sigtermCleanupTimeout):
			t.Error("failed to reap signaling subprocess after forced termination")
		}
	}()

	var waitErr error
	select {
	case waitErr = <-waitCh:
		childReaped = true
	case <-time.After(sigtermProcessTimeout):
		t.Fatal("signaling subprocess did not exit after database startup failure")
	}

	var exitErr *exec.ExitError
	if !errors.As(waitErr, &exitErr) {
		t.Fatal("signaling subprocess did not report an unsuccessful process exit")
	}
	if exitErr.ExitCode() != 1 {
		t.Fatalf("signaling subprocess exit code=%d, want 1", exitErr.ExitCode())
	}
	select {
	case err := <-acceptCh:
		endpointReaped = true
		if err != nil {
			t.Fatal("synthetic PostgreSQL endpoint did not accept and close a connection")
		}
	case <-time.After(sigtermCleanupTimeout):
		t.Fatal("synthetic PostgreSQL endpoint did not finish handling the connection")
	}

	// Wait completes both output copies before these reads. Keep diagnostic
	// assertions fixed so failures cannot print connection details or secrets.
	if !strings.Contains(stdout.String(), "identity store initialization failed") {
		t.Fatal("signaling subprocess omitted the database initialization failure marker")
	}
	for _, output := range []string{stdout.String(), stderr.String()} {
		if strings.Contains(output, "using in-memory") {
			t.Fatal("signaling subprocess fell back to in-memory storage")
		}
		if strings.Contains(output, "signaling server started") {
			t.Fatal("signaling subprocess started after database initialization failed")
		}
		if strings.Contains(output, databaseURL) || strings.Contains(output, passwordSentinel) {
			t.Fatal("signaling subprocess exposed synthetic database connection details")
		}
	}
}
