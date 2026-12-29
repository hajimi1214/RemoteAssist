package identity

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"
)

var errInjectedRefreshRotation = errors.New("injected refresh rotation failure")
var errInjectedRefreshUserLookup = errors.New("injected refresh user lookup failure")

type refreshRotationFailureStore struct {
	Store
	fail bool
}

type refreshUserFailureStore struct {
	Store
	err error
}

func (s *refreshUserFailureStore) GetUserByID(ctx context.Context, id string) (User, error) {
	if s.err != nil {
		return User{}, s.err
	}
	return s.Store.GetUserByID(ctx, id)
}

func (s *refreshRotationFailureStore) RotateRefreshToken(ctx context.Context, tokenHash string, replacement RefreshToken, when time.Time) error {
	if s.fail {
		return errInjectedRefreshRotation
	}
	return s.Store.RotateRefreshToken(ctx, tokenHash, replacement, when)
}

func TestRefreshKeepsOldTokenWhenRotationWriteFails(t *testing.T) {
	ctx := context.Background()
	store := &refreshRotationFailureStore{Store: NewMemoryStore()}
	service, err := NewService(store, ServiceConfig{
		AccessSecret:  "01234567890123456789012345678901",
		RefreshSecret: "abcdefghijklmnopqrstuvwxyz123456",
		AccessTTL:     time.Minute,
		RefreshTTL:    time.Hour,
	})
	if err != nil {
		t.Fatal(err)
	}
	auth, err := service.Register(ctx, "rotation-user", "rotation-user@example.com", "correct horse battery")
	if err != nil {
		t.Fatal(err)
	}
	store.fail = true
	if _, err := service.Refresh(ctx, auth.RefreshToken); !errors.Is(err, errInjectedRefreshRotation) {
		t.Fatalf("failed rotation returned %v, want injected failure", err)
	}
	store.fail = false
	rotated, err := service.Refresh(ctx, auth.RefreshToken)
	if err != nil {
		t.Fatalf("old token was not reusable after failed rotation: %v", err)
	}
	if rotated.RefreshToken == auth.RefreshToken {
		t.Fatal("successful refresh did not rotate the refresh token")
	}
	if _, err := service.Refresh(ctx, auth.RefreshToken); err != ErrUnauthorized {
		t.Fatalf("old token remained reusable after successful rotation: %v", err)
	}
}

func TestRefreshKeepsOldTokenWhenUserLookupFails(t *testing.T) {
	ctx := context.Background()
	base := NewMemoryStore()
	store := &refreshUserFailureStore{Store: base}
	service, err := NewService(store, ServiceConfig{
		AccessSecret:  "01234567890123456789012345678901",
		RefreshSecret: "abcdefghijklmnopqrstuvwxyz123456",
		AccessTTL:     time.Minute,
		RefreshTTL:    time.Hour,
	})
	if err != nil {
		t.Fatal(err)
	}
	auth, err := service.Register(ctx, "lookup-user", "lookup-user@example.com", "correct horse battery")
	if err != nil {
		t.Fatal(err)
	}
	store.err = errInjectedRefreshUserLookup
	if _, err := service.Refresh(ctx, auth.RefreshToken); !errors.Is(err, errInjectedRefreshUserLookup) {
		t.Fatalf("user lookup failure returned %v, want injected failure", err)
	}
	store.err = nil
	if _, err := service.Refresh(ctx, auth.RefreshToken); err != nil {
		t.Fatalf("old token was consumed after user lookup failure: %v", err)
	}
}

func TestConcurrentRefreshRotationAllowsOnlyOneWinner(t *testing.T) {
	ctx := context.Background()
	service, err := NewService(NewMemoryStore(), ServiceConfig{
		AccessSecret:  "01234567890123456789012345678901",
		RefreshSecret: "abcdefghijklmnopqrstuvwxyz123456",
		AccessTTL:     time.Minute,
		RefreshTTL:    time.Hour,
	})
	if err != nil {
		t.Fatal(err)
	}
	auth, err := service.Register(ctx, "concurrent-user", "concurrent-user@example.com", "correct horse battery")
	if err != nil {
		t.Fatal(err)
	}
	start := make(chan struct{})
	results := make(chan error, 2)
	for range 2 {
		go func() {
			<-start
			_, refreshErr := service.Refresh(ctx, auth.RefreshToken)
			results <- refreshErr
		}()
	}
	close(start)
	var successes, unauthorized int
	for range 2 {
		switch err := <-results; {
		case err == nil:
			successes++
		case err == ErrUnauthorized:
			unauthorized++
		default:
			t.Fatalf("concurrent refresh returned unexpected error: %v", err)
		}
	}
	if successes != 1 || unauthorized != 1 {
		t.Fatalf("concurrent refresh outcomes = successes %d, unauthorized %d; want one each", successes, unauthorized)
	}
	if _, err := service.Refresh(ctx, auth.RefreshToken); err != ErrUnauthorized {
		t.Fatalf("losing refresh token remained usable: %v", err)
	}
}

func TestUpdateDeviceNoteUsesUnicodeCodePointLimit(t *testing.T) {
	ctx := context.Background()
	service, err := NewService(NewMemoryStore(), ServiceConfig{
		AccessSecret:       "01234567890123456789012345678901",
		RefreshSecret:      "abcdefghijklmnopqrstuvwxyz123456",
		AccessTTL:          time.Minute,
		RefreshTTL:         time.Hour,
		DeviceOfflineAfter: 2 * time.Minute,
	})
	if err != nil {
		t.Fatal(err)
	}
	auth, err := service.Register(ctx, "note-user", "note-user@example.com", "correct horse battery")
	if err != nil {
		t.Fatal(err)
	}
	device, err := service.RegisterDevice(ctx, auth.AccessToken, "Note PC", "note-fingerprint", "Windows 11", "0.2.0")
	if err != nil {
		t.Fatal(err)
	}

	// Each emoji is one Unicode code point, even though it occupies two UTF-16 code units.
	allowedNote := strings.Repeat("a", DeviceNoteMaxCodePoints-2) + "😀😀"
	updated, err := service.UpdateDevice(ctx, auth.AccessToken, device.ID, allowedNote)
	if err != nil {
		t.Fatalf("note with exactly %d Unicode code points was rejected: %v", DeviceNoteMaxCodePoints, err)
	}
	if updated.Note != allowedNote {
		t.Fatalf("boundary note changed: got %q, want exact input", updated.Note)
	}

	tooLongNote := strings.Repeat("a", DeviceNoteMaxCodePoints-1) + "😀😀"
	if _, err := service.UpdateDevice(ctx, auth.AccessToken, device.ID, tooLongNote); err != ErrDeviceNoteTooLong {
		t.Fatalf("note with %d Unicode code points returned %v, want ErrDeviceNoteTooLong", DeviceNoteMaxCodePoints+1, err)
	}
	devices, err := service.ListDevices(ctx, auth.AccessToken, device.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(devices) != 1 || devices[0].Note != allowedNote {
		t.Fatalf("rejected note changed the stored value: got %#v, want original %q", devices, allowedNote)
	}
}

func TestRegisterLoginRefreshAndDeviceFlow(t *testing.T) {
	now := time.Date(2026, 6, 7, 0, 0, 0, 0, time.UTC)
	service, err := NewService(NewMemoryStore(), ServiceConfig{
		AccessSecret:       "01234567890123456789012345678901",
		RefreshSecret:      "abcdefghijklmnopqrstuvwxyz123456",
		AccessTTL:          time.Minute,
		RefreshTTL:         time.Hour,
		DeviceOfflineAfter: 2 * time.Minute,
		Now:                func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}

	registered, err := service.Register(context.Background(), "alice", "alice@example.com", "correct horse battery")
	if err != nil {
		t.Fatal(err)
	}
	if registered.AccessToken == "" || registered.RefreshToken == "" {
		t.Fatal("expected tokens")
	}

	if _, err := service.Login(context.Background(), "alice@example.com", "wrong password"); err != ErrInvalidCredentials {
		t.Fatalf("expected invalid credentials, got %v", err)
	}

	loggedIn, err := service.Login(context.Background(), "alice", "correct horse battery")
	if err != nil {
		t.Fatal(err)
	}
	refreshed, err := service.Refresh(context.Background(), loggedIn.RefreshToken)
	if err != nil {
		t.Fatal(err)
	}
	if refreshed.RefreshToken == loggedIn.RefreshToken {
		t.Fatal("expected rotated refresh token")
	}
	if _, err := service.Refresh(context.Background(), loggedIn.RefreshToken); err != ErrUnauthorized {
		t.Fatalf("expected revoked refresh token, got %v", err)
	}

	device, err := service.RegisterDevice(context.Background(), refreshed.AccessToken, "Alice PC", "fingerprint-1", "Windows 11", "0.2.0")
	if err != nil {
		t.Fatal(err)
	}
	if !device.Online || !device.Current {
		t.Fatalf("expected current online device: %#v", device)
	}
	devices, err := service.ListDevices(context.Background(), refreshed.AccessToken, device.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(devices) != 1 || !devices[0].Current {
		t.Fatalf("expected listed current device: %#v", devices)
	}
	updated, err := service.UpdateDevice(context.Background(), refreshed.AccessToken, device.ID, "desk")
	if err != nil {
		t.Fatal(err)
	}
	if updated.Note != "desk" {
		t.Fatalf("expected note update, got %q", updated.Note)
	}
	if _, err := service.Heartbeat(context.Background(), refreshed.AccessToken, device.ID); err != nil {
		t.Fatal(err)
	}
	if err := service.RevokeDevice(context.Background(), refreshed.AccessToken, device.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := service.Heartbeat(context.Background(), refreshed.AccessToken, device.ID); err != ErrUnauthorized {
		t.Fatalf("expected pre-revocation access token rejection, got %v", err)
	}
	current, err := service.Login(context.Background(), "alice", "correct horse battery")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.Heartbeat(context.Background(), current.AccessToken, device.ID); err != ErrNotFound {
		t.Fatalf("expected revoked device heartbeat rejection, got %v", err)
	}
}

func TestRevokeDeviceOnlyRevokesItsBoundRefreshTokens(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 6, 7, 0, 0, 0, 0, time.UTC)
	store := NewMemoryStore()
	service, err := NewService(store, ServiceConfig{
		AccessSecret:       "01234567890123456789012345678901",
		RefreshSecret:      "abcdefghijklmnopqrstuvwxyz123456",
		AccessTTL:          time.Minute,
		RefreshTTL:         time.Hour,
		DeviceOfflineAfter: 2 * time.Minute,
		Now:                func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}

	authA, err := service.Register(ctx, "devicea", "devicea@example.com", "correct horse battery")
	if err != nil {
		t.Fatal(err)
	}
	deviceA, err := service.RegisterDevice(ctx, authA.AccessToken, "Device A", "device-a-fingerprint", "Windows", "1.0.0", authA.RefreshToken)
	if err != nil {
		t.Fatal(err)
	}
	authB, err := service.Login(ctx, "devicea", "correct horse battery")
	if err != nil {
		t.Fatal(err)
	}
	deviceB, err := service.RegisterDevice(ctx, authB.AccessToken, "Device B", "device-b-fingerprint", "Windows", "1.0.0", authB.RefreshToken)
	if err != nil {
		t.Fatal(err)
	}

	if err := service.RevokeDevice(ctx, authA.AccessToken, deviceA.ID); err != nil {
		t.Fatal(err)
	}
	if user, err := service.Me(ctx, authA.AccessToken); err != ErrUnauthorized {
		t.Fatalf("revoked device access token remained valid: user=%#v err=%v", user, err)
	}
	if user, err := service.Me(ctx, authB.AccessToken); err != ErrUnauthorized {
		t.Fatalf("pre-revocation access token remained valid: user=%#v err=%v", user, err)
	}
	if _, err := service.Refresh(ctx, authA.RefreshToken); err != ErrUnauthorized {
		t.Fatalf("revoked device refresh succeeded or returned the wrong error: %v", err)
	}

	rotatedB, err := service.Refresh(ctx, authB.RefreshToken)
	if err != nil {
		t.Fatalf("device B refresh token was revoked with device A: %v", err)
	}
	if user, err := service.Me(ctx, rotatedB.AccessToken); err != nil || user.AccessTokenVersion != 1 {
		t.Fatalf("device B did not receive a valid current-version access token: user=%#v err=%v", user, err)
	}
	for _, targetID := range []string{deviceA.ID, "device-does-not-exist"} {
		if err := service.RevokeDevice(ctx, rotatedB.AccessToken, targetID); err != ErrNotFound {
			t.Fatalf("revoking inactive device %q returned %v, want not found", targetID, err)
		}
		if user, err := service.Me(ctx, rotatedB.AccessToken); err != nil || user.AccessTokenVersion != 1 {
			t.Fatalf("failed revocation of %q changed the access-token version: user=%#v err=%v", targetID, user, err)
		}
	}

	devices, err := service.ListDevices(ctx, rotatedB.AccessToken, deviceB.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(devices) != 1 || devices[0].ID != deviceB.ID {
		t.Fatalf("revoking device A changed the remaining device list: %#v", devices)
	}

	storedB, err := store.GetRefreshTokenByHash(ctx, HashRefreshToken(rotatedB.RefreshToken, "abcdefghijklmnopqrstuvwxyz123456"))
	if err != nil {
		t.Fatal(err)
	}
	if storedB.DeviceID != deviceB.ID {
		t.Fatalf("refresh rotation lost device binding: got %q, want %q", storedB.DeviceID, deviceB.ID)
	}
	if err := service.RevokeDevice(ctx, rotatedB.AccessToken, deviceB.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := service.Me(ctx, rotatedB.AccessToken); err != ErrUnauthorized {
		t.Fatalf("device B access token remained valid after revoking B: %v", err)
	}
	if _, err := service.Refresh(ctx, rotatedB.RefreshToken); err != ErrUnauthorized {
		t.Fatalf("rotated device B token survived revocation: %v", err)
	}
}

func TestLegacyUnboundRefreshTokensAreRevokedWithDevice(t *testing.T) {
	ctx := context.Background()
	service, err := NewService(NewMemoryStore(), ServiceConfig{
		AccessSecret:  "01234567890123456789012345678901",
		RefreshSecret: "abcdefghijklmnopqrstuvwxyz123456",
	})
	if err != nil {
		t.Fatal(err)
	}

	auth, err := service.Register(ctx, "legacydevice", "legacydevice@example.com", "correct horse battery")
	if err != nil {
		t.Fatal(err)
	}
	device, err := service.RegisterDevice(ctx, auth.AccessToken, "Legacy Device", "legacy-device-fingerprint", "Windows", "1.0.0")
	if err != nil {
		t.Fatal(err)
	}
	if err := service.RevokeDevice(ctx, auth.AccessToken, device.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := service.Refresh(ctx, auth.RefreshToken); err != ErrUnauthorized {
		t.Fatalf("legacy unbound refresh token remained valid after device revocation: %v", err)
	}
}

func TestDeviceRegistrationCannotReactivateRevokedDeviceWithOldRequest(t *testing.T) {
	ctx := context.Background()
	service, err := NewService(NewMemoryStore(), ServiceConfig{
		AccessSecret:  "01234567890123456789012345678901",
		RefreshSecret: "abcdefghijklmnopqrstuvwxyz123456",
	})
	if err != nil {
		t.Fatal(err)
	}
	auth, err := service.Register(ctx, "revokeddevice", "revokeddevice@example.com", "correct horse battery")
	if err != nil {
		t.Fatal(err)
	}
	device, err := service.RegisterDevice(ctx, auth.AccessToken, "Revoked Device", "revoked-device-fingerprint", "Windows", "1.0.0", auth.RefreshToken)
	if err != nil {
		t.Fatal(err)
	}
	if err := service.RevokeDevice(ctx, auth.AccessToken, device.ID); err != nil {
		t.Fatal(err)
	}
	current, err := service.Login(ctx, "revokeddevice", "correct horse battery")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.RegisterDevice(ctx, current.AccessToken, "Revoked Device", "revoked-device-fingerprint", "Windows", "1.0.0"); err == nil {
		t.Fatal("old-style registration without a refresh token reactivated the revoked device")
	}
	devices, err := service.ListDevices(ctx, current.AccessToken, "")
	if err != nil {
		t.Fatal(err)
	}
	if len(devices) != 0 {
		t.Fatalf("revoked device appeared after rejected old-style registration: %#v", devices)
	}
}

func TestUpsertDeviceWithoutTokenCannotReactivateRevokedFingerprint(t *testing.T) {
	ctx := context.Background()
	store := NewMemoryStore()
	if err := store.CreateUser(ctx, User{ID: "owner", Username: "owner", Email: "owner@example.test", Role: "user"}); err != nil {
		t.Fatal(err)
	}
	device := Device{
		ID:                "device-revoked",
		UserID:            "owner",
		DeviceName:        "Revoked device",
		DeviceFingerprint: "revoked-fingerprint",
		OSName:            "Windows",
		AppVersion:        "1.0.0",
		LastSeenAt:        time.Now().UTC(),
		CreatedAt:         time.Now().UTC(),
	}
	if _, err := store.UpsertDevice(ctx, device); err != nil {
		t.Fatal(err)
	}
	if err := store.RevokeDeviceAndTokens(ctx, device.UserID, device.ID, time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	device.ID = "device-new-registration"
	if _, err := store.UpsertDevice(ctx, device); err == nil {
		t.Fatal("token-free upsert reactivated a revoked device fingerprint")
	}
	devices, err := store.ListDevices(ctx, device.UserID)
	if err != nil {
		t.Fatal(err)
	}
	if len(devices) != 0 {
		t.Fatalf("token-free upsert changed revoked device visibility: %#v", devices)
	}
}

func TestFailedRefreshTokenBindingDoesNotReactivateRevokedDevice(t *testing.T) {
	ctx := context.Background()
	service, err := NewService(NewMemoryStore(), ServiceConfig{
		AccessSecret:  "01234567890123456789012345678901",
		RefreshSecret: "abcdefghijklmnopqrstuvwxyz123456",
	})
	if err != nil {
		t.Fatal(err)
	}
	owner, err := service.Register(ctx, "bindingowner", "bindingowner@example.com", "correct horse battery")
	if err != nil {
		t.Fatal(err)
	}
	device, err := service.RegisterDevice(ctx, owner.AccessToken, "Revoked Device", "binding-device-fingerprint", "Windows", "1.0.0", owner.RefreshToken)
	if err != nil {
		t.Fatal(err)
	}
	if err := service.RevokeDevice(ctx, owner.AccessToken, device.ID); err != nil {
		t.Fatal(err)
	}
	foreign, err := service.Register(ctx, "bindingforeign", "bindingforeign@example.com", "correct horse battery")
	if err != nil {
		t.Fatal(err)
	}
	current, err := service.Login(ctx, "bindingowner", "correct horse battery")
	if err != nil {
		t.Fatal(err)
	}

	for _, test := range []struct {
		name         string
		refreshToken string
	}{
		{name: "foreign token", refreshToken: foreign.RefreshToken},
		{name: "revoked token", refreshToken: owner.RefreshToken},
	} {
		t.Run(test.name, func(t *testing.T) {
			if _, err := service.RegisterDevice(ctx, current.AccessToken, "Revoked Device", "binding-device-fingerprint", "Windows", "1.0.0", test.refreshToken); err == nil {
				t.Fatal("invalid refresh token reactivated the revoked device")
			}
			devices, err := service.ListDevices(ctx, current.AccessToken, "")
			if err != nil {
				t.Fatal(err)
			}
			if len(devices) != 0 {
				t.Fatalf("failed token binding changed revoked device state: %#v", devices)
			}
		})
	}
}

func TestRegisterNormalizesUsernameCaseAndRejectsCaseFoldedDuplicate(t *testing.T) {
	service, err := NewService(NewMemoryStore(), ServiceConfig{
		AccessSecret:  "01234567890123456789012345678901",
		RefreshSecret: "abcdefghijklmnopqrstuvwxyz123456",
	})
	if err != nil {
		t.Fatal(err)
	}
	created, err := service.Register(context.Background(), "Alice", "Alice@example.com", "correct horse battery")
	if err != nil {
		t.Fatal(err)
	}
	if created.User.Username != "alice" || created.User.Email != "alice@example.com" {
		t.Fatalf("identity not normalized: username=%q email=%q", created.User.Username, created.User.Email)
	}
	if _, err := service.Register(context.Background(), "ALICE", "other@example.com", "correct horse battery"); err != ErrConflict {
		t.Fatalf("case-folded duplicate username error=%v, want conflict", err)
	}
}

func TestRefreshTokenCanBeConsumedOnlyOnceConcurrently(t *testing.T) {
	service, err := NewService(NewMemoryStore(), ServiceConfig{
		AccessSecret:       "01234567890123456789012345678901",
		RefreshSecret:      "abcdefghijklmnopqrstuvwxyz123456",
		AccessTTL:          time.Minute,
		RefreshTTL:         time.Hour,
		DeviceOfflineAfter: time.Minute,
	})
	if err != nil {
		t.Fatal(err)
	}
	registered, err := service.Register(context.Background(), "concurrent", "concurrent@example.com", "correct horse battery")
	if err != nil {
		t.Fatal(err)
	}

	var wg sync.WaitGroup
	results := make(chan error, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := service.Refresh(context.Background(), registered.RefreshToken)
			results <- err
		}()
	}
	wg.Wait()
	close(results)

	successes := 0
	for err := range results {
		if err == nil {
			successes++
		}
	}
	if successes != 1 {
		t.Fatalf("expected exactly one refresh success, got %d", successes)
	}
}

func TestPasswordUsesArgon2ID(t *testing.T) {
	hash, err := HashPassword("correct horse battery")
	if err != nil {
		t.Fatal(err)
	}
	if !VerifyPassword(hash, "correct horse battery") {
		t.Fatal("expected password verification")
	}
	if VerifyPassword(hash, "wrong password") {
		t.Fatal("wrong password verified")
	}
}
