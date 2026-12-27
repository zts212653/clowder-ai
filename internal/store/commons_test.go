package store

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/sqliteutil"
)

func TestCommonsSchema(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	if got, err := CommonsSchema(ctx, ""); err != nil || len(got) != 0 {
		t.Fatalf("empty dataPath: got %v, err %v", got, err)
	}

	dir := t.TempDir()
	dataPath := filepath.Join(dir, "instance.db")
	commonsDir := dataPath + ".commons"

	// Missing workspace must return empty without creating .commons/.
	if got, err := CommonsSchema(ctx, dataPath); err != nil || len(got) != 0 {
		t.Fatalf("missing workspace: got %v, err %v", got, err)
	}
	if _, err := os.Stat(commonsDir); !os.IsNotExist(err) {
		t.Fatalf("expected %s not to exist after read-only schema check, stat err=%v", commonsDir, err)
	}

	// Empty 0-byte file returns empty cleanly.
	if err := os.MkdirAll(commonsDir, 0700); err != nil {
		t.Fatal(err)
	}
	emptyDB := filepath.Join(commonsDir, "workspace.db")
	if err := os.WriteFile(emptyDB, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if got, err := CommonsSchema(ctx, dataPath); err != nil || len(got) != 0 {
		t.Fatalf("empty file: got %v, err %v", got, err)
	}
	if err := os.Remove(emptyDB); err != nil {
		t.Fatal(err)
	}

	// Populate tables (including AUTOINCREMENT -> sqlite_sequence), view, index and trigger.
	var out bytes.Buffer
	setupSQL := `
		CREATE TABLE user_profile (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE, value TEXT);
		CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);
		CREATE INDEX idx_notes_body ON notes(body);
		CREATE VIEW active_profile AS SELECT key, value FROM user_profile;
		CREATE TRIGGER trg_notes AFTER INSERT ON notes BEGIN SELECT 1; END;
	`
	if err := RunCommons(ctx, dataPath, setupSQL, false, &out); err != nil {
		t.Fatalf("RunCommons setup: %v", err)
	}

	got, err := CommonsSchema(ctx, dataPath)
	if err != nil {
		t.Fatalf("CommonsSchema: %v", err)
	}
	want := []string{
		"CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)",
		"CREATE TABLE user_profile (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE, value TEXT)",
		"CREATE VIEW active_profile AS SELECT key, value FROM user_profile",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("CommonsSchema mismatch:\ngot:  %#v\nwant: %#v", got, want)
	}
}

func TestSQLiteFileURI(t *testing.T) {
	t.Parallel()
	cases := []struct {
		in   string
		want string
	}{
		{
			in:   "/Users/alice/clowder.db.commons/workspace.db",
			want: "file:///Users/alice/clowder.db.commons/workspace.db",
		},
		{
			in:   `C:\Users\alice\My Data\workspace.db`,
			want: "file:///C:/Users/alice/My%20Data/workspace.db",
		},
		{
			in:   `\\fileserver\share\clowder\workspace.db`,
			want: "file://fileserver/share/clowder/workspace.db",
		},
	}
	for _, tc := range cases {
		if got := sqliteutil.FileURI(tc.in); got != tc.want {
			t.Errorf("sqliteutil.FileURI(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestSQLiteReadOnlyDoesNotCreate(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "missing db")
	db, err := sqliteutil.OpenReadOnly(sqliteutil.FileURI(path), 200)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if db.Ping() == nil {
		t.Fatal("read-only connection opened a missing database")
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("expected no database on disk, stat error: %v", err)
	}
}
