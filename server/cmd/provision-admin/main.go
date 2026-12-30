package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"remoteassist/server/internal/identity"
)

const provisionConfirmation = "PROMOTE_ADMIN"

var provisionUsernamePattern = regexp.MustCompile(`^[A-Za-z0-9_.-]{3,40}$`)

var (
	errProvisionAccountNotFound = errors.New("account not found")
	errProvisionAccountDisabled = errors.New("account is disabled")
	errProvisionInvalidRole     = errors.New("account has an invalid role")
	errProvisionAlreadyAdmin    = errors.New("account is already an administrator")
)

func validateProvisionInputs(username, confirm, adminURL, runtimeURL string) error {
	if !provisionUsernamePattern.MatchString(username) {
		return errors.New("username must contain 3-40 ASCII letters, digits, dot, underscore or hyphen")
	}
	if confirm != provisionConfirmation {
		return errors.New("exact confirmation PROMOTE_ADMIN is required")
	}
	if strings.TrimSpace(adminURL) == "" {
		return errors.New("ADMIN_DATABASE_URL is required; do not use the runtime DATABASE_URL")
	}
	parsed, err := url.Parse(adminURL)
	if err != nil || (parsed.Scheme != "postgres" && parsed.Scheme != "postgresql") || parsed.Host == "" || parsed.Path == "" {
		return errors.New("ADMIN_DATABASE_URL must be a PostgreSQL connection URL")
	}
	if strings.TrimSpace(runtimeURL) != "" && strings.TrimSpace(adminURL) == strings.TrimSpace(runtimeURL) {
		return errors.New("ADMIN_DATABASE_URL must not be the runtime DATABASE_URL")
	}
	return nil
}

func requirePostgresSuperuser(ctx context.Context, db *sql.DB) error {
	var isSuperuser bool
	if err := db.QueryRowContext(ctx, `SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname=current_user`).Scan(&isSuperuser); err != nil {
		return errors.New("could not verify PostgreSQL administrator privileges")
	}
	if !isSuperuser {
		return errors.New("ADMIN_DATABASE_URL must connect as a PostgreSQL superuser")
	}
	return nil
}

func promoteExistingAdmin(ctx context.Context, db *sql.DB, username string) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return errors.New("could not start administrator promotion transaction")
	}
	defer tx.Rollback()

	var id, role string
	var disabledAt sql.NullTime
	if err := tx.QueryRowContext(ctx, `SELECT id, role, disabled_at FROM users WHERE lower(username)=lower($1) FOR UPDATE`, username).Scan(&id, &role, &disabledAt); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return errProvisionAccountNotFound
		}
		return errors.New("could not read the selected account")
	}
	if disabledAt.Valid {
		return errProvisionAccountDisabled
	}
	if role == "admin" {
		return errProvisionAlreadyAdmin
	}
	if role != "user" {
		return errProvisionInvalidRole
	}

	result, err := tx.ExecContext(ctx, `UPDATE users SET role='admin', updated_at=NOW() WHERE id=$1 AND role='user'`, id)
	if err != nil {
		return errors.New("could not update the selected account")
	}
	rows, err := result.RowsAffected()
	if err != nil {
		return errors.New("could not confirm the account update")
	}
	if rows != 1 {
		return errors.New("account role changed before promotion completed")
	}
	auditID, err := newProvisionAuditID()
	if err != nil {
		return errors.New("could not create the administrator audit record")
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO audit_logs (id, user_id, event_type, metadata_json, created_at) VALUES ($1,$2,'admin.provision',$3::jsonb,NOW())`, auditID, id, `{"operation":"promote_existing_account","source":"provision-admin"}`); err != nil {
		return errors.New("could not write the administrator audit record")
	}
	if err := tx.Commit(); err != nil {
		return errors.New("could not commit the account update")
	}
	return nil
}

func newProvisionAuditID() (string, error) {
	bytes := make([]byte, 16)
	if _, err := rand.Read(bytes); err != nil {
		return "", err
	}
	return "aud_" + hex.EncodeToString(bytes), nil
}

func run() error {
	username := flag.String("username", "", "existing account username to promote")
	confirm := flag.String("confirm", "", "must be PROMOTE_ADMIN")
	flag.Parse()

	adminURL := strings.TrimSpace(os.Getenv("ADMIN_DATABASE_URL"))
	if err := validateProvisionInputs(*username, *confirm, adminURL, os.Getenv("DATABASE_URL")); err != nil {
		return err
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	db, err := identity.OpenPostgres(ctx, adminURL)
	if err != nil {
		return errors.New("administrator database connection failed")
	}
	defer db.Close()
	if err := requirePostgresSuperuser(ctx, db); err != nil {
		return err
	}
	if err := promoteExistingAdmin(ctx, db, *username); err != nil {
		if errors.Is(err, errProvisionAlreadyAdmin) {
			fmt.Println("The account is already an administrator; no changes were made.")
			return nil
		}
		return err
	}
	fmt.Println("Existing account promoted to administrator. Password, devices, sessions and services were not changed.")
	return nil
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "Administrator provisioning failed:", err)
		os.Exit(1)
	}
}
