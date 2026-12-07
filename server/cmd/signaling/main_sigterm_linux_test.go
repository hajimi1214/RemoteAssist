package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

const (
	sigtermHelperEnv      = "REMOTEASSIST_SIGTERM_TEST_HELPER"
	sigtermStartupTimeout = 10 * time.Second
	sigtermSocketTimeout  = 8 * time.Second
	sigtermProcessTimeout = 15 * time.Second
	sigtermCleanupTimeout = 5 * time.Second
)

var (
	sigtermSyntheticSecret = "sigterm-test-signing-secret-01" + strings.Repeat("j", 40)
	sigtermRefreshSecret   = "sigterm-test-refresh-secret-02" + strings.Repeat("r", 40)
)

// TestMainHandlesSIGTERM verifies the real process signal wiring without a
// database or external network services. The subprocess uses a fresh in-memory
// identity store and only listens on loopback.
func TestMainHandlesSIGTERM(t *testing.T) {
	if os.Getenv(sigtermHelperEnv) == "1" {
		main()
		return
	}

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserve loopback port: %v", err)
	}
	addr := listener.Addr().String()
	if err := listener.Close(); err != nil {
		t.Fatalf("release loopback port: %v", err)
	}

	child := exec.Command(os.Args[0], "-test.run=^TestMainHandlesSIGTERM$")
	child.Env = []string{
		sigtermHelperEnv + "=1",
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
	// Discard the server output so logs never become a channel for credentials
	// or response data to leak into test diagnostics.
	child.Stdout = io.Discard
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

	baseURL := "http://" + addr
	client := &http.Client{Timeout: 3 * time.Second}
	waitForSignalingHealth(t, client, baseURL, waitCh, &childReaped)

	hostAccessToken := registerSyntheticAccount(t, client, baseURL, "sigterm-host", "sigterm-host@example.test")
	controllerAccessToken := registerSyntheticAccount(t, client, baseURL, "sigterm-controller", "sigterm-controller@example.test")

	var created struct {
		ID        string `json:"id"`
		Code      string `json:"code"`
		HostToken string `json:"hostToken"`
	}
	postSigtermJSON(t, client, baseURL, "/api/v1/share-sessions", hostAccessToken, map[string]string{}, http.StatusCreated, &created)
	if created.ID == "" || created.HostToken == "" {
		t.Fatal("share-session response omitted required fields")
	}

	var joined struct {
		ID              string `json:"id"`
		ControllerToken string `json:"controllerToken"`
	}
	postSigtermJSON(t, client, baseURL, "/api/v1/control-sessions/join", controllerAccessToken, map[string]string{"code": created.Code}, http.StatusOK, &joined)
	if joined.ID != created.ID || joined.ControllerToken == "" {
		t.Fatal("join response did not identify the created session")
	}

	var approved struct {
		ControllerToken string `json:"controllerToken"`
	}
	postSigtermJSON(t, client, baseURL, "/api/v1/share-sessions/"+created.ID+"/approve", "", map[string]string{"token": created.HostToken}, http.StatusOK, &approved)
	if approved.ControllerToken == "" {
		t.Fatal("approval response omitted controller session token")
	}

	hostSocket := connectSigtermPeer(t, addr, created.ID, created.HostToken, "host")
	defer hostSocket.Close()
	controllerSocket := connectSigtermPeer(t, addr, created.ID, approved.ControllerToken, "controller")
	defer controllerSocket.Close()

	if err := child.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("send SIGTERM to signaling subprocess: %v", err)
	}

	assertSigtermSocketClose(t, hostSocket, "host")
	assertSigtermSocketClose(t, controllerSocket, "controller")

	select {
	case err := <-waitCh:
		childReaped = true
		if err != nil {
			t.Fatalf("signaling subprocess did not exit successfully after SIGTERM: %v", err)
		}
	case <-time.After(sigtermProcessTimeout):
		t.Fatal("signaling subprocess did not exit within the shutdown deadline")
	}
}

func waitForSignalingHealth(t *testing.T, client *http.Client, baseURL string, waitCh <-chan error, childReaped *bool) {
	t.Helper()
	deadline := time.Now().Add(sigtermStartupTimeout)
	for time.Now().Before(deadline) {
		request, err := http.NewRequest(http.MethodGet, baseURL+"/healthz", nil)
		if err == nil {
			response, requestErr := client.Do(request)
			if requestErr == nil {
				_ = response.Body.Close()
				if response.StatusCode == http.StatusOK {
					return
				}
			}
		}

		select {
		case err := <-waitCh:
			*childReaped = true
			t.Fatalf("signaling subprocess exited before becoming healthy: %v", err)
		default:
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("signaling subprocess did not become healthy before the startup deadline")
}

func registerSyntheticAccount(t *testing.T, client *http.Client, baseURL, username, email string) string {
	t.Helper()
	var registered struct {
		AccessToken string `json:"accessToken"`
	}
	postSigtermJSON(t, client, baseURL, "/api/v1/auth/register", "", map[string]string{
		"username": username,
		"email":    email,
		"password": "synthetic test password",
	}, http.StatusCreated, &registered)
	if registered.AccessToken == "" {
		t.Fatal("registration response omitted access token")
	}
	return registered.AccessToken
}

func postSigtermJSON(t *testing.T, client *http.Client, baseURL, path, bearer string, requestBody any, wantStatus int, responseBody any) {
	t.Helper()
	body, err := json.Marshal(requestBody)
	if err != nil {
		t.Fatalf("encode request for %s", path)
	}
	request, err := http.NewRequest(http.MethodPost, baseURL+path, bytes.NewReader(body))
	if err != nil {
		t.Fatalf("construct request for %s", path)
	}
	request.Header.Set("Content-Type", "application/json")
	if bearer != "" {
		request.Header.Set("Authorization", "Bearer "+bearer)
	}
	response, err := client.Do(request)
	if err != nil {
		t.Fatalf("request %s failed", path)
	}
	defer response.Body.Close()
	if response.StatusCode != wantStatus {
		t.Fatalf("request %s returned HTTP %d; want %d", path, response.StatusCode, wantStatus)
	}
	if err := json.NewDecoder(response.Body).Decode(responseBody); err != nil {
		t.Fatalf("request %s returned an invalid JSON response", path)
	}
}

func connectSigtermPeer(t *testing.T, addr, sessionID, sessionToken, role string) *websocket.Conn {
	t.Helper()
	u := url.URL{Scheme: "ws", Host: addr, Path: "/api/v1/ws"}
	query := u.Query()
	query.Set("sessionId", sessionID)
	query.Set("role", role)
	u.RawQuery = query.Encode()
	dialer := websocket.Dialer{HandshakeTimeout: 3 * time.Second}
	conn, _, err := dialer.Dial(u.String(), nil)
	if err != nil {
		t.Fatalf("%s websocket connection failed", role)
	}
	if err := conn.WriteJSON(map[string]string{"type": "authenticate", "token": sessionToken}); err != nil {
		_ = conn.Close()
		t.Fatalf("%s websocket authentication could not be sent", role)
	}
	_ = conn.SetReadDeadline(time.Now().Add(sigtermSocketTimeout))
	var ready struct {
		Type string `json:"type"`
	}
	if err := conn.ReadJSON(&ready); err != nil || ready.Type != "ready" {
		_ = conn.Close()
		t.Fatalf("%s websocket did not become ready", role)
	}
	return conn
}

func assertSigtermSocketClose(t *testing.T, conn *websocket.Conn, role string) {
	t.Helper()
	_ = conn.SetReadDeadline(time.Now().Add(sigtermSocketTimeout))
	for {
		_, _, err := conn.ReadMessage()
		if err == nil {
			continue
		}
		var closeErr *websocket.CloseError
		if !errors.As(err, &closeErr) {
			t.Fatalf("%s websocket did not receive a close frame", role)
		}
		if closeErr.Code != websocket.CloseGoingAway {
			t.Fatalf("%s websocket close code=%d, want %d", role, closeErr.Code, websocket.CloseGoingAway)
		}
		return
	}
}
