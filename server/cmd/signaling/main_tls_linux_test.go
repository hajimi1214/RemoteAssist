package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

const tlsMainHelperEnv = "REMOTEASSIST_TLS_MAIN_TEST_HELPER"

func TestMainServesTLSAndHandlesSIGTERM(t *testing.T) {
	if os.Getenv(tlsMainHelperEnv) == "1" {
		main()
		return
	}

	certFile, keyFile, roots := tlsMainTestCertificate(t)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserve TLS loopback port: %v", err)
	}
	addr := listener.Addr().String()
	// Like the plain HTTP subprocess regression, main owns the listener, so
	// releasing the reservation leaves a small bind race with other processes.
	if err := listener.Close(); err != nil {
		t.Fatalf("release TLS loopback port: %v", err)
	}
	baseURL := "https://" + addr
	child := startTLSMainSubprocess(t, "TestMainServesTLSAndHandlesSIGTERM", tlsMainTestEnv(addr, baseURL, certFile, keyFile), io.Discard)

	clientTLS := &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: roots}
	transport := &http.Transport{Proxy: nil, TLSClientConfig: clientTLS.Clone()}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 3 * time.Second}
	waitForSignalingHealth(t, client, baseURL, child.waitCh, &child.reaped)

	hostAccessToken := registerSyntheticAccount(t, client, baseURL, "tls-main-host", "tls-main-host@example.test")
	controllerAccessToken := registerSyntheticAccount(t, client, baseURL, "tls-main-controller", "tls-main-controller@example.test")
	var created struct {
		ID        string `json:"id"`
		Code      string `json:"code"`
		HostToken string `json:"hostToken"`
	}
	postSigtermJSON(t, client, baseURL, "/api/v1/share-sessions", hostAccessToken, map[string]string{}, http.StatusCreated, &created)
	if created.ID == "" || created.HostToken == "" {
		t.Fatal("TLS share-session response omitted required fields")
	}
	var joined struct {
		ID              string `json:"id"`
		ControllerToken string `json:"controllerToken"`
	}
	postSigtermJSON(t, client, baseURL, "/api/v1/control-sessions/join", controllerAccessToken, map[string]string{"code": created.Code}, http.StatusOK, &joined)
	if joined.ID != created.ID || joined.ControllerToken == "" {
		t.Fatal("TLS join response did not identify the created session")
	}
	var approved struct {
		ControllerToken string `json:"controllerToken"`
	}
	postSigtermJSON(t, client, baseURL, "/api/v1/share-sessions/"+created.ID+"/approve", "", map[string]string{"token": created.HostToken}, http.StatusOK, &approved)
	if approved.ControllerToken == "" {
		t.Fatal("TLS approval response omitted controller session token")
	}

	hostSocket := connectTLSMainPeer(t, addr, created.ID, created.HostToken, "host", clientTLS)
	defer hostSocket.Close()
	controllerSocket := connectTLSMainPeer(t, addr, created.ID, approved.ControllerToken, "controller", clientTLS)
	defer controllerSocket.Close()
	if err := child.command.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal("send SIGTERM to TLS signaling subprocess")
	}
	assertSigtermSocketClose(t, hostSocket, "TLS host")
	assertSigtermSocketClose(t, controllerSocket, "TLS controller")
	select {
	case err := <-child.waitCh:
		child.reaped = true
		if err != nil {
			t.Fatal("TLS signaling subprocess did not exit successfully after SIGTERM")
		}
	case <-time.After(sigtermProcessTimeout):
		t.Fatal("TLS signaling subprocess did not exit within the shutdown deadline")
	}
}

func TestMainRejectsInvalidTLS(t *testing.T) {
	if os.Getenv(tlsMainHelperEnv) == "1" {
		main()
		return
	}

	certFile, keyFile, _ := tlsMainTestCertificate(t)
	for _, test := range []struct {
		name      string
		keyFile   string
		publicURL string
		reason    string
	}{
		{
			name:      "missing key",
			publicURL: "https://127.0.0.1",
			reason:    "TLS_CERT_FILE and TLS_KEY_FILE must be configured together",
		},
		{
			name:      "public URL SAN mismatch",
			keyFile:   keyFile,
			publicURL: "https://127.0.0.2",
			reason:    "TLS leaf certificate does not match PUBLIC_BASE_URL",
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			var output bytes.Buffer
			child := startTLSMainSubprocess(t, "TestMainRejectsInvalidTLS", tlsMainTestEnv("127.0.0.1:0", test.publicURL, certFile, test.keyFile), &output)
			var waitErr error
			select {
			case waitErr = <-child.waitCh:
				child.reaped = true
			case <-time.After(sigtermProcessTimeout):
				t.Fatal("signaling subprocess did not exit after invalid TLS configuration")
			}
			var exitErr *exec.ExitError
			if !errors.As(waitErr, &exitErr) {
				t.Fatal("invalid TLS configuration did not produce an unsuccessful process exit")
			}
			if exitErr.ExitCode() != 1 {
				t.Fatalf("invalid TLS subprocess exit code=%d, want 1", exitErr.ExitCode())
			}
			// Wait completes the stdout copy before inspection. Never print the
			// raw output: configuration errors can contain temporary file paths.
			logs := output.String()
			if !strings.Contains(logs, "TLS configuration is invalid") || !strings.Contains(logs, test.reason) {
				t.Fatal("signaling subprocess omitted the expected TLS configuration rejection")
			}
			if strings.Contains(logs, "signaling server started") {
				t.Fatal("signaling subprocess started despite invalid TLS configuration")
			}
		})
	}
}

func tlsMainTestEnv(addr, publicURL, certFile, keyFile string) []string {
	return []string{
		tlsMainHelperEnv + "=1",
		"SIGNALING_ADDR=" + addr,
		"DATABASE_URL=",
		"JWT_SECRET=" + sigtermSyntheticSecret,
		"REFRESH_TOKEN_SECRET=" + sigtermRefreshSecret,
		"LOCAL_ADMIN_SEED_FILE=",
		"TLS_CERT_FILE=" + certFile,
		"TLS_KEY_FILE=" + keyFile,
		"TURN_URLS=",
		"TURN_SECRET=",
		"STUN_URLS=",
		"TRUSTED_PROXY_CIDRS=",
		"PUBLIC_BASE_URL=" + publicURL,
	}
}

type tlsMainSubprocess struct {
	command *exec.Cmd
	waitCh  <-chan error
	reaped  bool
}

func startTLSMainSubprocess(t *testing.T, testName string, env []string, stdout io.Writer) *tlsMainSubprocess {
	t.Helper()
	command := exec.Command(os.Args[0], "-test.run=^"+testName+"$")
	command.Env = env
	command.Stdout = stdout
	command.Stderr = io.Discard
	if err := command.Start(); err != nil {
		t.Fatalf("start isolated TLS signaling subprocess: %v", err)
	}
	waitCh := make(chan error, 1)
	go func() { waitCh <- command.Wait() }()
	child := &tlsMainSubprocess{command: command, waitCh: waitCh}
	t.Cleanup(func() {
		if child.reaped {
			return
		}
		_ = command.Process.Kill()
		select {
		case <-waitCh:
			child.reaped = true
		case <-time.After(sigtermCleanupTimeout):
			t.Error("failed to reap TLS signaling subprocess after forced termination")
		}
	})
	return child
}

func connectTLSMainPeer(t *testing.T, addr, sessionID, sessionToken, role string, clientTLS *tls.Config) *websocket.Conn {
	t.Helper()
	u := url.URL{Scheme: "wss", Host: addr, Path: "/api/v1/ws"}
	query := u.Query()
	query.Set("sessionId", sessionID)
	query.Set("role", role)
	u.RawQuery = query.Encode()
	dialer := websocket.Dialer{Proxy: nil, HandshakeTimeout: 3 * time.Second, TLSClientConfig: clientTLS.Clone()}
	conn, response, err := dialer.Dial(u.String(), nil)
	if err != nil {
		if response != nil && response.Body != nil {
			_ = response.Body.Close()
		}
		t.Fatalf("%s WSS connection failed", role)
	}
	if err := conn.WriteJSON(map[string]string{"type": "authenticate", "token": sessionToken}); err != nil {
		_ = conn.Close()
		t.Fatalf("%s WSS authentication could not be sent", role)
	}
	_ = conn.SetReadDeadline(time.Now().Add(sigtermSocketTimeout))
	var ready struct {
		Type string `json:"type"`
	}
	if err := conn.ReadJSON(&ready); err != nil || ready.Type != "ready" {
		_ = conn.Close()
		t.Fatalf("%s WSS connection did not become ready", role)
	}
	return conn
}

func tlsMainTestCertificate(t *testing.T) (string, string, *x509.CertPool) {
	t.Helper()
	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal("generate synthetic TLS CA key")
	}
	now := time.Now()
	ca := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "RemoteAssist synthetic test CA"},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign | x509.KeyUsageDigitalSignature,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, ca, ca, &caKey.PublicKey, caKey)
	if err != nil {
		t.Fatal("create synthetic TLS CA certificate")
	}
	caCertificate, err := x509.ParseCertificate(caDER)
	if err != nil {
		t.Fatal("parse synthetic TLS CA certificate")
	}
	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal("generate synthetic TLS server key")
	}
	leaf := &x509.Certificate{
		SerialNumber:          big.NewInt(2),
		Subject:               pkix.Name{CommonName: "RemoteAssist synthetic loopback server"},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(time.Hour),
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses:           []net.IP{net.IPv4(127, 0, 0, 1)},
	}
	leafDER, err := x509.CreateCertificate(rand.Reader, leaf, caCertificate, &leafKey.PublicKey, caKey)
	if err != nil {
		t.Fatal("create synthetic TLS server certificate")
	}
	privateKey, err := x509.MarshalPKCS8PrivateKey(leafKey)
	if err != nil {
		t.Fatal("encode synthetic TLS server key")
	}
	directory := t.TempDir()
	certFile := filepath.Join(directory, "synthetic-server.pem")
	keyFile := filepath.Join(directory, "synthetic-server-key.pem")
	certificates := append(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leafDER}), pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER})...)
	if err := os.WriteFile(certFile, certificates, 0600); err != nil {
		t.Fatal("write synthetic TLS certificate chain")
	}
	if err := os.WriteFile(keyFile, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: privateKey}), 0600); err != nil {
		t.Fatal("write synthetic TLS server key")
	}
	roots := x509.NewCertPool()
	roots.AddCert(caCertificate)
	return certFile, keyFile, roots
}
