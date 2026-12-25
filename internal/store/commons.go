package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"modernc.org/sqlite"
	sqlite3 "modernc.org/sqlite/lib"
)

func commonsPaths(dataPath string) (dir, path string, err error) {
	if dataPath == "" {
		return "", "", errors.New("missing instance data path")
	}
	dir, err = filepath.Abs(dataPath + ".commons")
	if err != nil {
		return "", "", err
	}
	return dir, filepath.Join(dir, "workspace.db"), nil
}

func ensureDistinctCommons(dataPath, sharedPath string) error {
	if business, err := os.Stat(dataPath); err == nil {
		if shared, err := os.Stat(sharedPath); err == nil && os.SameFile(business, shared) {
			return errors.New("workspace and business database must be separate files")
		}
	}
	return nil
}

// SQLiteFileURI exposes the file-URI escaping so read-only migration DSNs
// escape paths (spaces, unicode, windows separators) the same way the store
// does internally.
func SQLiteFileURI(p string) string { return sqliteFileURI(p) }

func sqliteFileURI(p string) string {
	slashed := filepath.ToSlash(p)
	// Normalize Windows drive-letter and UNC backslashes even when exercised on Unix tests.
	if strings.HasPrefix(slashed, `\\`) || (len(slashed) >= 3 && ((slashed[0] >= 'A' && slashed[0] <= 'Z') || (slashed[0] >= 'a' && slashed[0] <= 'z')) && slashed[1] == ':' && slashed[2] == '\\') {
		slashed = strings.ReplaceAll(slashed, `\`, "/")
	}
	if strings.HasPrefix(slashed, "//") {
		rest := strings.TrimPrefix(slashed, "//")
		host, restPath, _ := strings.Cut(rest, "/")
		u := url.URL{Scheme: "file", Host: host, Path: "/" + restPath}
		return u.String()
	}
	if !strings.HasPrefix(slashed, "/") {
		slashed = "/" + slashed
	}
	u := url.URL{Scheme: "file", Path: slashed}
	return u.String()
}

// CommonsSchema reads the table and view DDL definitions from the instance's
// shared workspace without creating the database or triggering snapshots.
func CommonsSchema(ctx context.Context, dataPath string) ([]string, error) {
	if strings.TrimSpace(dataPath) == "" {
		return nil, nil
	}
	_, path, err := commonsPaths(dataPath)
	if err != nil {
		return nil, err
	}
	info, err := os.Stat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	if err = ensureDistinctCommons(dataPath, path); err != nil {
		return nil, err
	}
	if info.Size() == 0 {
		return nil, nil
	}

	db, err := sql.Open("sqlite", sqliteFileURI(path)+"?mode=ro&_pragma=busy_timeout(1000)&_pragma=query_only(ON)")
	if err != nil {
		return nil, err
	}
	defer db.Close()

	rows, err := db.QueryContext(ctx, `
		SELECT sql FROM sqlite_schema
		WHERE type IN ('table', 'view')
		  AND sql IS NOT NULL
		  AND name NOT LIKE 'sqlite_%'
		ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var ddls []string
	for rows.Next() {
		var ddl string
		if err = rows.Scan(&ddl); err != nil {
			return nil, err
		}
		ddl = strings.TrimSpace(ddl)
		if ddl != "" {
			ddls = append(ddls, ddl)
		}
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	return ddls, nil
}

// RunCommons opens only the instance's shared workspace. No business schema,
// migrations, history or agent-specific state lives in this database.
func RunCommons(ctx context.Context, dataPath, query string, snapshot bool, out io.Writer) error {
	dir, path, err := commonsPaths(dataPath)
	if err != nil {
		return err
	}
	if err = os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	if err = ensureDistinctCommons(dataPath, path); err != nil {
		return err
	}
	db, err := sql.Open("sqlite", sqliteFileURI(path)+"?_txlock=immediate&_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=foreign_keys(ON)")
	if err != nil {
		return err
	}
	defer db.Close()
	conn, err := openCommons(ctx, db)
	if err != nil {
		return fmt.Errorf("open workspace: %w", err)
	}
	defer conn.Close()

	if snapshot {
		name, err := snapshotCommons(ctx, db, dir, "")
		if err != nil {
			return err
		}
		_, err = fmt.Fprintln(out, name)
		return err
	}
	// Serialize the daily snapshot check and the SQL script under the same
	// writer lock. Deferred read-to-write upgrades can fail with BUSY_SNAPSHOT.
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err = dailySnapshot(ctx, db, tx, dir, time.Now()); err != nil {
		return err
	}

	// The authorizer runs on the pinned SQLite connection for every statement.
	setPolicy := func(policy sqlite.AuthorizerFn) error {
		return conn.Raw(func(driver any) error {
			return driver.(sqlite.AuthorizerRegisterer).RegisterAuthorizer(policy)
		})
	}
	if err = setPolicy(func(action sqlite.AuthorizerActionCode, _, _, _, _ string) sqlite.AuthorizerReturnCode {
		switch action {
		case sqlite.AuthAttach, sqlite.AuthDetach, sqlite.AuthTransaction:
			return sqlite.AuthorizerDeny
		}
		return sqlite.AuthorizerOK
	}); err != nil {
		return err
	}
	err = queryCommons(ctx, tx, query, out)
	resetErr := setPolicy(nil)
	if err != nil {
		return err
	}
	if resetErr != nil {
		return resetErr
	}
	return tx.Commit()
}

// Simultaneous first opens can race when switching the file to WAL, before
// busy_timeout can help. Never replay user SQL.
func openCommons(ctx context.Context, db *sql.DB) (*sql.Conn, error) {
	deadline := time.Now().Add(5 * time.Second)
	for {
		conn, err := db.Conn(ctx)
		var e *sqlite.Error
		if !errors.As(err, &e) || e.Code() != sqlite3.SQLITE_BUSY || time.Now().After(deadline) {
			return conn, err
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(20 * time.Millisecond):
		}
	}
}

func dailySnapshot(ctx context.Context, db *sql.DB, tx *sql.Tx, dir string, now time.Time) error {
	// Keep one automatic snapshot per weekday, leaving manual copies alone.
	daily := filepath.Join(dir, now.Format("Mon")+".db")
	info, err := os.Stat(daily)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if info != nil && info.ModTime().Format(time.DateOnly) == now.Format(time.DateOnly) {
		return nil
	}
	var populated bool
	err = tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM sqlite_schema)").Scan(&populated)
	if err != nil || !populated {
		return err
	}
	_, err = snapshotCommons(ctx, db, dir, daily)
	return err
}

func queryCommons(ctx context.Context, tx *sql.Tx, query string, out io.Writer) error {
	rows, err := tx.QueryContext(ctx, query)
	if err != nil {
		return err
	}
	defer rows.Close()
	columns, err := rows.Columns()
	if err != nil {
		return err
	}
	enc := json.NewEncoder(out)
	if err = enc.Encode(columns); err != nil {
		return err
	}
	values := make([]any, len(columns))
	dest := make([]any, len(columns))
	for i := range values {
		dest[i] = &values[i]
	}
	for rows.Next() {
		if err = rows.Scan(dest...); err != nil {
			return err
		}
		if err = enc.Encode(values); err != nil {
			return err
		}
	}
	return rows.Err()
}

// Publish only complete SQLite snapshots, including committed WAL changes.
func snapshotCommons(ctx context.Context, db *sql.DB, dir, daily string) (string, error) {
	f, err := os.CreateTemp(dir, "snapshot-*.db")
	if err != nil {
		return "", err
	}
	name := f.Name()
	if err = f.Close(); err == nil {
		_, err = db.ExecContext(ctx, "VACUUM INTO ?", name)
	}
	if err == nil && daily != "" {
		err = procutil.RenameWithRetry(name, daily)
		if err == nil {
			return daily, nil
		}
	}
	if err != nil {
		procutil.Remove(name)
		return "", fmt.Errorf("snapshot workspace: %w", err)
	}
	return name, nil
}
