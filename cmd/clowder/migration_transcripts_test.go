package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestMigrateImportTranscriptsCLI(t *testing.T) {
	t.Parallel()

	var out bytes.Buffer
	if err := runMigrateCLI([]string{"import-transcripts", "-h"}, "", &out); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "import-transcripts") {
		t.Fatalf("usage not printed: %q", out.String())
	}
	if err := runMigrateCLI([]string{"import-transcripts"}, "", io.Discard); err == nil {
		t.Fatal("expected error when source dir is missing")
	}

	// Fixture: one v1 session database with a single two-field text event.
	root := t.TempDir()
	dir := filepath.Join(root, "threads", "thr-cli", "mcode", "sessions", "s-1")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	v1, err := sql.Open("sqlite", filepath.Join(dir, "invocations.v1.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := v1.Exec(`CREATE TABLE canonical (logical_no INTEGER PRIMARY KEY, projection TEXT NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	projection := `{"v":1,"t":1000,"threadId":"thr-cli","sessionId":"sess-cli","invocationId":"inv-1","event":{"type":"text","content":"hi","assistantOutputFragment":"yo"}}`
	if _, err := v1.Exec(`INSERT INTO canonical (logical_no, projection) VALUES (1, ?)`, projection); err != nil {
		t.Fatal(err)
	}
	if err := v1.Close(); err != nil {
		t.Fatal(err)
	}

	// The CLI requires an existing v2 database file.
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}

	out.Reset()
	if err := runMigrateCLI([]string{"import-transcripts", "--from", root}, dbPath, &out); err != nil {
		t.Fatal(err)
	}
	var res importCLIResult
	if err := json.Unmarshal(out.Bytes(), &res); err != nil {
		t.Fatalf("decode result %q: %v", out.String(), err)
	}
	if res.Sessions != 1 || res.TopicsImported != 1 || res.MessagesImported != 2 {
		t.Fatalf("unexpected result: %+v", res)
	}

	// A re-run against the same database must skip the existing topic.
	out.Reset()
	if err := runMigrateCLI([]string{"import-transcripts", root}, dbPath, &out); err != nil {
		t.Fatal(err)
	}
	res = importCLIResult{}
	if err := json.Unmarshal(out.Bytes(), &res); err != nil {
		t.Fatalf("decode result %q: %v", out.String(), err)
	}
	if res.TopicsImported != 0 || res.TopicsSkipped != 1 {
		t.Fatalf("re-import should skip: %+v", res)
	}
}

type importCLIResult struct {
	Sessions         int `json:"sessions"`
	TopicsImported   int `json:"topicsImported"`
	TopicsSkipped    int `json:"topicsSkipped"`
	MessagesImported int `json:"messagesImported"`
}
