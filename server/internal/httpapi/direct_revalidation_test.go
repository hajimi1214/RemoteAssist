package httpapi

import (
	"context"
	"errors"
	"testing"
	"time"

	"remoteassist/server/internal/identity"
	"remoteassist/server/internal/session"
)

type directRevalidationStore struct {
	identity.Store
	beforeUser    func(context.Context) error
	beforeDevices func(context.Context) error
}

func (s *directRevalidationStore) GetUserByID(ctx context.Context, id string) (identity.User, error) {
	if s.beforeUser != nil {
		if err := s.beforeUser(ctx); err != nil {
			return identity.User{}, err
		}
	}
	return s.Store.GetUserByID(ctx, id)
}

func (s *directRevalidationStore) ListDevices(ctx context.Context, userID string) ([]identity.Device, error) {
	if s.beforeDevices != nil {
		if err := s.beforeDevices(ctx); err != nil {
			return nil, err
		}
	}
	return s.Store.ListDevices(ctx, userID)
}

func directRevalidationSetup(t *testing.T) (*directFixture, *session.Session, *directRevalidationStore, []*peer) {
	t.Helper()
	f := directSetup(t)
	current, err := f.app.store.CreateDeviceSession(f.host.UserID, f.host.ID, f.controller.ID)
	if err != nil {
		t.Fatal("could not create direct revalidation session")
	}
	current, err = f.app.store.AcceptDeviceSession(current.ID, f.host.UserID, f.host.ID, current.HostToken)
	if err != nil {
		t.Fatal("could not activate direct revalidation session")
	}
	store := &directRevalidationStore{Store: f.identity}
	service, err := identity.NewService(store, identity.ServiceConfig{
		AccessSecret: f.app.cfg.JWTSecret, RefreshSecret: f.app.cfg.RefreshTokenSecret,
		Now: func() time.Time { return time.UnixMilli(f.clock.Load()) },
	})
	if err != nil {
		t.Fatal("could not create revalidation identity service")
	}
	f.app.identity = service
	var peers []*peer
	for _, role := range []string{"host", "controller"} {
		p := &peer{sessionID: current.ID, role: role, send: make(chan []byte, 1)}
		if !f.app.peers.add(p) {
			t.Fatal("could not register revalidation peer")
		}
		peers = append(peers, p)
	}
	t.Cleanup(func() { f.app.peers.closeSession(current.ID) })
	return f, current, store, peers
}

func assertDirectRevalidationClosed(t *testing.T, f *directFixture, previous *session.Session, peers []*peer) {
	t.Helper()
	current, err := f.app.store.Get(previous.ID)
	if err != nil || current.State != session.StateDisconnected || current.HostToken != "" || current.ControllerToken != "" {
		t.Fatal("failed revalidation retained session state or capabilities")
	}
	for _, token := range []string{previous.HostToken, previous.ControllerToken} {
		if _, _, err := f.app.store.ValidateToken(previous.ID, token); err == nil {
			t.Fatal("failed revalidation retained a valid session capability")
		}
	}
	for _, p := range peers {
		if f.app.peers.hasRole(previous.ID, p.role) {
			t.Fatal("failed revalidation retained a peer role")
		}
		select {
		case _, ok := <-p.send:
			if ok {
				t.Fatal("failed revalidation retained an open peer send channel")
			}
		default:
			t.Fatal("failed revalidation did not close a peer send channel")
		}
	}
}

func startDirectRevalidation(t *testing.T, f *directFixture, current *session.Session, ctx context.Context, cancel context.CancelFunc) <-chan bool {
	t.Helper()
	result := make(chan bool, 1)
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		result <- f.app.directSessionLive(ctx, current)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-finished:
		case <-time.After(5 * time.Second):
			t.Error("cooperative revalidation did not finish during fixture cleanup")
		}
	})
	return result
}

func awaitDirectRevalidation(t *testing.T, result <-chan bool) bool {
	t.Helper()
	select {
	case live := <-result:
		return live
	case <-time.After(5 * time.Second):
		t.Fatal("cooperative revalidation did not finish")
		return false
	}
}

func TestDirectSessionRevalidationSharesAndCancelsQueryBudget(t *testing.T) {
	for _, earlierParent := range []bool{false, true} {
		name := "two-second budget"
		if earlierParent {
			name = "earlier parent deadline"
		}
		t.Run(name, func(t *testing.T) {
			f, current, store, _ := directRevalidationSetup(t)
			parent := context.Background()
			var parentDeadline time.Time
			if earlierParent {
				var cancel context.CancelFunc
				parentDeadline = time.Now().Add(time.Second)
				parent, cancel = context.WithDeadline(parent, parentDeadline)
				defer cancel()
			}
			var userContext, devicesContext context.Context
			store.beforeUser = func(ctx context.Context) error { userContext = ctx; return nil }
			store.beforeDevices = func(ctx context.Context) error { devicesContext = ctx; return nil }
			started := time.Now()
			if !f.app.directSessionLive(parent, current) {
				t.Fatal("valid direct session was rejected")
			}
			finished := time.Now()
			deadline, ok := userContext.Deadline()
			if !ok || userContext != devicesContext || userContext == parent {
				t.Fatal("identity queries did not share one bounded child context")
			}
			if earlierParent {
				if !deadline.Equal(parentDeadline) {
					t.Fatal("revalidation extended the parent deadline")
				}
			} else if deadline.Before(started.Add(2*time.Second)) || deadline.After(finished.Add(2*time.Second)) {
				t.Fatal("revalidation did not apply the two-second shared budget")
			}
			if !errors.Is(userContext.Err(), context.Canceled) || parent.Err() != nil {
				t.Fatal("revalidation did not cancel only its child context on return")
			}
			if _, _, err := f.app.store.ValidateToken(current.ID, current.ControllerToken); err != nil {
				t.Fatal("successful revalidation invalidated the session")
			}
		})
	}
}

func TestDirectSessionRevalidationDeadlineClosesBothPeers(t *testing.T) {
	for _, query := range []string{"user", "devices"} {
		t.Run(query, func(t *testing.T) {
			t.Parallel()
			f, current, store, peers := directRevalidationSetup(t)
			entered := make(chan context.Context, 1)
			queryError := make(chan error, 1)
			block := func(ctx context.Context) error {
				entered <- ctx
				<-ctx.Done()
				queryError <- ctx.Err()
				return ctx.Err()
			}
			if query == "user" {
				store.beforeUser = block
			} else {
				store.beforeDevices = block
			}
			parent, cancel := context.WithCancel(context.Background())
			result := startDirectRevalidation(t, f, current, parent, cancel)
			select {
			case ctx := <-entered:
				if _, ok := ctx.Deadline(); !ok {
					t.Fatal("identity query has no revalidation deadline")
				}
			case <-time.After(5 * time.Second):
				t.Fatal("identity query did not start")
			}
			if awaitDirectRevalidation(t, result) {
				t.Fatal("timed-out identity query retained authorization")
			}
			if !errors.Is(<-queryError, context.DeadlineExceeded) {
				t.Fatal("identity query did not observe deadline cancellation")
			}
			assertDirectRevalidationClosed(t, f, current, peers)
		})
	}
}

func TestDirectSessionRevalidationDeniesParentCancellationAndLateSuccess(t *testing.T) {
	for _, lateSuccess := range []bool{false, true} {
		name := "query returns cancellation"
		if lateSuccess {
			name = "query returns late success"
		}
		t.Run(name, func(t *testing.T) {
			f, current, store, peers := directRevalidationSetup(t)
			entered := make(chan struct{})
			store.beforeDevices = func(ctx context.Context) error {
				close(entered)
				<-ctx.Done()
				if lateSuccess {
					return nil // The memory store deliberately ignores the canceled context.
				}
				return ctx.Err()
			}
			parent, cancel := context.WithCancel(context.Background())
			result := startDirectRevalidation(t, f, current, parent, cancel)
			select {
			case <-entered:
			case <-time.After(5 * time.Second):
				t.Fatal("identity query did not start")
			}
			cancel()
			if awaitDirectRevalidation(t, result) {
				t.Fatal("canceled revalidation retained authorization")
			}
			assertDirectRevalidationClosed(t, f, current, peers)
		})
	}
}

func TestDirectSessionRevalidationLeavesCodeSessionsUnchanged(t *testing.T) {
	f, current, store, _ := directRevalidationSetup(t)
	current.OwnerUserID = ""
	store.beforeUser = func(context.Context) error { t.Fatal("code session queried direct-session ownership"); return nil }
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if !f.app.directSessionLive(ctx, current) {
		t.Fatal("direct-session revalidation changed code-session behavior")
	}
}
