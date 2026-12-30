package main

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/migration"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestMigrateImportTranscriptsCLI(t *testing.T) {
	t.Parallel()
	var out bytes.Buffer
	if err := runMigrateCLI([]string{"import-transcripts", "-h"}, "", &out); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "import-transcripts") {
		t.Fatalf("usage missing import-transcripts: %q", out.String())
	}
	for _, badArgs := range [][]string{
		{"import-transcripts"},
		{"import-transcripts", "--from", "a", "b"},
		{"import-transcripts", "--unknown"},
	} {
		if err := runMigrateCLI(badArgs, "", io.Discard); err == nil {
			t.Fatalf("expected usage error for %v", badArgs)
		}
	}

	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}

	// Empty source root must exit non-zero.
	out.Reset()
	if err := runMigrateCLI([]string{"import-transcripts", t.TempDir()}, dbPath, &out); err == nil {
		t.Fatal("empty source dir must exit non-zero")
	}

	// Valid JSONL session import via --from, then idempotent re-run via positional arg.
	root := t.TempDir()
	dir := filepath.Join(root, "threads", "thr-cli", "mcode", "sessions", "s-1")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	body := "[对话历史增量 - 智能窗口: 0 条已摘要, 1 条详细]\n" +
		"[0001792935051653-000054-cfbdc53b] [2026-10-25 13:30 UTC 测试员] 帮我看看\n" +
		"[/对话历史]"
	assembled, _ := json.Marshal(map[string]any{
		"v": 1, "t": 1000, "threadId": "thr-cli", "sessionId": "s-1",
		"invocationId": "inv-1", "eventNo": 1000,
		"event": map[string]any{
			"type": "request_generation_assembled",
			"envelope": map[string]any{
				"channels": []any{map[string]any{
					"channel": "message",
					"sourceRefs": []any{map[string]any{
						"owner": "message", "ref": "thr-cli:0001792935051653-000054-cfbdc53b",
					}},
					"body": body,
				}},
			},
		},
	})
	text, _ := json.Marshal(map[string]any{
		"v": 1, "t": 1001, "threadId": "thr-cli", "sessionId": "s-1",
		"invocationId": "inv-1", "eventNo": 1001,
		"event": map[string]any{
			"type": "text", "content": "好的，我来",
			"outputMessage": map[string]any{"textMode": "replace"},
		},
	})
	if err := os.WriteFile(filepath.Join(dir, "events.live.jsonl"), []byte(string(assembled)+"\n"+string(text)+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	out.Reset()
	if err := runMigrateCLI([]string{"import-transcripts", "--from", root}, dbPath, &out); err != nil {
		t.Fatal(err)
	}
	var res migration.TranscriptsImportResult
	if err := json.Unmarshal(out.Bytes(), &res); err != nil {
		t.Fatalf("decode result %q: %v", out.String(), err)
	}
	if res.Sessions != 1 || res.TopicsImported != 1 || res.MessagesImported != 2 {
		t.Fatalf("unexpected result: %+v", res)
	}

	out.Reset()
	if err := runMigrateCLI([]string{"import-transcripts", root}, dbPath, &out); err != nil {
		t.Fatal(err)
	}
	res = migration.TranscriptsImportResult{}
	if err := json.Unmarshal(out.Bytes(), &res); err != nil {
		t.Fatal(err)
	}
	if res.TopicsImported != 0 || res.TopicsSkipped != 1 {
		t.Fatalf("re-import should skip: %+v", res)
	}

	// Malformed JSONL line surfaces sessionErrors and exits non-zero.
	badRoot := t.TempDir()
	badDir := filepath.Join(badRoot, "threads", "thr-bad", "mcode", "sessions", "s-9")
	if err := os.MkdirAll(badDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(badDir, "events.live.jsonl"), []byte("{not json}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	if err := runMigrateCLI([]string{"import-transcripts", "--from", badRoot}, dbPath, &out); err == nil {
		t.Fatal("expected non-zero exit when sessionErrors present")
	}
	if !strings.Contains(out.String(), "sessionErrors") {
		t.Fatalf("output missing sessionErrors: %q", out.String())
	}
}
