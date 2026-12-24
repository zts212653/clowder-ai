package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/applog"
)

func TestExtractLineLevelBoundary(t *testing.T) {
	t.Parallel()
	// Exactly 27 bytes with line[23] == ' ': must not panic accessing line[27].
	line27 := "2026-12-17 11:20:01.000 ERR"
	if len(line27) != 27 {
		t.Fatalf("expected 27-byte test input, got %d", len(line27))
	}
	if lv, ok := extractLineLevel(line27); !ok || lv != applog.LevelInfo {
		t.Fatalf("extractLineLevel(%q) = (%v, %v), want (INF, true)", line27, lv, ok)
	}

	line28 := "2026-12-17 11:20:01.000 ERR "
	if len(line28) != 28 {
		t.Fatalf("expected 28-byte test input, got %d", len(line28))
	}
	if lv, ok := extractLineLevel(line28); !ok || lv != applog.LevelError {
		t.Fatalf("extractLineLevel(%q) = (%v, %v), want (ERR, true)", line28, lv, ok)
	}
}

func TestRunLogsCLIFiltersLevelAndGrep(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")
	logPath := filepath.Join(dir, "server.log")

	content := strings.Join([]string{
		"2026-12-17 11:20:01.000 INF [engine] turn.start topic=aaaa1111 agent=codex",
		"2026-12-17 11:20:02.000 WRN [engine] turn.retry topic=aaaa1111 agent=codex attempt=1",
		"2026-12-17 11:20:03.000 ERR [engine] turn.fail topic=bbbb2222 agent=claude err=\"timeout\"",
		"2026-12-17 11:20:04.000 ERR [http] request.5xx method=POST path=/api/v1/topics status=500",
	}, "\n") + "\n"
	if err := os.WriteFile(logPath, []byte(content), 0o644); err != nil {
		t.Fatalf("write server.log: %v", err)
	}

	var out bytes.Buffer
	if err := runLogsCLI([]string{"--data", dbPath, "--level", "warn", "--grep", "codex"}, dbPath, &out); err != nil {
		t.Fatalf("runLogsCLI warn+grep: %v", err)
	}
	got := strings.TrimSpace(out.String())
	if !strings.Contains(got, "turn.retry") || strings.Contains(got, "turn.start") || strings.Contains(got, "turn.fail") {
		t.Fatalf("unexpected warn+grep output:\n%s", got)
	}

	out.Reset()
	if err := runLogsCLI([]string{"--data", dbPath, "--level", "error"}, dbPath, &out); err != nil {
		t.Fatalf("runLogsCLI error: %v", err)
	}
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(lines) != 2 {
		t.Fatalf("expected 2 error lines, got %d:\n%s", len(lines), out.String())
	}
}
