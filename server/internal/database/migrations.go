package database

import (
	"context"
	"database/sql"
	"embed"
	"fmt"
	"io/fs"
	"sort"
)

//go:embed migrations/*.sql
var migrationFS embed.FS

// A transaction-scoped lock also serializes migrations across server processes.
const migrationLockKey int64 = 0x52454d4f54454153

func Files() ([]string, error) {
	entries, err := fs.Glob(migrationFS, "migrations/*.sql")
	if err != nil {
		return nil, err
	}
	sort.Strings(entries)
	return entries, nil
}

func RunMigrations(ctx context.Context, db *sql.DB) error {
	files, err := Files()
	if err != nil {
		return err
	}
	tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock($1)`, migrationLockKey); err != nil {
		return fmt.Errorf("acquire migration lock: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`); err != nil {
		return err
	}
	for _, file := range files {
		var applied bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version=$1)`, file).Scan(&applied); err != nil {
			return fmt.Errorf("check migration %s: %w", file, err)
		}
		if applied {
			continue
		}
		content, err := migrationFS.ReadFile(file)
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, string(content)); err != nil {
			return fmt.Errorf("%s: %w", file, err)
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO schema_migrations (version) VALUES ($1)`, file); err != nil {
			return fmt.Errorf("record migration %s: %w", file, err)
		}
	}
	return tx.Commit()
}

// VerifyMigrations checks that the schema has exactly the migration set
// supported by this binary. Runtime signaling connections use this read-only
// check so they can fail closed without receiving schema modification rights.
func VerifyMigrations(ctx context.Context, db *sql.DB) error {
	expected, err := Files()
	if err != nil {
		return err
	}

	rows, err := db.QueryContext(ctx, `SELECT version FROM schema_migrations ORDER BY version`)
	if err != nil {
		return fmt.Errorf("read schema migration state: %w", err)
	}
	defer rows.Close()

	index := 0
	for rows.Next() {
		var version string
		if err := rows.Scan(&version); err != nil {
			return fmt.Errorf("read schema migration version: %w", err)
		}
		if index >= len(expected) {
			return fmt.Errorf("database schema contains unsupported migration %q", version)
		}
		if version != expected[index] {
			return fmt.Errorf("database schema migration mismatch at %d: got %q, want %q", index, version, expected[index])
		}
		index++
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("read schema migration state: %w", err)
	}
	if index != len(expected) {
		return fmt.Errorf("database schema is missing migration %q; run the signaling migration command before startup", expected[index])
	}
	return nil
}
