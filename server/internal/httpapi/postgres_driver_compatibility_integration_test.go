package httpapi

import (
	"context"
	"database/sql"
	"testing"
	"time"

	"github.com/lib/pq"
)

// This healthy, real-pq compatibility case shares only the existing disposable
// database. It neither changes the blackhole's read-only role nor its oracle.
func testPostgresDriverCompatibility(t *testing.T, admin *sql.DB) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	conn, err := admin.Conn(ctx)
	if err != nil {
		t.Fatal("could not lease the isolated driver compatibility connection")
	}
	defer func() {
		if err := conn.Close(); err != nil {
			t.Error("could not release the isolated driver compatibility connection")
		}
	}()
	if _, err := conn.ExecContext(ctx, "CREATE TEMP TABLE ra_driver_context_compat (id integer PRIMARY KEY, label text NOT NULL)"); err != nil {
		t.Fatal("could not create the temporary driver compatibility table")
	}
	defer func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cleanupCancel()
		if _, err := conn.ExecContext(cleanupCtx, "DROP TABLE IF EXISTS pg_temp.ra_driver_context_compat"); err != nil {
			t.Error("could not remove the temporary driver compatibility table")
		}
	}()

	var id int
	if err := conn.QueryRowContext(ctx, "INSERT INTO ra_driver_context_compat (id,label) VALUES (1,'first') RETURNING id").Scan(&id); err != nil || id != 1 {
		t.Fatal("isolated driver INSERT RETURNING did not preserve its result")
	}
	queryStmt, err := conn.PrepareContext(ctx, "INSERT INTO ra_driver_context_compat (id,label) VALUES ($1,$2) RETURNING id")
	if err != nil {
		t.Fatal("could not prepare the isolated driver returning statement")
	}
	queryErr := queryStmt.QueryRowContext(ctx, 2, "second").Scan(&id)
	closeErr := queryStmt.Close()
	if queryErr != nil || closeErr != nil || id != 2 {
		t.Fatal("isolated prepared query or statement closure did not finish")
	}
	execStmt, err := conn.PrepareContext(ctx, "UPDATE ra_driver_context_compat SET label=$1 WHERE id=$2")
	if err != nil {
		t.Fatal("could not prepare the isolated driver update statement")
	}
	result, execErr := execStmt.ExecContext(ctx, "updated", 2)
	closeErr = execStmt.Close()
	if execErr != nil || closeErr != nil {
		t.Fatal("isolated prepared execution or statement closure did not finish")
	}
	if affected, err := result.RowsAffected(); err != nil || affected != 1 {
		t.Fatal("isolated prepared execution did not preserve the affected row count")
	}

	rows, err := conn.QueryContext(ctx, "SELECT id FROM ra_driver_context_compat ORDER BY id; SELECT 7::integer AS final_value")
	if err != nil {
		t.Fatal("could not query isolated driver result sets")
	}
	types, typeErr := rows.ColumnTypes()
	if typeErr != nil || len(types) != 1 || types[0].DatabaseTypeName() == "" || types[0].ScanType() == nil {
		_ = rows.Close()
		t.Fatal("isolated driver rows lost column type information")
	}
	count, sum := 0, 0
	for rows.Next() {
		if err := rows.Scan(&id); err != nil {
			_ = rows.Close()
			t.Fatal("could not scan isolated driver rows")
		}
		count++
		sum += id
	}
	if rows.Err() != nil || count != 2 || sum != 3 || !rows.NextResultSet() || !rows.Next() {
		_ = rows.Close()
		t.Fatal("isolated driver did not preserve a later result set")
	}
	scanErr := rows.Scan(&id)
	hasExtraRow := rows.Next()
	hasExtraSet := rows.NextResultSet()
	rowsErr := rows.Err()
	closeErr = rows.Close()
	if scanErr != nil || id != 7 || hasExtraRow || hasExtraSet || rowsErr != nil || closeErr != nil {
		t.Fatal("isolated driver multi-result completion or rows closure failed")
	}

	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal("could not begin isolated driver COPY transaction")
	}
	defer func() { _ = tx.Rollback() }()
	copyStmt, err := tx.PrepareContext(ctx, pq.CopyIn("ra_driver_context_compat", "id", "label"))
	if err != nil {
		t.Fatal("could not prepare isolated driver COPY statement")
	}
	_, copyErr := copyStmt.ExecContext(ctx, 3, "copied")
	if copyErr == nil {
		_, copyErr = copyStmt.ExecContext(ctx)
	}
	closeErr = copyStmt.Close()
	if copyErr != nil || closeErr != nil {
		t.Fatal("isolated driver COPY fallback or completion failed")
	}
	if err := tx.Commit(); err != nil {
		t.Fatal("isolated driver transaction commit did not finish")
	}
	if err := conn.QueryRowContext(ctx, "SELECT count(*),sum(id) FROM ra_driver_context_compat").Scan(&count, &sum); err != nil || count != 3 || sum != 6 {
		t.Fatal("isolated driver COPY transaction did not commit exactly once")
	}

	rollback, err := conn.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal("could not begin isolated driver rollback transaction")
	}
	defer func() { _ = rollback.Rollback() }()
	_, execErr = rollback.ExecContext(ctx, "INSERT INTO ra_driver_context_compat (id,label) VALUES (4,'rollback')")
	rollbackErr := rollback.Rollback()
	if execErr != nil || rollbackErr != nil {
		t.Fatal("isolated driver rollback did not finish")
	}
	if err := conn.QueryRowContext(ctx, "SELECT count(*) FROM ra_driver_context_compat").Scan(&count); err != nil || count != 3 {
		t.Fatal("isolated driver rollback changed committed rows")
	}
	if err := conn.PingContext(ctx); err != nil {
		t.Fatal("healthy isolated driver connection was not reusable")
	}
	t.Log("postgres-revalidation-phase=driver-compatibility-ready")
}
