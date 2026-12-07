// SPDX-License-Identifier: Apache-2.0

package identity

import (
	"context"
	"crypto/tls"
	"database/sql/driver"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lib/pq"
)

func TestPostgresDriverPoisonsBeforeGrace(t *testing.T) {
	h, healthy := newPostgresDriverHarness(t), newPostgresDriverHarness(t)
	entered, release := postgresDriverTestGrace(t, h)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	guard, err := startPostgresOperation(ctx, h.owner)
	if err != nil {
		t.Fatal("I1: could not register established operation")
	}
	cancel()
	awaitPostgresDriverSignal(t, entered, "I1 grace entry")
	if h.owner.valid() || h.conn.IsValid() || h.socket.closeCount.Load() != 0 {
		t.Fatal("I1: poison did not precede grace while primary stayed open")
	}
	before := h.inner.calls.Load()
	if _, err := h.conn.ExecContext(context.Background(), "after-poison", nil); err == nil {
		t.Fatal("I1: poisoned owner accepted new operation")
	}
	if h.conn.ResetSession(context.Background()) == nil || h.inner.calls.Load() != before {
		t.Fatal("I1: poisoned owner reached a fresh delegate")
	}
	if _, err := healthy.conn.ExecContext(context.Background(), "independent", nil); err != nil || !healthy.owner.valid() {
		t.Fatal("I1: poison damaged independent owner")
	}
	release()
	assertPostgresDriverContextError(t, guard.finish(), context.Canceled)
	if h.inner.cancels.Load() != 1 || h.socket.closeCount.Load() != 1 {
		t.Fatal("I1: grace/final close ownership changed")
	}
}

func TestPostgresDriverSharesOneGraceAcrossTransactionAndQuery(t *testing.T) {
	h := newPostgresDriverHarness(t)
	entered, release := postgresDriverTestGrace(t, h)
	parent, cancelParent := context.WithCancel(context.Background())
	defer cancelParent()
	tx, err := h.conn.BeginTx(parent, driver.TxOptions{})
	if err != nil {
		t.Fatal("I2: could not retain transaction guard")
	}
	queryEntered, returnQuery := make(chan struct{}), make(chan struct{})
	h.inner.exec = func(context.Context, string, []driver.NamedValue) (driver.Result, error) {
		close(queryEntered)
		<-returnQuery
		return driver.RowsAffected(1), nil
	}
	child, cancelChild := context.WithCancel(context.Background())
	defer cancelChild()
	result := make(chan error, 1)
	go func() { _, err := h.conn.ExecContext(child, "shared-owner", nil); result <- err }()
	awaitPostgresDriverSignal(t, queryEntered, "I2 query admission")
	cancelParent()
	awaitPostgresDriverSignal(t, entered, "I2 shared grace")
	cancelChild()
	close(returnQuery)
	postgresDriverAssertStillWaiting(t, result, "I2 query escaped shared grace")
	terminal := make(chan error, 1)
	go func() { terminal <- tx.Rollback() }()
	postgresDriverAssertStillWaiting(t, terminal, "I2 terminal escaped shared grace")
	release()
	assertPostgresDriverContextError(t, awaitPostgresDriverError(t, result), context.Canceled)
	assertPostgresDriverContextError(t, awaitPostgresDriverError(t, terminal), context.Canceled)
	h.owner.abort(context.DeadlineExceeded)
	if h.inner.cancels.Load() != 1 || h.socket.closeCount.Load() != 1 {
		t.Fatal("I2: overlapping aborts restarted cancellation or primary closure")
	}
}

func TestPostgresDriverFinishJoinsParentGraceAfterNaturalReturn(t *testing.T) {
	for _, operation := range []string{"exec", "query", "rows-next", "rows-close", "transaction-commit"} {
		t.Run(operation, func(t *testing.T) {
			h := newPostgresDriverHarness(t)
			grace, releaseGrace := postgresDriverTestGrace(t, h)
			parent, cancelParent := context.WithCancel(context.Background())
			defer cancelParent()
			tx, err := h.conn.BeginTx(parent, driver.TxOptions{})
			if err != nil {
				t.Fatal("I3: could not retain parent transaction")
			}
			entered, release := make(chan struct{}), make(chan struct{})
			var once sync.Once
			t.Cleanup(func() { once.Do(func() { close(release) }) })
			block := func() { close(entered); <-release }
			var run func() error
			switch operation {
			case "exec":
				h.inner.exec = func(context.Context, string, []driver.NamedValue) (driver.Result, error) {
					block()
					return driver.RowsAffected(1), nil
				}
				run = func() error { _, err := h.conn.ExecContext(context.Background(), "parent-cancel", nil); return err }
			case "query":
				h.inner.query = func(context.Context, string, []driver.NamedValue) (driver.Rows, error) {
					block()
					return &postgresDriverFakeRows{}, nil
				}
				run = func() error {
					rows, err := h.conn.QueryContext(context.Background(), "parent-cancel", nil)
					if rows != nil {
						_ = rows.Close()
						return errors.New("I3: live child exposed successful rows")
					}
					return err
				}
			case "rows-next", "rows-close":
				fake := &postgresDriverFakeRows{}
				if operation == "rows-next" {
					fake.next = func([]driver.Value) error { block(); return io.EOF }
				} else {
					fake.closeFn = func() error { block(); return nil }
				}
				h.inner.query = func(context.Context, string, []driver.NamedValue) (driver.Rows, error) { return fake, nil }
				rows, err := h.conn.QueryContext(context.Background(), "parent-cancel", nil)
				if err != nil {
					t.Fatal("I3: could not retain rows")
				}
				run = func() error {
					if operation == "rows-next" {
						return rows.Next(make([]driver.Value, 1))
					}
					return rows.Close()
				}
			case "transaction-commit":
				h.inner.terminal = func() error { block(); return nil }
				run = tx.Commit
			}
			result := make(chan error, 1)
			go func() { result <- run() }()
			awaitPostgresDriverSignal(t, entered, "I3 natural-return barrier")
			cancelParent()
			awaitPostgresDriverSignal(t, grace, "I3 parent grace")
			once.Do(func() { close(release) })
			postgresDriverAssertStillWaiting(t, result, "I3 finish did not join parent abort")
			releaseGrace()
			assertPostgresDriverContextError(t, awaitPostgresDriverError(t, result), context.Canceled)
			if h.inner.cancels.Load() != 1 || h.socket.closeCount.Load() != 1 {
				t.Fatal("I3: natural return bypassed terminal abort")
			}
		})
	}
}

func TestPostgresDriverHardClosesPrimaryFinally(t *testing.T) {
	for _, outcome := range []string{"success", "error", "deadline"} {
		t.Run(outcome, func(t *testing.T) {
			h := newPostgresDriverHarness(t)
			var deadline, observed time.Time
			var live, finite bool
			h.inner.cancelFn = func(ctx context.Context) error {
				observed, live = time.Now(), ctx.Err() == nil
				deadline, finite = ctx.Deadline()
				if outcome == "deadline" {
					<-ctx.Done()
					return ctx.Err()
				}
				if outcome == "error" {
					return errors.New("synthetic auxiliary failure")
				}
				return nil
			}
			ctx, cancel := context.WithCancel(context.Background())
			guard, err := startPostgresOperation(ctx, h.owner)
			if err != nil {
				t.Fatal("I4: could not register cancellation")
			}
			cancel()
			assertPostgresDriverContextError(t, guard.finish(), context.Canceled)
			if !live || !finite || deadline.IsZero() || !deadline.After(observed) || deadline.After(observed.Add(time.Second)) {
				t.Fatal("I5: grace context inherited caller cancellation or exceeded its one-second cap")
			}
			if h.inner.cancels.Load() != 1 || h.socket.closeCount.Load() != 1 || h.owner.valid() {
				t.Fatal("I4/I5: grace exit did not terminally close exact primary")
			}
		})
	}
}

func TestPostgresDriverOpeningCancellationHasNoCancelHook(t *testing.T) {
	owner := &postgresSocketOwner{}
	socket := newPostgresDriverSocket(t)
	if owner.publish(socket) != nil {
		t.Fatal("I6: could not publish opening primary")
	}
	ctx, cancel := context.WithCancel(context.Background())
	guard, err := startPostgresOperation(ctx, owner)
	if err != nil {
		t.Fatal("I6: could not register opening guard")
	}
	cancel()
	assertPostgresDriverContextError(t, guard.finish(), context.Canceled)
	hook := &postgresDriverFakeConn{}
	if owner.ready(hook) == nil || hook.cancels.Load() != 0 || socket.closeCount.Load() != 1 {
		t.Fatal("I6: canceled opening published or invoked an uninitialized hook")
	}
	late := newPostgresDriverSocket(t)
	if owner.publish(late) == nil || late.closeCount.Load() != 1 {
		t.Fatal("I6: late opening primary escaped cancellation")
	}
}

func TestPostgresDriverNormalCloseRacingAbortIsTerminal(t *testing.T) {
	h := newPostgresDriverHarness(t)
	h.socket.closeEntered = make(chan struct{})
	entered, release := postgresDriverTestGrace(t, h)
	ctx, cancel := context.WithCancel(context.Background())
	guard, err := startPostgresOperation(ctx, h.owner)
	if err != nil {
		t.Fatal("I9: could not register close race")
	}
	cancel()
	awaitPostgresDriverSignal(t, entered, "I9 grace entry")
	closed := make(chan error, 1)
	go func() { closed <- h.conn.Close() }()
	awaitPostgresDriverSignal(t, h.socket.closeEntered, "I9 normal Close reached primary")
	postgresDriverAssertStillWaiting(t, closed, "I9 normal Close escaped its active cancellation binding")
	release()
	_ = awaitPostgresDriverError(t, closed)
	assertPostgresDriverContextError(t, guard.finish(), context.Canceled)
	h.owner.abort(context.Canceled)
	if h.inner.cancels.Load() != 1 || h.socket.closeCount.Load() != 1 || h.owner.valid() {
		t.Fatal("I9: normal close restarted or escaped active abort")
	}
}

func TestPostgresDriverOwnsLateAuxiliaryWithoutReplacingPrimary(t *testing.T) {
	for _, withError := range []bool{false, true} {
		name := "late-success"
		if withError {
			name = "connection-with-error"
		}
		t.Run(name, func(t *testing.T) {
			h := newPostgresDriverHarness(t)
			aux, unrelated := newPostgresDriverSocket(t), newPostgresDriverSocket(t)
			entered, release := make(chan struct{}), make(chan struct{})
			var once sync.Once
			t.Cleanup(func() { once.Do(func() { close(release) }) })
			failure := errors.New("synthetic auxiliary dial failure")
			d := &postgresCaptureDialer{owner: h.owner, dialer: &postgresDriverCancellationDialer{dial: func(context.Context) (net.Conn, error) {
				close(entered)
				<-release
				if withError {
					return aux, failure
				}
				return aux, nil
			}}}
			var hookErr error
			h.inner.cancelFn = func(ctx context.Context) error {
				c, err := d.DialContext(ctx, "tcp", "synthetic")
				hookErr = err
				if c != nil {
					_ = c.Close()
				}
				return err
			}
			ctx, cancel := context.WithCancel(context.Background())
			guard, err := startPostgresOperation(ctx, h.owner)
			if err != nil {
				t.Fatal("I7: could not register auxiliary owner control")
			}
			cancel()
			awaitPostgresDriverSignal(t, entered, "I7 auxiliary after poison")
			if h.owner.valid() || h.socket.closeCount.Load() != 0 {
				t.Fatal("I7: auxiliary did not belong to the active grace")
			}
			once.Do(func() { close(release) })
			assertPostgresDriverContextError(t, guard.finish(), context.Canceled)
			if withError && !errors.Is(hookErr, failure) {
				t.Fatal("I7: capture lost a connection-with-error result")
			}
			if !withError && hookErr != nil {
				t.Fatal("I7: active grace rejected its own auxiliary")
			}
			if h.socket.closeCount.Load() != 1 || aux.closeCount.Load() != 1 || unrelated.closeCount.Load() != 0 {
				t.Fatal("I7: late auxiliary replaced primary or closed an unrelated socket")
			}
		})
	}
	h := newPostgresDriverHarness(t)
	_ = h.conn.Close()
	if h.inner.cancels.Load() != 0 || h.socket.closeCount.Load() != 1 {
		t.Fatal("I7: normal Close initiated a graceful request")
	}
}

type postgresDriverCancellationDialer struct {
	dial func(context.Context) (net.Conn, error)
}

func (d *postgresDriverCancellationDialer) DialContext(ctx context.Context, _, _ string) (net.Conn, error) {
	return d.dial(ctx)
}
func (d *postgresDriverCancellationDialer) Dial(string, string) (net.Conn, error) {
	return nil, errors.New("unexpected legacy cancellation dial")
}
func (d *postgresDriverCancellationDialer) DialTimeout(string, string, time.Duration) (net.Conn, error) {
	return nil, errors.New("unexpected legacy cancellation timeout")
}

func TestPostgresDriverLateCancelCannotReachReusedBackend(t *testing.T) {
	for i := 0; i < 40; i++ {
		h := newPostgresDriverHarness(t)
		ctx, cancel := context.WithCancel(context.Background())
		if _, err := h.conn.ExecContext(ctx, "completed", nil); err != nil {
			t.Fatal("I10: healthy operation failed")
		}
		cancel()
		if _, err := h.conn.ExecContext(context.Background(), "reused", nil); err != nil || h.inner.cancels.Load() != 0 || !h.owner.valid() {
			t.Fatal("I10: stopped guard canceled subsequent healthy work")
		}
	}
}

func TestPostgresDriverRejectsDelegateAdmissionAfterPoison(t *testing.T) {
	// This explicit barrier is after guard registration and before the same
	// admission method used by the forwarders. A fake driver's first line would
	// already be admitted and would test a different race winner.
	for _, poisoned := range []bool{false, true} {
		name := "healthy-control"
		if poisoned {
			name = "poison-wins"
		}
		t.Run(name, func(t *testing.T) {
			h := newPostgresDriverHarness(t)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			guard, err := startPostgresOperation(ctx, h.owner)
			if err != nil {
				t.Fatal("I12: could not register pre-admission guard")
			}
			registered, admit := make(chan struct{}), make(chan struct{})
			result := make(chan error, 1)
			var delegates atomic.Int32
			go func() {
				close(registered)
				<-admit
				if err := guard.admit(); err != nil {
					result <- err
					return
				}
				delegates.Add(1)
				result <- guard.finish()
			}()
			awaitPostgresDriverSignal(t, registered, "I12 registration barrier")
			if poisoned {
				grace, release := postgresDriverTestGrace(t, h)
				cancel()
				awaitPostgresDriverSignal(t, grace, "I12 poison wins")
				close(admit)
				postgresDriverAssertStillWaiting(t, result, "I12 denied admission failed to join abort")
				release()
				assertPostgresDriverContextError(t, awaitPostgresDriverError(t, result), context.Canceled)
				if delegates.Load() != 0 {
					t.Fatal("I12: guard registration bypassed later poison")
				}
			} else {
				close(admit)
				if awaitPostgresDriverError(t, result) != nil || delegates.Load() != 1 {
					t.Fatal("I12: healthy admission did not delegate once")
				}
			}
		})
	}
}

func TestPostgresDriverPoisonRejectsEveryRetainedIOStage(t *testing.T) {
	for _, operation := range []string{"prepare", "ping", "exec", "query", "begin", "reset", "stmt-exec", "stmt-query", "copy-exec", "copy-query", "rows-next", "rows-next-result", "rows-close", "stmt-close", "commit", "rollback"} {
		t.Run(operation, func(t *testing.T) {
			h := newPostgresDriverHarness(t)
			var calls atomic.Int32
			baseStmt := &postgresDriverLegacyStmt{}
			baseStmt.closeFn = func() error {
				if h.socket.closeCount.Load() == 0 {
					calls.Add(1)
				}
				return nil
			}
			baseStmt.exec = func([]driver.Value) (driver.Result, error) { calls.Add(1); return driver.RowsAffected(1), nil }
			baseStmt.query = func([]driver.Value) (driver.Rows, error) { calls.Add(1); return &postgresDriverFakeRows{}, nil }
			var innerStmt driver.Stmt = &postgresDriverContextStmt{postgresDriverLegacyStmt: baseStmt}
			if operation == "copy-exec" || operation == "copy-query" {
				innerStmt = baseStmt
			}
			h.inner.prepare = func(context.Context, string) (driver.Stmt, error) { return innerStmt, nil }
			stmt, err := h.conn.PrepareContext(context.Background(), "retained-statement")
			if err != nil {
				t.Fatal("I12: could not retain statement")
			}
			fakeRows := &postgresDriverFakeRows{hasNext: true, next: func([]driver.Value) error { calls.Add(1); return io.EOF }, nextSet: func() error { calls.Add(1); return io.EOF }}
			fakeRows.closeFn = func() error {
				if h.socket.closeCount.Load() == 0 {
					calls.Add(1)
				}
				return nil
			}
			h.inner.query = func(context.Context, string, []driver.NamedValue) (driver.Rows, error) { return fakeRows, nil }
			rows, err := h.conn.QueryContext(context.Background(), "retained-rows", nil)
			if err != nil {
				t.Fatal("I12: could not retain rows")
			}
			parent, cancelParent := context.WithCancel(context.Background())
			defer cancelParent()
			tx, err := h.conn.BeginTx(parent, driver.TxOptions{})
			if err != nil {
				t.Fatal("I12: could not retain transaction")
			}
			h.inner.terminal = func() error { calls.Add(1); return nil }
			h.inner.reset = func(context.Context) error { calls.Add(1); return nil }
			grace, release := postgresDriverTestGrace(t, h)
			cancelParent()
			awaitPostgresDriverSignal(t, grace, "I12 retained stage poison")
			before := h.inner.calls.Load()
			result := make(chan error, 1)
			go func() {
				var err error
				switch operation {
				case "prepare":
					_, err = h.conn.PrepareContext(context.Background(), "denied")
				case "ping":
					err = h.conn.Ping(context.Background())
				case "exec":
					_, err = h.conn.ExecContext(context.Background(), "denied", nil)
				case "query":
					_, err = h.conn.QueryContext(context.Background(), "denied", nil)
				case "begin":
					_, err = h.conn.BeginTx(context.Background(), driver.TxOptions{})
				case "reset":
					err = h.conn.ResetSession(context.Background())
				case "stmt-exec", "copy-exec":
					_, err = stmt.(driver.StmtExecContext).ExecContext(context.Background(), nil)
				case "stmt-query", "copy-query":
					_, err = stmt.(driver.StmtQueryContext).QueryContext(context.Background(), nil)
				case "rows-next":
					err = rows.Next(make([]driver.Value, 1))
				case "rows-next-result":
					err = rows.(driver.RowsNextResultSet).NextResultSet()
				case "rows-close":
					err = rows.Close()
				case "stmt-close":
					err = stmt.Close()
				case "commit":
					err = tx.Commit()
				case "rollback":
					err = tx.Rollback()
				}
				result <- err
			}()
			release()
			_ = awaitPostgresDriverError(t, result)
			if calls.Load() != 0 || h.inner.calls.Load() != before {
				t.Fatal("I12: poisoned retained stage started fresh delegate I/O")
			}
		})
	}
}

func TestPostgresDriverBoundsAlreadyAdmittedDelegateBeforeWrite(t *testing.T) {
	for _, commit := range []bool{false, true} {
		name := "query"
		if commit {
			name = "commit"
		}
		t.Run(name, func(t *testing.T) {
			h := newPostgresDriverHarness(t)
			grace, releaseGrace := postgresDriverTestGrace(t, h)
			admitted, releaseDelegate := make(chan struct{}), make(chan struct{})
			var once sync.Once
			t.Cleanup(func() { once.Do(func() { close(releaseDelegate) }) })
			var attempts atomic.Int32
			delegate := func() error { attempts.Add(1); close(admitted); <-releaseDelegate; return h.socket.blockRead() }
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			var run func() error
			if commit {
				tx, err := h.conn.BeginTx(ctx, driver.TxOptions{})
				if err != nil {
					t.Fatal("I13: could not admit transaction")
				}
				h.inner.terminal = delegate
				run = tx.Commit
			} else {
				h.inner.exec = func(context.Context, string, []driver.NamedValue) (driver.Result, error) { return nil, delegate() }
				run = func() error { _, err := h.conn.ExecContext(ctx, "uncertain-before-write", nil); return err }
			}
			result := make(chan error, 1)
			go func() { result <- run() }()
			awaitPostgresDriverSignal(t, admitted, "I13 already admitted delegate")
			cancel()
			awaitPostgresDriverSignal(t, grace, "I13 idle-backend cancellation opportunity")
			once.Do(func() { close(releaseDelegate) })
			releaseGrace()
			assertPostgresDriverContextError(t, awaitPostgresDriverError(t, result), context.Canceled)
			if attempts.Load() != 1 || h.inner.cancels.Load() != 1 || h.socket.closeCount.Load() != 1 || h.owner.valid() {
				t.Fatal("I13: admitted work escaped bounded terminal ownership or was retried")
			}
			// This proves local ownership only. A cancel reaching an idle backend
			// before SQL cannot establish remote nonexecution or query disappearance.
		})
	}
}

func TestPostgresDriverBoundsGenuinePQCancelAndPrimaryFallback(t *testing.T) {
	hermeticPostgresDriverEnvironment(t)
	for _, stage := range []string{"healthy-eof", "silent-eof", "tls-healthy-eof", "tls-silent-eof"} {
		t.Run(stage, func(t *testing.T) {
			var config *tls.Config
			options := url.Values{"sslmode": {"disable"}, "connect_timeout": {"2"}}
			if strings.HasPrefix(stage, "tls-") {
				ca, caKey, caPEM := postgresDriverCertificateAuthority(t)
				config = &tls.Config{Certificates: []tls.Certificate{postgresDriverCertificate(t, ca, caKey, false, true)}, MinVersion: tls.VersionTLS12}
				dir := t.TempDir()
				rootPath := filepath.Join(dir, "root.pem")
				if os.WriteFile(rootPath, caPEM, 0600) != nil {
					t.Fatal("I8: could not write synthetic cancellation trust root")
				}
				options.Set("sslmode", "verify-full")
				options.Set("sslrootcert", rootPath)
				options.Set("sslcert", filepath.Join(dir, "absent-client.pem"))
				options.Set("sslkey", filepath.Join(dir, "absent-client-key.pem"))
			}
			listener, err := net.Listen("tcp4", "127.0.0.1:0")
			if err != nil {
				t.Fatal("I8: could not start cancellation wiring peer")
			}
			defer listener.Close()
			primaryRead, cancelPacket, peerDone := make(chan struct{}), make(chan struct{}), make(chan struct{})
			var cancels atomic.Int32
			var socketsMu sync.Mutex
			var sockets []net.Conn
			t.Cleanup(func() {
				_ = listener.Close()
				socketsMu.Lock()
				for _, c := range sockets {
					_ = c.Close()
				}
				socketsMu.Unlock()
				awaitPostgresDriverSignal(t, peerDone, "I8 wiring peer cleanup")
			})
			go func() {
				defer close(peerDone)
				primary, err := listener.Accept()
				if err != nil {
					return
				}
				socketsMu.Lock()
				sockets = append(sockets, primary)
				socketsMu.Unlock()
				_ = primary.SetDeadline(time.Now().Add(4 * time.Second))
				primary, _, err = postgresDriverCancelReadStartup(primary, config)
				if err != nil {
					return
				}
				key := make([]byte, 8)
				binary.BigEndian.PutUint32(key[:4], 731)
				binary.BigEndian.PutUint32(key[4:], 947)
				if !postgresDriverWriteFrame(primary, 'R', []byte{0, 0, 0, 0}) || !postgresDriverWriteFrame(primary, 'S', []byte("server_version\x0016.0\x00")) || !postgresDriverWriteFrame(primary, 'S', []byte("client_encoding\x00UTF8\x00")) || !postgresDriverWriteFrame(primary, 'K', key) || !postgresDriverWriteFrame(primary, 'Z', []byte{'I'}) {
					return
				}
				var typ [1]byte
				if _, err := io.ReadFull(primary, typ[:]); err != nil {
					return
				}
				if _, err := postgresDriverReadStartup(primary); err != nil {
					return
				}
				close(primaryRead)
				aux, err := listener.Accept()
				if err != nil {
					return
				}
				socketsMu.Lock()
				sockets = append(sockets, aux)
				socketsMu.Unlock()
				_ = aux.SetDeadline(time.Now().Add(3 * time.Second))
				aux, packet, err := postgresDriverCancelReadStartup(aux, config)
				if err != nil || len(packet) != 12 || binary.BigEndian.Uint32(packet[:4]) != 80877102 || binary.BigEndian.Uint32(packet[4:8]) != 731 || binary.BigEndian.Uint32(packet[8:]) != 947 {
					return
				}
				cancels.Add(1)
				close(cancelPacket)
				if strings.HasSuffix(stage, "healthy-eof") {
					// Close the raw transport directly; a TLS close_notify would be
					// unrelated to pq's existing raw EOF drain implementation.
					socketsMu.Lock()
					_ = sockets[len(sockets)-1].Close()
					socketsMu.Unlock()
				} else {
					var b [1]byte
					_, _ = aux.Read(b[:])
					_ = aux.Close()
				}
				var b [1]byte
				_, _ = primary.Read(b[:])
				_ = primary.Close()
			}()
			u := url.URL{Scheme: "postgres", Host: listener.Addr().String(), Path: "/synthetic", User: url.User("synthetic"), RawQuery: options.Encode()}
			connector, err := newPostgresConnector(u.String())
			if err != nil {
				t.Fatal("I8: could not create real pq cancellation wiring")
			}
			opening, stopOpening := context.WithTimeout(context.Background(), 2*time.Second)
			defer stopOpening()
			physical, err := connector.Connect(opening)
			if err != nil {
				t.Fatal("I8: real pq startup failed")
			}
			defer physical.Close()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			result := make(chan error, 1)
			go func() {
				_, err := physical.(driver.ExecerContext).ExecContext(ctx, "synthetic-uncertain", nil)
				result <- err
			}()
			awaitPostgresDriverSignal(t, primaryRead, "I8 primary query observed")
			cancel()
			awaitPostgresDriverSignal(t, cancelPacket, "I8 genuine backend cancellation packet")
			assertPostgresDriverContextError(t, awaitPostgresDriverError(t, result), context.Canceled)
			if cancels.Load() != 1 || physical.(driver.Validator).IsValid() {
				t.Fatal("I8: genuine cancel count or physical poison is wrong")
			}
		})
	}
}

// This exercises pq's actual asynchronous COPY reader, not a COPY-shaped
// legacy statement. The peer never sends a final COPY response. In the two
// terminal cases the CopyDone Write completes before cancellation, so releasing
// the original reader is required to finish pq's real Close/Exec(nil) path.
func TestPostgresDriverGenuinePQCopyCancellation(t *testing.T) {
	hermeticPostgresDriverEnvironment(t)
	for _, stage := range []string{"buffered-reader", "statement-close", "zeroarg-exec"} {
		t.Run(stage, func(t *testing.T) {
			primaryClient, primaryPeer := net.Pipe()
			auxClient, auxPeer := net.Pipe()
			primary := &postgresDriverCopyConn{
				Conn: primaryClient, readerEntered: make(chan struct{}),
				readerExited: make(chan struct{}), copyDoneWritten: make(chan struct{}),
			}
			cancelSeen, releaseAux := make(chan struct{}), make(chan struct{})
			primaryDone, auxDone := make(chan struct{}), make(chan struct{})
			primaryResult, auxResult := make(chan error, 1), make(chan error, 1)
			var releaseAuxOnce sync.Once
			var dials, cancels atomic.Int32
			t.Cleanup(func() {
				releaseAuxOnce.Do(func() { close(releaseAux) })
				for _, conn := range []net.Conn{primaryClient, primaryPeer, auxClient, auxPeer} {
					_ = conn.Close()
				}
				awaitPostgresDriverSignal(t, primaryDone, "S7 actual COPY peer cleanup")
				awaitPostgresDriverSignal(t, auxDone, "S7 actual COPY cancel peer cleanup")
			})
			go func() {
				defer close(primaryDone)
				defer primaryPeer.Close()
				primaryResult <- postgresDriverServeCanceledCopy(primaryPeer, stage != "buffered-reader")
			}()
			go func() {
				defer close(auxDone)
				defer auxPeer.Close()
				packet, err := postgresDriverReadStartup(auxPeer)
				if err != nil || len(packet) != 12 || binary.BigEndian.Uint32(packet[:4]) != 80877102 || binary.BigEndian.Uint32(packet[4:8]) != 731 || binary.BigEndian.Uint32(packet[8:]) != 947 {
					auxResult <- errors.New("S7: actual COPY used an invalid cancellation packet")
					return
				}
				cancels.Add(1)
				close(cancelSeen)
				<-releaseAux
				auxResult <- auxPeer.Close()
			}()
			connector, err := newPostgresConnector("user=synthetic dbname=synthetic sslmode=disable connect_timeout=2")
			if err != nil {
				t.Fatal("S7: could not create actual COPY connector")
			}
			connector.dialer = &postgresDriverCancellationDialer{dial: func(context.Context) (net.Conn, error) {
				switch dials.Add(1) {
				case 1:
					return primary, nil
				case 2:
					return auxClient, nil
				default:
					return nil, errors.New("S7: canceled COPY unexpectedly retried dialing")
				}
			}}
			opening, stopOpening := context.WithTimeout(context.Background(), 2*time.Second)
			defer stopOpening()
			physical, err := connector.Connect(opening)
			if err != nil {
				t.Fatal("S7: actual pq COPY startup failed")
			}
			pc := physical.(*postgresConn)
			defer pc.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			defer cancel()
			tx, err := pc.BeginTx(ctx, driver.TxOptions{})
			if err != nil {
				t.Fatal("S7: actual pq COPY transaction failed")
			}
			stmt, err := pc.PrepareContext(context.Background(), pq.CopyIn("synthetic_copy", "value"))
			if err != nil {
				t.Fatal("S7: actual pq CopyIn preparation failed")
			}
			for _, row := range []string{"copy-row-one", "copy-row-two"} {
				if _, err := stmt.Exec([]driver.Value{row}); err != nil {
					t.Fatal("S7: healthy repeated actual COPY buffering failed")
				}
			}
			awaitPostgresDriverSignal(t, primary.readerEntered, "S7 actual asynchronous COPY socket read")
			if primary.activeReads.Load() != 1 || primary.copyWrites.Load() != 0 {
				t.Fatal("S7: actual COPY reader or healthy buffered-data boundary changed")
			}
			result := make(chan error, 1)
			if stage != "buffered-reader" {
				go func() {
					if stage == "statement-close" {
						result <- stmt.Close()
					} else {
						_, err := stmt.(driver.StmtExecContext).ExecContext(context.Background(), nil)
						result <- err
					}
				}()
				awaitPostgresDriverSignal(t, primary.copyDoneWritten, "S7 actual CopyDone Write completed")
				// Both actual Writes have returned successfully. With final backend
				// responses withheld, pq's next completion point is its reader's done.
				postgresDriverAssertStillWaiting(t, result, "S7: COPY terminal returned without reader completion")
			}
			cancel()
			awaitPostgresDriverSignal(t, cancelSeen, "S7 actual COPY cancellation packet")
			if pc.IsValid() || primary.closes.Load() != 0 || primary.activeReads.Load() != 1 {
				t.Fatal("S7: COPY abort did not poison before grace with its reader still owned")
			}
			if stage == "buffered-reader" {
				go func() { result <- stmt.Close() }()
			}
			rollback := make(chan error, 1)
			go func() { rollback <- tx.Rollback() }()
			postgresDriverAssertStillWaiting(t, result, "S7: actual COPY cleanup escaped shared abort completion")
			postgresDriverAssertStillWaiting(t, rollback, "S7: COPY transaction cleanup escaped shared abort completion")
			releaseAuxOnce.Do(func() { close(releaseAux) })
			assertPostgresDriverContextError(t, awaitPostgresDriverError(t, result), context.Canceled)
			assertPostgresDriverContextError(t, awaitPostgresDriverError(t, rollback), context.Canceled)
			awaitPostgresDriverSignal(t, primary.readerExited, "S7 original COPY socket read released")
			if err := awaitPostgresDriverError(t, primaryResult); err != nil {
				t.Fatal(err)
			}
			if err := awaitPostgresDriverError(t, auxResult); err != nil {
				t.Fatal("S7: actual COPY auxiliary peer did not close cleanly")
			}
			wantWrites := int32(0)
			if stage != "buffered-reader" {
				wantWrites = 2 // one flush of both buffered rows, then CopyDone
			}
			if primary.closes.Load() != 1 || primary.activeReads.Load() != 0 || primary.copyWrites.Load() != wantWrites || dials.Load() != 2 || cancels.Load() != 1 || pc.IsValid() {
				t.Fatal("S7: actual canceled COPY leaked owned I/O, replayed work, or preserved reuse")
			}
			// buffered-reader proves the raw asynchronous Read has exited, not
			// that every private pq goroutine instruction has completed. The two
			// terminal cases additionally return through pq's real done wait.
		})
	}
}

type postgresDriverCopyConn struct {
	net.Conn
	copyStarted     atomic.Bool
	activeReads     atomic.Int32
	copyWrites      atomic.Int32
	closes          atomic.Int32
	readerEntered   chan struct{}
	readerExited    chan struct{}
	copyDoneWritten chan struct{}
	readerEnterOnce sync.Once
	readerExitOnce  sync.Once
	copyDoneOnce    sync.Once
}

func (c *postgresDriverCopyConn) Read(p []byte) (int, error) {
	copyRead := c.copyStarted.Load()
	if copyRead {
		c.activeReads.Add(1)
		c.readerEnterOnce.Do(func() { close(c.readerEntered) })
	}
	n, err := c.Conn.Read(p)
	// The peer writes each complete frame in one net.Pipe Write. Its G frame
	// fits the pq buffer, so the next raw Read belongs to the real resploop.
	if n > 0 && p[0] == 'G' {
		c.copyStarted.Store(true)
	}
	if copyRead {
		c.activeReads.Add(-1)
		c.readerExitOnce.Do(func() { close(c.readerExited) })
	}
	return n, err
}

func (c *postgresDriverCopyConn) Write(p []byte) (int, error) {
	n, err := c.Conn.Write(p)
	if n == len(p) && err == nil && len(p) >= 5 && (p[0] == 'd' || p[0] == 'c') {
		c.copyWrites.Add(1)
		if p[0] == 'c' {
			// This signal follows successful completion of the underlying Write;
			// merely observing a packet at the peer would be a weaker barrier.
			c.copyDoneOnce.Do(func() { close(c.copyDoneWritten) })
		}
	}
	return n, err
}

func (c *postgresDriverCopyConn) Close() error {
	c.closes.Add(1)
	return c.Conn.Close()
}

func postgresDriverServeCanceledCopy(peer net.Conn, terminal bool) error {
	if _, err := postgresDriverReadStartup(peer); err != nil {
		return errors.New("S7: COPY peer did not receive startup")
	}
	key := make([]byte, 8)
	binary.BigEndian.PutUint32(key[:4], 731)
	binary.BigEndian.PutUint32(key[4:], 947)
	if !postgresDriverWriteFrame(peer, 'R', []byte{0, 0, 0, 0}) || !postgresDriverWriteFrame(peer, 'K', key) || !postgresDriverWriteFrame(peer, 'Z', []byte{'I'}) {
		return errors.New("S7: COPY peer could not acknowledge startup")
	}
	readFrame := func(want byte, payload string) error {
		var typ [1]byte
		if _, err := io.ReadFull(peer, typ[:]); err != nil || typ[0] != want {
			return errors.New("S7: actual COPY protocol frame type changed")
		}
		body, err := postgresDriverReadStartup(peer)
		if err != nil || string(body) != payload {
			return errors.New("S7: actual COPY protocol frame payload changed")
		}
		return nil
	}
	if err := readFrame('Q', "BEGIN READ WRITE\x00"); err != nil {
		return err
	}
	if !postgresDriverWriteFrame(peer, 'C', []byte("BEGIN\x00")) || !postgresDriverWriteFrame(peer, 'Z', []byte{'T'}) {
		return errors.New("S7: COPY peer could not acknowledge transaction")
	}
	if err := readFrame('Q', pq.CopyIn("synthetic_copy", "value")+"\x00"); err != nil {
		return err
	}
	if !postgresDriverWriteFrame(peer, 'G', []byte{0, 0, 1, 0, 0}) {
		return errors.New("S7: COPY peer could not admit text CopyIn")
	}
	if terminal {
		if err := readFrame('d', "copy-row-one\ncopy-row-two\n"); err != nil {
			return err
		}
		if err := readFrame('c', ""); err != nil {
			return err
		}
	}
	// Withhold all final responses until the owner closes the exact primary.
	// Any extra flush, rollback, retry, or replay is an observable failure.
	var extra [1]byte
	if n, err := peer.Read(extra[:]); n != 0 || !errors.Is(err, io.EOF) {
		return errors.New("S7: COPY did not end with primary Close or started fresh protocol I/O")
	}
	return nil
}

func TestPostgresDriverGenuineCancelCanPrecedeAlreadyAdmittedWrite(t *testing.T) {
	hermeticPostgresDriverEnvironment(t)
	for _, commit := range []bool{false, true} {
		name := "exec"
		if commit {
			name = "commit"
		}
		t.Run(name, func(t *testing.T) {
			listener, err := net.Listen("tcp4", "127.0.0.1:0")
			if err != nil {
				t.Fatal("I13: could not start idle-backend timing peer")
			}
			admitted, releaseWrite := make(chan struct{}), make(chan struct{})
			cancelSeen, querySeen := make(chan struct{}), make(chan struct{})
			releaseAux, peerDone := make(chan struct{}), make(chan struct{})
			var releaseWriteOnce, releaseAuxOnce sync.Once
			var queryCount, cancelCount atomic.Int32
			var socketsMu sync.Mutex
			var sockets []net.Conn
			t.Cleanup(func() {
				releaseWriteOnce.Do(func() { close(releaseWrite) })
				releaseAuxOnce.Do(func() { close(releaseAux) })
				_ = listener.Close()
				socketsMu.Lock()
				for _, c := range sockets {
					_ = c.Close()
				}
				socketsMu.Unlock()
				awaitPostgresDriverSignal(t, peerDone, "I13 idle-peer cleanup")
			})
			go func() {
				defer close(peerDone)
				primary, err := listener.Accept()
				if err != nil {
					return
				}
				socketsMu.Lock()
				sockets = append(sockets, primary)
				socketsMu.Unlock()
				_ = primary.SetDeadline(time.Now().Add(4 * time.Second))
				if _, err := postgresDriverReadStartup(primary); err != nil {
					return
				}
				key := make([]byte, 8)
				binary.BigEndian.PutUint32(key[:4], 731)
				binary.BigEndian.PutUint32(key[4:], 947)
				if !postgresDriverWriteFrame(primary, 'R', []byte{0, 0, 0, 0}) || !postgresDriverWriteFrame(primary, 'K', key) || !postgresDriverWriteFrame(primary, 'Z', []byte{'I'}) {
					return
				}
				if commit {
					var typ [1]byte
					if _, err := io.ReadFull(primary, typ[:]); err != nil || typ[0] != 'Q' {
						return
					}
					if _, err := postgresDriverReadStartup(primary); err != nil {
						return
					}
					if !postgresDriverWriteFrame(primary, 'C', []byte("BEGIN\x00")) || !postgresDriverWriteFrame(primary, 'Z', []byte{'T'}) {
						return
					}
				}
				// No SQL is active here. Only the independent cancellation socket
				// can arrive until the already-admitted delegate is released.
				aux, err := listener.Accept()
				if err != nil {
					return
				}
				socketsMu.Lock()
				sockets = append(sockets, aux)
				socketsMu.Unlock()
				_ = aux.SetDeadline(time.Now().Add(3 * time.Second))
				packet, err := postgresDriverReadStartup(aux)
				if err != nil || len(packet) != 12 || binary.BigEndian.Uint32(packet[:4]) != 80877102 || binary.BigEndian.Uint32(packet[4:8]) != 731 || binary.BigEndian.Uint32(packet[8:]) != 947 {
					return
				}
				cancelCount.Add(1)
				close(cancelSeen)
				var typ [1]byte
				if _, err := io.ReadFull(primary, typ[:]); err != nil || typ[0] != 'Q' {
					return
				}
				if _, err := postgresDriverReadStartup(primary); err != nil {
					return
				}
				queryCount.Add(1)
				close(querySeen)
				<-releaseAux
				_ = aux.Close()
				var b [1]byte
				_, _ = primary.Read(b[:])
				_ = primary.Close()
			}()
			u := url.URL{Scheme: "postgres", Host: listener.Addr().String(), Path: "/synthetic", User: url.User("synthetic"), RawQuery: url.Values{"sslmode": {"disable"}, "connect_timeout": {"2"}}.Encode()}
			connector, err := newPostgresConnector(u.String())
			if err != nil {
				t.Fatal("I13: could not parse idle-peer connector")
			}
			opening, stopOpening := context.WithTimeout(context.Background(), 2*time.Second)
			defer stopOpening()
			physical, err := connector.Connect(opening)
			if err != nil {
				t.Fatal("I13: could not connect idle-peer control")
			}
			pc := physical.(*postgresConn)
			defer pc.Close()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			var run func() error
			if commit {
				tx, err := pc.BeginTx(ctx, driver.TxOptions{})
				if err != nil {
					t.Fatal("I13: could not begin timing transaction")
				}
				wrapped := tx.(*postgresTx)
				wrapped.inner = &postgresDriverBeforeTerminalTx{Tx: wrapped.inner, admitted: admitted, release: releaseWrite}
				run = wrapped.Commit
			} else {
				pc.inner = &postgresDriverBeforeWriteConn{Conn: pc.inner, admitted: admitted, release: releaseWrite}
				run = func() error { _, err := pc.ExecContext(ctx, "synthetic-uncertain", nil); return err }
			}
			result := make(chan error, 1)
			go func() { result <- run() }()
			awaitPostgresDriverSignal(t, admitted, "I13 admitted before physical write")
			cancel()
			awaitPostgresDriverSignal(t, cancelSeen, "I13 genuine cancel reached idle peer first")
			releaseWriteOnce.Do(func() { close(releaseWrite) })
			awaitPostgresDriverSignal(t, querySeen, "I13 previously admitted query arrived after cancel")
			postgresDriverAssertStillWaiting(t, result, "I13 request escaped active graceful ownership")
			releaseAuxOnce.Do(func() { close(releaseAux) })
			assertPostgresDriverContextError(t, awaitPostgresDriverError(t, result), context.Canceled)
			if cancelCount.Load() != 1 || queryCount.Load() != 1 || pc.IsValid() {
				t.Fatal("I13: idle-cancel race replayed work or preserved a poisoned owner")
			}
			// The observed ordering is intentionally a counterexample to claiming
			// that all canceled SQL must have disappeared or never executed.
		})
	}
}

type postgresDriverBeforeWriteConn struct {
	driver.Conn
	admitted chan struct{}
	release  <-chan struct{}
}

func (c *postgresDriverBeforeWriteConn) ExecContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	close(c.admitted)
	<-c.release
	return c.Conn.(driver.ExecerContext).ExecContext(ctx, query, args)
}

type postgresDriverBeforeTerminalTx struct {
	driver.Tx
	admitted chan struct{}
	release  <-chan struct{}
}

func (tx *postgresDriverBeforeTerminalTx) Commit() error {
	close(tx.admitted)
	<-tx.release
	return tx.Tx.Commit()
}

func postgresDriverCancelReadStartup(raw net.Conn, config *tls.Config) (net.Conn, []byte, error) {
	payload, err := postgresDriverReadStartup(raw)
	if err != nil {
		return raw, nil, err
	}
	if config == nil {
		return raw, payload, nil
	}
	if len(payload) != 4 || binary.BigEndian.Uint32(payload) != 80877103 {
		return raw, nil, errors.New("synthetic cancellation did not preserve TLS")
	}
	if _, err := raw.Write([]byte{'S'}); err != nil {
		return raw, nil, err
	}
	secured := tls.Server(raw, config.Clone())
	if err := secured.Handshake(); err != nil {
		return raw, nil, err
	}
	payload, err = postgresDriverReadStartup(secured)
	return secured, payload, err
}

func postgresDriverTestGrace(t *testing.T, h *postgresDriverHarness) (<-chan struct{}, func()) {
	t.Helper()
	entered, released := make(chan struct{}), make(chan struct{})
	var once sync.Once
	release := func() { once.Do(func() { close(released) }) }
	t.Cleanup(release)
	h.inner.cancelFn = func(ctx context.Context) error {
		close(entered)
		select {
		case <-released:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return entered, release
}

func postgresDriverAssertStillWaiting(t *testing.T, result <-chan error, label string) {
	t.Helper()
	select {
	case <-result:
		t.Fatal(label)
	case <-time.After(15 * time.Millisecond):
	}
}
