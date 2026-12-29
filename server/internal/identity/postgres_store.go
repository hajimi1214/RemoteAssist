package identity

import (
	"context"
	"database/sql"
	"errors"
	"net/url"
	"strings"
	"time"
)

type PostgresStore struct {
	db *sql.DB
}

func NewPostgresStore(db *sql.DB) *PostgresStore {
	return &PostgresStore{db: db}
}

func (s *PostgresStore) Ping(ctx context.Context) error {
	return s.db.PingContext(ctx)
}

// PostgreSQL drivers can include the complete URL or option values in errors.
// Keep those details out of startup logs while preserving cause inspection.
type postgresConnectionError struct {
	message string
	cause   error
}

func (e *postgresConnectionError) Error() string { return e.message }
func (e *postgresConnectionError) Unwrap() error { return e.cause }

func OpenPostgres(ctx context.Context, databaseURL string) (*sql.DB, error) {
	connector, err := newPostgresConnector(withDefaultPostgresConnectTimeout(databaseURL))
	if err != nil {
		return nil, &postgresConnectionError{
			message: "PostgreSQL connection configuration is invalid; check the connection URL and driver options",
			cause:   err,
		}
	}
	db := sql.OpenDB(connector)
	if err := db.PingContext(ctx); err != nil {
		_ = db.Close()
		return nil, &postgresConnectionError{
			message: "PostgreSQL connection failed; check the connection URL, server availability, credentials and TLS settings",
			cause:   err,
		}
	}
	return db, nil
}

func withDefaultPostgresConnectTimeout(databaseURL string) string {
	parsedURL, err := url.Parse(databaseURL)
	if err != nil || (parsedURL.Scheme != "postgres" && parsedURL.Scheme != "postgresql") {
		return databaseURL
	}

	query := parsedURL.Query()
	if query.Get("connect_timeout") == "" || query.Get("connect_timeout") == "0" {
		query.Set("connect_timeout", "2")
		parsedURL.RawQuery = query.Encode()
	}
	return parsedURL.String()
}

func (s *PostgresStore) CreateUser(ctx context.Context, user User) error {
	// Role assignment is intentionally omitted: the database default keeps new
	// runtime-created accounts as regular users, and the runtime role does not
	// need permission to set administrative roles.
	_, err := s.db.ExecContext(ctx, `INSERT INTO users (id, username, email, password_hash, created_at, updated_at, disabled_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
		user.ID, user.Username, user.Email, user.PasswordHash, user.CreatedAt, user.UpdatedAt, user.DisabledAt)
	if err != nil {
		return mapSQLError(err)
	}
	return nil
}

func (s *PostgresStore) GetUserByLogin(ctx context.Context, login string) (User, error) {
	row := s.db.QueryRowContext(ctx, `SELECT id, username, email, password_hash, created_at, updated_at, disabled_at, role, access_token_version FROM users WHERE lower(email)=lower($1) OR lower(username)=lower($1)`, login)
	return scanUser(row)
}

func (s *PostgresStore) GetUserByID(ctx context.Context, id string) (User, error) {
	row := s.db.QueryRowContext(ctx, `SELECT id, username, email, password_hash, created_at, updated_at, disabled_at, role, access_token_version FROM users WHERE id=$1`, id)
	return scanUser(row)
}

func (s *PostgresStore) CreateRefreshToken(ctx context.Context, token RefreshToken) error {
	if token.DeviceID == "" {
		_, err := s.db.ExecContext(ctx, `INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, revoked_at, created_at) VALUES ($1,$2,$3,$4,$5,$6)`,
			token.ID, token.UserID, token.TokenHash, token.ExpiresAt, token.RevokedAt, token.CreatedAt)
		return mapSQLError(err)
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var deviceID string
	if err := tx.QueryRowContext(ctx, `SELECT id FROM devices WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL FOR SHARE`, token.DeviceID, token.UserID).Scan(&deviceID); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ErrRevoked
		}
		return mapSQLError(err)
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO refresh_tokens (id, user_id, device_id, token_hash, expires_at, revoked_at, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
		token.ID, token.UserID, token.DeviceID, token.TokenHash, token.ExpiresAt, token.RevokedAt, token.CreatedAt)
	if err != nil {
		return mapSQLError(err)
	}
	return tx.Commit()
}

func (s *PostgresStore) GetRefreshTokenByHash(ctx context.Context, tokenHash string) (RefreshToken, error) {
	row := s.db.QueryRowContext(ctx, `SELECT id, user_id, device_id, token_hash, expires_at, revoked_at, created_at FROM refresh_tokens WHERE token_hash=$1`, tokenHash)
	var token RefreshToken
	if err := scanRefreshToken(row, &token); err != nil {
		return RefreshToken{}, mapSQLError(err)
	}
	return token, nil
}

func (s *PostgresStore) RotateRefreshToken(ctx context.Context, tokenHash string, replacement RefreshToken, when time.Time) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	if replacement.DeviceID != "" {
		var deviceID string
		if err := tx.QueryRowContext(ctx, `SELECT id FROM devices WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL FOR UPDATE`, replacement.DeviceID, replacement.UserID).Scan(&deviceID); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return ErrRevoked
			}
			return mapSQLError(err)
		}
	}

	var current RefreshToken
	row := tx.QueryRowContext(ctx, `SELECT id, user_id, device_id, token_hash, expires_at, revoked_at, created_at FROM refresh_tokens WHERE token_hash=$1 FOR UPDATE`, tokenHash)
	if err := scanRefreshToken(row, &current); err != nil {
		return mapSQLError(err)
	}
	if current.RevokedAt != nil || !when.Before(current.ExpiresAt) {
		return ErrNotFound
	}
	if replacement.UserID != current.UserID || replacement.DeviceID != current.DeviceID {
		return ErrConflict
	}
	if replacement.TokenHash == "" || replacement.TokenHash == tokenHash {
		return ErrConflict
	}
	var disabledAt sql.NullTime
	if err := tx.QueryRowContext(ctx, `SELECT disabled_at FROM users WHERE id=$1 FOR SHARE`, current.UserID).Scan(&disabledAt); err != nil {
		return mapSQLError(err)
	}
	if disabledAt.Valid {
		return ErrUnauthorized
	}
	if _, err := tx.ExecContext(ctx, `UPDATE refresh_tokens SET revoked_at=$1 WHERE token_hash=$2`, when, tokenHash); err != nil {
		return mapSQLError(err)
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO refresh_tokens (id, user_id, device_id, token_hash, expires_at, revoked_at, created_at) VALUES ($1,$2,NULLIF($3,''),$4,$5,$6,$7)`,
		replacement.ID, replacement.UserID, replacement.DeviceID, replacement.TokenHash, replacement.ExpiresAt, replacement.RevokedAt, replacement.CreatedAt)
	if err != nil {
		return mapSQLError(err)
	}
	return tx.Commit()
}

func (s *PostgresStore) ConsumeRefreshToken(ctx context.Context, tokenHash string, when time.Time) (RefreshToken, error) {
	row := s.db.QueryRowContext(ctx, `
UPDATE refresh_tokens
SET revoked_at=$2
WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at > $2
RETURNING id, user_id, device_id, token_hash, expires_at, revoked_at, created_at`, tokenHash, when)
	var token RefreshToken
	if err := scanRefreshToken(row, &token); err != nil {
		return RefreshToken{}, mapSQLError(err)
	}
	return token, nil
}

func (s *PostgresStore) RevokeRefreshToken(ctx context.Context, tokenHash string, when time.Time) error {
	_, err := s.db.ExecContext(ctx, `UPDATE refresh_tokens SET revoked_at=$1 WHERE token_hash=$2 AND revoked_at IS NULL`, when, tokenHash)
	return mapSQLError(err)
}

func (s *PostgresStore) UpsertDevice(ctx context.Context, device Device) (Device, error) {
	return s.RegisterDevice(ctx, device, "", device.LastSeenAt)
}

func (s *PostgresStore) RegisterDevice(ctx context.Context, device Device, refreshTokenHash string, when time.Time) (Device, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Device{}, err
	}
	defer tx.Rollback()

	var targetID string
	var existingRevokedAt sql.NullTime
	err = tx.QueryRowContext(ctx, `SELECT id, revoked_at FROM devices WHERE user_id=$1 AND device_fingerprint=$2 FOR UPDATE`, device.UserID, device.DeviceFingerprint).Scan(&targetID, &existingRevokedAt)
	existing := err == nil
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return Device{}, mapSQLError(err)
	}
	if !existing {
		targetID = device.ID
	}

	var tokenDeviceID sql.NullString
	if refreshTokenHash != "" {
		var tokenUserID string
		var tokenExpiresAt time.Time
		var tokenRevokedAt sql.NullTime
		err = tx.QueryRowContext(ctx, `SELECT user_id, device_id, expires_at, revoked_at FROM refresh_tokens WHERE token_hash=$1 FOR UPDATE`, refreshTokenHash).Scan(&tokenUserID, &tokenDeviceID, &tokenExpiresAt, &tokenRevokedAt)
		if errors.Is(err, sql.ErrNoRows) {
			return Device{}, ErrUnauthorized
		}
		if err != nil {
			return Device{}, mapSQLError(err)
		}
		if tokenUserID != device.UserID || tokenRevokedAt.Valid || !when.Before(tokenExpiresAt) {
			return Device{}, ErrUnauthorized
		}
		if tokenDeviceID.Valid && tokenDeviceID.String != targetID {
			return Device{}, ErrConflict
		}
		if existingRevokedAt.Valid && tokenDeviceID.Valid {
			return Device{}, ErrRevoked
		}
	} else if existingRevokedAt.Valid {
		// Older clients may register new devices, but cannot reactivate a revoked one.
		return Device{}, ErrRevoked
	}

	row := tx.QueryRowContext(ctx, `
INSERT INTO devices (id, user_id, device_name, device_fingerprint, os_name, app_version, note, last_seen_at, created_at, revoked_at)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NULL)
ON CONFLICT (user_id, device_fingerprint) DO UPDATE
SET device_name=EXCLUDED.device_name, os_name=EXCLUDED.os_name, app_version=EXCLUDED.app_version, last_seen_at=EXCLUDED.last_seen_at, revoked_at=NULL
WHERE devices.revoked_at IS NULL OR $10
RETURNING id, user_id, device_name, device_fingerprint, os_name, app_version, note, last_seen_at, created_at, revoked_at`,
		device.ID, device.UserID, device.DeviceName, device.DeviceFingerprint, device.OSName, device.AppVersion, device.Note, device.LastSeenAt, device.CreatedAt, refreshTokenHash != "")
	created, err := scanDevice(row)
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			return Device{}, ErrRevoked
		}
		return Device{}, err
	}
	if refreshTokenHash != "" {
		if !tokenDeviceID.Valid {
			result, err := tx.ExecContext(ctx, `UPDATE refresh_tokens SET device_id=$1 WHERE token_hash=$2 AND user_id=$3 AND device_id IS NULL AND revoked_at IS NULL AND expires_at>$4`, created.ID, refreshTokenHash, device.UserID, when)
			if err != nil {
				return Device{}, mapSQLError(err)
			}
			rows, err := result.RowsAffected()
			if err != nil {
				return Device{}, err
			}
			if rows != 1 {
				return Device{}, ErrUnauthorized
			}
		}
	}
	if err := tx.Commit(); err != nil {
		return Device{}, err
	}
	return created, nil
}

func (s *PostgresStore) ListDevices(ctx context.Context, userID string) ([]Device, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, user_id, device_name, device_fingerprint, os_name, app_version, note, last_seen_at, created_at, revoked_at FROM devices WHERE user_id=$1 AND revoked_at IS NULL ORDER BY last_seen_at DESC`, userID)
	if err != nil {
		return nil, mapSQLError(err)
	}
	defer rows.Close()
	var out []Device
	for rows.Next() {
		device, err := scanDevice(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, device)
	}
	return out, mapSQLError(rows.Err())
}

func (s *PostgresStore) liveDevicePair(ctx context.Context, userID, hostDeviceID, controllerDeviceID string) (bool, Device, Device, error) {
	var disabledAt *time.Time
	var host, controller Device
	args := []any{&disabledAt}
	args = append(args, deviceScanArgs(&host)...)
	args = append(args, deviceScanArgs(&controller)...)
	err := s.db.QueryRowContext(ctx, `SELECT u.disabled_at,
COALESCE(h.id,''), COALESCE(h.user_id,''), COALESCE(h.device_name,''), COALESCE(h.device_fingerprint,''), COALESCE(h.os_name,''), COALESCE(h.app_version,''), COALESCE(h.note,''), COALESCE(h.last_seen_at,to_timestamp(0)), COALESCE(h.created_at,to_timestamp(0)),
COALESCE(c.id,''), COALESCE(c.user_id,''), COALESCE(c.device_name,''), COALESCE(c.device_fingerprint,''), COALESCE(c.os_name,''), COALESCE(c.app_version,''), COALESCE(c.note,''), COALESCE(c.last_seen_at,to_timestamp(0)), COALESCE(c.created_at,to_timestamp(0))
FROM users u
LEFT JOIN devices h ON h.id=$2 AND h.user_id=u.id AND h.revoked_at IS NULL
LEFT JOIN devices c ON c.id=$3 AND c.user_id=u.id AND c.revoked_at IS NULL
WHERE u.id=$1`, userID, hostDeviceID, controllerDeviceID).Scan(args...)
	if errors.Is(err, sql.ErrNoRows) {
		return false, Device{}, Device{}, ErrUnauthorized
	}
	if err != nil {
		return false, Device{}, Device{}, mapSQLError(err)
	}
	if disabledAt != nil {
		return true, host, controller, nil
	}
	if hostDeviceID == "" || controllerDeviceID == "" || hostDeviceID == controllerDeviceID {
		return false, Device{}, Device{}, ErrInvalidInput
	}
	if host.ID == "" || controller.ID == "" {
		return false, Device{}, Device{}, ErrNotFound
	}
	return false, host, controller, nil
}

func deviceScanArgs(device *Device) []any {
	return []any{&device.ID, &device.UserID, &device.DeviceName, &device.DeviceFingerprint, &device.OSName,
		&device.AppVersion, &device.Note, &device.LastSeenAt, &device.CreatedAt}
}

func (s *PostgresStore) UpdateDeviceNote(ctx context.Context, userID, deviceID, note string) (Device, error) {
	row := s.db.QueryRowContext(ctx, `UPDATE devices SET note=$1 WHERE id=$2 AND user_id=$3 AND revoked_at IS NULL RETURNING id, user_id, device_name, device_fingerprint, os_name, app_version, note, last_seen_at, created_at, revoked_at`, note, deviceID, userID)
	return scanDevice(row)
}

func (s *PostgresStore) RevokeDeviceAndTokens(ctx context.Context, userID, deviceID string, when time.Time) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	result, err := tx.ExecContext(ctx, `UPDATE devices SET revoked_at=$1 WHERE id=$2 AND user_id=$3 AND revoked_at IS NULL`, when, deviceID, userID)
	if err != nil {
		return mapSQLError(err)
	}
	rows, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if rows == 0 {
		return ErrNotFound
	}
	if _, err := tx.ExecContext(ctx, `UPDATE refresh_tokens SET revoked_at=$1 WHERE user_id=$2 AND revoked_at IS NULL AND (device_id=$3 OR device_id IS NULL)`, when, userID, deviceID); err != nil {
		return mapSQLError(err)
	}
	if _, err := tx.ExecContext(ctx, `UPDATE users SET access_token_version=access_token_version+1 WHERE id=$1`, userID); err != nil {
		return mapSQLError(err)
	}
	return tx.Commit()
}

func (s *PostgresStore) RevokeDevice(ctx context.Context, userID, deviceID string, when time.Time) error {
	return s.RevokeDeviceAndTokens(ctx, userID, deviceID, when)
}

func (s *PostgresStore) HeartbeatDevice(ctx context.Context, userID, deviceID string, when time.Time) (Device, error) {
	row := s.db.QueryRowContext(ctx, `UPDATE devices SET last_seen_at=$1 WHERE id=$2 AND user_id=$3 AND revoked_at IS NULL RETURNING id, user_id, device_name, device_fingerprint, os_name, app_version, note, last_seen_at, created_at, revoked_at`, when, deviceID, userID)
	return scanDevice(row)
}

func (s *PostgresStore) AddAuditLog(ctx context.Context, log AuditLog) error {
	_, err := s.db.ExecContext(ctx, `INSERT INTO audit_logs (id, user_id, device_id, event_type, metadata_json, created_at) VALUES ($1,$2,NULLIF($3,''),$4,$5::jsonb,$6)`,
		log.ID, log.UserID, log.DeviceID, log.EventType, log.MetadataJSON, log.CreatedAt)
	return mapSQLError(err)
}

type scanner interface {
	Scan(dest ...any) error
}

func scanUser(row scanner) (User, error) {
	var user User
	if err := row.Scan(&user.ID, &user.Username, &user.Email, &user.PasswordHash, &user.CreatedAt, &user.UpdatedAt, &user.DisabledAt, &user.Role, &user.AccessTokenVersion); err != nil {
		return User{}, mapSQLError(err)
	}
	return user, nil
}

func scanDevice(row scanner) (Device, error) {
	var device Device
	if err := row.Scan(&device.ID, &device.UserID, &device.DeviceName, &device.DeviceFingerprint, &device.OSName, &device.AppVersion, &device.Note, &device.LastSeenAt, &device.CreatedAt, &device.RevokedAt); err != nil {
		return Device{}, mapSQLError(err)
	}
	return device, nil
}

func scanRefreshToken(row scanner, token *RefreshToken) error {
	var deviceID sql.NullString
	if err := row.Scan(&token.ID, &token.UserID, &deviceID, &token.TokenHash, &token.ExpiresAt, &token.RevokedAt, &token.CreatedAt); err != nil {
		return err
	}
	if deviceID.Valid {
		token.DeviceID = deviceID.String
	}
	return nil
}

func mapSQLError(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if strings.Contains(err.Error(), "duplicate key") || strings.Contains(err.Error(), "unique constraint") {
		return ErrConflict
	}
	return err
}
