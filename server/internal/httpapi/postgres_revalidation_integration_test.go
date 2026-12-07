package httpapi

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"regexp"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/lib/pq"

	"remoteassist/server/internal/database"
	"remoteassist/server/internal/identity"
	"remoteassist/server/internal/session"
)

// This test is intended only for the disposable, network-isolated PostgreSQL
// runner. It never accepts a general database URL or a non-loopback endpoint.
// The lock cases keep PostgreSQL responsive. The separate blackhole case drops
// established runtime traffic and new cancellation connections inside the fixture.
func TestPostgresDirectWebSocketRevalidationDeadline(t *testing.T) {
	if os.Getenv("REMOTEASSIST_POSTGRES_REVALIDATION_TEST") != "1" {
		t.Skip("requires the isolated PostgreSQL revalidation runner")
	}
	dbName := os.Getenv("POSTGRES_DB")
	adminUser := os.Getenv("POSTGRES_USER")
	adminPassword := os.Getenv("POSTGRES_PASSWORD")
	if len(dbName) > 63 || !regexp.MustCompile(`^ra_revalidation_[a-z0-9_]+$`).MatchString(dbName) {
		t.Fatal("isolated PostgreSQL database name is not permitted")
	}
	if len(adminUser) > 63 || !regexp.MustCompile(`^[a-z_][a-z0-9_]*$`).MatchString(adminUser) || adminPassword == "" {
		t.Fatal("isolated PostgreSQL administrator credentials are missing or invalid")
	}

	admin := openRevalidationPostgres(t, adminUser, adminPassword, dbName, "ra_revalidation_admin")
	t.Cleanup(func() { _ = admin.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var emptyOwnedDatabase bool
	err := admin.QueryRowContext(ctx, `
SELECT d.datdba = r.oid AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
)
FROM pg_catalog.pg_database d
JOIN pg_catalog.pg_roles r ON r.rolname = current_user
WHERE d.datname = current_database() AND d.datname = $1`, dbName).Scan(&emptyOwnedDatabase)
	if err != nil || !emptyOwnedDatabase {
		t.Fatal("isolated PostgreSQL test requires an empty administrator-owned database")
	}
	if err := database.RunMigrations(ctx, admin); err != nil {
		t.Fatal("could not apply production migrations to the isolated database")
	}
	t.Log("postgres-revalidation-phase=database-ready")
	t.Run("driver-compatibility", func(t *testing.T) {
		testPostgresDriverCompatibility(t, admin)
	})

	for _, table := range []string{"users", "devices"} {
		t.Run(table, func(t *testing.T) {
			testPostgresDirectWebSocketRevalidation(t, admin, dbName, table)
		})
	}
	t.Run("blackhole", func(t *testing.T) {
		testPostgresDirectWebSocketBlackhole(t, admin, dbName)
	})
}

func testPostgresDirectWebSocketRevalidation(t *testing.T, admin *sql.DB, dbName, table string) {
	t.Helper()
	if table != "users" && table != "devices" {
		t.Fatal("isolated PostgreSQL revalidation table is not permitted")
	}
	setupCtx, cancelSetup := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancelSetup()
	suffix := revalidationRandom(t)
	runtimeRole := "ra_revalidation_runtime_" + suffix
	runtimePassword := revalidationRandom(t)
	applicationName := "ra_revalidation_" + suffix
	roleIdentifier := pq.QuoteIdentifier(runtimeRole)
	_, err := admin.ExecContext(setupCtx, "CREATE ROLE "+roleIdentifier+
		" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD "+pq.QuoteLiteral(runtimePassword))
	if err != nil {
		t.Fatal("could not create the isolated restricted runtime role")
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := admin.ExecContext(ctx, "DROP OWNED BY "+roleIdentifier); err != nil {
			t.Error("could not remove the isolated runtime role grants")
			return
		}
		if _, err := admin.ExecContext(ctx, "DROP ROLE "+roleIdentifier); err != nil {
			t.Error("could not remove the isolated runtime role")
		}
	})
	for _, grant := range []string{
		"GRANT CONNECT ON DATABASE " + pq.QuoteIdentifier(dbName) + " TO " + roleIdentifier,
		"GRANT USAGE ON SCHEMA public TO " + roleIdentifier,
		"GRANT SELECT ON TABLE public.users, public.devices TO " + roleIdentifier,
	} {
		if _, err := admin.ExecContext(setupCtx, grant); err != nil {
			t.Fatal("could not grant the isolated runtime role its identity-read permissions")
		}
	}

	runtimeDB := openRevalidationPostgres(t, runtimeRole, runtimePassword, dbName, applicationName)
	t.Cleanup(func() { _ = runtimeDB.Close() })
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
		t.Fatal("isolated runtime connection does not have the required restricted identity-read role")
	}
	t.Log("postgres-revalidation-phase=" + table + "-role-ready")

	now := time.Now()
	owner := identity.User{
		ID: "test-owner-" + suffix, Username: "test_" + suffix,
		Email: "test_" + suffix + "@example.test", PasswordHash: "unused-test-hash",
		CreatedAt: now, UpdatedAt: now, Role: "user",
	}
	adminStore := identity.NewPostgresStore(admin)
	if err := adminStore.CreateUser(setupCtx, owner); err != nil {
		t.Fatal("could not seed the isolated PostgreSQL account")
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := admin.ExecContext(ctx, "DELETE FROM public.users WHERE id=$1", owner.ID); err != nil {
			t.Error("could not remove the isolated PostgreSQL account")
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
			t.Fatal("could not seed the isolated PostgreSQL device")
		}
		devices = append(devices, device)
	}
	// The service receives the production PostgreSQL store directly. No memory
	// store, injected gate, sleep query or identity-query wrapper is involved.
	cfg := testConfig()
	service, err := identity.NewService(identity.NewPostgresStore(runtimeDB), identity.ServiceConfig{
		AccessSecret: cfg.JWTSecret, RefreshSecret: cfg.RefreshTokenSecret,
	})
	if err != nil {
		t.Fatal("could not create the PostgreSQL-backed identity service")
	}
	sessions := session.NewStore(session.StoreConfig{CleanupInterval: time.Hour})
	t.Cleanup(sessions.Stop)
	app := NewServer(cfg, sessions, slog.New(slog.NewTextHandler(io.Discard, nil)), service)
	current, err := sessions.CreateDeviceSession(owner.ID, devices[0].ID, devices[1].ID)
	if err != nil {
		t.Fatal("could not create the isolated direct session")
	}
	current, err = sessions.AcceptDeviceSession(current.ID, owner.ID, devices[0].ID, current.HostToken)
	if err != nil {
		t.Fatal("could not activate the isolated direct session")
	}

	var handlersStarted atomic.Int32
	handlersDone := make(chan struct{}, 2)
	handler := app.Routes()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handlersStarted.Add(1)
		defer func() { handlersDone <- struct{}{} }()
		handler.ServeHTTP(w, r)
	}))
	var lockTx *sql.Tx
	var peers []*peer
	var sockets []*websocket.Conn
	t.Cleanup(func() {
		// Unlock first so even a missing application deadline releases the real
		// queries before socket/writer cleanup, connection closure or role removal.
		if lockTx != nil {
			_ = lockTx.Rollback()
		}
		app.peers.closeSession(current.ID)
		for _, socket := range sockets {
			_ = socket.Close()
		}
		server.Close()
		deadline := time.NewTimer(5 * time.Second)
		defer deadline.Stop()
		for _, p := range peers {
			select {
			case <-p.writerDone:
			case <-deadline.C:
				t.Error("PostgreSQL-backed writer did not finish during fixture cleanup")
				return
			}
		}
		for range int(handlersStarted.Load()) {
			select {
			case <-handlersDone:
			case <-deadline.C:
				t.Error("PostgreSQL-backed WebSocket handler did not finish during fixture cleanup")
				return
			}
		}
	})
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
			t.Fatal("authenticated PostgreSQL-backed WebSocket peer was not registered")
		}
		peers = append(peers, p)
	}
	t.Log("postgres-revalidation-phase=" + table + "-peers-ready")

	// Both peers have received ready before this independent admin transaction
	// takes the table lock. Idle sockets leave only the periodic writers querying.
	lockCtx, cancelLock := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancelLock()
	lockTx, err = admin.BeginTx(lockCtx, nil)
	if err != nil {
		t.Fatal("could not begin the isolated table-lock transaction")
	}
	acquireCtx, cancelAcquire := context.WithTimeout(lockCtx, 2*time.Second)
	_, err = lockTx.ExecContext(acquireCtx, "LOCK TABLE public."+pq.QuoteIdentifier(table)+" IN ACCESS EXCLUSIVE MODE")
	cancelAcquire()
	if err != nil {
		t.Fatal("could not acquire the isolated identity table lock")
	}
	t.Log("postgres-revalidation-phase=" + table + "-lock-held")
	assertionCtx, cancelAssertions := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancelAssertions()
	queryPattern := "SELECT % FROM users WHERE id=$1"
	if table == "devices" {
		queryPattern = "SELECT % FROM devices WHERE user_id=$1 AND revoked_at IS NULL ORDER BY last_seen_at DESC"
	}
	awaitRevalidationPostgresQueries(t, assertionCtx, admin, runtimeRole, applicationName, table, queryPattern, 2)
	t.Log("postgres-revalidation-phase=" + table + "-queries-blocked")
	for _, p := range peers {
		select {
		case <-p.writerDone:
		case <-assertionCtx.Done():
			t.Fatal("real PostgreSQL lock wait did not stop both WebSocket writers")
		}
	}
	assertDirectRevalidationClosed(t, &directFixture{app: app}, current, peers)
	for _, socket := range sockets {
		assertSocketClosed(t, socket)
	}
	t.Log("postgres-revalidation-phase=" + table + "-writers-closed")
	awaitRevalidationPostgresQueries(t, assertionCtx, admin, runtimeRole, applicationName, table, queryPattern, 0)
	t.Log("postgres-revalidation-phase=" + table + "-queries-cancelled")
	var stillLocked bool
	err = lockTx.QueryRowContext(assertionCtx, `
SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_locks
    WHERE pid=pg_backend_pid() AND relation=to_regclass($1)
    AND mode='AccessExclusiveLock' AND granted)`, "public."+table).Scan(&stillLocked)
	if err != nil || !stillLocked {
		t.Fatal("identity table lock was released before cancellation and peer cleanup were verified")
	}
	if err := lockTx.Rollback(); err != nil {
		t.Fatal("could not release the isolated identity table lock")
	}
	lockTx = nil

	recoveryCtx, cancelRecovery := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancelRecovery()
	if _, _, err := service.LiveDevicePair(recoveryCtx, owner.ID, devices[0].ID, devices[1].ID); err != nil {
		t.Fatal("restricted production identity queries did not recover after the table lock was released")
	}
	t.Log("postgres-revalidation-phase=" + table + "-recovered")
}

func openRevalidationPostgres(t *testing.T, user, password, dbName, applicationName string) *sql.DB {
	t.Helper()
	u := url.URL{Scheme: "postgres", User: url.UserPassword(user, password), Host: "127.0.0.1:5432", Path: "/" + dbName}
	query := url.Values{
		"sslmode": {"disable"}, "connect_timeout": {"2"}, "application_name": {applicationName},
		// A fixture safety ceiling, longer than the assertions: it cannot satisfy
		// the eight-second cleanup guard if the application's deadline is missing.
		"options": {"-c statement_timeout=15000"},
	}
	u.RawQuery = query.Encode()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	db, err := identity.OpenPostgres(ctx, u.String())
	if err != nil {
		t.Fatal("could not connect to isolated loopback PostgreSQL")
	}
	db.SetMaxOpenConns(4)
	db.SetMaxIdleConns(4)
	return db
}

func revalidationRandom(t *testing.T) string {
	t.Helper()
	var bytes [12]byte
	if _, err := rand.Read(bytes[:]); err != nil {
		t.Fatal("could not generate isolated PostgreSQL fixture values")
	}
	return hex.EncodeToString(bytes[:])
}

func dialRevalidationPostgresPeer(t *testing.T, baseURL, sessionID, token, role string) *websocket.Conn {
	t.Helper()
	dialer := websocket.Dialer{HandshakeTimeout: 3 * time.Second}
	conn, _, err := dialer.Dial(sessionWSURL(baseURL, sessionID, role), nil)
	if err != nil {
		t.Fatal("could not connect an isolated loopback WebSocket peer")
	}
	t.Cleanup(func() { _ = conn.Close() })
	if err := conn.SetWriteDeadline(time.Now().Add(3 * time.Second)); err != nil {
		t.Fatal("could not bound isolated WebSocket authentication")
	}
	if err := conn.WriteJSON(map[string]string{"type": "authenticate", "token": token}); err != nil {
		t.Fatal("could not authenticate the isolated WebSocket peer")
	}
	if err := conn.SetReadDeadline(time.Now().Add(3 * time.Second)); err != nil {
		t.Fatal("could not bound the isolated WebSocket readiness check")
	}
	var ready struct {
		Type string `json:"type"`
	}
	if err := conn.ReadJSON(&ready); err != nil || ready.Type != "ready" {
		t.Fatal("isolated WebSocket authentication was not acknowledged")
	}
	return conn
}

func awaitRevalidationPostgresQueries(t *testing.T, ctx context.Context, admin *sql.DB, role, applicationName, table, queryPattern string, expected int) {
	t.Helper()
	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()
	for {
		queryCtx, cancel := context.WithTimeout(ctx, time.Second)
		var waiting, active int
		err := admin.QueryRowContext(queryCtx, `
SELECT count(*) FILTER (WHERE a.wait_event_type='Lock' AND EXISTS (
    SELECT 1 FROM pg_catalog.pg_locks l
    WHERE l.pid=a.pid AND l.relation=to_regclass($4) AND NOT l.granted
)), count(*)
FROM pg_catalog.pg_stat_activity a
WHERE a.datname=current_database() AND a.usename=$1
    AND a.application_name=$2 AND a.state='active' AND a.query LIKE $3`,
			role, applicationName, queryPattern, "public."+table).Scan(&waiting, &active)
		cancel()
		if err != nil {
			t.Fatal("could not inspect the isolated production identity queries")
		}
		if waiting == expected && active == expected {
			return
		}
		select {
		case <-ctx.Done():
			t.Fatal("isolated production identity queries did not reach the required lock-wait state")
		case <-ticker.C:
		}
	}
}
