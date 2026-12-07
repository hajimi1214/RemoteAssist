package main

import (
	"bytes"
	"errors"
	"io"
	"net"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

const bindFailureHelperEnv = "REMOTEASSIST_BIND_FAILURE_TEST_HELPER"

// TestMainRejectsOccupiedListener verifies the real main process reports a
// listener failure and exits unsuccessfully rather than remaining alive.
func TestMainRejectsOccupiedListener(t *testing.T) {
	if os.Getenv(bindFailureHelperEnv) == "1" {
		main()
		return
	}

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserve occupied loopback port: %v", err)
	}
	// Keep this listener open until the child has exited so the target port
	// cannot become available during the bind-failure scenario.
	defer listener.Close()
	addr := listener.Addr().String()

	child := exec.Command(os.Args[0], "-test.run=^TestMainRejectsOccupiedListener$")
	child.Env = []string{
		bindFailureHelperEnv + "=1",
		"SIGNALING_ADDR=" + addr,
		"DATABASE_URL=",
		"JWT_SECRET=" + sigtermSyntheticSecret,
		"REFRESH_TOKEN_SECRET=" + sigtermRefreshSecret,
		"LOCAL_ADMIN_SEED_FILE=",
		"TLS_CERT_FILE=",
		"TLS_KEY_FILE=",
		"TURN_URLS=",
		"TURN_SECRET=",
		"STUN_URLS=",
		"TRUSTED_PROXY_CIDRS=",
		"PUBLIC_BASE_URL=http://" + addr,
	}
	var output bytes.Buffer
	child.Stdout = &output
	child.Stderr = io.Discard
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
		t.Fatal("signaling subprocess did not exit after listener bind failure")
	}

	var exitErr *exec.ExitError
	if !errors.As(waitErr, &exitErr) {
		t.Fatal("signaling subprocess did not report an unsuccessful process exit")
	}
	if exitErr.ExitCode() != 1 {
		t.Fatalf("signaling subprocess exit code=%d, want 1", exitErr.ExitCode())
	}

	// Wait completes the stdout copy before this read. Check only fixed
	// markers; never print captured logs or child configuration on failure.
	logs := output.String()
	for _, marker := range []string{"signaling server failed", "listen", "bind", "address already in use"} {
		if !strings.Contains(logs, marker) {
			t.Fatalf("signaling subprocess omitted expected bind-failure marker %q", marker)
		}
	}
}
