package identity

import (
	"context"
	"database/sql/driver"
	"errors"
	"net"
	"sync"
	"time"

	"github.com/lib/pq"
)

// pq sends cancellation over another connection. If both paths lose traffic,
// that cannot interrupt the original read. Keep an owner for that exact socket.
type postgresConnector struct {
	dsn    string
	dialer pq.Dialer
}

func newPostgresConnector(dsn string) (*postgresConnector, error) {
	if _, err := pq.NewConnector(dsn); err != nil {
		return nil, err
	}
	return &postgresConnector{dsn: dsn}, nil
}

func (c *postgresConnector) Connect(ctx context.Context) (driver.Conn, error) {
	owner := &postgresSocketOwner{}
	guard, err := startPostgresOperation(ctx, owner)
	if err != nil {
		return nil, err
	}
	// The previous sql.Open/pq.Driver path parsed the DSN and current PG
	// environment for every physical connection. Keep that behavior and give
	// this Connect its own pq connector and socket-capture dialer.
	connector, err := pq.NewConnector(c.dsn)
	if err != nil {
		if guardErr := guard.finish(); guardErr != nil {
			return nil, guardErr
		}
		return nil, err
	}
	dialer := c.dialer
	if dialer == nil {
		dialer = postgresNetDialer{}
	}
	connector.Dialer(&postgresCaptureDialer{owner: owner, dialer: dialer})
	if err := guard.admit(); err != nil {
		return nil, err
	}
	inner, connectErr := connector.Connect(ctx)
	if guardErr := guard.finish(); guardErr != nil {
		// pq can return a typed-nil *conn inside driver.Conn on failure. The
		// owner already closed a late socket; only a successful Connect is usable.
		if connectErr == nil && inner != nil {
			_ = inner.Close()
		}
		return nil, guardErr
	}
	if connectErr != nil {
		_ = owner.close()
		return nil, connectErr
	}
	hook, ok := inner.(postgresCancelHook)
	if !ok {
		_ = owner.close()
		_ = inner.Close()
		return nil, errors.New("PostgreSQL driver does not support bounded cancellation")
	}
	if err := owner.ready(hook); err != nil {
		_ = owner.close()
		_ = inner.Close()
		return nil, err
	}
	return &postgresConn{inner: inner, owner: owner}, nil
}

func (*postgresConnector) Driver() driver.Driver { return postgresDriver{} }

type postgresDriver struct{}

func (postgresDriver) Open(dsn string) (driver.Conn, error) {
	connector, err := newPostgresConnector(dsn)
	if err != nil {
		return nil, err
	}
	return connector.Connect(context.Background())
}

func (postgresDriver) OpenConnector(dsn string) (driver.Connector, error) {
	return newPostgresConnector(dsn)
}

type postgresNetDialer struct{}

func (postgresNetDialer) Dial(network, address string) (net.Conn, error) {
	return net.Dial(network, address)
}

func (postgresNetDialer) DialTimeout(network, address string, timeout time.Duration) (net.Conn, error) {
	return net.DialTimeout(network, address, timeout)
}

func (postgresNetDialer) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	return (&net.Dialer{}).DialContext(ctx, network, address)
}

type postgresCaptureDialer struct {
	owner  *postgresSocketOwner
	dialer pq.Dialer
}

func (d *postgresCaptureDialer) capture(conn net.Conn, err error) (net.Conn, error) {
	if err != nil {
		if conn != nil {
			_ = conn.Close()
		}
		return nil, err
	}
	if conn == nil {
		return nil, errors.New("PostgreSQL dialer returned no connection")
	}
	if err := d.owner.publish(conn); err != nil {
		return nil, err
	}
	return conn, nil
}

func (d *postgresCaptureDialer) Dial(network, address string) (net.Conn, error) {
	return d.capture(d.dialer.Dial(network, address))
}

func (d *postgresCaptureDialer) DialTimeout(network, address string, timeout time.Duration) (net.Conn, error) {
	return d.capture(d.dialer.DialTimeout(network, address, timeout))
}

func (d *postgresCaptureDialer) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	if dialer, ok := d.dialer.(pq.DialerContext); ok {
		return d.capture(dialer.DialContext(ctx, network, address))
	}
	// Preserve pq's legacy opening compatibility, but do not disguise a legacy
	// dialer as a context-capable auxiliary dialer for the new cancellation hook.
	if !d.owner.opening() {
		return nil, errors.New("PostgreSQL cancellation requires a context-aware dialer")
	}
	if deadline, ok := ctx.Deadline(); ok {
		return d.capture(d.dialer.DialTimeout(network, address, time.Until(deadline)))
	}
	return d.capture(d.dialer.Dial(network, address))
}

const postgresCancelGrace = time.Second

type postgresCancelHook interface {
	CancelContext(context.Context) error
}

type postgresSocketOwner struct {
	mu        sync.Mutex
	primary   net.Conn
	closed    bool
	poisoned  bool
	cause     error
	cancel    postgresCancelHook
	abortDone chan struct{}
	closeOnce sync.Once
	closeErr  error
}

func (o *postgresSocketOwner) publish(conn net.Conn) error {
	o.mu.Lock()
	if o.closed || (o.poisoned && (o.primary == nil || o.abortDone == nil || o.cancel == nil)) {
		cause := o.cause
		o.mu.Unlock()
		_ = conn.Close()
		if cause != nil {
			return cause
		}
		return net.ErrClosed
	}
	if o.primary == nil {
		o.primary = conn
	} else if !o.poisoned || o.abortDone == nil {
		o.mu.Unlock()
		_ = conn.Close()
		return errors.New("PostgreSQL auxiliary connection has no cancellation owner")
	}
	// Only the explicit abort may dial an auxiliary after poison. It must
	// never replace the immutable primary, and pq owns its complete lifetime.
	o.mu.Unlock()
	return nil
}

func (o *postgresSocketOwner) ready(hook postgresCancelHook) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.closed || o.poisoned {
		if o.cause != nil {
			return o.cause
		}
		return net.ErrClosed
	}
	if hook == nil || o.primary == nil {
		return errors.New("PostgreSQL connection has no bounded cancellation hook or primary socket")
	}
	if o.cancel != nil {
		return errors.New("PostgreSQL cancellation hook is already published")
	}
	o.cancel = hook
	return nil
}

func (o *postgresSocketOwner) opening() bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.cancel == nil && !o.closed && !o.poisoned
}

// Admission and poison linearize under one lock. Once admitted, a delegate is
// in flight even if scheduling delays its first write until cancellation wins.
// The caller must finish its guard after rejection; this method never joins or
// performs I/O, so retained rows can check it under their serialization lock.
func (o *postgresSocketOwner) admit(ctx context.Context) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	if o.cause != nil {
		return o.cause
	}
	if o.poisoned || o.closed {
		return net.ErrClosed
	}
	return nil
}

func (o *postgresSocketOwner) abort(cause error) {
	o.mu.Lock()
	if o.cause == nil {
		o.cause = cause
	}
	o.poisoned = true
	if done := o.abortDone; done != nil {
		o.mu.Unlock()
		<-done
		return
	}
	done := make(chan struct{})
	o.abortDone = done
	hook := o.cancel
	if o.closed {
		hook = nil // A normal Close never starts a new graceful request.
	}
	o.mu.Unlock()
	defer func() {
		_ = o.closePrimary()
		close(done)
	}()
	if hook != nil {
		// The caller is already canceled. One independent grace budget is
		// shared by all overlapping guards, followed by mandatory raw Close.
		ctx, cancel := context.WithTimeout(context.Background(), postgresCancelGrace)
		defer cancel()
		_ = hook.CancelContext(ctx)
	}
}

func (o *postgresSocketOwner) close() error {
	err := o.closePrimary()
	_ = o.joinAbort()
	return err
}

func (o *postgresSocketOwner) closePrimary() error {
	o.mu.Lock()
	o.closed = true
	conn := o.primary
	o.mu.Unlock()
	if conn != nil {
		o.closeOnce.Do(func() { o.closeErr = conn.Close() })
		return o.closeErr
	}
	return nil
}

// Capture cause and completion atomically. An abort that starts after this
// snapshot is ordered after this join; an observed cause always has a joined
// graceful request and final primary Close before the result is handed back.
func (o *postgresSocketOwner) joinAbort() error {
	o.mu.Lock()
	done, cause := o.abortDone, o.cause
	o.mu.Unlock()
	if done != nil {
		<-done
	}
	return cause
}

func (o *postgresSocketOwner) err() error {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.cause
}

func (o *postgresSocketOwner) valid() bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	return !o.closed && !o.poisoned
}

type postgresOperationGuard struct {
	ctx          context.Context
	owner        *postgresSocketOwner
	mu           sync.Mutex
	complete     bool
	cause        error
	stop         func() bool
	callbackDone chan struct{}
	finishOnce   sync.Once
	finishErr    error
}

func startPostgresOperation(ctx context.Context, owner *postgresSocketOwner) (*postgresOperationGuard, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !owner.valid() {
		return nil, driver.ErrBadConn // No operation has reached the driver yet.
	}
	guard := &postgresOperationGuard{ctx: ctx, owner: owner, callbackDone: make(chan struct{})}
	guard.stop = context.AfterFunc(ctx, func() {
		defer close(guard.callbackDone)
		guard.mu.Lock()
		abort := !guard.complete
		if abort {
			guard.complete = true
			guard.cause = ctx.Err()
		}
		guard.mu.Unlock()
		if abort {
			// Never acquire the driver/rows lock: its blocked Read needs Close.
			owner.abort(ctx.Err())
		}
	})
	return guard, nil
}

func (g *postgresOperationGuard) finish() error {
	g.finishOnce.Do(func() {
		g.mu.Lock()
		abort := false
		if !g.complete {
			g.complete = true
			g.cause = g.ctx.Err()
			abort = g.cause != nil
		}
		g.mu.Unlock()
		if abort {
			g.owner.abort(g.cause)
		}
		if !g.stop() {
			<-g.callbackDone
		}
		g.mu.Lock()
		g.finishErr = g.cause
		g.mu.Unlock()
		// A retained transaction can abort while this guard's own ctx is live.
		// Joining only our own callback would let a stale cancel reach a result
		// already handed back to database/sql.
		if ownerErr := g.owner.joinAbort(); g.finishErr == nil {
			g.finishErr = ownerErr
		}
	})
	return g.finishErr
}

func (g *postgresOperationGuard) admit() error {
	if err := g.owner.admit(g.ctx); err != nil {
		if cause := g.finish(); cause != nil {
			return cause
		}
		return err
	}
	return nil
}

// Established pq operations receive WithoutCancel only while this adapter
// guards the original context. Otherwise pq's statement finish can still wait
// for its own cancellation connection, even after the data socket was closed.
func (g *postgresOperationGuard) innerContext() context.Context {
	return context.WithoutCancel(g.ctx)
}
