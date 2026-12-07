package identity

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"database/sql"
	"database/sql/driver"
	"encoding/binary"
	"encoding/pem"
	"errors"
	"io"
	"math/big"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// This peer implements only PostgreSQL startup plus the empty simple query used
// by pq.Ping. It is a hermetic protocol/TLS control, not a PostgreSQL server.
func TestPostgresDriverTLSVerificationAndClientCertificate(t *testing.T) {
	hermeticPostgresDriverEnvironment(t)
	ca, caKey, caPEM := postgresDriverCertificateAuthority(t)
	valid := postgresDriverCertificate(t, ca, caKey, false, true)
	wrongHost := postgresDriverCertificate(t, ca, caKey, false, false)
	client := postgresDriverCertificate(t, ca, caKey, true, true)
	_, _, otherCAPEM := postgresDriverCertificateAuthority(t)
	for _, test := range []struct {
		name              string
		server            tls.Certificate
		root              []byte
		clientCertificate bool
		wantSuccess       bool
	}{
		{name: "trusted server and client certificate", server: valid, root: caPEM, clientCertificate: true, wantSuccess: true},
		{name: "untrusted authority rejected", server: valid, root: otherCAPEM},
		{name: "hostname mismatch rejected", server: wrongHost, root: caPEM},
	} {
		t.Run(test.name, func(t *testing.T) {
			config := &tls.Config{Certificates: []tls.Certificate{test.server}, MinVersion: tls.VersionTLS12}
			if test.clientCertificate {
				pool := x509.NewCertPool()
				pool.AppendCertsFromPEM(caPEM)
				config.ClientAuth = tls.RequireAndVerifyClientCert
				config.ClientCAs = pool
			}
			peer := newPostgresDriverProtocolPeer(t, config)
			dir := t.TempDir()
			rootPath := filepath.Join(dir, "root.pem")
			if err := os.WriteFile(rootPath, test.root, 0600); err != nil {
				t.Fatal("could not write synthetic trust root")
			}
			values := url.Values{"sslmode": {"verify-full"}, "sslrootcert": {rootPath}, "connect_timeout": {"2"}, "sslcert": {filepath.Join(dir, "absent-client.pem")}, "sslkey": {filepath.Join(dir, "absent-client-key.pem")}}
			if test.clientCertificate {
				certPath, keyPath := postgresDriverWriteCertificate(t, dir, client)
				values.Set("sslcert", certPath)
				values.Set("sslkey", keyPath)
			}
			u := url.URL{Scheme: "postgres", Host: peer.listener.Addr().String(), Path: "/synthetic", User: url.UserPassword("synthetic", "synthetic-only")}
			u.RawQuery = values.Encode()
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			db, err := OpenPostgres(ctx, u.String())
			if test.wantSuccess {
				if err != nil || db == nil {
					t.Fatal("valid synthetic TLS database connection failed")
				}
				if err := db.PingContext(ctx); err != nil {
					_ = db.Close()
					t.Fatal("healthy TLS connection was not reusable")
				}
				if err := db.Close(); err != nil {
					t.Fatal("healthy database close returned an adapter-induced error")
				}
				if peer.authenticated.Load() != 1 {
					t.Fatal("client certificate authentication was not exercised")
				}
			} else {
				if db != nil {
					_ = db.Close()
				}
				if err == nil {
					t.Fatal("TLS verification failure was accepted")
				}
			}
		})
	}
}

func TestPostgresDriverConnectorReadsEnvironmentPerPhysicalConnection(t *testing.T) {
	hermeticPostgresDriverEnvironment(t)
	first := newPostgresDriverProtocolPeer(t, nil)
	second := newPostgresDriverProtocolPeer(t, nil)
	setPeer := func(peer *postgresDriverProtocolPeer, application string) {
		host, port, err := net.SplitHostPort(peer.listener.Addr().String())
		if err != nil {
			t.Fatal("could not split synthetic peer address")
		}
		t.Setenv("PGHOST", host)
		t.Setenv("PGPORT", port)
		t.Setenv("PGAPPNAME", application)
	}
	setPeer(first, "synthetic-before-construction")
	connector, err := newPostgresConnector("user=synthetic dbname=synthetic sslmode=disable connect_timeout=2")
	if err != nil {
		t.Fatal("could not parse synthetic connector")
	}
	// Use a real database/sql pool, forcing each Ping to create another physical
	// connection. No process PostgreSQL configuration or credentials are read.
	db := sql.OpenDB(connector)
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(0)
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	setPeer(first, "synthetic-first-connect")
	if err := db.PingContext(ctx); err != nil {
		t.Fatal("first environment-controlled physical connection failed")
	}
	startup := awaitPostgresDriverStartup(t, ctx, first)
	if startup["application_name"] != "synthetic-first-connect" {
		t.Fatal("first physical Connect ignored the current environment")
	}
	setPeer(second, "synthetic-second-connect")
	if err := db.PingContext(ctx); err != nil {
		t.Fatal("second environment-controlled physical connection failed")
	}
	startup = awaitPostgresDriverStartup(t, ctx, second)
	if startup["application_name"] != "synthetic-second-connect" {
		t.Fatal("next physical Connect ignored the changed environment")
	}
	select {
	case <-first.startups:
		t.Fatal("next physical Connect reused stale environment routing")
	default:
	}
}

func TestPostgresDriverExplicitDSNOverridesCurrentEnvironment(t *testing.T) {
	hermeticPostgresDriverEnvironment(t)
	explicit := newPostgresDriverProtocolPeer(t, nil)
	environment := newPostgresDriverProtocolPeer(t, nil)
	connector, err := newPostgresConnector(postgresDriverPeerDSN(explicit, "synthetic-explicit"))
	if err != nil {
		t.Fatal("could not construct explicit DSN control")
	}
	host, port, err := net.SplitHostPort(environment.listener.Addr().String())
	if err != nil {
		t.Fatal("could not split environment peer address")
	}
	t.Setenv("PGHOST", host)
	t.Setenv("PGPORT", port)
	t.Setenv("PGAPPNAME", "synthetic-environment")
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	conn, err := connector.Connect(ctx)
	if err != nil {
		t.Fatal("explicit DSN connection failed")
	}
	defer conn.Close()
	if startup := awaitPostgresDriverStartup(t, ctx, explicit); startup["application_name"] != "synthetic-explicit" {
		t.Fatal("current environment overrode explicit DSN parameters")
	}
	select {
	case <-environment.startups:
		t.Fatal("current environment overrode the explicit DSN endpoint")
	default:
	}
}

func awaitPostgresDriverStartup(t *testing.T, ctx context.Context, peer *postgresDriverProtocolPeer) map[string]string {
	t.Helper()
	select {
	case startup := <-peer.startups:
		return startup
	case <-ctx.Done():
		t.Fatal("synthetic startup parameters were not observed")
		return nil
	}
}

func TestPostgresDriverConcurrentConnectCancellationIsIsolated(t *testing.T) {
	hermeticPostgresDriverEnvironment(t)
	peer := newPostgresDriverProtocolPeer(t, nil)
	connector, err := newPostgresConnector(postgresDriverPeerDSN(peer, "parallel-control"))
	if err != nil {
		t.Fatal("could not construct parallel connector control")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	results := make(chan driver.Conn, 2)
	failures := make(chan error, 2)
	for range 2 {
		go func() {
			conn, err := connector.Connect(ctx)
			if err != nil {
				failures <- err
				return
			}
			results <- conn
		}()
	}
	connections := make([]driver.Conn, 0, 2)
	for range 2 {
		select {
		case conn := <-results:
			connections = append(connections, conn)
		case <-failures:
			t.Fatal("concurrent synthetic connect failed")
		case <-ctx.Done():
			t.Fatal("concurrent synthetic connect did not finish")
		}
	}
	defer func() {
		for _, conn := range connections {
			_ = conn.Close()
		}
	}()
	// A subsequent physical connection must also get a fresh capture owner.
	additionalCtx, additionalCancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer additionalCancel()
	additionalConn, err := connector.Connect(additionalCtx)
	if err != nil {
		t.Fatal("concurrent Connect damaged the next physical connection")
	}
	defer additionalConn.Close()
	abortCtx, abort := context.WithCancel(context.Background())
	owner := connections[0].(*postgresConn).owner
	guard, err := startPostgresOperation(abortCtx, owner)
	if err != nil {
		t.Fatal("could not start isolated-owner cancellation control")
	}
	abort()
	assertPostgresDriverContextError(t, guard.finish(), context.Canceled)
	if !connections[1].(driver.Validator).IsValid() || connections[1].(driver.Pinger).Ping(ctx) != nil || !additionalConn.(driver.Validator).IsValid() || additionalConn.(driver.Pinger).Ping(ctx) != nil {
		t.Fatal("one physical cancellation damaged another connection")
	}
}

func TestPostgresDriverConnectClosesLateDialResult(t *testing.T) {
	hermeticPostgresDriverEnvironment(t)
	connector, err := newPostgresConnector("host=127.0.0.1 port=5432 user=synthetic password=synthetic-only dbname=synthetic sslmode=disable connect_timeout=2")
	if err != nil {
		t.Fatal("could not construct late-dial connector control")
	}
	socket := newPostgresDriverSocket(t)
	entered, release := make(chan struct{}), make(chan struct{})
	connector.dialer = &postgresDriverDelayedDialer{socket: socket, entered: entered, release: release}
	ctx, cancel := context.WithCancel(context.Background())
	result := make(chan error, 1)
	go func() {
		conn, err := connector.Connect(ctx)
		if conn != nil {
			_ = conn.Close()
		}
		result <- err
	}()
	awaitPostgresDriverSignal(t, entered, "late-dial entry")
	cancel()
	close(release)
	assertPostgresDriverContextError(t, awaitPostgresDriverError(t, result), context.Canceled)
	if socket.closeCount.Load() != 1 {
		t.Fatal("late successful socket was not closed")
	}
}

func TestPostgresDriverOpenPostgresCancelsStartupAndTLSHandshake(t *testing.T) {
	hermeticPostgresDriverEnvironment(t)
	for _, handshake := range []bool{false, true} {
		name := "startup-response"
		if handshake {
			name = "tls-server-response"
		}
		t.Run(name, func(t *testing.T) {
			listener, err := net.Listen("tcp4", "127.0.0.1:0")
			if err != nil {
				t.Fatal("could not start blocked-startup protocol control")
			}
			defer listener.Close()
			type accepted struct {
				conn net.Conn
				err  error
			}
			connections := make(chan accepted, 1)
			go func() { conn, err := listener.Accept(); connections <- accepted{conn: conn, err: err} }()
			u := url.URL{Scheme: "postgres", Host: listener.Addr().String(), Path: "/synthetic", User: url.UserPassword("synthetic", "synthetic-only")}
			mode := "disable"
			if handshake {
				mode = "require"
			}
			u.RawQuery = url.Values{"sslmode": {mode}, "connect_timeout": {"5"}, "application_name": {"synthetic-private-marker"}}.Encode()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			type outcome struct {
				db  *sql.DB
				err error
			}
			result := make(chan outcome, 1)
			go func() { db, err := OpenPostgres(ctx, u.String()); result <- outcome{db: db, err: err} }()
			var peer net.Conn
			select {
			case connection := <-connections:
				if connection.err != nil {
					t.Fatal("could not accept blocked-startup connection")
				}
				peer = connection.conn
			case <-time.After(2 * time.Second):
				t.Fatal("blocked-startup connection did not arrive")
			}
			defer peer.Close()
			_ = peer.SetDeadline(time.Now().Add(2 * time.Second))
			startup, err := postgresDriverReadStartup(peer)
			if err != nil {
				t.Fatal("could not reach blocked startup stage")
			}
			if handshake {
				if len(startup) != 4 || binary.BigEndian.Uint32(startup) != 80877103 {
					t.Fatal("TLS connection did not request encryption")
				}
				if _, err := peer.Write([]byte{'S'}); err != nil {
					t.Fatal("could not start blocked TLS handshake")
				}
				var record [5]byte
				if _, err := io.ReadFull(peer, record[:]); err != nil || record[0] != 22 {
					t.Fatal("TLS client handshake did not start")
				}
				n := int(binary.BigEndian.Uint16(record[3:5]))
				if n == 0 || n > 32768 {
					t.Fatal("TLS handshake record outside control bounds")
				}
				if _, err := io.ReadFull(peer, make([]byte, n)); err != nil {
					t.Fatal("could not consume TLS client handshake")
				}
			} else if len(startup) < 4 || binary.BigEndian.Uint32(startup[:4]) != 196608 {
				t.Fatal("cleartext control did not reach PostgreSQL startup")
			}
			cancel()
			select {
			case got := <-result:
				if got.db != nil {
					_ = got.db.Close()
					t.Fatal("canceled startup exposed a usable pool")
				}
				assertPostgresDriverContextError(t, got.err, context.Canceled)
				if strings.Contains(got.err.Error(), "synthetic-private-marker") || strings.Contains(got.err.Error(), "synthetic-only") {
					t.Fatal("startup error exposed private connection options")
				}
			case <-time.After(2 * time.Second):
				t.Fatal("canceled startup or TLS handshake did not finish")
			}
			var b [1]byte
			if n, err := peer.Read(b[:]); n != 0 || err == nil {
				t.Fatal("canceled startup left its primary socket open")
			} else if timeout, ok := err.(net.Error); ok && timeout.Timeout() {
				t.Fatal("primary socket only reached the test deadline after cancellation")
			}
		})
	}
}

func TestPostgresDriverOpenPostgresSanitizesInvalidConfiguration(t *testing.T) {
	hermeticPostgresDriverEnvironment(t)
	db, err := OpenPostgres(context.Background(), "postgres://synthetic:synthetic-only@127.0.0.1:synthetic-private-marker/synthetic")
	if db != nil {
		_ = db.Close()
		t.Fatal("invalid configuration exposed a usable pool")
	}
	if err == nil || errors.Unwrap(err) == nil {
		t.Fatal("invalid configuration lost its diagnostic cause")
	}
	if strings.Contains(err.Error(), "synthetic-private-marker") || strings.Contains(err.Error(), "synthetic-only") {
		t.Fatal("configuration error exposed private connection options")
	}
}

type postgresDriverDelayedDialer struct {
	socket  net.Conn
	entered chan struct{}
	release chan struct{}
	once    sync.Once
}

func (d *postgresDriverDelayedDialer) dial() (net.Conn, error) {
	d.once.Do(func() { close(d.entered) })
	<-d.release
	return d.socket, nil
}
func (d *postgresDriverDelayedDialer) Dial(string, string) (net.Conn, error) { return d.dial() }
func (d *postgresDriverDelayedDialer) DialTimeout(string, string, time.Duration) (net.Conn, error) {
	return d.dial()
}
func (d *postgresDriverDelayedDialer) DialContext(context.Context, string, string) (net.Conn, error) {
	return d.dial()
}

func hermeticPostgresDriverEnvironment(t *testing.T) {
	t.Helper()
	// Enumerate names, never the operator's environment values or pgpass file.
	for _, key := range []string{"PGHOST", "PGHOSTADDR", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD", "PGSERVICE", "PGSERVICEFILE", "PGREALM", "PGOPTIONS", "PGAPPNAME", "PGSSLMODE", "PGSSLCERT", "PGSSLKEY", "PGSSLROOTCERT", "PGSSLSNI", "PGREQUIRESSL", "PGSSLCRL", "PGREQUIREPEER", "PGKRBSRVNAME", "PGGSSLIB", "PGCONNECT_TIMEOUT", "PGCLIENTENCODING", "PGDATESTYLE", "PGTZ", "PGGEQO", "PGSYSCONFDIR", "PGLOCALEDIR"} {
		t.Setenv(key, "")
		if err := os.Unsetenv(key); err != nil {
			t.Fatal("could not isolate PostgreSQL environment")
		}
	}
	t.Setenv("PGPASSFILE", filepath.Join(t.TempDir(), "absent-pgpass"))
}

type postgresDriverProtocolPeer struct {
	listener      net.Listener
	config        *tls.Config
	startups      chan map[string]string
	authenticated atomic.Int32
	mu            sync.Mutex
	sockets       []net.Conn
	closing       bool
	wg            sync.WaitGroup
}

func newPostgresDriverProtocolPeer(t *testing.T, config *tls.Config) *postgresDriverProtocolPeer {
	t.Helper()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal("could not start synthetic PostgreSQL protocol peer")
	}
	p := &postgresDriverProtocolPeer{listener: listener, config: config, startups: make(chan map[string]string, 16)}
	p.wg.Add(1)
	go func() {
		defer p.wg.Done()
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			p.mu.Lock()
			if p.closing {
				p.mu.Unlock()
				_ = conn.Close()
				return
			}
			p.sockets = append(p.sockets, conn)
			p.wg.Add(1)
			p.mu.Unlock()
			go func() { defer p.wg.Done(); p.serve(conn) }()
		}
	}()
	t.Cleanup(func() {
		_ = listener.Close()
		p.mu.Lock()
		p.closing = true
		for _, conn := range p.sockets {
			_ = conn.Close()
		}
		p.mu.Unlock()
		done := make(chan struct{})
		go func() { p.wg.Wait(); close(done) }()
		awaitPostgresDriverSignal(t, done, "synthetic protocol peer cleanup")
	})
	return p
}

func (p *postgresDriverProtocolPeer) serve(conn net.Conn) {
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	payload, err := postgresDriverReadStartup(conn)
	if err != nil {
		return
	}
	if len(payload) == 4 && binary.BigEndian.Uint32(payload) == 80877103 {
		if p.config == nil {
			_, _ = conn.Write([]byte{'N'})
			return
		}
		if _, err := conn.Write([]byte{'S'}); err != nil {
			return
		}
		tlsConn := tls.Server(conn, p.config.Clone())
		if err := tlsConn.Handshake(); err != nil {
			return
		}
		conn = tlsConn
		if len(tlsConn.ConnectionState().PeerCertificates) > 0 {
			p.authenticated.Add(1)
		}
		payload, err = postgresDriverReadStartup(conn)
		if err != nil {
			return
		}
	}
	if len(payload) < 4 || binary.BigEndian.Uint32(payload[:4]) != 196608 {
		return
	}
	parameters := make(map[string]string)
	parts := postgresDriverSplitZero(payload[4:])
	for i := 0; i+1 < len(parts); i += 2 {
		parameters[parts[i]] = parts[i+1]
	}
	p.startups <- parameters
	if !postgresDriverWriteFrame(conn, 'R', []byte{0, 0, 0, 0}) || !postgresDriverWriteFrame(conn, 'S', []byte("server_version\x0016.0\x00")) || !postgresDriverWriteFrame(conn, 'S', []byte("client_encoding\x00UTF8\x00")) || !postgresDriverWriteFrame(conn, 'Z', []byte{'I'}) {
		return
	}
	for {
		var typ [1]byte
		if _, err := io.ReadFull(conn, typ[:]); err != nil {
			return
		}
		body, err := postgresDriverReadStartup(conn)
		if err != nil {
			return
		}
		if typ[0] == 'X' {
			return
		}
		if typ[0] != 'Q' || len(body) == 0 {
			return
		}
		if !postgresDriverWriteFrame(conn, 'I', nil) || !postgresDriverWriteFrame(conn, 'Z', []byte{'I'}) {
			return
		}
	}
}

func postgresDriverReadStartup(r io.Reader) ([]byte, error) {
	var head [4]byte
	if _, err := io.ReadFull(r, head[:]); err != nil {
		return nil, err
	}
	n := binary.BigEndian.Uint32(head[:])
	if n < 4 || n > 8192 {
		return nil, errors.New("synthetic frame length outside control bounds")
	}
	body := make([]byte, int(n)-4)
	_, err := io.ReadFull(r, body)
	return body, err
}
func postgresDriverWriteFrame(w io.Writer, typ byte, payload []byte) bool {
	frame := make([]byte, len(payload)+5)
	frame[0] = typ
	binary.BigEndian.PutUint32(frame[1:5], uint32(len(payload)+4))
	copy(frame[5:], payload)
	_, err := w.Write(frame)
	return err == nil
}
func postgresDriverSplitZero(value []byte) []string {
	var result []string
	start := 0
	for i, b := range value {
		if b == 0 {
			result = append(result, string(value[start:i]))
			start = i + 1
		}
	}
	return result
}
func postgresDriverPeerDSN(peer *postgresDriverProtocolPeer, application string) string {
	u := url.URL{Scheme: "postgres", Host: peer.listener.Addr().String(), Path: "/synthetic", User: url.UserPassword("synthetic", "synthetic-only")}
	q := url.Values{"sslmode": {"disable"}, "connect_timeout": {"2"}}
	if application != "" {
		q.Set("application_name", application)
	}
	u.RawQuery = q.Encode()
	return u.String()
}

func postgresDriverCertificateAuthority(t *testing.T) (*x509.Certificate, *ecdsa.PrivateKey, []byte) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal("could not generate synthetic certificate authority")
	}
	template := &x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: "synthetic-control-ca"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal("could not sign synthetic certificate authority")
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal("could not parse synthetic certificate authority")
	}
	return cert, key, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}

func postgresDriverCertificate(t *testing.T, ca *x509.Certificate, caKey *ecdsa.PrivateKey, client, validHost bool) tls.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal("could not generate synthetic leaf key")
	}
	usage := x509.ExtKeyUsageServerAuth
	if client {
		usage = x509.ExtKeyUsageClientAuth
	}
	template := &x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: "synthetic-control-leaf"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{usage}}
	if validHost {
		template.IPAddresses = []net.IP{net.ParseIP("127.0.0.1")}
	} else {
		template.IPAddresses = []net.IP{net.ParseIP("192.0.2.1")}
	}
	der, err := x509.CreateCertificate(rand.Reader, template, ca, &key.PublicKey, caKey)
	if err != nil {
		t.Fatal("could not sign synthetic leaf")
	}
	return tls.Certificate{Certificate: [][]byte{der, ca.Raw}, PrivateKey: key}
}

func postgresDriverWriteCertificate(t *testing.T, dir string, certificate tls.Certificate) (string, string) {
	t.Helper()
	certPath, keyPath := filepath.Join(dir, "client.pem"), filepath.Join(dir, "client-key.pem")
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: certificate.Certificate[0]})
	keyDER, err := x509.MarshalECPrivateKey(certificate.PrivateKey.(*ecdsa.PrivateKey))
	if err != nil {
		t.Fatal("could not encode synthetic client key")
	}
	if os.WriteFile(certPath, certPEM, 0600) != nil || os.WriteFile(keyPath, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}), 0600) != nil {
		t.Fatal("could not write synthetic client certificate")
	}
	return certPath, keyPath
}
