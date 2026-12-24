//go:build windows

package library

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func TestWindowsLibraryProjectCaseInsensitiveDedupAndRemove(t *testing.T) {
	t.Parallel()
	homeDir := t.TempDir()
	libDir := filepath.Join(homeDir, ".clowder-l", "library")
	projDir := filepath.Join(homeDir, "ClowderProj")
	if err := os.MkdirAll(filepath.Join(projDir, ".git", "info"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(homeDir, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(homeDir, ".codex"), 0o755); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(libDir, Options{HomeDir: homeDir, DisablePATH: true})
	if err := os.MkdirAll(filepath.Join(libDir, "skills", "win-skill"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(libDir, "skills", "win-skill", "SKILL.md"), []byte("# win\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.UpsertMCP(MCPServer{Name: "win-mcp", Transport: "stdio", Command: "echo", Agents: []string{"claude"}}); err != nil {
		t.Fatal(err)
	}

	// Registering homeDir under a different case must still be rejected.
	if _, _, err := mgr.AddProject(strings.ToLower(homeDir)); err == nil {
		t.Fatalf("expected lowercase homeDir to be rejected by AddProject")
	}

	lowerProj := strings.ToLower(projDir)
	slashUpperProj := strings.ToUpper(filepath.ToSlash(projDir))

	p1, _, err := mgr.AddProject(projDir)
	if err != nil {
		t.Fatalf("AddProject(%q): %v", projDir, err)
	}
	p2, _, err := mgr.AddProject(lowerProj)
	if err != nil {
		t.Fatalf("AddProject(%q): %v", lowerProj, err)
	}
	if p1.Dir != p2.Dir {
		t.Fatalf("expected AddProject to reuse earliest dir %q, got %q", p1.Dir, p2.Dir)
	}

	if _, err := mgr.SetProjectInstructions(lowerProj, "Windows rule", []string{"codex"}); err != nil {
		t.Fatalf("SetProjectInstructions(lower): %v", err)
	}
	if _, err := mgr.SetProjectSkill(slashUpperProj, "win-skill", []string{"claude"}); err != nil {
		t.Fatalf("SetProjectSkill(slashUpper): %v", err)
	}
	if _, err := mgr.SetProjectMCP(lowerProj, "win-mcp", []string{"claude"}); err != nil {
		t.Fatalf("SetProjectMCP(lower): %v", err)
	}

	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Projects) != 1 {
		t.Fatalf("expected 1 project after case-variant operations, got %d: %+v", len(view.Projects), view.Projects)
	}
	wantDir := procutil.CanonicalPath(projDir)
	if view.Projects[0].Dir != wantDir {
		t.Fatalf("expected canonical Dir %q, got %q", wantDir, view.Projects[0].Dir)
	}
	if view.Projects[0].Instr != "Windows rule" || !slices.Equal(view.Projects[0].Skills["win-skill"], []string{"claude"}) || !slices.Equal(view.Projects[0].Servers["win-mcp"], []string{"claude"}) {
		t.Fatalf("unexpected project state: %+v", view.Projects[0])
	}

	// Verify synced artifacts exist before removal.
	if _, err := os.Stat(filepath.Join(projDir, "AGENTS.md")); err != nil {
		t.Fatalf("expected AGENTS.md synced: %v", err)
	}
	if _, err := os.Stat(filepath.Join(projDir, ".mcp.json")); err != nil {
		t.Fatalf("expected .mcp.json synced: %v", err)
	}

	// Removing using a different case must succeed and clean synced artifacts.
	if _, err := mgr.RemoveProject(lowerProj); err != nil {
		t.Fatalf("RemoveProject(%q): %v", lowerProj, err)
	}
	view, err = mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Projects) != 0 {
		t.Fatalf("expected 0 projects after case-variant removal, got %+v", view.Projects)
	}
	if _, err := os.Stat(filepath.Join(projDir, "AGENTS.md")); !os.IsNotExist(err) {
		t.Fatalf("expected AGENTS.md cleaned up after removal, stat err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(projDir, ".mcp.json")); !os.IsNotExist(err) {
		t.Fatalf("expected .mcp.json cleaned up after removal, stat err=%v", err)
	}
}

func TestWindowsLibraryLoadDeduplicatesCaseVariantProjects(t *testing.T) {
	t.Parallel()
	homeDir := t.TempDir()
	libDir := filepath.Join(homeDir, ".clowder-l", "library")
	projDir := filepath.Join(homeDir, "LegacyDupProj")
	if err := os.MkdirAll(filepath.Join(projDir, ".git", "info"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(libDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(libDir, "skills", "dup-skill"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(libDir, "skills", "dup-skill", "SKILL.md"), []byte("# dup\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	lowerProj := strings.ToLower(projDir)
	excludeFile := filepath.Join(projDir, ".git", "info", "exclude")
	legacyExclude := strings.Join([]string{
		"# user rule",
		"",
		excludeBlockBegin(projDir),
		"/AGENTS.md",
		excludeBlockEnd,
		"",
		excludeBlockBegin(lowerProj),
		"/CLAUDE.md",
		excludeBlockEnd,
		"",
	}, "\n")
	if err := os.WriteFile(excludeFile, []byte(legacyExclude), 0o644); err != nil {
		t.Fatal(err)
	}

	legacy := Library{
		Version: 1,
		MCP: []MCPServer{
			{Name: "dup-mcp", Transport: "stdio", Command: "echo", Agents: []string{"claude"}},
		},
		Projects: []*Project{
			{
				Dir:         projDir,
				Instr:       "Legacy rule",
				InstrAgents: []string{"codex"},
				InstrFiles:  []ProjectInstrFile{{Rel: "AGENTS.md", Created: true}},
				Skills:      map[string][]string{"dup-skill": {"claude"}},
			},
			{
				Dir:         lowerProj,
				InstrAgents: []string{"claude"},
				InstrFiles:  []ProjectInstrFile{{Rel: "CLAUDE.md", Created: true}},
				Servers:     map[string][]string{"dup-mcp": {"claude"}},
				MadeFiles:   []string{".mcp.json"},
				WroteMCP:    map[string][]string{".mcp.json": {"dup-mcp"}},
			},
		},
	}
	b, err := json.MarshalIndent(legacy, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(libDir, "library.json"), b, 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(libDir, Options{HomeDir: homeDir, DisablePATH: true})
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Projects) != 1 {
		t.Fatalf("expected 1 merged project on load, got %d: %+v", len(view.Projects), view.Projects)
	}
	if view.Projects[0].Dir != projDir {
		t.Fatalf("expected earliest Dir %q kept, got %q", projDir, view.Projects[0].Dir)
	}
	if !slices.Equal(view.Projects[0].InstrAgents, []string{"claude", "codex"}) {
		t.Fatalf("expected merged InstrAgents, got %v", view.Projects[0].InstrAgents)
	}

	if _, err := mgr.Sync(); err != nil {
		t.Fatalf("Sync after legacy dedupe: %v", err)
	}
	excludeAfterSync, err := os.ReadFile(excludeFile)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Count(string(excludeAfterSync), excludeBlockBeginPrefix) != 1 {
		t.Fatalf("expected duplicate exclude blocks collapsed to 1 after sync, got:\n%s", string(excludeAfterSync))
	}

	if _, err := mgr.RemoveProject(lowerProj); err != nil {
		t.Fatalf("RemoveProject(%q): %v", lowerProj, err)
	}
	excludeAfterRemove, err := os.ReadFile(excludeFile)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(excludeAfterRemove), excludeBlockBeginPrefix) {
		t.Fatalf("expected all exclude blocks removed, got:\n%s", string(excludeAfterRemove))
	}
	if !strings.Contains(string(excludeAfterRemove), "# user rule") {
		t.Fatalf("expected user exclude rule preserved, got:\n%s", string(excludeAfterRemove))
	}
}
