package session

import (
	"crypto/rand"
	"encoding/base32"
	"errors"
	"fmt"
	"math/big"
	"sort"
	"strings"
	"sync"
	"time"
)

type State string

const (
	StateCreated                State = "CREATED"
	StateWaitingForController   State = "WAITING_FOR_CONTROLLER"
	StateWaitingForHostApproval State = "WAITING_FOR_HOST_APPROVAL"
	StateAuthorizedActive       State = "AUTHORIZED_ACTIVE"
	StateDisconnected           State = "DISCONNECTED"
	StateExpired                State = "EXPIRED"
	StateRejected               State = "REJECTED"
)

var (
	ErrNotFound     = errors.New("session not found")
	ErrExpired      = errors.New("session expired")
	ErrInvalidToken = errors.New("invalid token")
	ErrInvalidState = errors.New("invalid session state")
	ErrCapacity     = errors.New("session capacity reached")
)

const WebSocketResumeWindow = 5 * time.Second

type StoreConfig struct {
	CodeTTL         time.Duration
	ActiveTTL       time.Duration
	CleanupInterval time.Duration
	Now             func() time.Time
	MaxSessions     int
}

type Store struct {
	mu          sync.RWMutex
	byID        map[string]*Session
	byCode      map[string]string
	codeTTL     time.Duration
	activeTTL   time.Duration
	maxSessions int
	now         func() time.Time
	stop        chan struct{}
	stopOnce    sync.Once
}

type Session struct {
	ID                          string    `json:"id"`
	Code                        string    `json:"code"`
	State                       State     `json:"state"`
	HostToken                   string    `json:"-"`
	ControllerToken             string    `json:"-"`
	CreatedAt                   time.Time `json:"createdAt"`
	ExpiresAt                   time.Time `json:"expiresAt"`
	UpdatedAt                   time.Time `json:"updatedAt"`
	OwnerUserID                 string    `json:"-"`
	HostDeviceID                string    `json:"hostDeviceId,omitempty"`
	ControllerDeviceID          string    `json:"controllerDeviceId,omitempty"`
	hostResumeUntil             time.Time
	controllerResumeUntil       time.Time
	hostPeerAuthenticated       bool
	controllerPeerAuthenticated bool
}

func NewStore(cfg StoreConfig) *Store {
	if cfg.CodeTTL <= 0 {
		cfg.CodeTTL = 5 * time.Minute
	}
	if cfg.ActiveTTL <= 0 {
		cfg.ActiveTTL = 8 * time.Hour
	}
	if cfg.CleanupInterval <= 0 {
		cfg.CleanupInterval = 30 * time.Second
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.MaxSessions <= 0 {
		cfg.MaxSessions = 4096
	}
	s := &Store{
		byID:        map[string]*Session{},
		byCode:      map[string]string{},
		codeTTL:     cfg.CodeTTL,
		activeTTL:   cfg.ActiveTTL,
		maxSessions: cfg.MaxSessions,
		now:         cfg.Now,
		stop:        make(chan struct{}),
	}
	go s.cleanupLoop(cfg.CleanupInterval)
	return s
}

func (s *Store) Stop() {
	s.stopOnce.Do(func() { close(s.stop) })
}

// Shutdown stops cleanup and invalidates every in-memory session capability.
func (s *Store) Shutdown() {
	s.Stop()
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	for _, current := range s.byID {
		if !isTerminalState(current.State) {
			current.State = StateDisconnected
			current.UpdatedAt = now
		}
		s.clearSessionTokensLocked(current)
		if s.byCode[current.Code] == current.ID {
			delete(s.byCode, current.Code)
		}
	}
}

func (s *Store) CreateShareSession() (*Session, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.byID) >= s.maxSessions {
		s.cleanupLocked()
		if len(s.byID) >= s.maxSessions {
			return nil, "", ErrCapacity
		}
	}

	now := s.now()
	id, err := randomToken(18)
	if err != nil {
		return nil, "", err
	}
	hostToken, err := randomToken(32)
	if err != nil {
		return nil, "", err
	}
	code, err := s.uniqueCodeLocked()
	if err != nil {
		return nil, "", err
	}
	session := &Session{
		ID:        id,
		Code:      code,
		State:     StateWaitingForController,
		HostToken: hostToken,
		CreatedAt: now,
		ExpiresAt: now.Add(s.codeTTL),
		UpdatedAt: now,
	}
	s.byID[id] = session
	s.byCode[code] = id
	return clone(session), hostToken, nil
}

func (s *Store) Join(code string) (*Session, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	code = strings.ToUpper(strings.TrimSpace(code))
	id, ok := s.byCode[code]
	if !ok {
		return nil, "", ErrNotFound
	}
	current := s.byID[id]
	if s.expireIfNeededLocked(current) {
		return clone(current), "", ErrExpired
	}
	if current.State != StateWaitingForController {
		return nil, "", ErrInvalidState
	}
	token, err := randomToken(32)
	if err != nil {
		return nil, "", err
	}
	current.ControllerToken = token
	current.State = StateWaitingForHostApproval
	current.UpdatedAt = s.now()
	return clone(current), token, nil
}

// CreateDeviceSession creates a code-free session after the HTTP layer has
// authenticated ownership of both live devices. Host activation is still an
// explicit protocol transition, so no offer is forwarded before capture starts.
func (s *Store) CreateDeviceSession(userID, hostDeviceID, controllerDeviceID string) (*Session, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if userID == "" || hostDeviceID == "" || controllerDeviceID == "" || hostDeviceID == controllerDeviceID {
		return nil, ErrInvalidState
	}
	s.cleanupLocked()
	for _, current := range s.byID {
		if current.HostDeviceID == hostDeviceID && !isTerminalState(current.State) {
			return nil, ErrInvalidState
		}
	}
	if len(s.byID) >= s.maxSessions {
		return nil, ErrCapacity
	}
	id, err := randomToken(18)
	if err != nil {
		return nil, err
	}
	hostToken, err := randomToken(32)
	if err != nil {
		return nil, err
	}
	controllerToken, err := randomToken(32)
	if err != nil {
		return nil, err
	}
	now := s.now()
	waitTTL := min(s.codeTTL, time.Minute)
	created := &Session{ID: id, State: StateWaitingForHostApproval, HostToken: hostToken, ControllerToken: controllerToken, CreatedAt: now, UpdatedAt: now, ExpiresAt: now.Add(waitTTL), OwnerUserID: userID, HostDeviceID: hostDeviceID, ControllerDeviceID: controllerDeviceID}
	s.byID[id] = created
	return clone(created), nil
}

func (s *Store) PendingDeviceSessions(userID, hostDeviceID string) []*Session {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.cleanupLocked()
	out := make([]*Session, 0)
	for _, current := range s.byID {
		if current.OwnerUserID == userID && current.HostDeviceID == hostDeviceID && current.State == StateWaitingForHostApproval {
			out = append(out, clone(current))
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.Before(out[j].CreatedAt) })
	return out
}

func (s *Store) AcceptDeviceSession(id, userID, hostDeviceID, hostToken string) (*Session, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	current, err := s.getActiveLocked(id)
	if err != nil {
		return nil, err
	}
	if current.OwnerUserID == "" || current.OwnerUserID != userID || current.HostDeviceID != hostDeviceID {
		return nil, ErrNotFound
	}
	if !constantTokenMatch(hostToken, current.HostToken) {
		return nil, ErrInvalidToken
	}
	if current.State != StateWaitingForHostApproval {
		return nil, ErrInvalidState
	}
	if !s.now().Before(current.CreatedAt.Add(s.activeTTL)) {
		return nil, ErrExpired
	}
	current.State = StateAuthorizedActive
	current.UpdatedAt = s.now()
	current.ExpiresAt = current.CreatedAt.Add(s.activeTTL)
	return clone(current), nil
}

// InvalidateDeviceSessions is called after revocation. Capability tokens are
// removed before the HTTP layer closes the corresponding signaling sockets.
func (s *Store) InvalidateDeviceSessions(deviceID string) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var ids []string
	for _, current := range s.byID {
		if current.OwnerUserID != "" && (current.HostDeviceID == deviceID || current.ControllerDeviceID == deviceID) && !isTerminalState(current.State) {
			current.State = StateDisconnected
			current.UpdatedAt = s.now()
			s.clearSessionTokensLocked(current)
			ids = append(ids, current.ID)
		}
	}
	return ids
}

func (s *Store) Approve(id, hostToken string) (*Session, error) {
	return s.transitionWithHostToken(id, hostToken, StateWaitingForHostApproval, StateAuthorizedActive)
}

func (s *Store) Reject(id, hostToken string) (*Session, error) {
	return s.transitionWithHostToken(id, hostToken, StateWaitingForHostApproval, StateRejected)
}

func (s *Store) Disconnect(id, token string) (*Session, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	current, err := s.getActiveLocked(id)
	if err != nil {
		return nil, err
	}
	if !constantTokenMatch(token, current.HostToken) && !constantTokenMatch(token, current.ControllerToken) {
		return nil, ErrInvalidToken
	}
	current.State = StateDisconnected
	current.UpdatedAt = s.now()
	s.clearSessionTokensLocked(current)
	delete(s.byCode, current.Code)
	return clone(current), nil
}

func (s *Store) ValidateToken(id, token string) (*Session, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	current, err := s.getActiveLocked(id)
	if err != nil {
		return nil, "", err
	}
	switch {
	case constantTokenMatch(token, current.HostToken):
		return clone(current), "host", nil
	case constantTokenMatch(token, current.ControllerToken):
		return clone(current), "controller", nil
	default:
		return nil, "", ErrInvalidToken
	}
}

// ValidatePeerToken authenticates the first websocket frame. A suspended role
// must use the one-shot resume handshake instead of a fresh authenticate.
func (s *Store) ValidatePeerToken(id, token, role string, resume bool) (*Session, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	current, err := s.getActiveLocked(id)
	if err != nil {
		return nil, err
	}
	if current.State != StateAuthorizedActive {
		if resume {
			return nil, ErrInvalidState
		}
		actualRole := roleForToken(current, token)
		if actualRole != role || peerAuthenticated(current, role) {
			return nil, ErrInvalidToken
		}
		setPeerAuthenticated(current, role, true)
		return clone(current), nil
	}
	if roleForToken(current, token) != role {
		return nil, ErrInvalidToken
	}
	until := resumeUntil(current, role)
	if resume {
		if !peerAuthenticated(current, role) || until.IsZero() {
			return nil, ErrInvalidState
		}
		if !s.now().Before(until) {
			s.expireResumeLocked(current)
			return nil, ErrExpired
		}
		setResumeUntil(current, role, time.Time{})
		current.UpdatedAt = s.now()
		return clone(current), nil
	}
	if !until.IsZero() || peerAuthenticated(current, role) {
		return nil, ErrInvalidState
	}
	setPeerAuthenticated(current, role, true)
	current.UpdatedAt = s.now()
	return clone(current), nil
}

// BeginPeerResume records a single fixed deadline for an unexpectedly closed
// active websocket role. Repeated observations never extend the lease.
func (s *Store) BeginPeerResume(id, token, role string, window time.Duration) error {
	if window <= 0 || (role != "host" && role != "controller") {
		return ErrInvalidState
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	current, err := s.getActiveLocked(id)
	if err != nil {
		return err
	}
	if current.State != StateAuthorizedActive || roleForToken(current, token) != role {
		return ErrInvalidState
	}
	until := resumeUntil(current, role)
	if !until.IsZero() {
		if !s.now().Before(until) {
			s.expireResumeLocked(current)
			return ErrExpired
		}
		return nil
	}
	setResumeUntil(current, role, s.now().Add(window))
	current.UpdatedAt = s.now()
	return nil
}

func roleForToken(current *Session, token string) string {
	switch {
	case constantTokenMatch(token, current.HostToken):
		return "host"
	case constantTokenMatch(token, current.ControllerToken):
		return "controller"
	default:
		return ""
	}
}

func resumeUntil(current *Session, role string) time.Time {
	if role == "host" {
		return current.hostResumeUntil
	}
	return current.controllerResumeUntil
}

func setResumeUntil(current *Session, role string, until time.Time) {
	if role == "host" {
		current.hostResumeUntil = until
	} else {
		current.controllerResumeUntil = until
	}
}

func peerAuthenticated(current *Session, role string) bool {
	if role == "host" {
		return current.hostPeerAuthenticated
	}
	return current.controllerPeerAuthenticated
}

func setPeerAuthenticated(current *Session, role string, authenticated bool) {
	if role == "host" {
		current.hostPeerAuthenticated = authenticated
	} else {
		current.controllerPeerAuthenticated = authenticated
	}
}

func (s *Store) Get(id string) (*Session, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	current, ok := s.byID[id]
	if !ok {
		return nil, ErrNotFound
	}
	if s.expireIfNeededLocked(current) {
		return clone(current), ErrExpired
	}
	return clone(current), nil
}

func (s *Store) transitionWithHostToken(id, hostToken string, from, to State) (*Session, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	current, err := s.getActiveLocked(id)
	if err != nil {
		return nil, err
	}
	if !constantTokenMatch(hostToken, current.HostToken) {
		return nil, ErrInvalidToken
	}
	if current.OwnerUserID != "" && to == StateAuthorizedActive {
		return nil, ErrInvalidState
	}
	if current.State != from {
		return nil, ErrInvalidState
	}
	if to == StateAuthorizedActive && !s.now().Before(current.CreatedAt.Add(s.activeTTL)) {
		current.State = StateExpired
		current.UpdatedAt = s.now()
		s.clearSessionTokensLocked(current)
		delete(s.byCode, current.Code)
		return nil, ErrExpired
	}
	current.State = to
	current.UpdatedAt = s.now()
	if to == StateAuthorizedActive {
		current.ExpiresAt = current.CreatedAt.Add(s.activeTTL)
	}
	if isTerminalState(to) {
		s.clearSessionTokensLocked(current)
		delete(s.byCode, current.Code)
	}
	return clone(current), nil
}

func (s *Store) getActiveLocked(id string) (*Session, error) {
	current, ok := s.byID[id]
	if !ok {
		return nil, ErrNotFound
	}
	if s.expireIfNeededLocked(current) {
		return current, ErrExpired
	}
	return current, nil
}

func (s *Store) expireIfNeededLocked(current *Session) bool {
	now := s.now()
	deadline := current.ExpiresAt
	if current.State == StateAuthorizedActive {
		deadline = current.CreatedAt.Add(s.activeTTL)
	}
	if current.State == StateWaitingForController || current.State == StateWaitingForHostApproval || current.State == StateCreated || current.State == StateAuthorizedActive {
		if !now.Before(deadline) {
			current.State = StateExpired
			current.UpdatedAt = now
			s.clearSessionTokensLocked(current)
			delete(s.byCode, current.Code)
			return true
		}
		if current.State == StateAuthorizedActive &&
			((!current.hostResumeUntil.IsZero() && !now.Before(current.hostResumeUntil)) ||
				(!current.controllerResumeUntil.IsZero() && !now.Before(current.controllerResumeUntil))) {
			s.expireResumeLocked(current)
			return true
		}
	}
	return current.State == StateExpired
}

func (s *Store) expireResumeLocked(current *Session) {
	current.State = StateDisconnected
	current.UpdatedAt = s.now()
	current.hostResumeUntil = time.Time{}
	current.controllerResumeUntil = time.Time{}
	s.clearSessionTokensLocked(current)
	delete(s.byCode, current.Code)
}

func (s *Store) clearSessionTokensLocked(current *Session) {
	current.HostToken = ""
	current.ControllerToken = ""
	current.hostResumeUntil = time.Time{}
	current.controllerResumeUntil = time.Time{}
	current.hostPeerAuthenticated = false
	current.controllerPeerAuthenticated = false
}

func isTerminalState(state State) bool {
	return state == StateDisconnected || state == StateExpired || state == StateRejected
}

func (s *Store) cleanupLoop(interval time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			s.cleanup()
		case <-s.stop:
			return
		}
	}
}

func (s *Store) cleanup() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.cleanupLocked()
}

func (s *Store) cleanupLocked() {
	for id, current := range s.byID {
		s.expireIfNeededLocked(current)
		if isTerminalState(current.State) {
			if s.byCode[current.Code] == id {
				delete(s.byCode, current.Code)
			}
			delete(s.byID, id)
		}
	}
}

func (s *Store) uniqueCodeLocked() (string, error) {
	for i := 0; i < 10; i++ {
		code, err := randomDigits(8)
		if err != nil {
			return "", err
		}
		if _, exists := s.byCode[code]; !exists {
			return code, nil
		}
	}
	return "", fmt.Errorf("unable to allocate unique code")
}

func clone(in *Session) *Session {
	if in == nil {
		return nil
	}
	out := *in
	return &out
}

func randomDigits(length int) (string, error) {
	var builder strings.Builder
	for i := 0; i < length; i++ {
		n, err := rand.Int(rand.Reader, big.NewInt(10))
		if err != nil {
			return "", err
		}
		builder.WriteByte(byte('0' + n.Int64()))
	}
	return builder.String(), nil
}

func randomToken(bytes int) (string, error) {
	buf := make([]byte, bytes)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return strings.TrimRight(base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString(buf), "="), nil
}

func constantTokenMatch(a, b string) bool {
	if a == "" || b == "" || len(a) != len(b) {
		return false
	}
	var diff byte
	for i := range a {
		diff |= a[i] ^ b[i]
	}
	return diff == 0
}
