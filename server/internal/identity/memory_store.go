package identity

import (
	"context"
	"strings"
	"sync"
	"time"
)

type MemoryStore struct {
	mu            sync.Mutex
	users         map[string]User
	userByEmail   map[string]string
	userByName    map[string]string
	refreshTokens map[string]RefreshToken
	devices       map[string]Device
	deviceByFP    map[string]string
	auditLogs     []AuditLog
}

func NewMemoryStore() *MemoryStore {
	return &MemoryStore{
		users:         map[string]User{},
		userByEmail:   map[string]string{},
		userByName:    map[string]string{},
		refreshTokens: map[string]RefreshToken{},
		devices:       map[string]Device{},
		deviceByFP:    map[string]string{},
	}
}

func (s *MemoryStore) Ping(ctx context.Context) error {
	return ctx.Err()
}

func (s *MemoryStore) CreateUser(_ context.Context, user User) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	email := strings.ToLower(user.Email)
	username := strings.ToLower(user.Username)
	if s.userByEmail[email] != "" || s.userByName[username] != "" {
		return ErrConflict
	}
	if user.Role == "" {
		user.Role = "user"
	}
	if user.Role != "user" && user.Role != "admin" {
		return ErrInvalidInput
	}
	s.users[user.ID] = user
	s.userByEmail[email] = user.ID
	s.userByName[username] = user.ID
	return nil
}

func (s *MemoryStore) GetUserByLogin(_ context.Context, login string) (User, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	id := s.userByEmail[strings.ToLower(login)]
	if id == "" {
		id = s.userByName[strings.ToLower(login)]
	}
	user, ok := s.users[id]
	if !ok {
		return User{}, ErrNotFound
	}
	return user, nil
}

func (s *MemoryStore) GetUserByID(_ context.Context, id string) (User, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	user, ok := s.users[id]
	if !ok {
		return User{}, ErrNotFound
	}
	return user, nil
}

func (s *MemoryStore) CreateRefreshToken(_ context.Context, token RefreshToken) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if token.DeviceID != "" {
		device, ok := s.devices[token.DeviceID]
		if !ok || device.UserID != token.UserID || device.RevokedAt != nil {
			return ErrRevoked
		}
	}
	s.refreshTokens[token.TokenHash] = token
	return nil
}

func (s *MemoryStore) GetRefreshTokenByHash(_ context.Context, tokenHash string) (RefreshToken, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	token, ok := s.refreshTokens[tokenHash]
	if !ok {
		return RefreshToken{}, ErrNotFound
	}
	return token, nil
}

func (s *MemoryStore) RotateRefreshToken(_ context.Context, tokenHash string, replacement RefreshToken, when time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	current, ok := s.refreshTokens[tokenHash]
	if !ok || current.RevokedAt != nil || !when.Before(current.ExpiresAt) {
		return ErrNotFound
	}
	if replacement.UserID != current.UserID || replacement.DeviceID != current.DeviceID {
		return ErrConflict
	}
	user, ok := s.users[replacement.UserID]
	if !ok {
		return ErrNotFound
	}
	if user.DisabledAt != nil {
		return ErrUnauthorized
	}
	if replacement.TokenHash == "" || replacement.TokenHash == tokenHash {
		return ErrConflict
	}
	if _, exists := s.refreshTokens[replacement.TokenHash]; exists {
		return ErrConflict
	}
	if replacement.DeviceID != "" {
		device, ok := s.devices[replacement.DeviceID]
		if !ok || device.UserID != replacement.UserID || device.RevokedAt != nil {
			return ErrRevoked
		}
	}
	current.RevokedAt = &when
	s.refreshTokens[tokenHash] = current
	s.refreshTokens[replacement.TokenHash] = replacement
	return nil
}

func (s *MemoryStore) ConsumeRefreshToken(_ context.Context, tokenHash string, when time.Time) (RefreshToken, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	token, ok := s.refreshTokens[tokenHash]
	if !ok || token.RevokedAt != nil || !when.Before(token.ExpiresAt) {
		return RefreshToken{}, ErrNotFound
	}
	token.RevokedAt = &when
	s.refreshTokens[tokenHash] = token
	return token, nil
}

func (s *MemoryStore) RevokeRefreshToken(_ context.Context, tokenHash string, when time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	token, ok := s.refreshTokens[tokenHash]
	if !ok {
		return nil
	}
	token.RevokedAt = &when
	s.refreshTokens[tokenHash] = token
	return nil
}

func (s *MemoryStore) UpsertDevice(ctx context.Context, device Device) (Device, error) {
	return s.RegisterDevice(ctx, device, "", device.LastSeenAt)
}

func (s *MemoryStore) RegisterDevice(_ context.Context, device Device, refreshTokenHash string, when time.Time) (Device, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	key := device.UserID + "|" + device.DeviceFingerprint
	existingID := s.deviceByFP[key]
	targetID := device.ID
	var existing Device
	if existingID != "" {
		targetID = existingID
		existing = s.devices[existingID]
	}

	var token RefreshToken
	if refreshTokenHash != "" {
		var ok bool
		token, ok = s.refreshTokens[refreshTokenHash]
		if !ok || token.UserID != device.UserID || token.RevokedAt != nil || !when.Before(token.ExpiresAt) {
			return Device{}, ErrUnauthorized
		}
		if token.DeviceID != "" && token.DeviceID != targetID {
			return Device{}, ErrConflict
		}
		if existing.RevokedAt != nil && token.DeviceID == targetID {
			return Device{}, ErrRevoked
		}
	} else if existing.RevokedAt != nil {
		// Older clients may register new devices, but cannot reactivate a revoked one.
		return Device{}, ErrRevoked
	}

	if existingID != "" {
		existing.DeviceName = device.DeviceName
		existing.OSName = device.OSName
		existing.AppVersion = device.AppVersion
		existing.LastSeenAt = device.LastSeenAt
		existing.RevokedAt = nil
		device = existing
	} else {
		s.devices[device.ID] = device
		s.deviceByFP[key] = device.ID
	}
	if refreshTokenHash != "" {
		token.DeviceID = targetID
		s.refreshTokens[refreshTokenHash] = token
	}
	return device, nil
}

func (s *MemoryStore) ListDevices(_ context.Context, userID string) ([]Device, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []Device
	for _, device := range s.devices {
		if device.UserID == userID && device.RevokedAt == nil {
			out = append(out, device)
		}
	}
	return out, nil
}

func (s *MemoryStore) UpdateDeviceNote(_ context.Context, userID, deviceID, note string) (Device, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	device, ok := s.devices[deviceID]
	if !ok || device.UserID != userID || device.RevokedAt != nil {
		return Device{}, ErrNotFound
	}
	device.Note = note
	s.devices[deviceID] = device
	return device, nil
}

func (s *MemoryStore) RevokeDeviceAndTokens(_ context.Context, userID, deviceID string, when time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	device, ok := s.devices[deviceID]
	if !ok || device.UserID != userID || device.RevokedAt != nil {
		return ErrNotFound
	}
	user, ok := s.users[userID]
	if !ok {
		return ErrNotFound
	}
	device.RevokedAt = &when
	s.devices[deviceID] = device
	user.AccessTokenVersion++
	s.users[userID] = user
	for hash, token := range s.refreshTokens {
		if token.UserID == userID && token.RevokedAt == nil && (token.DeviceID == deviceID || token.DeviceID == "") {
			token.RevokedAt = &when
			s.refreshTokens[hash] = token
		}
	}
	return nil
}

func (s *MemoryStore) RevokeDevice(ctx context.Context, userID, deviceID string, when time.Time) error {
	return s.RevokeDeviceAndTokens(ctx, userID, deviceID, when)
}

func (s *MemoryStore) HeartbeatDevice(_ context.Context, userID, deviceID string, when time.Time) (Device, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	device, ok := s.devices[deviceID]
	if !ok || device.UserID != userID || device.RevokedAt != nil {
		return Device{}, ErrNotFound
	}
	device.LastSeenAt = when
	s.devices[deviceID] = device
	return device, nil
}

func (s *MemoryStore) AddAuditLog(_ context.Context, log AuditLog) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.auditLogs = append(s.auditLogs, log)
	return nil
}
