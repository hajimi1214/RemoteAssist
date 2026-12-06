package httpapi

import (
	"context"
	"errors"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"remoteassist/server/internal/identity"
)

func TestDirectWebSocketRevalidationDeadlineStopsBothWriters(t *testing.T) {
	f := directSetup(t)
	current, err := f.app.store.CreateDeviceSession(f.host.UserID, f.host.ID, f.controller.ID)
	if err != nil {
		t.Fatal("could not create loopback direct session")
	}
	current, err = f.app.store.AcceptDeviceSession(current.ID, f.host.UserID, f.host.ID, current.HostToken)
	if err != nil {
		t.Fatal("could not activate loopback direct session")
	}

	var blocked atomic.Bool
	entered := make(chan context.Context, 2)
	queryResults := make(chan error, 2)
	release := make(chan struct{})
	store := &directRevalidationStore{Store: f.identity}
	store.beforeDevices = func(ctx context.Context) error {
		if !blocked.Load() {
			return nil
		}
		entered <- ctx
		select {
		case <-ctx.Done():
			queryResults <- ctx.Err()
			return ctx.Err()
		case <-release:
			return context.Canceled
		}
	}
	service, err := identity.NewService(store, identity.ServiceConfig{
		AccessSecret: f.app.cfg.JWTSecret, RefreshSecret: f.app.cfg.RefreshTokenSecret,
		Now: func() time.Time { return time.UnixMilli(f.clock.Load()) },
	})
	if err != nil {
		t.Fatal("could not create loopback revalidation service")
	}
	f.app.identity = service
	server := httptest.NewServer(f.handler)
	var peers []*peer
	t.Cleanup(func() {
		// Release even a missing-deadline implementation before waiting for cleanup.
		close(release)
		f.app.peers.closeSession(current.ID)
		deadline := time.NewTimer(5 * time.Second)
		defer deadline.Stop()
		for _, p := range peers {
			select {
			case <-p.writerDone:
			case <-deadline.C:
				t.Error("loopback writer did not finish during fixture cleanup")
				server.Close()
				return
			}
		}
		server.Close()
	})

	host := dialSessionPeer(t, server.URL, current.ID, current.HostToken, "host")
	controller := dialSessionPeer(t, server.URL, current.ID, current.ControllerToken, "controller")
	f.app.peers.mu.RLock()
	hostPeer := f.app.peers.peers[current.ID]["host"]
	controllerPeer := f.app.peers.peers[current.ID]["controller"]
	f.app.peers.mu.RUnlock()
	if hostPeer == nil || controllerPeer == nil {
		t.Fatal("authenticated loopback peers were not registered")
	}
	peers = []*peer{hostPeer, controllerPeer}

	// Idle sockets make both periodic write pumps perform the ownership reads.
	// Closing sockets alone would not prove that blocked writers have exited.
	deadline := time.NewTimer(5 * time.Second)
	defer deadline.Stop()
	blocked.Store(true)
	for range peers {
		select {
		case ctx := <-entered:
			if _, ok := ctx.Deadline(); !ok {
				t.Fatal("loopback ownership read has no revalidation deadline")
			}
		case <-deadline.C:
			t.Fatal("both loopback write pumps did not enter ownership revalidation")
		}
	}
	for range peers {
		select {
		case err := <-queryResults:
			if !errors.Is(err, context.DeadlineExceeded) {
				t.Fatal("loopback ownership read did not observe its query deadline")
			}
		case <-deadline.C:
			t.Fatal("loopback ownership revalidation did not finish")
		}
	}
	for _, p := range peers {
		select {
		case <-p.writerDone:
		case <-deadline.C:
			t.Fatal("loopback deadline closed sockets without stopping both writers")
		}
	}
	assertDirectRevalidationClosed(t, f, current, peers)
	assertSocketClosed(t, host)
	assertSocketClosed(t, controller)
}
