package identity

import (
	"context"
	"database/sql/driver"
	"errors"
	"net"
	"sync"
)

type postgresConn struct {
	inner     driver.Conn
	owner     *postgresSocketOwner
	closeOnce sync.Once
	closeErr  error
}

func (c *postgresConn) Close() error {
	c.closeOnce.Do(func() {
		rawErr := c.owner.close()
		innerErr := c.inner.Close()
		// pq sends Terminate and closes again. A closed-socket error caused by
		// our deliberate raw-first close is expected; unrelated errors survive.
		if innerErr != nil && !errors.Is(innerErr, net.ErrClosed) {
			c.closeErr = innerErr
		} else if rawErr != nil && !errors.Is(rawErr, net.ErrClosed) {
			c.closeErr = rawErr
		}
	})
	return c.closeErr
}

func (c *postgresConn) Prepare(query string) (driver.Stmt, error) {
	return c.PrepareContext(context.Background(), query)
}

func (c *postgresConn) PrepareContext(ctx context.Context, query string) (driver.Stmt, error) {
	guard, err := startPostgresOperation(ctx, c.owner)
	if err != nil {
		return nil, err
	}
	if err := guard.admit(); err != nil {
		return nil, err
	}
	var inner driver.Stmt
	if preparer, ok := c.inner.(driver.ConnPrepareContext); ok {
		inner, err = preparer.PrepareContext(guard.innerContext(), query)
	} else {
		inner, err = c.inner.Prepare(query)
	}
	if guardErr := guard.finish(); guardErr != nil {
		if err == nil && inner != nil {
			_ = inner.Close()
		}
		return nil, guardErr
	}
	if err != nil {
		return nil, err
	}
	return &postgresStmt{inner: inner, owner: c.owner}, nil
}

func (c *postgresConn) Begin() (driver.Tx, error) {
	return c.BeginTx(context.Background(), driver.TxOptions{})
}

func (c *postgresConn) BeginTx(ctx context.Context, opts driver.TxOptions) (driver.Tx, error) {
	guard, err := startPostgresOperation(ctx, c.owner)
	if err != nil {
		return nil, err
	}
	if err := guard.admit(); err != nil {
		return nil, err
	}
	var inner driver.Tx
	if beginner, ok := c.inner.(driver.ConnBeginTx); ok {
		inner, err = beginner.BeginTx(guard.innerContext(), opts)
	} else if opts.Isolation != 0 || opts.ReadOnly {
		err = errors.New("PostgreSQL connection does not support these transaction options")
	} else {
		inner, err = c.inner.Begin()
	}
	if err != nil {
		if guardErr := guard.finish(); guardErr != nil {
			return nil, guardErr
		}
		return nil, err
	}
	if guard.ctx.Err() != nil || guard.owner.err() != nil {
		// BEGIN can return success after cancellation already closed its socket.
		// Join that abort and discard the transaction with the poisoned owner;
		// issuing a graceful ROLLBACK would add I/O on an unusable connection.
		return nil, guard.finish()
	}
	// Keep the caller's BeginTx context alive through terminal I/O. database/sql
	// creates and cancels a different child before Commit, after this returns.
	return &postgresTx{inner: inner, guard: guard}, nil
}

func (c *postgresConn) Ping(ctx context.Context) error {
	guard, err := startPostgresOperation(ctx, c.owner)
	if err != nil {
		return err
	}
	if err := guard.admit(); err != nil {
		return err
	}
	if pinger, ok := c.inner.(driver.Pinger); ok {
		err = pinger.Ping(guard.innerContext())
	}
	if guardErr := guard.finish(); guardErr != nil {
		return guardErr
	}
	return err
}

func (c *postgresConn) Exec(query string, args []driver.Value) (driver.Result, error) {
	return c.ExecContext(context.Background(), query, postgresNamedValues(args))
}

func (c *postgresConn) ExecContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	guard, err := startPostgresOperation(ctx, c.owner)
	if err != nil {
		return nil, err
	}
	var result driver.Result
	if executor, ok := c.inner.(driver.ExecerContext); ok {
		if err := guard.admit(); err != nil {
			return nil, err
		}
		result, err = executor.ExecContext(guard.innerContext(), query, args)
	} else if executor, ok := c.inner.(driver.Execer); ok {
		var values []driver.Value
		values, err = postgresValues(args)
		if err == nil {
			if err := guard.admit(); err != nil {
				return nil, err
			}
			result, err = executor.Exec(query, values)
		}
	} else {
		err = driver.ErrSkip
	}
	if guardErr := guard.finish(); guardErr != nil {
		return nil, guardErr
	}
	return result, err
}

func (c *postgresConn) Query(query string, args []driver.Value) (driver.Rows, error) {
	return c.QueryContext(context.Background(), query, postgresNamedValues(args))
}

func (c *postgresConn) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	guard, err := startPostgresOperation(ctx, c.owner)
	if err != nil {
		return nil, err
	}
	var rows driver.Rows
	if querier, ok := c.inner.(driver.QueryerContext); ok {
		if err := guard.admit(); err != nil {
			return nil, err
		}
		rows, err = querier.QueryContext(guard.innerContext(), query, args)
	} else if querier, ok := c.inner.(driver.Queryer); ok {
		var values []driver.Value
		values, err = postgresValues(args)
		if err == nil {
			if err := guard.admit(); err != nil {
				return nil, err
			}
			rows, err = querier.Query(query, values)
		}
	} else {
		err = driver.ErrSkip
	}
	return postgresQueryResult(rows, err, guard)
}

func (c *postgresConn) IsValid() bool {
	if !c.owner.valid() {
		return false
	}
	validator, ok := c.inner.(driver.Validator)
	return !ok || validator.IsValid()
}

func (c *postgresConn) ResetSession(ctx context.Context) error {
	guard, err := startPostgresOperation(ctx, c.owner)
	if err != nil {
		return err
	}
	if err := guard.admit(); err != nil {
		return err
	}
	if resetter, ok := c.inner.(driver.SessionResetter); ok {
		err = resetter.ResetSession(guard.innerContext())
	}
	if guardErr := guard.finish(); guardErr != nil {
		return guardErr
	}
	return err
}

func postgresNamedValues(values []driver.Value) []driver.NamedValue {
	named := make([]driver.NamedValue, len(values))
	for i, value := range values {
		named[i] = driver.NamedValue{Ordinal: i + 1, Value: value}
	}
	return named
}

func postgresValues(named []driver.NamedValue) ([]driver.Value, error) {
	values := make([]driver.Value, len(named))
	for i, value := range named {
		if value.Name != "" {
			return nil, errors.New("PostgreSQL legacy statement does not support named parameters")
		}
		values[i] = value.Value
	}
	return values, nil
}

var (
	_ driver.DriverContext      = postgresDriver{}
	_ driver.Connector          = (*postgresConnector)(nil)
	_ driver.Conn               = (*postgresConn)(nil)
	_ driver.ConnPrepareContext = (*postgresConn)(nil)
	_ driver.ConnBeginTx        = (*postgresConn)(nil)
	_ driver.ExecerContext      = (*postgresConn)(nil)
	_ driver.QueryerContext     = (*postgresConn)(nil)
	_ driver.Pinger             = (*postgresConn)(nil)
	_ driver.SessionResetter    = (*postgresConn)(nil)
	_ driver.Validator          = (*postgresConn)(nil)
)
