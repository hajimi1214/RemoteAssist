package identity

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"io"
	"net"
	"reflect"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// These controls exercise the adapter with synchronous driver I/O. They do not
// replace the mandatory real PostgreSQL/two-WebSocket blackhole regression.
func TestPostgresDriverCancelClosesOnlyOwnedSocket(t *testing.T) {
	h := newPostgresDriverHarness(t)
	other := newPostgresDriverHarness(t)
	entered := make(chan struct{})
	key := struct{}{}
	h.inner.exec = func(ctx context.Context, _ string, _ []driver.NamedValue) (driver.Result, error) {
		if ctx.Done() != nil || ctx.Err() != nil || ctx.Value(key) != "retained" {
			return nil, errors.New("delegation did not preserve the exclusive context contract")
		}
		close(entered)
		return nil, h.socket.blockRead()
	}
	ctx, cancel := context.WithCancel(context.WithValue(context.Background(), key, "retained"))
	defer cancel()
	result := make(chan error, 1)
	go func() { _, err := h.conn.ExecContext(ctx, "synthetic-control", nil); result <- err }()
	awaitPostgresDriverSignal(t, entered, "blocked driver entry")
	cancel()
	assertPostgresDriverContextError(t, awaitPostgresDriverError(t, result), context.Canceled)
	if h.owner.valid() || h.socket.closeCount.Load() != 1 || !other.owner.valid() || other.socket.closeCount.Load() != 0 {
		t.Fatal("cancellation did not invalidate only its physical connection")
	}
	if h.conn.IsValid() || !errors.Is(h.conn.ResetSession(context.Background()), driver.ErrBadConn) {
		t.Fatal("canceled physical connection was accepted for pool reuse")
	}
}

func TestPostgresDriverPreCanceledContextsDoNotPerformIO(t *testing.T) {
	for _, expired := range []bool{false, true} {
		name := "canceled"
		if expired {
			name = "expired"
		}
		t.Run(name, func(t *testing.T) {
			h := newPostgresDriverHarness(t)
			ctx, cancel := context.WithCancel(context.Background())
			want := context.Canceled
			if expired {
				cancel()
				ctx, cancel = context.WithDeadline(context.Background(), time.Unix(0, 0))
				want = context.DeadlineExceeded
			} else {
				cancel()
			}
			defer cancel()
			operations := []func() error{
				func() error { _, err := h.conn.ExecContext(ctx, "control", nil); return err },
				func() error { _, err := h.conn.QueryContext(ctx, "control", nil); return err },
				func() error { _, err := h.conn.PrepareContext(ctx, "control"); return err },
				func() error { _, err := h.conn.BeginTx(ctx, driver.TxOptions{}); return err },
				func() error { return h.conn.Ping(ctx) },
				func() error { return h.conn.ResetSession(ctx) },
			}
			for _, operation := range operations {
				assertPostgresDriverContextError(t, operation(), want)
			}
			if h.inner.calls.Load() != 0 || h.socket.closeCount.Load() != 0 || !h.owner.valid() {
				t.Fatal("pre-canceled entry performed I/O or poisoned a healthy connection")
			}
		})
	}
}

func TestPostgresDriverPreCanceledStatementsDoNotPerformIO(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		name := "context-aware"
		if legacy {
			name = "legacy-copy-shaped"
		}
		t.Run(name, func(t *testing.T) {
			h := newPostgresDriverHarness(t)
			base := &postgresDriverLegacyStmt{}
			var queryCalls atomic.Int32
			base.query = func([]driver.Value) (driver.Rows, error) { queryCalls.Add(1); return &postgresDriverFakeRows{}, nil }
			var inner driver.Stmt = base
			if !legacy {
				inner = &postgresDriverContextStmt{postgresDriverLegacyStmt: base}
			}
			h.inner.prepare = func(context.Context, string) (driver.Stmt, error) { return inner, nil }
			stmt, err := h.conn.PrepareContext(context.Background(), "pre-canceled-statement-control")
			if err != nil {
				t.Fatal("could not prepare pre-canceled statement control")
			}
			defer stmt.Close()
			for _, expired := range []bool{false, true} {
				ctx, cancel := context.WithCancel(context.Background())
				want := context.Canceled
				if expired {
					cancel()
					ctx, cancel = context.WithDeadline(context.Background(), time.Unix(0, 0))
					want = context.DeadlineExceeded
				} else {
					cancel()
				}
				_, execErr := stmt.(driver.StmtExecContext).ExecContext(ctx, nil)
				_, queryErr := stmt.(driver.StmtQueryContext).QueryContext(ctx, nil)
				cancel()
				assertPostgresDriverContextError(t, execErr, want)
				assertPostgresDriverContextError(t, queryErr, want)
			}
			if base.execCalls.Load() != 0 || queryCalls.Load() != 0 || h.socket.closeCount.Load() != 0 || !h.owner.valid() {
				t.Fatal("pre-canceled statement performed I/O or poisoned its healthy connection")
			}
		})
	}
}

func TestPostgresDriverGuardFinishIsIdempotentAndStopsLateCancel(t *testing.T) {
	for range 80 {
		h := newPostgresDriverHarness(t)
		ctx, cancel := context.WithCancel(context.Background())
		guard, err := startPostgresOperation(ctx, h.owner)
		if err != nil {
			t.Fatal("could not start healthy operation guard")
		}
		if guard.finish() != nil || guard.finish() != nil {
			t.Fatal("healthy repeated finish failed")
		}
		cancel()
		// A fresh synchronous operation on the same owner must remain healthy.
		if _, err := h.conn.ExecContext(context.Background(), "next-control", nil); err != nil {
			t.Fatal("late cancellation damaged the next operation")
		}
		if !h.owner.valid() || h.socket.closeCount.Load() != 0 {
			t.Fatal("completed guard closed a reusable connection")
		}
	}
}

func TestPostgresDriverGuardJoinsStartedCancellation(t *testing.T) {
	h := newPostgresDriverHarness(t)
	h.socket.closeEntered = make(chan struct{})
	h.socket.closeRelease = make(chan struct{})
	closeRelease := h.socket.closeRelease
	defer func() {
		select {
		case <-closeRelease:
		default:
			close(closeRelease)
		}
	}()
	ctx, cancel := context.WithCancel(context.Background())
	guard, err := startPostgresOperation(ctx, h.owner)
	if err != nil {
		t.Fatal("could not start cancellation-join control")
	}
	cancel()
	awaitPostgresDriverSignal(t, h.socket.closeEntered, "cancellation callback entry")
	if h.owner.valid() {
		t.Fatal("owner remained valid after cancellation callback began")
	}
	results := make(chan error, 2)
	go func() { results <- guard.finish() }()
	go func() { results <- guard.finish() }()
	select {
	case <-results:
		t.Fatal("finish returned before the active socket-close callback completed")
	case <-time.After(25 * time.Millisecond):
	}
	close(closeRelease)
	for range 2 {
		assertPostgresDriverContextError(t, awaitPostgresDriverError(t, results), context.Canceled)
	}
}

func TestPostgresDriverGuardCompletionCancellationLinearization(t *testing.T) {
	for range 120 {
		h := newPostgresDriverHarness(t)
		ctx, cancel := context.WithCancel(context.Background())
		guard, err := startPostgresOperation(ctx, h.owner)
		if err != nil {
			t.Fatal("could not start guard race control")
		}
		start, canceled := make(chan struct{}), make(chan struct{})
		result := make(chan error, 1)
		go func() { <-start; cancel(); close(canceled) }()
		go func() { <-start; result <- guard.finish() }()
		close(start)
		err = awaitPostgresDriverError(t, result)
		awaitPostgresDriverSignal(t, canceled, "racing context cancellation")
		if err == nil {
			if !h.owner.valid() || h.socket.closeCount.Load() != 0 {
				t.Fatal("completion winner was later aborted")
			}
		} else {
			assertPostgresDriverContextError(t, err, context.Canceled)
			if h.owner.valid() || h.socket.closeCount.Load() != 1 {
				t.Fatal("cancellation winner did not finish its abort")
			}
		}
		if repeated := guard.finish(); !errors.Is(repeated, err) {
			t.Fatal("repeated finish changed its verdict")
		}
	}
}

func TestPostgresDriverRowsNextRemainsCancelable(t *testing.T) {
	h := newPostgresDriverHarness(t)
	entered := make(chan struct{})
	innerRows := &postgresDriverFakeRows{next: func([]driver.Value) error { close(entered); return h.socket.blockRead() }}
	h.inner.query = func(context.Context, string, []driver.NamedValue) (driver.Rows, error) { return innerRows, nil }
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	rows, err := h.conn.QueryContext(ctx, "next-control", nil)
	if err != nil {
		t.Fatal("could not begin rows-next control")
	}
	result := make(chan error, 1)
	go func() { result <- rows.Next(make([]driver.Value, 1)) }()
	awaitPostgresDriverSignal(t, entered, "rows-next blocked entry")
	cancel()
	assertPostgresDriverContextError(t, awaitPostgresDriverError(t, result), context.Canceled)
	_ = rows.Close()
}

func TestPostgresDriverCanceledQueryDoesNotExposeSuccessfulRows(t *testing.T) {
	h := newPostgresDriverHarness(t)
	h.socket.closeEntered = make(chan struct{})
	entered, release := make(chan struct{}), make(chan struct{})
	innerRows := &postgresDriverFakeRows{}
	h.inner.query = func(context.Context, string, []driver.NamedValue) (driver.Rows, error) {
		close(entered)
		<-release
		return innerRows, nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := make(chan error, 1)
	go func() {
		rows, err := h.conn.QueryContext(ctx, "query-transfer-control", nil)
		if rows != nil {
			_ = rows.Close()
			result <- errors.New("canceled query exposed successful rows")
			return
		}
		result <- err
	}()
	awaitPostgresDriverSignal(t, entered, "query before successful return")
	cancel()
	awaitPostgresDriverSignal(t, h.socket.closeEntered, "query cancellation wins before transfer")
	close(release)
	assertPostgresDriverContextError(t, awaitPostgresDriverError(t, result), context.Canceled)
	if innerRows.closes.Load() != 1 {
		t.Fatal("untransferred rows were not closed")
	}
}

func TestPostgresDriverCanceledConnectionSuccessDoesNotEscape(t *testing.T) {
	for _, operation := range []string{"prepare", "ping", "exec", "reset-session"} {
		t.Run(operation, func(t *testing.T) {
			h := newPostgresDriverHarness(t)
			entered, release := make(chan struct{}), make(chan struct{})
			block := func() { close(entered); <-release }
			var run func(context.Context) error
			var discarded *postgresDriverLegacyStmt
			switch operation {
			case "prepare":
				discarded = &postgresDriverLegacyStmt{}
				h.inner.prepare = func(context.Context, string) (driver.Stmt, error) { block(); return discarded, nil }
				run = func(ctx context.Context) error {
					stmt, err := h.conn.PrepareContext(ctx, "canceled-success-control")
					if stmt != nil {
						_ = stmt.Close()
						return errors.New("canceled prepare exposed a successful statement")
					}
					return err
				}
			case "ping":
				h.inner.ping = func(context.Context) error { block(); return nil }
				run = h.conn.Ping
			case "exec":
				h.inner.exec = func(context.Context, string, []driver.NamedValue) (driver.Result, error) {
					block()
					return driver.RowsAffected(1), nil
				}
				run = func(ctx context.Context) error {
					result, err := h.conn.ExecContext(ctx, "canceled-success-control", nil)
					if result != nil {
						return errors.New("canceled exec exposed a successful result")
					}
					return err
				}
			case "reset-session":
				h.inner.reset = func(context.Context) error { block(); return nil }
				run = h.conn.ResetSession
			}
			assertPostgresDriverCancellationWinsBeforeReturn(t, h, entered, release, run)
			if discarded != nil && discarded.closes.Load() != 1 {
				t.Fatal("untransferred prepared statement was not closed exactly once")
			}
		})
	}
}

func TestPostgresDriverCanceledStatementSuccessDoesNotEscape(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		name := "context-aware"
		if legacy {
			name = "legacy-copy-shaped"
		}
		t.Run(name, func(t *testing.T) {
			for _, operation := range []string{"exec", "query"} {
				t.Run(operation, func(t *testing.T) {
					h := newPostgresDriverHarness(t)
					entered, release := make(chan struct{}), make(chan struct{})
					base := &postgresDriverLegacyStmt{}
					innerRows := &postgresDriverFakeRows{}
					base.exec = func([]driver.Value) (driver.Result, error) {
						close(entered)
						<-release
						return driver.RowsAffected(1), nil
					}
					base.query = func([]driver.Value) (driver.Rows, error) {
						close(entered)
						<-release
						return innerRows, nil
					}
					var inner driver.Stmt = base
					if !legacy {
						inner = &postgresDriverContextStmt{postgresDriverLegacyStmt: base}
					}
					h.inner.prepare = func(context.Context, string) (driver.Stmt, error) { return inner, nil }
					stmt, err := h.conn.PrepareContext(context.Background(), "statement-success-control")
					if err != nil {
						t.Fatal("could not prepare statement success control")
					}
					defer stmt.Close()
					run := func(ctx context.Context) error {
						if operation == "exec" {
							result, err := stmt.(driver.StmtExecContext).ExecContext(ctx, nil)
							if result != nil {
								return errors.New("canceled statement exec exposed a successful result")
							}
							return err
						}
						rows, err := stmt.(driver.StmtQueryContext).QueryContext(ctx, nil)
						if rows != nil {
							_ = rows.Close()
							return errors.New("canceled statement query exposed successful rows")
						}
						return err
					}
					assertPostgresDriverCancellationWinsBeforeReturn(t, h, entered, release, run)
					if operation == "query" && innerRows.closes.Load() != 1 {
						t.Fatal("untransferred statement rows were not closed exactly once")
					}
				})
			}
		})
	}
}

func TestPostgresDriverCanceledRowsSuccessDoesNotEscape(t *testing.T) {
	for _, operation := range []string{"next", "next-result-set", "close"} {
		t.Run(operation, func(t *testing.T) {
			h := newPostgresDriverHarness(t)
			entered, release := make(chan struct{}), make(chan struct{})
			block := func() error { close(entered); <-release; return nil }
			innerRows := &postgresDriverFakeRows{hasNext: true}
			switch operation {
			case "next":
				innerRows.next = func(dest []driver.Value) error { dest[0] = int64(7); return block() }
			case "next-result-set":
				innerRows.nextSet = block
			case "close":
				innerRows.closeFn = block
			}
			h.inner.query = func(context.Context, string, []driver.NamedValue) (driver.Rows, error) { return innerRows, nil }
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			rows, err := h.conn.QueryContext(ctx, "rows-success-control", nil)
			if err != nil {
				t.Fatal("could not create rows success control")
			}
			h.socket.closeEntered = make(chan struct{})
			var releaseOnce sync.Once
			t.Cleanup(func() { releaseOnce.Do(func() { close(release) }) })
			result := make(chan error, 1)
			go func() {
				switch operation {
				case "next":
					result <- rows.Next(make([]driver.Value, 1))
				case "next-result-set":
					result <- rows.(driver.RowsNextResultSet).NextResultSet()
				case "close":
					result <- rows.Close()
				}
			}()
			awaitPostgresDriverSignal(t, entered, "rows before successful return")
			cancel()
			awaitPostgresDriverSignal(t, h.socket.closeEntered, "rows cancellation winner")
			releaseOnce.Do(func() { close(release) })
			assertPostgresDriverContextError(t, awaitPostgresDriverError(t, result), context.Canceled)
			_ = rows.Close()
		})
	}
}

func TestPostgresDriverCanceledTransactionSuccessDoesNotEscape(t *testing.T) {
	for _, commit := range []bool{false, true} {
		name := "rollback"
		if commit {
			name = "commit"
		}
		t.Run(name, func(t *testing.T) {
			h := newPostgresDriverHarness(t)
			entered, release := make(chan struct{}), make(chan struct{})
			h.inner.terminal = func() error { close(entered); <-release; return nil }
			h.socket.closeEntered = make(chan struct{})
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			tx, err := h.conn.BeginTx(ctx, driver.TxOptions{})
			if err != nil {
				t.Fatal("could not begin transaction success control")
			}
			var releaseOnce sync.Once
			t.Cleanup(func() { releaseOnce.Do(func() { close(release) }) })
			result := make(chan error, 1)
			go func() {
				if commit {
					result <- tx.Commit()
				} else {
					result <- tx.Rollback()
				}
			}()
			awaitPostgresDriverSignal(t, entered, "transaction before successful return")
			cancel()
			awaitPostgresDriverSignal(t, h.socket.closeEntered, "transaction cancellation winner")
			releaseOnce.Do(func() { close(release) })
			assertPostgresDriverContextError(t, awaitPostgresDriverError(t, result), context.Canceled)
		})
	}
}

func TestPostgresDriverRowsRemainCancelableAcrossResultSets(t *testing.T) {
	h := newPostgresDriverHarness(t)
	entered := make(chan struct{})
	innerRows := &postgresDriverFakeRows{hasNext: true}
	innerRows.next = func([]driver.Value) error { return io.EOF }
	innerRows.nextSet = func() error { close(entered); return h.socket.blockRead() }
	h.inner.query = func(context.Context, string, []driver.NamedValue) (driver.Rows, error) { return innerRows, nil }
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	rows, err := h.conn.QueryContext(ctx, "result-set-control", nil)
	if err != nil {
		t.Fatal("could not begin multi-result control")
	}
	if !errors.Is(rows.Next(make([]driver.Value, 1)), io.EOF) {
		t.Fatal("synthetic first result did not end")
	}
	next, ok := rows.(driver.RowsNextResultSet)
	if !ok || !next.HasNextResultSet() {
		t.Fatal("result-set interface was lost")
	}
	result := make(chan error, 1)
	go func() { result <- next.NextResultSet() }()
	awaitPostgresDriverSignal(t, entered, "second-result blocked entry")
	cancel()
	assertPostgresDriverContextError(t, awaitPostgresDriverError(t, result), context.Canceled)
	_ = rows.Close()
	if h.owner.valid() {
		t.Fatal("rows cancellation did not invalidate its connection")
	}
}

func TestPostgresDriverRowsCloseRemainsCancelable(t *testing.T) {
	h := newPostgresDriverHarness(t)
	entered := make(chan struct{})
	innerRows := &postgresDriverFakeRows{closeFn: func() error { close(entered); return h.socket.blockRead() }}
	h.inner.query = func(context.Context, string, []driver.NamedValue) (driver.Rows, error) { return innerRows, nil }
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	rows, err := h.conn.QueryContext(ctx, "close-control", nil)
	if err != nil {
		t.Fatal("could not begin rows-close control")
	}
	result := make(chan error, 1)
	go func() { result <- rows.Close() }()
	awaitPostgresDriverSignal(t, entered, "rows-close blocked entry")
	cancel()
	assertPostgresDriverContextError(t, awaitPostgresDriverError(t, result), context.Canceled)
	_ = rows.Close()
	if innerRows.closes.Load() != 1 {
		t.Fatal("rows close was not idempotent")
	}
}

func TestPostgresDriverRowsMetadataAndHealthyReuse(t *testing.T) {
	h := newPostgresDriverHarness(t)
	innerRows := &postgresDriverFakeRows{}
	h.inner.query = func(context.Context, string, []driver.NamedValue) (driver.Rows, error) { return innerRows, nil }
	ctx, cancel := context.WithCancel(context.Background())
	rows, err := h.conn.QueryContext(ctx, "metadata-control", nil)
	if err != nil {
		t.Fatal("could not create metadata control")
	}
	if names := rows.Columns(); len(names) != 1 || names[0] != "synthetic" {
		t.Fatal("column names changed")
	}
	if rows.(driver.RowsColumnTypeScanType).ColumnTypeScanType(0) != reflect.TypeOf(int64(0)) || rows.(driver.RowsColumnTypeDatabaseTypeName).ColumnTypeDatabaseTypeName(0) != "INT8" {
		t.Fatal("column type metadata changed")
	}
	if n, ok := rows.(driver.RowsColumnTypeLength).ColumnTypeLength(0); n != 32 || !ok {
		t.Fatal("column length metadata changed")
	}
	if p, s, ok := rows.(driver.RowsColumnTypePrecisionScale).ColumnTypePrecisionScale(0); p != 12 || s != 2 || !ok {
		t.Fatal("column precision metadata changed")
	}
	if err := rows.Close(); err != nil {
		t.Fatal("healthy rows close failed")
	}
	cancel()
	if err := h.conn.Ping(context.Background()); err != nil || !h.owner.valid() || h.socket.closeCount.Load() != 0 {
		t.Fatal("completed rows context damaged healthy reuse")
	}
}

func TestPostgresDriverPreparedContextAndLegacyFallback(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		name := "context-aware"
		if legacy {
			name = "legacy-copy-shaped"
		}
		t.Run(name, func(t *testing.T) {
			h := newPostgresDriverHarness(t)
			entered := make(chan struct{})
			base := &postgresDriverLegacyStmt{}
			base.exec = func(args []driver.Value) (driver.Result, error) {
				if len(args) != 1 || args[0] != int64(7) {
					return nil, errors.New("legacy arguments changed")
				}
				close(entered)
				return nil, h.socket.blockRead()
			}
			var inner driver.Stmt = base
			if !legacy {
				inner = &postgresDriverContextStmt{postgresDriverLegacyStmt: base}
			}
			h.inner.prepare = func(context.Context, string) (driver.Stmt, error) { return inner, nil }
			prepareCtx, cancelPrepare := context.WithCancel(context.Background())
			stmt, err := h.conn.PrepareContext(prepareCtx, "prepared-control")
			if err != nil {
				t.Fatal("could not prepare statement control")
			}
			cancelPrepare()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			result := make(chan error, 1)
			go func() {
				_, err := stmt.(driver.StmtExecContext).ExecContext(ctx, []driver.NamedValue{{Ordinal: 1, Value: int64(7)}})
				result <- err
			}()
			awaitPostgresDriverSignal(t, entered, "statement blocked entry")
			cancel()
			assertPostgresDriverContextError(t, awaitPostgresDriverError(t, result), context.Canceled)
			_ = stmt.Close()
		})
	}
}

func TestPostgresDriverLegacyStatementRejectsNamedParametersBeforeIO(t *testing.T) {
	h := newPostgresDriverHarness(t)
	base := &postgresDriverLegacyStmt{}
	h.inner.prepare = func(context.Context, string) (driver.Stmt, error) { return base, nil }
	stmt, err := h.conn.PrepareContext(context.Background(), "legacy-control")
	if err != nil {
		t.Fatal("could not prepare legacy parameter control")
	}
	_, err = stmt.(driver.StmtExecContext).ExecContext(context.Background(), []driver.NamedValue{{Name: "named", Ordinal: 1, Value: int64(1)}})
	if err == nil || errors.Is(err, driver.ErrSkip) || base.execCalls.Load() != 0 || !h.owner.valid() {
		t.Fatal("legacy named argument bypassed validation or damaged the connection")
	}
	_ = stmt.Close()
}

func TestPostgresDriverClosePreservesIndependentErrors(t *testing.T) {
	independent := errors.New("synthetic independent close failure")
	for _, test := range []struct {
		name  string
		inner error
		want  error
	}{
		{name: "healthy"},
		{name: "self-induced socket close", inner: net.ErrClosed},
		{name: "independent failure", inner: independent, want: independent},
	} {
		t.Run(test.name, func(t *testing.T) {
			h := newPostgresDriverHarness(t)
			h.inner.closeFn = func() error { return test.inner }
			for range 2 {
				err := h.conn.Close()
				if !errors.Is(err, test.want) {
					t.Fatal("connection close changed independent error semantics")
				}
			}
			if h.socket.closeCount.Load() != 1 || h.owner.valid() {
				t.Fatal("connection close was not terminal and idempotent")
			}
		})
	}
}

func TestPostgresDriverHealthyTransactionCommitThroughSQL(t *testing.T) {
	h := newPostgresDriverHarness(t)
	db := sql.OpenDB(&postgresDriverFakeConnector{factory: func() driver.Conn { return h.conn }})
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = db.Close() })
	for range 8 {
		ctx, cancel := context.WithCancel(context.Background())
		tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
		if err != nil {
			cancel()
			t.Fatal("healthy database/sql transaction could not begin")
		}
		if _, err := tx.ExecContext(ctx, "healthy-write-control"); err != nil {
			cancel()
			t.Fatal("healthy transaction write failed")
		}
		if err := tx.Commit(); err != nil {
			cancel()
			t.Fatal("database/sql child cancellation killed healthy commit")
		}
		cancel()
		if !h.owner.valid() || h.socket.closeCount.Load() != 0 {
			t.Fatal("completed transaction retained an abort callback")
		}
	}
	if h.inner.commits.Load() != 8 {
		t.Fatal("healthy commits did not reach the delegate exactly once each")
	}
}

func TestPostgresDriverCanceledBeginDoesNotExposeSuccessfulTransaction(t *testing.T) {
	h := newPostgresDriverHarness(t)
	h.socket.closeEntered = make(chan struct{})
	entered, release := make(chan struct{}), make(chan struct{})
	h.inner.begin = func(context.Context, driver.TxOptions) (driver.Tx, error) {
		close(entered)
		<-release
		return &postgresDriverFakeTx{conn: h.inner}, nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	type outcome struct {
		tx  driver.Tx
		err error
	}
	result := make(chan outcome, 1)
	go func() { tx, err := h.conn.BeginTx(ctx, driver.TxOptions{}); result <- outcome{tx: tx, err: err} }()
	awaitPostgresDriverSignal(t, entered, "BEGIN before successful return")
	cancel()
	awaitPostgresDriverSignal(t, h.socket.closeEntered, "BEGIN cancellation wins before transfer")
	close(release)
	select {
	case got := <-result:
		if got.tx != nil {
			_ = got.tx.Rollback()
			t.Fatal("canceled BEGIN exposed a successful transaction")
		}
		assertPostgresDriverContextError(t, got.err, context.Canceled)
	case <-time.After(2 * time.Second):
		t.Fatal("canceled BEGIN did not finish")
	}
}

func TestPostgresDriverTransactionParentCancellationReleasesSQLLease(t *testing.T) {
	h := newPostgresDriverHarness(t)
	h.socket.closeEntered = make(chan struct{})
	db := sql.OpenDB(&postgresDriverFakeConnector{factory: func() driver.Conn { return h.conn }})
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = db.Close() })
	ctx, cancel := context.WithCancel(context.Background())
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		cancel()
		t.Fatal("could not begin parent-cancellation control")
	}
	cancel()
	awaitPostgresDriverSignal(t, h.socket.closeEntered, "idle parent transaction cancellation")
	deadline := time.Now().Add(2 * time.Second)
	for db.Stats().InUse != 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if db.Stats().InUse != 0 || h.owner.valid() {
		t.Fatal("database/sql rollback did not release canceled transaction")
	}
	if err := tx.Commit(); err == nil {
		t.Fatal("canceled SQL transaction committed successfully")
	}
}

func TestPostgresDriverTransactionContextInterruptsTerminalIO(t *testing.T) {
	for _, commit := range []bool{false, true} {
		name := "rollback"
		if commit {
			name = "commit"
		}
		t.Run(name, func(t *testing.T) {
			h := newPostgresDriverHarness(t)
			entered := make(chan struct{})
			h.inner.terminal = func() error { close(entered); return h.socket.blockRead() }
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			tx, err := h.conn.BeginTx(ctx, driver.TxOptions{})
			if err != nil {
				t.Fatal("could not begin terminal cancellation control")
			}
			result := make(chan error, 1)
			go func() {
				if commit {
					result <- tx.Commit()
				} else {
					result <- tx.Rollback()
				}
			}()
			awaitPostgresDriverSignal(t, entered, "transaction terminal entry")
			cancel()
			assertPostgresDriverContextError(t, awaitPostgresDriverError(t, result), context.Canceled)
			if h.owner.valid() {
				t.Fatal("canceled transaction remained reusable")
			}
		})
	}
}

func TestPostgresDriverTransactionChildCancellationPoisonsOnlyPinnedConnection(t *testing.T) {
	h := newPostgresDriverHarness(t)
	parent, cancelParent := context.WithCancel(context.Background())
	defer cancelParent()
	tx, err := h.conn.BeginTx(parent, driver.TxOptions{})
	if err != nil {
		t.Fatal("could not begin child-context transaction control")
	}
	entered := make(chan struct{})
	h.inner.exec = func(context.Context, string, []driver.NamedValue) (driver.Result, error) {
		close(entered)
		return nil, h.socket.blockRead()
	}
	child, cancelChild := context.WithCancel(parent)
	result := make(chan error, 1)
	go func() { _, err := h.conn.ExecContext(child, "child-control", nil); result <- err }()
	awaitPostgresDriverSignal(t, entered, "child operation entry")
	cancelChild()
	assertPostgresDriverContextError(t, awaitPostgresDriverError(t, result), context.Canceled)
	if parent.Err() != nil || h.owner.valid() {
		t.Fatal("child cancellation scope or physical invalidation is wrong")
	}
	_ = tx.Rollback()
}

func TestPostgresDriverAmbiguousWriteIsNeverRetryable(t *testing.T) {
	var attempts atomic.Int32
	var connections atomic.Int32
	accepted := make(chan struct{})
	connector := &postgresDriverFakeConnector{factory: func() driver.Conn {
		h := newPostgresDriverHarness(t)
		index := connections.Add(1)
		h.inner.exec = func(context.Context, string, []driver.NamedValue) (driver.Result, error) {
			attempts.Add(1)
			if index == 1 {
				close(accepted)
				_ = h.socket.blockRead()
				return nil, driver.ErrBadConn
			}
			return driver.RowsAffected(1), nil
		}
		return h.conn
	}}
	db := sql.OpenDB(connector)
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = db.Close() })
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := make(chan error, 1)
	go func() { _, err := db.ExecContext(ctx, "non-idempotent-control"); result <- err }()
	awaitPostgresDriverSignal(t, accepted, "accepted write before withheld response")
	cancel()
	assertPostgresDriverContextError(t, awaitPostgresDriverError(t, result), context.Canceled)
	if attempts.Load() != 1 {
		t.Fatal("possibly applied write was replayed")
	}
	if _, err := db.ExecContext(context.Background(), "new-independent-operation"); err != nil {
		t.Fatal("fresh connection did not recover")
	}
	if attempts.Load() != 2 || connections.Load() != 2 {
		t.Fatal("poisoned physical connection was reused or extra writes were attempted")
	}
}

func TestPostgresDriverOwnerRejectsLateSocketAndPreservesAuxiliary(t *testing.T) {
	owner := &postgresSocketOwner{}
	owner.abort(context.Canceled)
	late := newPostgresDriverSocket(t)
	if err := owner.publish(late); !errors.Is(err, context.Canceled) || late.closeCount.Load() != 1 {
		t.Fatal("late data socket survived canceled dial publication")
	}
	h := newPostgresDriverHarness(t)
	auxiliary := newPostgresDriverSocket(t)
	h.inner.cancelFn = func(context.Context) error {
		if err := h.owner.publish(auxiliary); err != nil {
			return errors.New("owned cancellation auxiliary publication was rejected")
		}
		return nil
	}
	h.owner.abort(context.DeadlineExceeded)
	if h.inner.cancels.Load() != 1 || h.socket.closeCount.Load() != 1 || auxiliary.closeCount.Load() != 0 {
		t.Fatal("auxiliary socket replaced the primary owner")
	}
}

type postgresDriverHarness struct {
	conn   *postgresConn
	inner  *postgresDriverFakeConn
	socket *postgresDriverSocket
	owner  *postgresSocketOwner
}

func newPostgresDriverHarness(t *testing.T) *postgresDriverHarness {
	t.Helper()
	socket := newPostgresDriverSocket(t)
	owner := &postgresSocketOwner{}
	if err := owner.publish(socket); err != nil {
		t.Fatal("could not publish synthetic primary socket")
	}
	inner := &postgresDriverFakeConn{}
	if err := owner.ready(inner); err != nil {
		t.Fatal("could not publish ready synthetic cancellation hook")
	}
	return &postgresDriverHarness{conn: &postgresConn{inner: inner, owner: owner}, inner: inner, socket: socket, owner: owner}
}

type postgresDriverSocket struct {
	net.Conn
	peer         net.Conn
	closeCount   atomic.Int32
	once         sync.Once
	closeEntered chan struct{}
	closeRelease chan struct{}
}

func newPostgresDriverSocket(t *testing.T) *postgresDriverSocket {
	t.Helper()
	client, peer := net.Pipe()
	socket := &postgresDriverSocket{Conn: client, peer: peer}
	t.Cleanup(func() { _ = client.Close(); _ = peer.Close() })
	return socket
}

func (s *postgresDriverSocket) Close() error {
	s.once.Do(func() {
		s.closeCount.Add(1)
		if s.closeEntered != nil {
			close(s.closeEntered)
		}
		if s.closeRelease != nil {
			<-s.closeRelease
		}
		_ = s.Conn.Close()
	})
	return nil
}

func (s *postgresDriverSocket) blockRead() error { var b [1]byte; _, err := s.Read(b[:]); return err }

type postgresDriverFakeConn struct {
	calls    atomic.Int32
	commits  atomic.Int32
	exec     func(context.Context, string, []driver.NamedValue) (driver.Result, error)
	query    func(context.Context, string, []driver.NamedValue) (driver.Rows, error)
	prepare  func(context.Context, string) (driver.Stmt, error)
	begin    func(context.Context, driver.TxOptions) (driver.Tx, error)
	ping     func(context.Context) error
	reset    func(context.Context) error
	terminal func() error
	closeFn  func() error
	cancelFn func(context.Context) error
	cancels  atomic.Int32
}

func (c *postgresDriverFakeConn) CancelContext(ctx context.Context) error {
	c.cancels.Add(1)
	if c.cancelFn != nil {
		return c.cancelFn(ctx)
	}
	return nil
}

func (c *postgresDriverFakeConn) Prepare(query string) (driver.Stmt, error) {
	return c.PrepareContext(context.Background(), query)
}
func (c *postgresDriverFakeConn) PrepareContext(ctx context.Context, query string) (driver.Stmt, error) {
	c.calls.Add(1)
	if c.prepare != nil {
		return c.prepare(ctx, query)
	}
	return &postgresDriverLegacyStmt{}, nil
}
func (c *postgresDriverFakeConn) Close() error {
	if c.closeFn != nil {
		return c.closeFn()
	}
	return nil
}
func (c *postgresDriverFakeConn) Begin() (driver.Tx, error) {
	return c.BeginTx(context.Background(), driver.TxOptions{})
}
func (c *postgresDriverFakeConn) BeginTx(ctx context.Context, opts driver.TxOptions) (driver.Tx, error) {
	c.calls.Add(1)
	if ctx.Done() != nil {
		return nil, errors.New("inner transaction received a second cancellation owner")
	}
	if c.begin != nil {
		return c.begin(ctx, opts)
	}
	return &postgresDriverFakeTx{conn: c}, nil
}
func (c *postgresDriverFakeConn) ExecContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	c.calls.Add(1)
	if c.exec != nil {
		return c.exec(ctx, query, args)
	}
	return driver.RowsAffected(1), nil
}
func (c *postgresDriverFakeConn) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	c.calls.Add(1)
	if c.query != nil {
		return c.query(ctx, query, args)
	}
	return &postgresDriverFakeRows{}, nil
}
func (c *postgresDriverFakeConn) Ping(ctx context.Context) error {
	c.calls.Add(1)
	if c.ping != nil {
		return c.ping(ctx)
	}
	return nil
}
func (c *postgresDriverFakeConn) ResetSession(ctx context.Context) error {
	if c.reset != nil {
		return c.reset(ctx)
	}
	return nil
}
func (*postgresDriverFakeConn) IsValid() bool { return true }

type postgresDriverFakeTx struct{ conn *postgresDriverFakeConn }

func (tx *postgresDriverFakeTx) Commit() error {
	tx.conn.commits.Add(1)
	if tx.conn.terminal != nil {
		return tx.conn.terminal()
	}
	return nil
}
func (tx *postgresDriverFakeTx) Rollback() error {
	if tx.conn.terminal != nil {
		return tx.conn.terminal()
	}
	return nil
}

type postgresDriverFakeRows struct {
	next    func([]driver.Value) error
	nextSet func() error
	closeFn func() error
	hasNext bool
	closes  atomic.Int32
}

func (*postgresDriverFakeRows) Columns() []string { return []string{"synthetic"} }
func (r *postgresDriverFakeRows) Close() error {
	r.closes.Add(1)
	if r.closeFn != nil {
		return r.closeFn()
	}
	return nil
}
func (r *postgresDriverFakeRows) Next(dest []driver.Value) error {
	if r.next != nil {
		return r.next(dest)
	}
	return io.EOF
}
func (r *postgresDriverFakeRows) HasNextResultSet() bool { return r.hasNext }
func (r *postgresDriverFakeRows) NextResultSet() error {
	if r.nextSet != nil {
		return r.nextSet()
	}
	return io.EOF
}
func (*postgresDriverFakeRows) ColumnTypeScanType(int) reflect.Type               { return reflect.TypeOf(int64(0)) }
func (*postgresDriverFakeRows) ColumnTypeDatabaseTypeName(int) string             { return "INT8" }
func (*postgresDriverFakeRows) ColumnTypeLength(int) (int64, bool)                { return 32, true }
func (*postgresDriverFakeRows) ColumnTypePrecisionScale(int) (int64, int64, bool) { return 12, 2, true }

type postgresDriverLegacyStmt struct {
	exec      func([]driver.Value) (driver.Result, error)
	query     func([]driver.Value) (driver.Rows, error)
	closeFn   func() error
	execCalls atomic.Int32
	closes    atomic.Int32
}

func (s *postgresDriverLegacyStmt) Close() error {
	s.closes.Add(1)
	if s.closeFn != nil {
		return s.closeFn()
	}
	return nil
}
func (*postgresDriverLegacyStmt) NumInput() int { return -1 }
func (s *postgresDriverLegacyStmt) Exec(args []driver.Value) (driver.Result, error) {
	s.execCalls.Add(1)
	if s.exec != nil {
		return s.exec(args)
	}
	return driver.RowsAffected(1), nil
}
func (s *postgresDriverLegacyStmt) Query(args []driver.Value) (driver.Rows, error) {
	if s.query != nil {
		return s.query(args)
	}
	return &postgresDriverFakeRows{}, nil
}

type postgresDriverContextStmt struct{ *postgresDriverLegacyStmt }

func (s *postgresDriverContextStmt) ExecContext(ctx context.Context, args []driver.NamedValue) (driver.Result, error) {
	if ctx.Done() != nil {
		return nil, errors.New("inner statement received cancellation owner")
	}
	values := make([]driver.Value, len(args))
	for i, v := range args {
		values[i] = v.Value
	}
	return s.Exec(values)
}
func (s *postgresDriverContextStmt) QueryContext(ctx context.Context, args []driver.NamedValue) (driver.Rows, error) {
	if ctx.Done() != nil {
		return nil, errors.New("inner statement received cancellation owner")
	}
	values := make([]driver.Value, len(args))
	for i, v := range args {
		values[i] = v.Value
	}
	return s.Query(values)
}

type postgresDriverFakeConnector struct{ factory func() driver.Conn }

func (c *postgresDriverFakeConnector) Connect(context.Context) (driver.Conn, error) {
	return c.factory(), nil
}
func (c *postgresDriverFakeConnector) Driver() driver.Driver {
	return postgresDriverFakeDriver{connector: c}
}

type postgresDriverFakeDriver struct{ connector *postgresDriverFakeConnector }

func (d postgresDriverFakeDriver) Open(string) (driver.Conn, error) {
	return d.connector.factory(), nil
}

func awaitPostgresDriverSignal(t *testing.T, signal <-chan struct{}, label string) {
	t.Helper()
	select {
	case <-signal:
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for %s", label)
	}
}

func awaitPostgresDriverError(t *testing.T, result <-chan error) error {
	t.Helper()
	select {
	case err := <-result:
		return err
	case <-time.After(2 * time.Second):
		t.Fatal("synthetic driver operation did not finish")
		return nil
	}
}

func assertPostgresDriverContextError(t *testing.T, err, want error) {
	t.Helper()
	if !errors.Is(err, want) || errors.Is(err, driver.ErrBadConn) {
		t.Fatal("adapter lost cancellation cause or exposed an unsafe retry error")
	}
}

func assertPostgresDriverCancellationWinsBeforeReturn(t *testing.T, h *postgresDriverHarness, entered <-chan struct{}, release chan struct{}, operation func(context.Context) error) {
	t.Helper()
	h.socket.closeEntered = make(chan struct{})
	var releaseOnce sync.Once
	t.Cleanup(func() { releaseOnce.Do(func() { close(release) }) })
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := make(chan error, 1)
	go func() { result <- operation(ctx) }()
	awaitPostgresDriverSignal(t, entered, "delegate before successful return")
	cancel()
	awaitPostgresDriverSignal(t, h.socket.closeEntered, "cancellation wins before delegate return")
	releaseOnce.Do(func() { close(release) })
	assertPostgresDriverContextError(t, awaitPostgresDriverError(t, result), context.Canceled)
}
