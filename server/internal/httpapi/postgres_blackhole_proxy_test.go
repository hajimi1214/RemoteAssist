package httpapi

import (
	"context"
	"encoding/binary"
	"io"
	"net"
	"testing"
	"time"
)

// These are proxy controls over synthetic loopback bytes, not PostgreSQL or
// driver-cancellation acceptance. The real database case remains runner-only.
func TestPostgresBlackholeProxyForwardsDropsAndRecovers(t *testing.T) {
	upstream, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal("could not create synthetic proxy upstream")
	}
	t.Cleanup(func() { _ = upstream.Close() })
	proxy, err := newLoopbackBlackholeProxy(upstream.Addr().String())
	if err != nil {
		t.Fatal("could not create synthetic blackhole proxy")
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if err := proxy.Close(ctx); err != nil {
			t.Error("synthetic blackhole proxy did not clean up")
		}
	})
	var clients, servers []net.Conn
	for range 2 {
		client, server := connectBlackholeProxyControl(t, proxy, upstream)
		clients, servers = append(clients, client), append(servers, server)
		writeBlackholeControl(t, client, []byte("client-control"))
		readBlackholeControl(t, server, []byte("client-control"))
		writeBlackholeControl(t, server, []byte("server-control"))
		readBlackholeControl(t, client, []byte("server-control"))
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if _, err := proxy.EnterBlackhole(ctx); err != nil {
		t.Fatal("synthetic proxy did not enter blackhole")
	}
	for i := range clients {
		writeBlackholeControl(t, clients[i], []byte("drop-client-control"))
		writeBlackholeControl(t, servers[i], []byte("drop-server-control"))
	}
	if !awaitBlackhole(ctx, func() bool { return proxy.Snapshot().AffectedPairs == 2 }) {
		t.Fatal("synthetic proxy did not discard on both established pairs")
	}
	for i := range clients {
		assertBlackholeControlSilent(t, clients[i])
		assertBlackholeControlSilent(t, servers[i])
	}
	blocked, err := net.DialTimeout("tcp4", proxy.Addr(), time.Second)
	if err != nil {
		t.Fatal("could not connect a synthetic blocked socket")
	}
	t.Cleanup(func() { _ = blocked.Close() })
	var header [8]byte
	binary.BigEndian.PutUint32(header[:4], 16)
	binary.BigEndian.PutUint32(header[4:], 80877102)
	// Split the fixed header to exercise classification across arbitrary reads.
	writeBlackholeControl(t, blocked, header[:3])
	writeBlackholeControl(t, blocked, header[3:])
	if !awaitBlackhole(ctx, func() bool {
		snapshot := proxy.Snapshot()
		return snapshot.NewConnectionsBlocked == 1 && snapshot.CancelRequestsBlocked == 1
	}) {
		t.Fatal("synthetic cancellation header was not counted as blocked")
	}
	if err := upstream.(*net.TCPListener).SetDeadline(time.Now().Add(40 * time.Millisecond)); err != nil {
		t.Fatal("could not bound synthetic upstream observation")
	}
	if extra, err := upstream.Accept(); err == nil {
		_ = extra.Close()
		t.Fatal("blackhole proxy opened an upstream connection during the fault")
	} else if timeout, ok := err.(net.Error); !ok || !timeout.Timeout() {
		t.Fatal("synthetic upstream observation did not end at its deadline")
	}
	if err := upstream.(*net.TCPListener).SetDeadline(time.Time{}); err != nil {
		t.Fatal("could not clear synthetic upstream deadline")
	}
	_ = clients[0].Close()
	if !awaitBlackhole(ctx, func() bool { return proxy.Snapshot().NaturalClientEnds == 1 }) {
		t.Fatal("synthetic client closure was not observed")
	}
	assertBlackholeControlSilent(t, servers[0])
	snapshot := proxy.SealVerdict()
	if !snapshot.FaultEnabled || snapshot.ForwardedAfterFault != 0 || snapshot.ProxyClosesBeforeVerdict != 0 || snapshot.EstablishedPairs != 2 {
		t.Fatal("synthetic fault forwarded traffic or actively closed a retained endpoint")
	}
	if err := proxy.RestoreForRecovery(ctx); err != nil {
		t.Fatal("synthetic proxy recovery did not close and join owned old connections")
	}
	client, server := connectBlackholeProxyControl(t, proxy, upstream)
	writeBlackholeControl(t, client, []byte("recovery-control"))
	readBlackholeControl(t, server, []byte("recovery-control"))
	writeBlackholeControl(t, server, []byte("reply-control"))
	readBlackholeControl(t, client, []byte("reply-control"))
}

func TestPostgresBlackholeProxyRejectsExternalUpstream(t *testing.T) {
	for _, address := range []string{"example.test:5432", "192.0.2.1:5432", "[::1]:5432", "127.0.0.1:0", "127.0.0.1:65536"} {
		if proxy, err := newLoopbackBlackholeProxy(address); err == nil {
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			_ = proxy.Close(ctx)
			cancel()
			t.Fatal("non-permitted synthetic upstream was accepted")
		}
	}
}

func TestPostgresBlackholeProxyRequiresTwoEstablishedPairs(t *testing.T) {
	proxy, err := newPostgresBlackholeProxy()
	if err != nil {
		t.Fatal("could not create empty synthetic proxy")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	defer func() {
		if err := proxy.Close(ctx); err != nil {
			t.Error("empty synthetic proxy did not clean up")
		}
	}()
	if _, err := proxy.EnterBlackhole(ctx); err == nil {
		t.Fatal("empty synthetic proxy established a false blackhole")
	}
	if err := proxy.RestoreForRecovery(ctx); err == nil {
		t.Fatal("synthetic proxy permitted recovery before sealing a verdict")
	}
}

func TestPostgresBlackholeProxyBarrierAndCleanupRespectContext(t *testing.T) {
	proxy, err := newPostgresBlackholeProxy()
	if err != nil {
		t.Fatal("could not create synthetic timeout proxy")
	}
	proxy.mu.Lock()
	for _, operation := range []func(context.Context) error{
		func(ctx context.Context) error { _, err := proxy.EnterBlackhole(ctx); return err },
		proxy.RestoreForRecovery,
		proxy.Close,
	} {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
		started := time.Now()
		err := operation(ctx)
		cancel()
		if err == nil || time.Since(started) > time.Second {
			proxy.mu.Unlock()
			t.Fatal("synthetic barrier or cleanup ignored its context")
		}
	}
	proxy.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := proxy.Close(ctx); err != nil {
		t.Fatal("synthetic timeout proxy did not close after its lock was released")
	}
}

func connectBlackholeProxyControl(t *testing.T, proxy *postgresBlackholeProxy, upstream net.Listener) (net.Conn, net.Conn) {
	t.Helper()
	client, err := net.DialTimeout("tcp4", proxy.Addr(), time.Second)
	if err != nil {
		t.Fatal("could not connect a synthetic proxy client")
	}
	t.Cleanup(func() { _ = client.Close() })
	if err := upstream.(*net.TCPListener).SetDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal("could not bound synthetic proxy acceptance")
	}
	server, err := upstream.Accept()
	if err != nil {
		t.Fatal("synthetic proxy did not connect its upstream")
	}
	t.Cleanup(func() { _ = server.Close() })
	return client, server
}

func writeBlackholeControl(t *testing.T, conn net.Conn, value []byte) {
	t.Helper()
	if err := conn.SetWriteDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal("could not bound synthetic control write")
	}
	if n, err := conn.Write(value); err != nil || n != len(value) {
		t.Fatal("synthetic control write did not finish")
	}
}

func readBlackholeControl(t *testing.T, conn net.Conn, expected []byte) {
	t.Helper()
	if err := conn.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal("could not bound synthetic control read")
	}
	actual := make([]byte, len(expected))
	if _, err := io.ReadFull(conn, actual); err != nil || string(actual) != string(expected) {
		t.Fatal("synthetic forwarded bytes did not match")
	}
}

func assertBlackholeControlSilent(t *testing.T, conn net.Conn) {
	t.Helper()
	if err := conn.SetReadDeadline(time.Now().Add(40 * time.Millisecond)); err != nil {
		t.Fatal("could not bound synthetic silence observation")
	}
	var value [1]byte
	n, err := conn.Read(value[:])
	if timeout, ok := err.(net.Error); n != 0 || !ok || !timeout.Timeout() {
		t.Fatal("synthetic blackhole endpoint forwarded bytes or closed")
	}
}
