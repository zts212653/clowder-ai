package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/library"
)

func TestCLILibrarySkillResolveAllAndFlags(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(t.TempDir(), "library")
	codexSkills := filepath.Join(home, ".codex", "skills")
	if err := os.MkdirAll(codexSkills, 0o755); err != nil {
		t.Fatal(err)
	}
	mgr := library.NewManager(libDir, library.Options{HomeDir: home, DisablePATH: true})

	// Seed one library skill and an unmanaged dir in codex.
	skDir := filepath.Join(libDir, "skills", "review")
	if err := os.MkdirAll(skDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skDir, "SKILL.md"), []byte("lib-review"), 0o644); err != nil {
		t.Fatal(err)
	}
	libJSON := `{"version":1,"skillMode":"link","instructions":{"agents":[],"sets":[]},"mcp":[],"skills":[{"name":"review","agents":["codex"]}]}`
	if err := os.WriteFile(filepath.Join(libDir, "library.json"), []byte(libJSON), 0o644); err != nil {
		t.Fatal(err)
	}
	userDir := filepath.Join(codexSkills, "review")
	if err := os.MkdirAll(userDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(userDir, "SKILL.md"), []byte("user-review"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Missing --all and name must fail.
	var buf bytes.Buffer
	if err := runLibraryWithManager(mgr, []string{"skill", "resolve", "takeover"}, nil, &buf); err == nil {
		t.Fatal("expected error when neither --all nor name is given")
	}

	// Test trailing flags via reorderFlagsFirst + --json.
	buf.Reset()
	if err := runLibraryWithManager(mgr, []string{"skill", "resolve", "takeover", "review", "--agents", "codex", "--json"}, nil, &buf); err != nil {
		t.Fatalf("resolve takeover: %v (out=%s)", err, buf.String())
	}
	var out skillResolveOutput
	if err := json.Unmarshal(buf.Bytes(), &out); err != nil {
		t.Fatalf("decode json: %v (out=%s)", err, buf.String())
	}
	if out.Action != "takeover" || len(out.Results) != 1 || out.Results[0].Status != "ok" {
		t.Fatalf("unexpected output: %+v", out)
	}

	// Seed a second skill whose folder is missing -> failed status must return non-zero error.
	missingLibJSON := `{"version":1,"skillMode":"link","instructions":{"agents":[],"sets":[]},"mcp":[],"skills":[{"name":"ghost","agents":["codex"]}]}`
	if err := os.WriteFile(filepath.Join(libDir, "library.json"), []byte(missingLibJSON), 0o644); err != nil {
		t.Fatal(err)
	}
	ghostDir := filepath.Join(codexSkills, "ghost")
	if err := os.MkdirAll(ghostDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ghostDir, "SKILL.md"), []byte("user-ghost"), 0o644); err != nil {
		t.Fatal(err)
	}

	buf.Reset()
	err := runLibraryWithManager(mgr, []string{"skill", "resolve", "takeover", "--all", "--json"}, nil, &buf)
	if err == nil {
		t.Fatalf("expected non-nil error when resolve has failed items (out=%s)", buf.String())
	}
	if !strings.Contains(buf.String(), `"status": "failed"`) {
		t.Fatalf("expected JSON failed output before returning error, got: %s", buf.String())
	}

	// Regression: --agents none / - / "" and --all + explicit names must fail with zero side effects.
	badArgsCases := [][]string{
		{"skill", "resolve", "takeover", "--all", "--agents", "none", "--json"},
		{"skill", "resolve", "takeover", "--all", "--agents", "-", "--json"},
		{"skill", "resolve", "takeover", "--all", "--agents", "", "--json"},
		{"skill", "resolve", "takeover", "--all", "ghost", "--json"},
		{"skill", "resolve", "stop", "--all", "--agents", "none"},
	}
	for _, argv := range badArgsCases {
		buf.Reset()
		if err := runLibraryWithManager(mgr, argv, nil, &buf); err == nil {
			t.Fatalf("expected error for invalid args %v, got nil (out=%s)", argv, buf.String())
		}
	}
	// Verify unmanaged ghost directory is untouched after rejected commands.
	if b, err := os.ReadFile(filepath.Join(ghostDir, "SKILL.md")); err != nil || string(b) != "user-ghost" {
		t.Fatalf("rejected commands must have zero side effects: err=%v body=%q", err, string(b))
	}
}
