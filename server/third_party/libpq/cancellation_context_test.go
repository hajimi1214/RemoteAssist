// SPDX-License-Identifier: Apache-2.0

package pq

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/binary"
	"encoding/pem"
	"errors"
	"io"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// These controls call the actual hook, without identity or pq's default dialer.
// Synthetic target bytes are asserted only in memory and are never logged.
func TestCancelContextRejectsInvalidContextBeforeIO(t *testing.T) {
	canceled, stopCanceled := context.WithTimeout(context.Background(), time.Second)
	stopCanceled()
	expired, stopExpired := context.WithDeadline(context.Background(), time.Unix(0, 0))
	defer stopExpired()
	for _, test := range []struct {
		name string
		ctx  context.Context
		want error
	}{
		{"nil", nil, nil}, {"missing-deadline", context.Background(), nil},
		{"pre-canceled", canceled, context.Canceled}, {"expired", expired, context.DeadlineExceeded},
	} {
		t.Run(test.name, func(t *testing.T) {
			d := &cancelContextTestDialer{}
			cn := cancelContextTestPhysical(d)
			err := cn.CancelContext(test.ctx)
			if err == nil || (test.want != nil && !errors.Is(err, test.want)) {
				t.Fatal("P1: invalid context did not fail with the required cause")
			}
			if d.calls.Load() != 0 {
				t.Fatal("P1: invalid context reached network dialing")
			}
		})
	}
	legacy := &cancelContextTestLegacyDialer{}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if cancelContextTestPhysical(legacy).CancelContext(ctx) == nil || legacy.calls.Load() != 0 {
		t.Fatal("P1: unsupported legacy-only dialer was not rejected before I/O")
	}
}

func TestCancelContextSendsOwnedBackendCancel(t *testing.T) {
	for _, encrypted := range []bool{false, true} {
		name := "cleartext"
		if encrypted {
			name = "verified-tls-with-client-certificate"
		}
		t.Run(name, func(t *testing.T) {
			raw, peer := newCancelContextTestPipe(t)
			d := &cancelContextTestDialer{dial: func(context.Context) (net.Conn, error) { return raw, nil }}
			cn := cancelContextTestPhysical(d)
			var config *tls.Config
			if encrypted {
				config, cn.opts = cancelContextTestTLS(t, true)
			}
			original := cancelContextTestCopyValues(cn.opts)
			primary := &cancelContextTestUntouchedConn{}
			cn.c = primary
			peerResult := make(chan error, 1)
			go func() {
				var transport net.Conn = peer
				if encrypted {
					if err := cancelContextTestAcceptSSL(peer); err != nil {
						peerResult <- err
						return
					}
					secured := tls.Server(peer, config)
					if err := secured.Handshake(); err != nil {
						peerResult <- err
						return
					}
					if len(secured.ConnectionState().PeerCertificates) != 1 {
						peerResult <- errors.New("synthetic mutual TLS was not used")
						return
					}
					transport = secured
				}
				err := cancelContextTestReadPacket(transport, cn.processID, cn.secretKey)
				_ = peer.Close()
				peerResult <- err
			}()
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			if err := cn.CancelContext(ctx); err != nil {
				t.Fatal("P2: healthy genuine cancellation failed")
			}
			if err := awaitCancelContextTestError(t, peerResult); err != nil {
				t.Fatal("P2: genuine cancellation targeted the wrong synthetic backend")
			}
			if d.calls.Load() != 1 || raw.closes.Load() != 1 || primary.calls.Load() != 0 || !reflect.DeepEqual(cn.opts, original) {
				t.Fatal("P2/P12: cancellation changed options, primary ownership or auxiliary lifetime")
			}
		})
	}
}

func TestCancelContextBoundsDialAndClosesLateResults(t *testing.T) {
	for _, late := range []bool{false, true} {
		name := "cooperative-cancel"
		if late {
			name = "late-success-after-cancel"
		}
		t.Run(name, func(t *testing.T) {
			raw, _ := newCancelContextTestPipe(t)
			entered := make(chan struct{})
			d := &cancelContextTestDialer{dial: func(ctx context.Context) (net.Conn, error) {
				close(entered)
				<-ctx.Done()
				if late {
					return raw, nil
				}
				return nil, ctx.Err()
			}}
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			result := make(chan error, 1)
			go func() { result <- cancelContextTestPhysical(d).CancelContext(ctx) }()
			awaitCancelContextTestSignal(t, entered)
			cancel()
			if awaitCancelContextTestError(t, result) == nil {
				t.Fatal("P3: canceled dial returned success")
			}
			if late && raw.closes.Load() != 1 {
				t.Fatal("P3: late successful auxiliary escaped closure")
			}
			if raw.writes.Load() != 0 {
				t.Fatal("P3: late auxiliary emitted a packet")
			}
		})
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
	defer cancel()
	d := &cancelContextTestDialer{dial: func(ctx context.Context) (net.Conn, error) { <-ctx.Done(); return nil, ctx.Err() }}
	if !errors.Is(cancelContextTestPhysical(d).CancelContext(ctx), context.DeadlineExceeded) {
		t.Fatal("P3: dial deadline was not enforced")
	}
}

func TestCancelContextBoundsEveryNetworkStage(t *testing.T) {
	for _, timeout := range []string{"absent", "0", "9"} {
		for _, stage := range []string{"ssl-response", "tls-handshake", "packet-write", "eof-drain"} {
			for _, early := range []bool{false, true} {
				mode := "deadline"
				if early {
					mode = "early-cancel"
				}
				t.Run(timeout+"/"+stage+"/"+mode, func(t *testing.T) {
					raw, peer := newCancelContextTestPipe(t)
					entered, peerDone := make(chan struct{}), make(chan struct{})
					d := &cancelContextTestDialer{dial: func(context.Context) (net.Conn, error) { return raw, nil }}
					cn := cancelContextTestPhysical(d)
					if timeout != "absent" {
						cn.opts["connect_timeout"] = timeout
					}
					if stage == "ssl-response" || stage == "tls-handshake" {
						cn.opts["sslmode"] = "require"
						cn.opts["sslcert"] = filepath.Join(t.TempDir(), "absent-client.pem")
					}
					go func() {
						defer close(peerDone)
						defer peer.Close()
						var err error
						switch stage {
						case "ssl-response", "tls-handshake":
							err = cancelContextTestReadSSL(peer)
							if err == nil && stage == "tls-handshake" {
								_, err = peer.Write([]byte{'S'})
								if err == nil {
									var record [5]byte
									_, err = io.ReadFull(peer, record[:])
									if err == nil {
										_, err = io.CopyN(io.Discard, peer, int64(binary.BigEndian.Uint16(record[3:5])))
									}
								}
							}
						case "eof-drain":
							err = cancelContextTestReadPacket(peer, cn.processID, cn.secretKey)
						}
						if err != nil {
							return
						}
						close(entered)
						// The peer remains silent until the product closes its auxiliary.
						if stage == "packet-write" {
							<-raw.closed
							return
						}
						var one [1]byte
						_, _ = peer.Read(one[:])
					}()
					duration := 100 * time.Millisecond
					if early {
						duration = time.Second
					}
					ctx, cancel := context.WithTimeout(context.Background(), duration)
					defer cancel()
					result := make(chan error, 1)
					go func() { result <- cn.CancelContext(ctx) }()
					if stage == "packet-write" {
						// No peer reader exists at the write stage: net.Pipe blocks the
						// actual packet write without relying on a full TCP send buffer.
						awaitCancelContextTestSignal(t, raw.writeEntered)
					} else {
						awaitCancelContextTestSignal(t, entered)
					}
					if early {
						cancel()
					}
					if awaitCancelContextTestError(t, result) == nil {
						t.Fatal("P4-P7/P13: silent stage returned cancellation success")
					}
					if raw.closes.Load() != 1 {
						t.Fatal("P4-P7: auxiliary did not close exactly once before return")
					}
					awaitCancelContextTestSignal(t, peerDone)
					cap, _ := ctx.Deadline()
					for _, observed := range raw.deadlineSnapshot() {
						if observed.value.IsZero() || observed.value.After(cap) {
							t.Fatal("P8: pq widened or cleared the original hook deadline")
						}
					}
				})
			}
		}
	}
}

func TestCancelContextPreservesEarlierConnectDeadline(t *testing.T) {
	raw, peer := newCancelContextTestPipe(t)
	var dialDeadline time.Time
	d := &cancelContextTestDialer{dial: func(ctx context.Context) (net.Conn, error) {
		dialDeadline, _ = ctx.Deadline()
		return raw, nil
	}}
	cn := cancelContextTestPhysical(d)
	cn.opts["connect_timeout"] = "1"
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	peerDone := make(chan struct{})
	go func() {
		defer close(peerDone)
		_ = cancelContextTestReadPacket(peer, cn.processID, cn.secretKey)
		var b [1]byte
		_, _ = peer.Read(b[:])
	}()
	if cn.CancelContext(ctx) == nil {
		t.Fatal("P9: earlier connect deadline failed to interrupt EOF drain")
	}
	awaitCancelContextTestSignal(t, peerDone)
	deadlines := raw.deadlineSnapshot()
	if len(deadlines) < 2 || dialDeadline.IsZero() {
		t.Fatal("P9: pq post-dial deadline path was not exercised")
	}
	for _, observed := range deadlines {
		if observed.value.IsZero() || observed.value.After(dialDeadline) {
			t.Fatal("P9: earlier absolute dial deadline was widened after dialing")
		}
	}
	if ctx.Err() != nil {
		t.Fatal("P9: hook deadline won instead of the earlier connect deadline")
	}
}

func TestCancelContextClampsAllDeadlineOperations(t *testing.T) {
	raw, _ := newCancelContextTestPipe(t)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cap, _ := ctx.Deadline()
	bounded, err := newCancelContextConn(ctx, raw, cap)
	if err != nil {
		t.Fatal("P8: could not construct fork-owned deadline wrapper")
	}
	defer bounded.Close()
	readCap, writeCap := cap.Add(-time.Second), cap.Add(-500*time.Millisecond)
	if bounded.SetReadDeadline(readCap) != nil || bounded.SetReadDeadline(time.Time{}) != nil || bounded.SetReadDeadline(cap.Add(time.Hour)) != nil || bounded.SetWriteDeadline(writeCap) != nil || bounded.SetWriteDeadline(time.Time{}) != nil || bounded.SetWriteDeadline(cap.Add(time.Hour)) != nil || bounded.SetDeadline(time.Time{}) != nil || bounded.SetDeadline(cap.Add(time.Hour)) != nil {
		t.Fatal("P8: valid monotonic deadline operation failed")
	}
	seenRead, seenWrite := false, false
	for _, observed := range raw.deadlineSnapshot() {
		if observed.value.IsZero() || observed.value.After(cap) {
			t.Fatal("P8: zero/later deadline widened the hard cap")
		}
		switch observed.kind {
		case "read":
			if seenRead && observed.value.After(readCap) {
				t.Fatal("P8: a later operation widened an earlier read deadline")
			}
			if !observed.value.After(readCap) {
				seenRead = true
			}
		case "write":
			if seenWrite && observed.value.After(writeCap) {
				t.Fatal("P8: a later operation widened an earlier write deadline")
			}
			if !observed.value.After(writeCap) {
				seenWrite = true
			}
		case "all":
			if seenRead && observed.value.After(readCap) {
				t.Fatal("P8: SetDeadline widened an earlier read lane")
			}
		}
	}
	if !seenRead || !seenWrite {
		t.Fatal("P8: independent read/write deadline lanes were not exercised")
	}
}

func TestCancelContextTLSVerificationRejectsInvalidPeers(t *testing.T) {
	for _, reason := range []string{"hostname", "authority"} {
		t.Run(reason, func(t *testing.T) {
			raw, peer := newCancelContextTestPipe(t)
			config, options := cancelContextTestTLS(t, false)
			if reason == "hostname" {
				options["host"] = "192.0.2.1"
			} else {
				_, other := cancelContextTestTLS(t, false)
				options["sslrootcert"] = other["sslrootcert"]
			}
			d := &cancelContextTestDialer{dial: func(context.Context) (net.Conn, error) { return raw, nil }}
			cn := cancelContextTestPhysical(d)
			cn.opts = options
			peerDone := make(chan struct{})
			go func() {
				defer close(peerDone)
				defer peer.Close()
				if cancelContextTestAcceptSSL(peer) == nil {
					_ = tls.Server(peer, config).Handshake()
				}
			}()
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			if cn.CancelContext(ctx) == nil {
				t.Fatal("P5: invalid TLS peer was accepted by cancellation")
			}
			awaitCancelContextTestSignal(t, peerDone)
			if raw.closes.Load() != 1 {
				t.Fatal("P10: TLS verification failure leaked the auxiliary")
			}
		})
	}
}

func TestCancelContextClosesAuxiliaryOnSetupFailure(t *testing.T) {
	for _, phase := range []string{"dial-conn-and-error", "initial-deadline", "post-dial-deadline", "invalid-tls-mode"} {
		t.Run(phase, func(t *testing.T) {
			raw, _ := newCancelContextTestPipe(t)
			failure := errors.New("synthetic auxiliary setup failure")
			d := &cancelContextTestDialer{dial: func(context.Context) (net.Conn, error) {
				if phase == "dial-conn-and-error" {
					return raw, failure
				}
				return raw, nil
			}}
			cn := cancelContextTestPhysical(d)
			switch phase {
			case "initial-deadline":
				raw.failDeadline, raw.deadlineErr = 1, failure
			case "post-dial-deadline":
				cn.opts["connect_timeout"] = "4"
				raw.failDeadline, raw.deadlineErr = 2, failure
			case "invalid-tls-mode":
				cn.opts["sslmode"] = "synthetic-invalid"
			}
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			err := cn.CancelContext(ctx)
			if err == nil || (phase != "invalid-tls-mode" && !errors.Is(err, failure)) {
				t.Fatal("P10: setup failure lost its error")
			}
			if raw.closes.Load() != 1 || raw.writes.Load() != 0 {
				t.Fatal("P10: setup failure leaked an auxiliary or emitted a packet")
			}
		})
	}
}

func TestCancelContextJoinsCancellationBinding(t *testing.T) {
	raw, peer := newCancelContextTestPipe(t)
	raw.closeEntered, raw.closeRelease = make(chan struct{}), make(chan struct{})
	var release sync.Once
	t.Cleanup(func() { release.Do(func() { close(raw.closeRelease) }) })
	d := &cancelContextTestDialer{dial: func(context.Context) (net.Conn, error) { return raw, nil }}
	cn := cancelContextTestPhysical(d)
	packetRead := make(chan struct{})
	peerDone := make(chan struct{})
	go func() {
		defer close(peerDone)
		if cancelContextTestReadPacket(peer, cn.processID, cn.secretKey) == nil {
			close(packetRead)
		}
		var b [1]byte
		_, _ = peer.Read(b[:])
	}()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	result := make(chan error, 1)
	go func() { result <- cn.CancelContext(ctx) }()
	awaitCancelContextTestSignal(t, packetRead)
	cancel()
	awaitCancelContextTestSignal(t, raw.closeEntered)
	_ = peer.Close() // let the drain finish while the registered callback is held.
	awaitCancelContextTestSignal(t, raw.readExited)
	select {
	case <-result:
		t.Fatal("P11: hook returned before its active cancellation binding joined")
	case <-time.After(20 * time.Millisecond):
	}
	release.Do(func() { close(raw.closeRelease) })
	_ = awaitCancelContextTestError(t, result)
	awaitCancelContextTestSignal(t, peerDone)
	if raw.closes.Load() != 1 {
		t.Fatal("P11: cancellation raced auxiliary Close more than once")
	}
}

func TestCancelContextIgnoresTemporaryDialContextCancellation(t *testing.T) {
	raw, peer := newCancelContextTestPipe(t)
	var transient context.Context
	d := &cancelContextTestDialer{dial: func(ctx context.Context) (net.Conn, error) { transient = ctx; return raw, nil }}
	cn := cancelContextTestPhysical(d)
	config, options := cancelContextTestTLS(t, false)
	cn.opts = options
	cn.opts["connect_timeout"] = "2"
	peerResult := make(chan error, 1)
	go func() {
		if err := cancelContextTestReadSSL(peer); err != nil {
			peerResult <- err
			return
		}
		// SSLRequest only arrives after pq.dial has returned and canceled the
		// derived DialContext. The original hook context is still live.
		<-transient.Done()
		if _, err := peer.Write([]byte{'S'}); err != nil {
			peerResult <- err
			return
		}
		secured := tls.Server(peer, config)
		err := secured.Handshake()
		if err == nil {
			err = cancelContextTestReadPacket(secured, cn.processID, cn.secretKey)
		}
		_ = peer.Close()
		peerResult <- err
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if cn.CancelContext(ctx) != nil || awaitCancelContextTestError(t, peerResult) != nil || ctx.Err() != nil || transient.Err() != context.Canceled {
		t.Fatal("P13: temporary dial cancellation killed healthy TLS/packet/drain")
	}
	if raw.closes.Load() != 1 {
		t.Fatal("P13: healthy temporary-context control leaked its auxiliary")
	}
}

func TestCancelContextConcurrentCallsPreserveOptionsAndPrimary(t *testing.T) {
	const count = 12
	var peers sync.WaitGroup
	d := &cancelContextTestDialer{dial: func(context.Context) (net.Conn, error) {
		client, server := net.Pipe()
		peers.Add(1)
		go func() {
			defer peers.Done()
			defer server.Close()
			_ = server.SetDeadline(time.Now().Add(2 * time.Second))
			_ = cancelContextTestReadPacket(server, 731, 947)
		}()
		return client, nil
	}}
	cn := cancelContextTestPhysical(d)
	original := cancelContextTestCopyValues(cn.opts)
	primary := &cancelContextTestUntouchedConn{}
	cn.c = primary
	results := make(chan error, count)
	for i := 0; i < count; i++ {
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			results <- cn.CancelContext(ctx)
		}()
	}
	for i := 0; i < count; i++ {
		if awaitCancelContextTestError(t, results) != nil {
			t.Fatal("P12: independent direct cancellation call failed")
		}
	}
	peers.Wait()
	if !reflect.DeepEqual(cn.opts, original) || primary.calls.Load() != 0 || d.calls.Load() != count {
		t.Fatal("P12: concurrent hook calls mutated shared options or primary state")
	}
}

type cancelContextTestDialer struct {
	dial  func(context.Context) (net.Conn, error)
	calls atomic.Int32
}

func (d *cancelContextTestDialer) DialContext(ctx context.Context, _, _ string) (net.Conn, error) {
	d.calls.Add(1)
	if d.dial == nil {
		return nil, errors.New("unexpected synthetic dial")
	}
	return d.dial(ctx)
}
func (d *cancelContextTestDialer) Dial(string, string) (net.Conn, error) {
	return nil, errors.New("legacy dial unexpectedly used")
}
func (d *cancelContextTestDialer) DialTimeout(string, string, time.Duration) (net.Conn, error) {
	return nil, errors.New("legacy timeout dial unexpectedly used")
}

type cancelContextTestLegacyDialer struct{ calls atomic.Int32 }

func (d *cancelContextTestLegacyDialer) Dial(string, string) (net.Conn, error) {
	d.calls.Add(1)
	return nil, errors.New("unexpected legacy dial")
}
func (d *cancelContextTestLegacyDialer) DialTimeout(string, string, time.Duration) (net.Conn, error) {
	d.calls.Add(1)
	return nil, errors.New("unexpected legacy timeout")
}

func cancelContextTestPhysical(d Dialer) *conn {
	return &conn{dialer: d, opts: values{"host": "127.0.0.1", "port": "5432", "sslmode": "disable"}, processID: 731, secretKey: 947}
}

type cancelContextTestDeadline struct {
	kind  string
	value time.Time
}
type cancelContextTestConn struct {
	net.Conn
	closes, writes                   atomic.Int32
	closeOnce, writeOnce, readOnce   sync.Once
	writeEntered, readExited, closed chan struct{}
	closeEntered, closeRelease       chan struct{}
	mu                               sync.Mutex
	deadlines                        []cancelContextTestDeadline
	failDeadline                     int
	deadlineErr                      error
}

func newCancelContextTestPipe(t *testing.T) (*cancelContextTestConn, net.Conn) {
	t.Helper()
	client, peer := net.Pipe()
	raw := &cancelContextTestConn{Conn: client, writeEntered: make(chan struct{}), readExited: make(chan struct{}), closed: make(chan struct{})}
	t.Cleanup(func() { _ = client.Close(); _ = peer.Close() })
	return raw, peer
}
func (c *cancelContextTestConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	if err != nil {
		c.readOnce.Do(func() { close(c.readExited) })
	}
	return n, err
}
func (c *cancelContextTestConn) Write(p []byte) (int, error) {
	c.writes.Add(1)
	c.writeOnce.Do(func() { close(c.writeEntered) })
	return c.Conn.Write(p)
}
func (c *cancelContextTestConn) Close() error {
	c.closeOnce.Do(func() {
		c.closes.Add(1)
		if c.closeEntered != nil {
			close(c.closeEntered)
		}
		if c.closeRelease != nil {
			<-c.closeRelease
		}
		_ = c.Conn.Close()
		close(c.closed)
	})
	return nil
}
func (c *cancelContextTestConn) recordDeadline(kind string, value time.Time) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.deadlines = append(c.deadlines, cancelContextTestDeadline{kind, value})
	if c.failDeadline != 0 && len(c.deadlines) == c.failDeadline {
		return c.deadlineErr
	}
	return nil
}
func (c *cancelContextTestConn) SetDeadline(d time.Time) error {
	if err := c.recordDeadline("all", d); err != nil {
		return err
	}
	return c.Conn.SetDeadline(d)
}
func (c *cancelContextTestConn) SetReadDeadline(d time.Time) error {
	if err := c.recordDeadline("read", d); err != nil {
		return err
	}
	return c.Conn.SetReadDeadline(d)
}
func (c *cancelContextTestConn) SetWriteDeadline(d time.Time) error {
	if err := c.recordDeadline("write", d); err != nil {
		return err
	}
	return c.Conn.SetWriteDeadline(d)
}
func (c *cancelContextTestConn) deadlineSnapshot() []cancelContextTestDeadline {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]cancelContextTestDeadline(nil), c.deadlines...)
}

type cancelContextTestUntouchedConn struct {
	net.Conn
	calls atomic.Int32
}

func (c *cancelContextTestUntouchedConn) Close() error { c.calls.Add(1); return nil }
func (c *cancelContextTestUntouchedConn) Read([]byte) (int, error) {
	c.calls.Add(1)
	return 0, errors.New("primary read")
}
func (c *cancelContextTestUntouchedConn) Write([]byte) (int, error) {
	c.calls.Add(1)
	return 0, errors.New("primary write")
}

func cancelContextTestReadPacket(r io.Reader, pid, key int) error {
	var packet [16]byte
	if _, err := io.ReadFull(r, packet[:]); err != nil {
		return err
	}
	if binary.BigEndian.Uint32(packet[0:4]) != 16 || binary.BigEndian.Uint32(packet[4:8]) != 80877102 || binary.BigEndian.Uint32(packet[8:12]) != uint32(pid) || binary.BigEndian.Uint32(packet[12:16]) != uint32(key) {
		return errors.New("synthetic cancellation target mismatch")
	}
	return nil
}
func cancelContextTestReadSSL(r io.Reader) error {
	var packet [8]byte
	if _, err := io.ReadFull(r, packet[:]); err != nil {
		return err
	}
	if binary.BigEndian.Uint32(packet[:4]) != 8 || binary.BigEndian.Uint32(packet[4:]) != 80877103 {
		return errors.New("synthetic SSL negotiation mismatch")
	}
	return nil
}
func cancelContextTestAcceptSSL(c net.Conn) error {
	if err := cancelContextTestReadSSL(c); err != nil {
		return err
	}
	_, err := c.Write([]byte{'S'})
	return err
}
func awaitCancelContextTestSignal(t *testing.T, ch <-chan struct{}) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(3 * time.Second):
		t.Fatal("synthetic cancellation stage did not complete")
	}
}
func awaitCancelContextTestError(t *testing.T, ch <-chan error) error {
	t.Helper()
	select {
	case err := <-ch:
		return err
	case <-time.After(3 * time.Second):
		t.Fatal("bounded cancellation did not complete")
		return nil
	}
}
func cancelContextTestCopyValues(v values) values {
	clone := make(values, len(v))
	for k, x := range v {
		clone[k] = x
	}
	return clone
}

func cancelContextTestTLS(t *testing.T, mutual bool) (*tls.Config, values) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal("could not create synthetic TLS key")
	}
	now := time.Now()
	caTemplate := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "synthetic-cancel-ca"}, NotBefore: now.Add(-time.Hour), NotAfter: now.Add(time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature}
	caDER, err := x509.CreateCertificate(rand.Reader, caTemplate, caTemplate, &key.PublicKey, key)
	if err != nil {
		t.Fatal("could not create synthetic TLS authority")
	}
	ca, err := x509.ParseCertificate(caDER)
	if err != nil {
		t.Fatal("could not parse synthetic TLS authority")
	}
	makeLeaf := func(serial int64, client bool) tls.Certificate {
		usage := x509.ExtKeyUsageServerAuth
		if client {
			usage = x509.ExtKeyUsageClientAuth
		}
		template := &x509.Certificate{SerialNumber: big.NewInt(serial), Subject: pkix.Name{CommonName: "synthetic-cancel-leaf"}, IPAddresses: []net.IP{net.ParseIP("127.0.0.1")}, NotBefore: now.Add(-time.Hour), NotAfter: now.Add(time.Hour), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{usage}}
		der, err := x509.CreateCertificate(rand.Reader, template, ca, &key.PublicKey, key)
		if err != nil {
			t.Fatal("could not create synthetic TLS leaf")
		}
		return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
	}
	dir := t.TempDir()
	rootPath := filepath.Join(dir, "root.pem")
	if os.WriteFile(rootPath, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER}), 0600) != nil {
		t.Fatal("could not write synthetic TLS authority")
	}
	o := values{"host": "127.0.0.1", "port": "5432", "sslmode": "verify-full", "sslrootcert": rootPath, "sslcert": filepath.Join(dir, "absent-client.pem"), "sslkey": filepath.Join(dir, "absent-key.pem")}
	config := &tls.Config{Certificates: []tls.Certificate{makeLeaf(2, false)}, MinVersion: tls.VersionTLS12}
	if mutual {
		leaf := makeLeaf(3, true)
		clientPath, keyPath := filepath.Join(dir, "client.pem"), filepath.Join(dir, "client-key.pem")
		keyDER, err := x509.MarshalECPrivateKey(key)
		if err != nil {
			t.Fatal("could not encode synthetic client key")
		}
		if os.WriteFile(clientPath, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leaf.Certificate[0]}), 0600) != nil || os.WriteFile(keyPath, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}), 0600) != nil {
			t.Fatal("could not write synthetic client certificate")
		}
		o["sslcert"], o["sslkey"] = clientPath, keyPath
		pool := x509.NewCertPool()
		pool.AddCert(ca)
		config.ClientAuth, config.ClientCAs = tls.RequireAndVerifyClientCert, pool
	}
	return config, o
}
