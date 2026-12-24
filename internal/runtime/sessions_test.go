package runtime

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSearchAndReadNativeSessions(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	claudeDir := filepath.Join(root, "claude")
	codexDir := filepath.Join(root, "codex", "2026", "12", "14")
	agyDir := filepath.Join(root, "agy")
	geminiDir := filepath.Join(root, "gemini", "projhash", "chats")

	for _, d := range []string{
		filepath.Join(claudeDir, "-tmp-repo-a"),
		codexDir,
		filepath.Join(agyDir, "conv-agy-001", ".system_generated", "logs"),
		geminiDir,
	} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	// 1. Claude fixture (includes noise lines + pure tool_result user line that should be filtered out by default)
	claudePath := filepath.Join(claudeDir, "-tmp-repo-a", "sess-claude-1.jsonl")
	claudeBody := strings.Join([]string{
		`{"type":"api-request","sessionId":"sess-claude-1","params":{"noise":"unified-search-noise"}}`,
		`{"type":"user","cwd":"/tmp/repo-a","sessionId":"sess-claude-1","timestamp":"2026-12-14T10:00:00Z","message":{"role":"user","content":"帮我排查 unified-search 延迟问题"}}`,
		`{"type":"assistant","cwd":"/tmp/repo-a","sessionId":"sess-claude-1","timestamp":"2026-12-14T10:01:00Z","message":{"role":"assistant","content":[{"type":"thinking","text":"internal"},{"type":"text","text":"已定位到 SQLite trigram 索引缺失"},{"type":"tool_use","name":"bash"}]}}`,
		`{"type":"user","cwd":"/tmp/repo-a","sessionId":"sess-claude-1","timestamp":"2026-12-14T10:01:10Z","message":{"role":"user","content":[{"type":"tool_result","content":"raw-tool-only-marker"}]}}`,
	}, "\n")
	if err := os.WriteFile(claudePath, []byte(claudeBody), 0o644); err != nil {
		t.Fatal(err)
	}

	// 2. Codex fixture
	codexPath := filepath.Join(codexDir, "rollout-2026-12-14T11-00-00-01a27409-723c-7c10-aa72-8e4bd4d3634c.jsonl")
	codexBody := strings.Join([]string{
		`{"type":"session_meta","timestamp":"2026-12-14T11:00:00Z","payload":{"id":"01a27409-723c-7c10-aa72-8e4bd4d3634c","cwd":"/tmp/repo-b"}}`,
		`{"type":"response_item","timestamp":"2026-12-14T11:00:01Z","payload":{"type":"message","role":"developer","content":[{"type":"input_text","text":"developer-only-secret"}]}}`,
		`{"type":"response_item","timestamp":"2026-12-14T11:00:02Z","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"把 unified-search CLI 改成全量默认"}]}}`,
		`{"type":"response_item","timestamp":"2026-12-14T11:00:05Z","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"好的，默认扫本机全部项目目录"}]}}`,
	}, "\n")
	if err := os.WriteFile(codexPath, []byte(codexBody), 0o644); err != nil {
		t.Fatal(err)
	}

	// 3. Antigravity fixture
	agyPath := filepath.Join(agyDir, "conv-agy-001", ".system_generated", "logs", "transcript.jsonl")
	agyBody := strings.Join([]string{
		`{"type":"SYSTEM_MESSAGE","content":"system-only-marker","created_at":"2026-12-14T12:00:00Z"}`,
		`{"type":"USER_INPUT","content":"<USER_REQUEST>\n讨论 unified-search 切法1\n</USER_REQUEST>\n<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>","created_at":"2026-12-14T12:01:00Z"}`,
		`{"type":"PLANNER_RESPONSE","content":"切法1给人和猫分两套入口","created_at":"2026-12-14T12:02:00Z","tool_calls":[{"name":"read_file"}]}`,
	}, "\n")
	if err := os.WriteFile(agyPath, []byte(agyBody), 0o644); err != nil {
		t.Fatal(err)
	}

	// 4. Gemini fixture
	geminiPath := filepath.Join(geminiDir, "session-gem-1.json")
	geminiBody := `{"sessionId":"gem-sess-1","cwd":"/tmp/repo-c","messages":[{"type":"user","content":"unified-search in gemini","timestamp":"2026-12-14T09:00:00Z"},{"type":"gemini","content":"done","timestamp":"2026-12-14T09:01:00Z"}]}`
	if err := os.WriteFile(geminiPath, []byte(geminiBody), 0o644); err != nil {
		t.Fatal(err)
	}
	for path, ts := range map[string]time.Time{
		claudePath: time.Date(2026, 12, 14, 10, 1, 10, 0, time.UTC),
		codexPath:  time.Date(2026, 12, 14, 11, 0, 5, 0, time.UTC),
		agyPath:    time.Date(2026, 12, 14, 12, 2, 0, 0, time.UTC),
		geminiPath: time.Date(2026, 12, 14, 9, 1, 0, 0, time.UTC),
	} {
		_ = os.Chtimes(path, ts, ts)
	}

	dirs := SessionScanDirs{
		ClaudeDir:      claudeDir,
		CodexDir:       filepath.Join(root, "codex"),
		AntigravityDir: agyDir,
		GeminiDir:      filepath.Join(root, "gemini"),
	}

	ctx := context.Background()

	// Cross-source full search matches all 4 CLIs.
	hits, err := SearchNativeSessions(ctx, SessionSearchOptions{
		Query: "unified-search",
		Dirs:  dirs,
	})
	if err != nil {
		t.Fatalf("search all: %v", err)
	}
	if len(hits) != 4 {
		t.Fatalf("expected 4 hits across claude/codex/agy/gemini, got %d: %+v", len(hits), hits)
	}

	// Noise / developer / tool_result / system lines must not match by default.
	for _, noise := range []string{"unified-search-noise", "raw-tool-only-marker", "developer-only-secret", "system-only-marker"} {
		h, err := SearchNativeSessions(ctx, SessionSearchOptions{Query: noise, Dirs: dirs})
		if err != nil {
			t.Fatalf("noise search %s: %v", noise, err)
		}
		if len(h) != 0 {
			t.Fatalf("expected 0 hits for noise %q, got %+v", noise, h)
		}
	}

	// ExcludeSessionIDs skips deduplicated sessions (e.g. already stored in Clowder).
	hits, err = SearchNativeSessions(ctx, SessionSearchOptions{
		Query:             "unified-search",
		ExcludeSessionIDs: map[string]string{"sess-claude-1": "topic-1"},
		Dirs:              dirs,
	})
	if err != nil {
		t.Fatalf("search excluded: %v", err)
	}
	if len(hits) != 3 {
		t.Fatalf("expected 3 hits after excluding claude session, got %d", len(hits))
	}

	// Source alias "agy" resolves to "antigravity".
	hits, err = SearchNativeSessions(ctx, SessionSearchOptions{
		Query:  "切法1",
		Source: "agy",
		Dirs:   dirs,
	})
	if err != nil || len(hits) != 2 {
		t.Fatalf("expected 2 agy hits for 切法1, got len=%d err=%v", len(hits), err)
	}

	// Project filter narrows to matching cwd.
	hits, err = SearchNativeSessions(ctx, SessionSearchOptions{
		Query:       "unified-search",
		ProjectPath: "/tmp/repo-b",
		Dirs:        dirs,
	})
	if err != nil || len(hits) != 1 || hits[0].Source != "codex" {
		t.Fatalf("expected only codex hit for /tmp/repo-b, got %+v err=%v", hits, err)
	}

	// ReadNativeSession returns normalized turns and supports turn range slicing + prefix ID.
	res, err := ReadNativeSession(ctx, "codex", "01a27409", 1, 2, false, dirs)
	if err != nil {
		t.Fatalf("read codex: %v", err)
	}
	if res.TotalTurns != 2 || len(res.Turns) != 2 || res.Turns[0].Role != "user" || res.Turns[1].Role != "assistant" {
		t.Fatalf("unexpected codex read result: %+v", res)
	}

	// Since filter works.
	hits, err = SearchNativeSessions(ctx, SessionSearchOptions{
		Query: "unified-search",
		Since: time.Date(2026, 12, 14, 11, 30, 0, 0, time.UTC),
		Dirs:  dirs,
	})
	if err != nil || len(hits) != 1 || hits[0].Source != "antigravity" {
		t.Fatalf("expected only agy hit after 11:30Z, got %+v err=%v", hits, err)
	}

	// Explicit Dirs override must not inherit host Extra*Dirs (prevents leaking host sessions).
	resolved := resolveDirs(dirs)
	if len(resolved.ExtraClaudeDirs) != 0 || len(resolved.ExtraCodexDirs) != 0 ||
		len(resolved.ExtraAntigravityDirs) != 0 || len(resolved.ExtraGeminiDirs) != 0 {
		t.Fatalf("resolveDirs leaked host extra dirs: %+v", resolved)
	}
}
