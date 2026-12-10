package session

import (
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func createAuthorizedShare(t *testing.T, store *Store) (*Session, string, string) {
	t.Helper()
	created, hostToken, err := store.CreateShareSession()
	if err != nil {
		t.Fatal(err)
	}
	_, controllerToken, err := store.Join(created.Code)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Approve(created.ID, hostToken); err != nil {
		t.Fatal(err)
	}
	return created, hostToken, controllerToken
}

func TestCapacityReclaimsEndedSessions(t *testing.T) {
	store := NewStore(StoreConfig{MaxSessions: 1})
	defer store.Stop()
	created, token, err := store.CreateShareSession()
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err = store.CreateShareSession(); err != ErrCapacity {
		t.Fatalf("capacity was not enforced: %v", err)
	}
	if _, err = store.Disconnect(created.ID, token); err != nil {
		t.Fatal(err)
	}
	if _, _, err = store.CreateShareSession(); err != nil {
		t.Fatalf("terminal session still consumed capacity: %v", err)
	}
}

func TestShutdownDisconnectsSessionsAndInvalidatesTokens(t *testing.T) {
	store := NewStore(StoreConfig{CleanupInterval: time.Hour})
	defer store.Stop()
	share, hostToken, err := store.CreateShareSession()
	if err != nil {
		t.Fatal(err)
	}
	_, controllerToken, err := store.Join(share.Code)
	if err != nil {
		t.Fatal(err)
	}
	device, err := store.CreateDeviceSession("owner", "host-device", "controller-device")
	if err != nil {
		t.Fatal(err)
	}
	active, err := store.AcceptDeviceSession(device.ID, "owner", "host-device", device.HostToken)
	if err != nil {
		t.Fatal(err)
	}

	store.Shutdown()
	store.Shutdown()

	for _, id := range []string{share.ID, active.ID} {
		closed, err := store.Get(id)
		if err != nil {
			t.Fatalf("Get(%q) after shutdown: %v", id, err)
		}
		if closed.State != StateDisconnected || closed.HostToken != "" || closed.ControllerToken != "" {
			t.Fatalf("session %q was not disconnected with its tokens cleared: %#v", id, closed)
		}
	}
	for _, capability := range []struct{ id, token string }{
		{share.ID, hostToken},
		{share.ID, controllerToken},
		{active.ID, device.HostToken},
		{active.ID, device.ControllerToken},
	} {
		if _, _, err := store.ValidateToken(capability.id, capability.token); err == nil {
			t.Fatalf("session %q still accepted a token after shutdown", capability.id)
		}
	}
	if _, _, err := store.Join(share.Code); err != ErrNotFound {
		t.Fatalf("share code remained available after shutdown: %v", err)
	}
}

func TestCreateJoinApproveDisconnect(t *testing.T) {
	now := time.Date(2026, 6, 7, 0, 0, 0, 0, time.UTC)
	store := NewStore(StoreConfig{CodeTTL: 5 * time.Minute, Now: func() time.Time { return now }})
	defer store.Stop()

	created, hostToken, err := store.CreateShareSession()
	if err != nil {
		t.Fatal(err)
	}
	if len(created.Code) != 8 || created.State != StateWaitingForController || hostToken == "" {
		t.Fatalf("unexpected created session: id=%s state=%s codeLength=%d tokenPresent=%t", created.ID, created.State, len(created.Code), hostToken != "")
	}

	joined, controllerToken, err := store.Join(created.Code)
	if err != nil {
		t.Fatal(err)
	}
	if joined.State != StateWaitingForHostApproval || controllerToken == "" {
		t.Fatalf("unexpected joined session: %#v", joined)
	}

	approved, err := store.Approve(created.ID, hostToken)
	if err != nil {
		t.Fatal(err)
	}
	if approved.State != StateAuthorizedActive {
		t.Fatalf("expected authorized active, got %s", approved.State)
	}

	disconnected, err := store.Disconnect(created.ID, controllerToken)
	if err != nil {
		t.Fatal(err)
	}
	if disconnected.State != StateDisconnected {
		t.Fatalf("expected disconnected, got %s", disconnected.State)
	}
	if disconnected.HostToken != "" || disconnected.ControllerToken != "" {
		t.Fatal("disconnected session retained authentication tokens")
	}
}

func TestStoreDefaultsActiveSessionTTLToEightHours(t *testing.T) {
	now := time.Date(2026, 11, 21, 0, 0, 0, 0, time.UTC)
	store := NewStore(StoreConfig{Now: func() time.Time { return now }, CleanupInterval: time.Hour})
	defer store.Stop()

	created, err := store.CreateDeviceSession("owner", "host", "controller")
	if err != nil {
		t.Fatal(err)
	}
	active, err := store.AcceptDeviceSession(created.ID, "owner", "host", created.HostToken)
	if err != nil {
		t.Fatal(err)
	}
	if want := now.Add(8 * time.Hour); !active.ExpiresAt.Equal(want) {
		t.Fatalf("default active expiry=%s, want %s", active.ExpiresAt, want)
	}
}

func TestExpiredSessionRejectsJoin(t *testing.T) {
	now := time.Date(2026, 6, 7, 0, 0, 0, 0, time.UTC)
	store := NewStore(StoreConfig{CodeTTL: time.Minute, Now: func() time.Time { return now }})
	defer store.Stop()

	created, _, err := store.CreateShareSession()
	if err != nil {
		t.Fatal(err)
	}

	now = now.Add(2 * time.Minute)
	_, _, err = store.Join(created.Code)
	if err != ErrExpired {
		t.Fatalf("expected ErrExpired, got %v", err)
	}

	got, err := store.Get(created.ID)
	if err != ErrExpired || got.State != StateExpired {
		t.Fatalf("expected expired state and ErrExpired, got state=%v err=%v", got.State, err)
	}
}

func TestWrongTokenCannotApprove(t *testing.T) {
	store := NewStore(StoreConfig{CodeTTL: 5 * time.Minute})
	defer store.Stop()

	created, _, err := store.CreateShareSession()
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.Join(created.Code); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Approve(created.ID, "wrong-token"); err != ErrInvalidToken {
		t.Fatalf("expected ErrInvalidToken, got %v", err)
	}
}

func TestAuthorizedSessionExpiresAtActiveTTLAndIsReclaimed(t *testing.T) {
	now := time.Date(2026, 6, 7, 0, 0, 0, 0, time.UTC)
	store := NewStore(StoreConfig{
		CodeTTL:   time.Minute,
		ActiveTTL: 10 * time.Minute,
		Now:       func() time.Time { return now },
	})
	defer store.Stop()

	created, hostToken, err := store.CreateShareSession()
	if err != nil {
		t.Fatal(err)
	}
	_, controllerToken, err := store.Join(created.Code)
	if err != nil {
		t.Fatal(err)
	}
	approved, err := store.Approve(created.ID, hostToken)
	if err != nil {
		t.Fatal(err)
	}
	if want := created.CreatedAt.Add(10 * time.Minute); !approved.ExpiresAt.Equal(want) {
		t.Fatalf("active expiry=%s, want %s", approved.ExpiresAt, want)
	}

	now = created.CreatedAt.Add(9 * time.Minute)
	if _, _, err := store.ValidateToken(created.ID, controllerToken); err != nil {
		t.Fatalf("active session expired too early: %v", err)
	}

	now = created.CreatedAt.Add(10 * time.Minute)
	expired, err := store.Get(created.ID)
	if err != ErrExpired || expired.State != StateExpired {
		t.Fatalf("expected expired active session, state=%s err=%v", expired.State, err)
	}
	if expired.HostToken != "" || expired.ControllerToken != "" {
		t.Fatal("expired session retained authentication tokens")
	}

	store.cleanup()
	if _, err := store.Get(created.ID); err != ErrNotFound {
		t.Fatalf("expected terminal session to be reclaimed, got %v", err)
	}
	if _, _, err := store.Join(created.Code); err != ErrNotFound {
		t.Fatalf("expected expired code to be unavailable, got %v", err)
	}
}

func TestTerminalSessionClearsTokensBeforeCleanup(t *testing.T) {
	now := time.Date(2026, 6, 7, 0, 0, 0, 0, time.UTC)
	store := NewStore(StoreConfig{Now: func() time.Time { return now }})
	defer store.Stop()

	created, hostToken, err := store.CreateShareSession()
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.Join(created.Code); err != nil {
		t.Fatal(err)
	}
	rejected, err := store.Reject(created.ID, hostToken)
	if err != nil {
		t.Fatal(err)
	}
	if rejected.State != StateRejected || rejected.HostToken != "" || rejected.ControllerToken != "" {
		t.Fatalf("terminal session still carries credentials: %#v", rejected)
	}

	store.cleanup()
	if _, err := store.Get(created.ID); err != ErrNotFound {
		t.Fatalf("expected rejected session to be reclaimed, got %v", err)
	}
}

func TestCleanupExpiresAndReclaimsAuthorizedSession(t *testing.T) {
	now := time.Date(2026, 6, 7, 0, 0, 0, 0, time.UTC)
	store := NewStore(StoreConfig{ActiveTTL: time.Minute, Now: func() time.Time { return now }})
	defer store.Stop()
	created, hostToken, err := store.CreateShareSession()
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.Join(created.Code); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Approve(created.ID, hostToken); err != nil {
		t.Fatal(err)
	}
	retained := store.byID[created.ID]
	now = now.Add(time.Minute)
	store.cleanup()
	if _, exists := store.byID[created.ID]; exists {
		t.Fatal("cleanup retained a session that expired in the same pass")
	}
	if retained.State != StateExpired || retained.HostToken != "" || retained.ControllerToken != "" {
		t.Fatal("cleanup failed to transition and clear the expired session before removal")
	}
}

func TestApproveCannotStartPastActiveDeadline(t *testing.T) {
	now := time.Date(2026, 6, 7, 0, 0, 0, 0, time.UTC)
	store := NewStore(StoreConfig{CodeTTL: 5 * time.Minute, ActiveTTL: time.Minute, Now: func() time.Time { return now }})
	defer store.Stop()
	created, hostToken, err := store.CreateShareSession()
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.Join(created.Code); err != nil {
		t.Fatal(err)
	}
	now = now.Add(time.Minute)
	if _, err := store.Approve(created.ID, hostToken); err != ErrExpired {
		t.Fatalf("expected approval past the maximum session age to fail, got %v", err)
	}
}

func TestCleanupDoesNotDeleteReusedCode(t *testing.T) {
	store := NewStore(StoreConfig{})
	defer store.Stop()
	created, hostToken, err := store.CreateShareSession()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Disconnect(created.ID, hostToken); err != nil {
		t.Fatal(err)
	}
	// A newer session can reuse a code after a terminal transition releases it.
	store.byCode[created.Code] = "new-session"
	store.cleanup()
	if got := store.byCode[created.Code]; got != "new-session" {
		t.Fatalf("cleanup deleted a different session's reused code: %q", got)
	}
}

func TestPeerResumeUsesOriginalFixedDeadlineAndPreservesOtherRole(t *testing.T) {
	start := time.Date(2026, 12, 10, 0, 0, 0, 0, time.UTC)
	var now atomic.Int64
	now.Store(start.UnixNano())
	store := NewStore(StoreConfig{Now: func() time.Time { return time.Unix(0, now.Load()) }, CleanupInterval: time.Hour})
	defer store.Stop()
	created, hostToken, controllerToken := createAuthorizedShare(t, store)
	if _, err := store.ValidatePeerToken(created.ID, hostToken, "host", false); err != nil {
		t.Fatal(err)
	}

	if err := store.BeginPeerResume(created.ID, hostToken, "host", WebSocketResumeWindow); err != nil {
		t.Fatal(err)
	}
	now.Add(int64(WebSocketResumeWindow - time.Second))
	if err := store.BeginPeerResume(created.ID, hostToken, "host", WebSocketResumeWindow); err != nil {
		t.Fatal(err)
	}
	resumed, err := store.ValidatePeerToken(created.ID, hostToken, "host", true)
	if err != nil || resumed.State != StateAuthorizedActive {
		t.Fatalf("valid in-window resume failed: session=%#v err=%v", resumed, err)
	}
	if _, _, err := store.ValidateToken(created.ID, controllerToken); err != nil {
		t.Fatalf("controller capability did not survive host resume: %v", err)
	}
	if _, err := store.ValidatePeerToken(created.ID, hostToken, "host", true); err == nil {
		t.Fatal("resume lease was reusable after successful resume")
	}
}

func TestPeerResumeExpiresAndClearsBothTokensAtFixedDeadline(t *testing.T) {
	start := time.Date(2026, 12, 10, 0, 0, 0, 0, time.UTC)
	var now atomic.Int64
	now.Store(start.UnixNano())
	store := NewStore(StoreConfig{Now: func() time.Time { return time.Unix(0, now.Load()) }, CleanupInterval: time.Hour})
	defer store.Stop()
	created, hostToken, controllerToken := createAuthorizedShare(t, store)
	if _, err := store.ValidatePeerToken(created.ID, hostToken, "host", false); err != nil {
		t.Fatal(err)
	}
	if err := store.BeginPeerResume(created.ID, hostToken, "host", WebSocketResumeWindow); err != nil {
		t.Fatal(err)
	}
	now.Add(int64(WebSocketResumeWindow))
	if _, err := store.ValidatePeerToken(created.ID, hostToken, "host", true); err == nil {
		t.Fatal("resume at the deadline succeeded")
	}
	closed, err := store.Get(created.ID)
	if err != nil || closed.State != StateDisconnected || closed.HostToken != "" || closed.ControllerToken != "" {
		t.Fatalf("expired resume did not fail closed: session=%#v err=%v", closed, err)
	}
	if _, _, err := store.ValidateToken(created.ID, controllerToken); err == nil {
		t.Fatal("controller token survived expired resume window")
	}
}

func TestPeerResumeRejectsWrongRoleAndOnlyOneConcurrentResumeWins(t *testing.T) {
	store := NewStore(StoreConfig{CleanupInterval: time.Hour})
	defer store.Stop()
	created, hostToken, _ := createAuthorizedShare(t, store)
	if _, err := store.ValidatePeerToken(created.ID, hostToken, "host", false); err != nil {
		t.Fatal(err)
	}
	if err := store.BeginPeerResume(created.ID, hostToken, "host", WebSocketResumeWindow); err != nil {
		t.Fatal(err)
	}
	if _, err := store.ValidatePeerToken(created.ID, hostToken, "controller", true); err == nil {
		t.Fatal("host token was accepted for controller resume")
	}
	var winners atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := store.ValidatePeerToken(created.ID, hostToken, "host", true); err == nil {
				winners.Add(1)
			}
		}()
	}
	wg.Wait()
	if got := winners.Load(); got != 1 {
		t.Fatalf("concurrent resume winners=%d, want 1", got)
	}
}
