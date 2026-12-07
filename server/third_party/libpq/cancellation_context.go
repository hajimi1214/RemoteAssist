// SPDX-License-Identifier: Apache-2.0

package pq

import (
	"context"
	"errors"
	"net"
	"sync"
	"time"
)

// CancelContext sends this physical connection's CancelRequest without touching
// its main socket. Callers must supply a finite deadline and exclusively own
// connection cancellation. The dialer must honor DialContext, and its sockets
// must honor net.Conn's deadline and Close contracts.
//
// Unlike pq's internal watcher, this project-specific hook bounds the complete
// auxiliary lifetime, including TLS, packet transmission, and the EOF drain.
func (cn *conn) CancelContext(ctx context.Context) (err error) {
	if ctx == nil {
		return errors.New("pq: cancellation requires a context")
	}
	deadline, ok := ctx.Deadline()
	if !ok {
		return errors.New("pq: cancellation requires a finite deadline")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if !time.Now().Before(deadline) {
		return context.DeadlineExceeded
	}
	dialer, ok := cn.dialer.(DialerContext)
	if !ok {
		return errors.New("pq: cancellation requires a context-aware dialer")
	}

	scope := &cancelContextDialer{ctx: ctx, deadline: deadline, dialer: dialer}
	defer func() {
		scope.close()
		if cause := ctx.Err(); cause != nil {
			err = errors.Join(cause, err)
		}
	}()
	options := make(values, len(cn.opts))
	for key, value := range cn.opts {
		options[key] = value
	}
	// A fresh conn owns only immutable cancellation data. In particular, never
	// copy the live conn's mutexes, scratch buffer, transaction state or socket.
	temporary := conn{
		opts:      options,
		dialer:    scope,
		processID: cn.processID,
		secretKey: cn.secretKey,
	}
	return temporary.cancel(ctx)
}

// The scope owns even a socket returned alongside an error, or one for which
// pq.dial's subsequent SetDeadline fails before cancel can defer its Close.
type cancelContextDialer struct {
	ctx      context.Context
	deadline time.Time
	dialer   DialerContext
	mu       sync.Mutex
	sockets  []*cancelContextConn
}

func (d *cancelContextDialer) Dial(network, address string) (net.Conn, error) {
	return d.DialContext(d.ctx, network, address)
}

func (d *cancelContextDialer) DialTimeout(network, address string, timeout time.Duration) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(d.ctx, timeout)
	defer cancel()
	return d.DialContext(ctx, network, address)
}

func (d *cancelContextDialer) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	if err := d.ctx.Err(); err != nil {
		return nil, err
	}
	raw, err := d.dialer.DialContext(ctx, network, address)
	if err != nil {
		if raw != nil {
			_ = raw.Close()
		}
		return nil, err
	}
	if raw == nil {
		return nil, errors.New("pq: cancellation dialer returned no connection")
	}
	deadline := d.deadline
	if earlier, ok := ctx.Deadline(); ok {
		deadline = earlierCancelDeadline(deadline, earlier)
	}
	// pq.dial cancels its temporary connect_timeout child when dialing returns.
	// Bind socket lifetime to the original hook context, never that child.
	bounded, err := newCancelContextConn(d.ctx, raw, deadline)
	if err != nil {
		return nil, err
	}
	d.mu.Lock()
	d.sockets = append(d.sockets, bounded)
	d.mu.Unlock()
	if err := d.ctx.Err(); err != nil {
		_ = bounded.Close()
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		_ = bounded.Close()
		return nil, err
	}
	return bounded, nil
}

func (d *cancelContextDialer) close() {
	d.mu.Lock()
	sockets := append([]*cancelContextConn(nil), d.sockets...)
	d.mu.Unlock()
	for _, socket := range sockets {
		_ = socket.Close()
	}
}

type cancelContextConn struct {
	net.Conn
	deadlineMu    sync.Mutex
	readDeadline  time.Time
	writeDeadline time.Time
	stop          func() bool
	callbackDone  chan struct{}
	rawOnce       sync.Once
	rawErr        error
	closeOnce     sync.Once
}

func newCancelContextConn(ctx context.Context, raw net.Conn, deadline time.Time) (*cancelContextConn, error) {
	bounded := &cancelContextConn{
		Conn:          raw,
		readDeadline:  deadline,
		writeDeadline: deadline,
		callbackDone:  make(chan struct{}),
	}
	bounded.stop = context.AfterFunc(ctx, func() {
		defer close(bounded.callbackDone)
		// Calling bounded.Close here would wait for this callback itself.
		bounded.closeRaw()
	})
	if err := bounded.SetDeadline(deadline); err != nil {
		return nil, err
	}
	return bounded, nil
}

func earlierCancelDeadline(current, requested time.Time) time.Time {
	if !requested.IsZero() && requested.Before(current) {
		return requested
	}
	return current
}

func (c *cancelContextConn) SetDeadline(deadline time.Time) error {
	c.deadlineMu.Lock()
	c.readDeadline = earlierCancelDeadline(c.readDeadline, deadline)
	c.writeDeadline = earlierCancelDeadline(c.writeDeadline, deadline)
	var err error
	if c.readDeadline.Equal(c.writeDeadline) {
		err = c.Conn.SetDeadline(c.readDeadline)
	} else {
		err = c.Conn.SetReadDeadline(c.readDeadline)
		if err == nil {
			err = c.Conn.SetWriteDeadline(c.writeDeadline)
		}
	}
	c.deadlineMu.Unlock()
	if err != nil {
		_ = c.Close()
	}
	return err
}

func (c *cancelContextConn) SetReadDeadline(deadline time.Time) error {
	c.deadlineMu.Lock()
	c.readDeadline = earlierCancelDeadline(c.readDeadline, deadline)
	err := c.Conn.SetReadDeadline(c.readDeadline)
	c.deadlineMu.Unlock()
	if err != nil {
		_ = c.Close()
	}
	return err
}

func (c *cancelContextConn) SetWriteDeadline(deadline time.Time) error {
	c.deadlineMu.Lock()
	c.writeDeadline = earlierCancelDeadline(c.writeDeadline, deadline)
	err := c.Conn.SetWriteDeadline(c.writeDeadline)
	c.deadlineMu.Unlock()
	if err != nil {
		_ = c.Close()
	}
	return err
}

func (c *cancelContextConn) closeRaw() {
	c.rawOnce.Do(func() { c.rawErr = c.Conn.Close() })
}

func (c *cancelContextConn) Close() error {
	c.closeOnce.Do(func() {
		c.closeRaw()
		if !c.stop() {
			<-c.callbackDone
		}
	})
	return c.rawErr
}
