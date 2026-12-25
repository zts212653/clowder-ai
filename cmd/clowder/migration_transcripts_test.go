package main

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestMigrateImportTranscriptsCLIEmptyRootFails(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := runMigrateCLI([]string{"import-transcripts", t.TempDir()}, dbPath, &out); err == nil {
		t.Fatal("empty source dir must exit non-zero so a wrong --from cannot pass silently")
	}
}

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

	// Fixture: one v1 session directory with a JSONL sidecar carrying a real-
	// shaped assembled envelope and one text event.
	root := t.TempDir()
	dir := filepath.Join(root, "threads", "thr-cli", "mcode", "sessions", "s-1")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "invocations.v1.sqlite"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	body := "[对话历史增量 - 智能窗口: 0 条已摘要, 1 条详细]\n" +
		"[0001792935051653-000054-cfbdc53b] [2026-10-25 13:30 UTC 测试员] 帮我看看\n" +
		"[/对话历史]"
	assembled, err := json.Marshal(map[string]any{
		"v": 1, "t": 1000, "threadId": "thr-cli", "sessionId": "s-1",
		"invocationId": "inv-1", "eventNo": 1000,
		"event": map[string]any{
			"type": "request_generation_assembled",
			"envelope": map[string]any{
				"channels": []any{map[string]any{
					"channel": "message", "accuracy": "exact",
					"sourceRefs": []any{map[string]any{"owner": "message", "ref": "thr-cli:0001792935051653-000054-cfbdc53b"}},
					"body":       body,
				}},
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	text, err := json.Marshal(map[string]any{
		"v": 1, "t": 1001, "threadId": "thr-cli", "sessionId": "s-1",
		"invocationId": "inv-1", "eventNo": 1001,
		"event": map[string]any{
			"type": "text", "content": "好的，我来",
			"outputMessage": map[string]any{"textMode": "replace"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	lines := []string{string(assembled), string(text)}
	if err := os.WriteFile(filepath.Join(dir, "events.live.jsonl"), []byte(strings.Join(lines, "\n")+"\n"), 0o644); err != nil {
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

	// A malformed JSONL line must surface as a session error with a non-zero
	// exit, so a cutover runbook cannot mistake a failed import for success.
	root2 := t.TempDir()
	badDir := filepath.Join(root2, "threads", "thr-bad", "mcode", "sessions", "s-9")
	if err := os.MkdirAll(badDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(badDir, "events.live.jsonl"), []byte("{not json}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	if err2 := runMigrateCLI([]string{"import-transcripts", "--from", root2}, dbPath, &out); err2 == nil {
		t.Fatal("expected non-zero exit when session errors are reported")
	}
	if !strings.Contains(out.String(), "sessionErrors") {
		t.Fatalf("result JSON missing sessionErrors: %q", out.String())
	}
}

type importCLIResult struct {
	Sessions              int `json:"sessions"`
	TopicsImported        int `json:"topicsImported"`
	TopicsSkipped         int `json:"topicsSkipped"`
	MessagesImported      int `json:"messagesImported"`
	AssistantOnlySessions int `json:"assistantOnlySessions"`
	EmptySessions         int `json:"emptySessions"`
}
