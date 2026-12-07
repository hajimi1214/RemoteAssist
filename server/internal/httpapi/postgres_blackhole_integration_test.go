package httpapi

import (
	"context"
	"database/sql"
	"encoding/binary"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/lib/pq"

	"remoteassist/server/internal/identity"
	"remoteassist/server/internal/session"
)

// Called only after the isolated runner's empty-owned-database guard and migrations.
// No production database URL, external endpoint or injected identity store is used.
func testPostgresDirectWebSocketBlackhole(t *testing.T, admin *sql.DB, dbName string) {
	setupCtx, cancelSetup := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancelSetup()
	suffix := revalidationRandom(t)
	runtimeRole := "ra_revalidation_blackhole_" + suffix
	runtimePassword := revalidationRandom(t)
	roleIdentifier := pq.QuoteIdentifier(runtimeRole)
	if _, err := admin.ExecContext(setupCtx, "CREATE ROLE "+roleIdentifier+
		" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD "+pq.QuoteLiteral(runtimePassword)); err != nil {
		t.Fatal("could not create the isolated blackhole runtime role")
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := admin.ExecContext(ctx, "DROP OWNED BY "+roleIdentifier); err != nil {
			t.Error("could not remove the isolated blackhole role grants")
			return
		}
		if _, err := admin.ExecContext(ctx, "DROP ROLE "+roleIdentifier); err != nil {
			t.Error("could not remove the isolated blackhole role")
		}
	})
	for _, grant := range []string{
		"GRANT CONNECT ON DATABASE " + pq.QuoteIdentifier(dbName) + " TO " + roleIdentifier,
		"GRANT USAGE ON SCHEMA public TO " + roleIdentifier,
		"GRANT SELECT ON TABLE public.users, public.devices TO " + roleIdentifier,
	} {
		if _, err := admin.ExecContext(setupCtx, grant); err != nil {
			t.Fatal("could not grant isolated blackhole identity-read permissions")
		}
	}

	now := time.Now()
	owner := identity.User{
		ID: "blackhole-owner-" + suffix, Username: "blackhole_" + suffix,
		Email: "blackhole_" + suffix + "@example.test", PasswordHash: "unused-test-hash",
		CreatedAt: now, UpdatedAt: now, Role: "user",
	}
	adminStore := identity.NewPostgresStore(admin)
	if err := adminStore.CreateUser(setupCtx, owner); err != nil {
		t.Fatal("could not seed the isolated blackhole account")
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := admin.ExecContext(ctx, "DELETE FROM public.users WHERE id=$1", owner.ID); err != nil {
			t.Error("could not remove the isolated blackhole account")
		}
	})
	var devices []identity.Device
	for _, role := range []string{"host", "controller"} {
		device, err := adminStore.UpsertDevice(setupCtx, identity.Device{
			ID: role + "-" + suffix, UserID: owner.ID, DeviceName: "test-" + role,
			DeviceFingerprint: role + "-" + suffix, OSName: "test", AppVersion: "test",
			LastSeenAt: now, CreatedAt: now,
		})
		if err != nil {
			t.Fatal("could not seed an isolated blackhole device")
		}
		devices = append(devices, device)
	}

	proxy, err := newPostgresBlackholeProxy()
	if err != nil {
		t.Fatal("could not create the isolated blackhole proxy")
	}
	var runtimeDB *sql.DB
	var app *Server
	var server *httptest.Server
	var current *session.Session
	var peers []*peer
	var sockets []*websocket.Conn
	var handlersStarted atomic.Int32
	handlersDone := make(chan struct{}, 2)
	t.Cleanup(func() {
		// Only after the immutable main verdict (or an earlier setup failure), close
		// exact owned proxy sockets to release even a stuck driver's original Read.
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := proxy.Close(ctx); err != nil {
			t.Error("isolated blackhole proxy cleanup did not finish")
		}
		if app != nil && current != nil {
			app.peers.closeSession(current.ID)
		}
		for _, socket := range sockets {
			_ = socket.Close()
		}
		for _, p := range peers {
			select {
			case <-p.writerDone:
			case <-ctx.Done():
				t.Error("isolated blackhole writer cleanup did not finish")
			}
		}
		for range int(handlersStarted.Load()) {
			select {
			case <-handlersDone:
			case <-ctx.Done():
				t.Error("isolated blackhole handler cleanup did not finish")
			}
		}
		if server != nil {
			server.Close()
		}
		if runtimeDB != nil {
			if err := runtimeDB.Close(); err != nil {
				t.Error("could not close the isolated blackhole runtime pool")
			}
		}
	})

	u := url.URL{Scheme: "postgres", User: url.UserPassword(runtimeRole, runtimePassword), Host: proxy.Addr(), Path: "/" + dbName}
	u.RawQuery = url.Values{
		"sslmode": {"disable"}, "connect_timeout": {"2"},
		"application_name": {"ra_blackhole_" + suffix},
		// Fixture safety only: longer than the unmodified eight-second main guard.
		"options": {"-c statement_timeout=15000"},
	}.Encode()
	runtimeDB, err = identity.OpenPostgres(setupCtx, u.String())
	if err != nil {
		t.Fatal("could not connect the isolated blackhole runtime pool")
	}
	runtimeDB.SetMaxOpenConns(2)
	runtimeDB.SetMaxIdleConns(2)
	var restricted bool
	err = runtimeDB.QueryRowContext(setupCtx, `
SELECT current_user = $1 AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole
    AND NOT rolreplication AND NOT rolbypassrls
    AND NOT has_schema_privilege(current_user, 'public', 'CREATE')
    AND has_table_privilege(current_user, 'public.users', 'SELECT')
    AND has_table_privilege(current_user, 'public.devices', 'SELECT')
    AND NOT has_table_privilege(current_user, 'public.users', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    AND NOT has_table_privilege(current_user, 'public.devices', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
FROM pg_catalog.pg_roles WHERE rolname = current_user`, runtimeRole).Scan(&restricted)
	if err != nil || !restricted {
		t.Fatal("isolated blackhole runtime role is not restricted to identity reads")
	}
	// Hold the first lease while opening the second: two Pings in sequence on the
	// pool would only prove one established connection, not both writer paths.
	first, err := runtimeDB.Conn(setupCtx)
	if err != nil {
		t.Fatal("could not lease the first blackhole runtime connection")
	}
	second, err := runtimeDB.Conn(setupCtx)
	if err != nil {
		_ = first.Close()
		t.Fatal("could not lease the second blackhole runtime connection")
	}
	firstErr, secondErr := first.PingContext(setupCtx), second.PingContext(setupCtx)
	firstCloseErr, secondCloseErr := first.Close(), second.Close()
	if firstErr != nil || secondErr != nil || firstCloseErr != nil || secondCloseErr != nil {
		t.Fatal("could not warm two established blackhole runtime connections")
	}
	t.Log("postgres-revalidation-phase=blackhole-role-ready")

	cfg := testConfig()
	service, err := identity.NewService(identity.NewPostgresStore(runtimeDB), identity.ServiceConfig{
		AccessSecret: cfg.JWTSecret, RefreshSecret: cfg.RefreshTokenSecret,
	})
	if err != nil {
		t.Fatal("could not create the isolated blackhole identity service")
	}
	sessions := session.NewStore(session.StoreConfig{CleanupInterval: time.Hour})
	defer sessions.Stop()
	app = NewServer(cfg, sessions, slog.New(slog.NewTextHandler(io.Discard, nil)), service)
	current, err = sessions.CreateDeviceSession(owner.ID, devices[0].ID, devices[1].ID)
	if err != nil {
		t.Fatal("could not create the isolated blackhole direct session")
	}
	current, err = sessions.AcceptDeviceSession(current.ID, owner.ID, devices[0].ID, current.HostToken)
	if err != nil {
		t.Fatal("could not activate the isolated blackhole direct session")
	}
	handler := app.Routes()
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handlersStarted.Add(1)
		defer func() { handlersDone <- struct{}{} }()
		handler.ServeHTTP(w, r)
	}))
	for _, role := range []string{"host", "controller"} {
		token := current.HostToken
		if role == "controller" {
			token = current.ControllerToken
		}
		sockets = append(sockets, dialRevalidationPostgresPeer(t, server.URL, current.ID, token, role))
		app.peers.mu.RLock()
		p := app.peers.peers[current.ID][role]
		app.peers.mu.RUnlock()
		if p == nil {
			t.Fatal("isolated blackhole WebSocket peer was not registered")
		}
		peers = append(peers, p)
	}
	if _, _, err := service.LiveDevicePair(setupCtx, owner.ID, devices[0].ID, devices[1].ID); err != nil {
		t.Fatal("isolated blackhole production identity query was not initially healthy")
	}
	if !awaitBlackhole(setupCtx, func() bool {
		stats := runtimeDB.Stats()
		return stats.OpenConnections == 2 && stats.InUse == 0 && stats.Idle == 2
	}) {
		t.Fatal("isolated blackhole runtime pool did not settle with two established connections")
	}
	t.Log("postgres-revalidation-phase=blackhole-peers-ready")

	faultAt, err := proxy.EnterBlackhole(setupCtx)
	if err != nil {
		t.Fatal("could not establish the isolated blackhole barrier")
	}
	t.Log("postgres-revalidation-phase=blackhole-enabled")
	deadline := faultAt.Add(8 * time.Second)
	assertionCtx, cancelAssertions := context.WithDeadline(context.Background(), deadline)
	defer cancelAssertions()
	reason := 0
	if !awaitBlackhole(assertionCtx, func() bool { return proxy.Snapshot().AffectedPairs == 2 }) {
		reason = 9
	} else {
		t.Log("postgres-revalidation-phase=blackhole-two-existing-pairs-affected")
		if !awaitBlackhole(assertionCtx, func() bool { return blackholeWritersClosed(peers) == 2 }) {
			reason = 1
		} else {
			t.Log("postgres-revalidation-phase=blackhole-writers-closed")
			if !blackholeCapabilitiesCleared(app, current) {
				reason = 2
			} else if !blackholePeersCleared(app, current.ID, peers) {
				reason = 3
			} else if !blackholeSocketsClosed(sockets, deadline) {
				reason = 4
			} else if !awaitBlackhole(assertionCtx, func() bool { return runtimeDB.Stats().InUse == 0 }) {
				reason = 5
			} else {
				t.Log("postgres-revalidation-phase=blackhole-runtime-released")
			}
		}
	}
	// This snapshot and verdict precede every fixture-driven socket close. A
	// later recovery or cleanup can never replace a failed eight-second verdict.
	snapshot := proxy.SealVerdict()
	if reason == 0 {
		switch {
		case !time.Now().Before(deadline):
			reason = 1
		case !snapshot.FaultEnabled:
			reason = 6
		case snapshot.ForwardedAfterFault != 0:
			reason = 7
		case snapshot.ProxyClosesBeforeVerdict != 0:
			reason = 8
		case snapshot.AffectedPairs != 2:
			reason = 9
		}
	}
	t.Logf("postgres-revalidation-blackhole-verdict=writersClosed:%d,affectedPairs:%d,runtimeInUse:%d,faultEnabled:%t,forwardedAfterFault:%d,proxyClosesBeforeVerdict:%d,newConnectionsBlocked:%d,cancelRequestsBlocked:%d,reason:%d",
		blackholeWritersClosed(peers), snapshot.AffectedPairs, runtimeDB.Stats().InUse, snapshot.FaultEnabled,
		snapshot.ForwardedAfterFault, snapshot.ProxyClosesBeforeVerdict, snapshot.NewConnectionsBlocked, snapshot.CancelRequestsBlocked, reason)
	if reason != 0 {
		t.Error("PostgreSQL established-connection blackhole assertion failed")
	}

	// Discarded PostgreSQL bytes cannot be replayed or resumed safely. Close only
	// these owned, old pairs, then allow new connections for a real recovery query.
	restoreCtx, cancelRestore := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelRestore()
	if err := proxy.RestoreForRecovery(restoreCtx); err != nil {
		t.Fatal("could not restore isolated blackhole proxy connections")
	}
	if !awaitBlackhole(restoreCtx, func() bool { return blackholeWritersClosed(peers) == 2 && runtimeDB.Stats().InUse == 0 }) {
		t.Fatal("isolated blackhole writers and runtime queries did not release during recovery")
	}
	recoveryCtx, cancelRecovery := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancelRecovery()
	if _, _, err := service.LiveDevicePair(recoveryCtx, owner.ID, devices[0].ID, devices[1].ID); err != nil {
		t.Fatal("restricted production identity queries did not recover through new connections")
	}
	if !blackholeCapabilitiesCleared(app, current) {
		t.Fatal("isolated blackhole recovery revived an old session capability")
	}
	t.Log("postgres-revalidation-phase=blackhole-recovered")
}

func awaitBlackhole(ctx context.Context, ready func() bool) bool {
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for {
		if ready() {
			return ctx.Err() == nil
		}
		select {
		case <-ctx.Done():
			return false
		case <-ticker.C:
		}
	}
}

func blackholeWritersClosed(peers []*peer) int {
	closed := 0
	for _, p := range peers {
		select {
		case <-p.writerDone:
			closed++
		default:
		}
	}
	return closed
}

func blackholeCapabilitiesCleared(app *Server, previous *session.Session) bool {
	current, err := app.store.Get(previous.ID)
	if err != nil || current.State != session.StateDisconnected || current.HostToken != "" || current.ControllerToken != "" {
		return false
	}
	for _, token := range []string{previous.HostToken, previous.ControllerToken} {
		if _, _, err := app.store.ValidateToken(previous.ID, token); err == nil {
			return false
		}
	}
	return true
}

func blackholePeersCleared(app *Server, sessionID string, peers []*peer) bool {
	for _, p := range peers {
		if app.peers.hasRole(sessionID, p.role) {
			return false
		}
		select {
		case _, ok := <-p.send:
			if ok {
				return false
			}
		default:
			return false
		}
	}
	return true
}

func blackholeSocketsClosed(sockets []*websocket.Conn, deadline time.Time) bool {
	for _, socket := range sockets {
		if err := socket.SetReadDeadline(deadline); err != nil {
			return false
		}
		closed := false
		for range 32 {
			_, _, err := socket.ReadMessage()
			if err == nil {
				continue
			}
			var timeout net.Error
			if errors.As(err, &timeout) && timeout.Timeout() {
				return false
			}
			closed = true
			break
		}
		if !closed || !time.Now().Before(deadline) {
			return false
		}
	}
	return true
}

type postgresBlackholeSnapshot struct {
	FaultEnabled             bool
	EstablishedPairs         int
	AffectedPairs            int
	ForwardedAfterFault      uint64
	ProxyClosesBeforeVerdict int
	NewConnectionsBlocked    int
	CancelRequestsBlocked    int
	NaturalClientEnds        int
	HealthyErrors            int
}

type postgresBlackholePair struct {
	client, upstream net.Conn
	done             chan struct{}
	selected, closed bool
	clientEnded      bool
	discarded        uint64
}

// The same mutex covers the mode switch and every forwarding write. Writes and
// upstream dials have one-second setup bounds, so EnterBlackhole is a true,
// bounded no-forward barrier rather than an unsynchronized io.Copy flag.
type postgresBlackholeProxy struct {
	mu        sync.Mutex
	listener  net.Listener
	upstream  string
	pairs     map[*postgresBlackholePair]struct{}
	wg        sync.WaitGroup
	closed    bool
	fault     bool
	verdict   bool
	forwarded uint64
	baseline  uint64
	snapshot  postgresBlackholeSnapshot
}

func newPostgresBlackholeProxy() (*postgresBlackholeProxy, error) {
	return newLoopbackBlackholeProxy("127.0.0.1:5432")
}

func newLoopbackBlackholeProxy(upstream string) (*postgresBlackholeProxy, error) {
	// Only synthetic proxy-control tests vary this loopback port. The actual
	// PostgreSQL fixture factory above accepts no configurable endpoint.
	host, port, err := net.SplitHostPort(upstream)
	number, numberErr := strconv.Atoi(port)
	if err != nil || host != "127.0.0.1" || numberErr != nil || number < 1 || number > 65535 {
		return nil, errors.New("blackhole_proxy_loopback_required")
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, errors.New("blackhole_proxy_setup_failed")
	}
	p := &postgresBlackholeProxy{listener: listener, upstream: upstream, pairs: make(map[*postgresBlackholePair]struct{})}
	p.wg.Add(1)
	go p.accept()
	return p, nil
}

func (p *postgresBlackholeProxy) Addr() string { return p.listener.Addr().String() }

func (p *postgresBlackholeProxy) accept() {
	defer p.wg.Done()
	for {
		client, err := p.listener.Accept()
		if err != nil {
			p.mu.Lock()
			if !p.closed {
				p.snapshot.HealthyErrors++
			}
			p.mu.Unlock()
			return
		}
		p.mu.Lock()
		if p.closed || len(p.pairs) >= 16 {
			if p.fault && !p.verdict {
				p.snapshot.ProxyClosesBeforeVerdict++
			}
			_ = client.Close()
			p.mu.Unlock()
			continue
		}
		pair := &postgresBlackholePair{client: client, done: make(chan struct{})}
		if p.fault {
			p.snapshot.NewConnectionsBlocked++
		} else {
			pair.upstream, err = net.DialTimeout("tcp4", p.upstream, time.Second)
			if err != nil {
				p.snapshot.HealthyErrors++
				_ = client.Close()
				p.mu.Unlock()
				continue
			}
		}
		p.pairs[pair] = struct{}{}
		p.wg.Add(1)
		p.mu.Unlock()
		go p.serve(pair)
	}
}

func (p *postgresBlackholeProxy) serve(pair *postgresBlackholePair) {
	defer p.wg.Done()
	defer close(pair.done)
	if pair.upstream == nil {
		p.absorb(pair)
		return
	}
	var directions sync.WaitGroup
	directions.Add(2)
	go func() { defer directions.Done(); p.copy(pair, pair.upstream, pair.client, true) }()
	go func() { defer directions.Done(); p.copy(pair, pair.client, pair.upstream, false) }()
	directions.Wait()
}

func (p *postgresBlackholeProxy) copy(pair *postgresBlackholePair, dst, src net.Conn, fromClient bool) {
	var buffer [4096]byte
	for {
		n, readErr := src.Read(buffer[:])
		p.mu.Lock()
		if pair.closed {
			p.mu.Unlock()
			return
		}
		if n > 0 {
			if p.fault {
				pair.discarded += uint64(n)
			} else {
				_ = dst.SetWriteDeadline(time.Now().Add(time.Second))
				written, writeErr := dst.Write(buffer[:n])
				p.forwarded += uint64(written)
				if writeErr != nil || written != n {
					p.snapshot.HealthyErrors++
					p.closePairLocked(pair)
					p.mu.Unlock()
					clear(buffer[:n])
					return
				}
			}
			clear(buffer[:n])
		}
		if readErr != nil {
			if fromClient && p.fault {
				pair.clientEnded = true
			}
			// A client is allowed to close itself after correct cancellation. Do
			// not relay that EOF by closing our retained upstream during the fault.
			if !p.fault {
				if !errors.Is(readErr, io.EOF) {
					p.snapshot.HealthyErrors++
				}
				p.closePairLocked(pair)
			}
			p.mu.Unlock()
			return
		}
		p.mu.Unlock()
	}
}

func (p *postgresBlackholeProxy) absorb(pair *postgresBlackholePair) {
	var buffer [4096]byte
	var header [8]byte
	headerBytes := 0
	for {
		n, err := pair.client.Read(buffer[:])
		p.mu.Lock()
		if pair.closed {
			p.mu.Unlock()
			return
		}
		// Classify only the public eight-byte length/type header. PostgreSQL's
		// backend PID/key and every remaining byte are discarded, never retained.
		if n > 0 && headerBytes < len(header) {
			headerBytes += copy(header[headerBytes:], buffer[:n])
			if headerBytes == len(header) && binary.BigEndian.Uint32(header[:4]) == 16 && binary.BigEndian.Uint32(header[4:]) == 80877102 {
				p.snapshot.CancelRequestsBlocked++
			}
		}
		clear(buffer[:n])
		if err != nil {
			pair.clientEnded = true
			p.mu.Unlock()
			return
		}
		p.mu.Unlock()
	}
}

func (p *postgresBlackholeProxy) EnterBlackhole(ctx context.Context) (time.Time, error) {
	if !p.lock(ctx) {
		return time.Time{}, errors.New("blackhole_barrier_timeout")
	}
	defer p.mu.Unlock()
	if ctx.Err() != nil || p.closed || p.fault || p.snapshot.HealthyErrors != 0 || len(p.pairs) != 2 {
		return time.Time{}, errors.New("blackhole_barrier_failed")
	}
	for pair := range p.pairs {
		if pair.upstream == nil || pair.closed {
			return time.Time{}, errors.New("blackhole_not_two_established_pairs")
		}
	}
	for pair := range p.pairs {
		pair.selected = true
	}
	p.baseline = p.forwarded
	p.fault = true
	return time.Now(), nil
}

func (p *postgresBlackholeProxy) Snapshot() postgresBlackholeSnapshot {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.snapshotLocked()
}

func (p *postgresBlackholeProxy) SealVerdict() postgresBlackholeSnapshot {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.verdict = true
	return p.snapshotLocked()
}

func (p *postgresBlackholeProxy) snapshotLocked() postgresBlackholeSnapshot {
	result := p.snapshot
	result.FaultEnabled = p.fault
	result.ForwardedAfterFault = p.forwarded - p.baseline
	for pair := range p.pairs {
		if pair.upstream != nil && !pair.closed {
			result.EstablishedPairs++
		}
		if pair.selected && pair.discarded > 0 {
			result.AffectedPairs++
		}
		if pair.clientEnded {
			result.NaturalClientEnds++
		}
	}
	return result
}

func (p *postgresBlackholeProxy) closePairLocked(pair *postgresBlackholePair) {
	if pair.closed {
		return
	}
	if p.fault && !p.verdict {
		p.snapshot.ProxyClosesBeforeVerdict++
	}
	pair.closed = true
	_ = pair.client.Close()
	if pair.upstream != nil {
		_ = pair.upstream.Close()
	}
	delete(p.pairs, pair)
}

func (p *postgresBlackholeProxy) RestoreForRecovery(ctx context.Context) error {
	if !p.lock(ctx) {
		return errors.New("blackhole_proxy_restore_timeout")
	}
	if p.closed {
		p.mu.Unlock()
		return errors.New("blackhole_proxy_already_closed")
	}
	if !p.verdict {
		p.mu.Unlock()
		return errors.New("blackhole_proxy_verdict_required")
	}
	var old []*postgresBlackholePair
	for pair := range p.pairs {
		old = append(old, pair)
		p.closePairLocked(pair)
	}
	p.fault = false
	p.mu.Unlock()
	for _, pair := range old {
		select {
		case <-pair.done:
		case <-ctx.Done():
			return errors.New("blackhole_proxy_restore_timeout")
		}
	}
	return nil
}

func (p *postgresBlackholeProxy) Close(ctx context.Context) error {
	if !p.lock(ctx) {
		return errors.New("blackhole_proxy_cleanup_timeout")
	}
	if !p.closed {
		p.closed = true
		_ = p.listener.Close()
		for pair := range p.pairs {
			p.closePairLocked(pair)
		}
	}
	p.mu.Unlock()
	done := make(chan struct{})
	go func() { p.wg.Wait(); close(done) }()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return errors.New("blackhole_proxy_cleanup_timeout")
	}
}

func (p *postgresBlackholeProxy) lock(ctx context.Context) bool {
	// Barrier/teardown callers must retain their deadline even while a bounded
	// healthy forwarding Write or upstream Dial currently owns the state mutex.
	ticker := time.NewTicker(time.Millisecond)
	defer ticker.Stop()
	for {
		if ctx.Err() != nil {
			return false
		}
		if p.mu.TryLock() {
			return true
		}
		select {
		case <-ctx.Done():
			return false
		case <-ticker.C:
		}
	}
}
