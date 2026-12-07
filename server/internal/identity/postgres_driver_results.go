package identity

import (
	"context"
	"database/sql/driver"
	"io"
	"reflect"
	"sync"
)

type postgresStmt struct {
	inner driver.Stmt
	owner *postgresSocketOwner
}

func (s *postgresStmt) Close() error {
	if err := s.owner.admit(context.Background()); err != nil {
		// A poisoned COPY/statement Close may flush protocol data. Finish the
		// abort before allowing only terminal cleanup on the closed socket.
		cause := s.owner.joinAbort()
		_ = s.inner.Close()
		if cause != nil {
			return cause
		}
		return err
	}
	err := s.inner.Close()
	if cause := s.owner.joinAbort(); cause != nil {
		return cause
	}
	return err
}

func (s *postgresStmt) NumInput() int { return s.inner.NumInput() }

func (s *postgresStmt) Exec(args []driver.Value) (driver.Result, error) {
	return s.ExecContext(context.Background(), postgresNamedValues(args))
}

func (s *postgresStmt) ExecContext(ctx context.Context, args []driver.NamedValue) (driver.Result, error) {
	guard, err := startPostgresOperation(ctx, s.owner)
	if err != nil {
		return nil, err
	}
	var result driver.Result
	if executor, ok := s.inner.(driver.StmtExecContext); ok {
		if err := guard.admit(); err != nil {
			return nil, err
		}
		result, err = executor.ExecContext(guard.innerContext(), args)
	} else {
		// pq COPY statements are legacy driver.Stmt values. Keep their normal
		// conversion/flush behavior inside the same cancellation guard.
		var values []driver.Value
		values, err = postgresValues(args)
		if err == nil {
			if err := guard.admit(); err != nil {
				return nil, err
			}
			result, err = s.inner.Exec(values)
		}
	}
	if guardErr := guard.finish(); guardErr != nil {
		return nil, guardErr
	}
	return result, err
}

func (s *postgresStmt) Query(args []driver.Value) (driver.Rows, error) {
	return s.QueryContext(context.Background(), postgresNamedValues(args))
}

func (s *postgresStmt) QueryContext(ctx context.Context, args []driver.NamedValue) (driver.Rows, error) {
	guard, err := startPostgresOperation(ctx, s.owner)
	if err != nil {
		return nil, err
	}
	var rows driver.Rows
	if querier, ok := s.inner.(driver.StmtQueryContext); ok {
		if err := guard.admit(); err != nil {
			return nil, err
		}
		rows, err = querier.QueryContext(guard.innerContext(), args)
	} else {
		var values []driver.Value
		values, err = postgresValues(args)
		if err == nil {
			if err := guard.admit(); err != nil {
				return nil, err
			}
			rows, err = s.inner.Query(values)
		}
	}
	return postgresQueryResult(rows, err, guard)
}

func postgresQueryResult(rows driver.Rows, err error, guard *postgresOperationGuard) (driver.Rows, error) {
	if err != nil {
		if guardErr := guard.finish(); guardErr != nil {
			return nil, guardErr
		}
		return nil, err
	}
	if guard.ctx.Err() != nil || guard.owner.err() != nil {
		// A transaction or this query can have been canceled as rows arrived.
		// Join the abort before draining so no blocked Close outlives cancellation.
		cause := guard.finish()
		_ = rows.Close()
		return nil, cause
	}
	// Query success transfers the guard, rather than completing it: reading and
	// draining rows still perform I/O after QueryContext has returned.
	return &postgresRows{inner: rows, guard: guard}, nil
}

type postgresRows struct {
	inner     driver.Rows
	guard     *postgresOperationGuard
	mu        sync.Mutex
	closed    bool
	closeOnce sync.Once
	closeErr  error
}

func (r *postgresRows) Columns() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.inner.Columns()
}

func (r *postgresRows) Close() error {
	r.closeOnce.Do(func() {
		r.mu.Lock()
		r.closed = true
		admissionErr := r.guard.owner.admit(r.guard.ctx)
		if admissionErr == nil {
			r.closeErr = r.inner.Close()
		}
		r.mu.Unlock()
		// The callback only needs the socket owner. Still join outside the rows
		// serialization lock so completing a guard never depends on that lock.
		if err := r.guard.finish(); err != nil {
			r.closeErr = err
		} else if admissionErr != nil {
			r.closeErr = admissionErr
		}
		if admissionErr != nil {
			// No drain may start on a poisoned socket before abort completion.
			// Metadata calls still serialize with this terminal cleanup.
			r.mu.Lock()
			_ = r.inner.Close()
			r.mu.Unlock()
		}
	})
	return r.closeErr
}

func (r *postgresRows) Next(values []driver.Value) error {
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return io.EOF
	}
	err := r.guard.owner.admit(r.guard.ctx)
	if err == nil {
		err = r.inner.Next(values)
	}
	r.mu.Unlock()
	if r.guard.ctx.Err() != nil || r.guard.owner.err() != nil {
		return r.guard.finish()
	}
	// EOF can separate result sets. database/sql calls Close on actual final
	// completion, keeping the guard alive through that call and its drain.
	return err
}

func (r *postgresRows) HasNextResultSet() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	next, ok := r.inner.(driver.RowsNextResultSet)
	return !r.closed && ok && next.HasNextResultSet()
}

func (r *postgresRows) NextResultSet() error {
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return io.EOF
	}
	next, ok := r.inner.(driver.RowsNextResultSet)
	if !ok {
		r.mu.Unlock()
		return io.EOF
	}
	err := r.guard.owner.admit(r.guard.ctx)
	if err == nil {
		err = next.NextResultSet()
	}
	r.mu.Unlock()
	if r.guard.ctx.Err() != nil || r.guard.owner.err() != nil {
		return r.guard.finish()
	}
	return err
}

func (r *postgresRows) ColumnTypeScanType(index int) reflect.Type {
	r.mu.Lock()
	defer r.mu.Unlock()
	if typed, ok := r.inner.(driver.RowsColumnTypeScanType); ok {
		return typed.ColumnTypeScanType(index)
	}
	return reflect.TypeFor[any]()
}

func (r *postgresRows) ColumnTypeDatabaseTypeName(index int) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if typed, ok := r.inner.(driver.RowsColumnTypeDatabaseTypeName); ok {
		return typed.ColumnTypeDatabaseTypeName(index)
	}
	return ""
}

func (r *postgresRows) ColumnTypeLength(index int) (int64, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if typed, ok := r.inner.(driver.RowsColumnTypeLength); ok {
		return typed.ColumnTypeLength(index)
	}
	return 0, false
}

func (r *postgresRows) ColumnTypePrecisionScale(index int) (int64, int64, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if typed, ok := r.inner.(driver.RowsColumnTypePrecisionScale); ok {
		return typed.ColumnTypePrecisionScale(index)
	}
	return 0, 0, false
}

type postgresTx struct {
	inner driver.Tx
	guard *postgresOperationGuard
}

func (t *postgresTx) Commit() error {
	if err := t.guard.admit(); err != nil {
		return err
	}
	err := t.inner.Commit()
	if guardErr := t.guard.finish(); guardErr != nil {
		return guardErr
	}
	return err
}

func (t *postgresTx) Rollback() error {
	if err := t.guard.admit(); err != nil {
		return err
	}
	err := t.inner.Rollback()
	if guardErr := t.guard.finish(); guardErr != nil {
		return guardErr
	}
	return err
}

var (
	_ driver.Stmt                           = (*postgresStmt)(nil)
	_ driver.StmtExecContext                = (*postgresStmt)(nil)
	_ driver.StmtQueryContext               = (*postgresStmt)(nil)
	_ driver.RowsNextResultSet              = (*postgresRows)(nil)
	_ driver.RowsColumnTypeScanType         = (*postgresRows)(nil)
	_ driver.RowsColumnTypeDatabaseTypeName = (*postgresRows)(nil)
	_ driver.RowsColumnTypeLength           = (*postgresRows)(nil)
	_ driver.RowsColumnTypePrecisionScale   = (*postgresRows)(nil)
)
