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

func testWindowsPathKey(p string) string {
	return procutil.PathKeyForOS(p, "windows")
}

func testWindowsSamePath(a, b string) bool {
	ka := testWindowsPathKey(a)
	kb := testWindowsPathKey(b)
	return ka != "" && ka == kb
}

func TestDedupeProjectsWithKeyMergesAllFields(t *testing.T) {
	t.Parallel()

	in := []*Project{
		nil,
		{
			Dir:         `C:\Work\Proj`,
			Copy:        false,
			Instr:       "Rule Alpha",
			InstrAgents: []string{"claude"},
			InstrFiles: []ProjectInstrFile{
				{Rel: "CLAUDE.md", Created: false, LastHash: "h1"},
			},
			Skills: map[string][]string{
				"sk1": {"claude"},
			},
			Placed:   []string{".claude/skills/sk1"},
			MadeDirs: []string{".claude/skills"},
			Servers: map[string][]string{
				"mcp1": {"claude"},
			},
			WroteMCP: map[string][]string{
				".mcp.json": {"mcp1"},
			},
			MadeFiles: []string{".mcp.json"},
		},
		{
			Dir: `C:\Work\Other`,
		},
		{
			Dir:         `c:\work\proj`,
			Copy:        true,
			Instr:       "Rule Beta",
			InstrAgents: []string{"codex", "claude"},
			InstrFiles: []ProjectInstrFile{
				{Rel: "claude.md", Created: true, LastHash: "h2"},
				{Rel: "AGENTS.md", Created: true, LastHash: "h3"},
			},
			Skills: map[string][]string{
				"sk1": {"codex"},
				"sk2": {"claude"},
			},
			Placed:   []string{".agents/skills/sk1", ".claude/skills/sk2"},
			MadeDirs: []string{".agents/skills"},
			Servers: map[string][]string{
				"mcp1": {"codex"},
				"mcp2": {"claude"},
			},
			WroteMCP: map[string][]string{
				".mcp.json":          {"mcp2"},
				".codex/config.toml": {"mcp1"},
			},
			MadeFiles: []string{".codex/config.toml"},
		},
		{
			// Exact same instruction text should not be duplicated.
			Dir:   `C:/work/PROJ`,
			Instr: "Rule Alpha\n\nRule Beta",
		},
		{
			// Win32 trailing dot and space must collapse into the same project.
			Dir:    `C:\Work\Proj.`,
			Skills: map[string][]string{"sk3": {"claude"}},
		},
	}

	got := dedupeProjectsWithKey(in, testWindowsPathKey)
	if len(got) != 2 {
		t.Fatalf("expected 2 merged projects, got %d: %+v", len(got), got)
	}
	p := got[0]
	if p.Dir != `C:\Work\Proj` {
		t.Fatalf("expected earliest Dir preserved, got %q", p.Dir)
	}
	if !p.Copy {
		t.Fatalf("expected Copy=true after merge")
	}
	if p.Instr != "Rule Alpha\n\nRule Beta" {
		t.Fatalf("unexpected merged Instr: %q", p.Instr)
	}
	if !slices.Equal(p.InstrAgents, []string{"claude", "codex"}) {
		t.Fatalf("unexpected InstrAgents: %v", p.InstrAgents)
	}
	if len(p.InstrFiles) != 2 {
		t.Fatalf("expected 2 InstrFiles, got %+v", p.InstrFiles)
	}
	if p.InstrFiles[0].Rel != "CLAUDE.md" || !p.InstrFiles[0].Created || p.InstrFiles[0].LastHash != "h1" {
		t.Fatalf("unexpected merged InstrFiles[0]: %+v", p.InstrFiles[0])
	}
	if p.InstrFiles[1].Rel != "AGENTS.md" || !p.InstrFiles[1].Created {
		t.Fatalf("unexpected merged InstrFiles[1]: %+v", p.InstrFiles[1])
	}
	if !slices.Equal(p.Skills["sk1"], []string{"claude", "codex"}) || !slices.Equal(p.Skills["sk2"], []string{"claude"}) || !slices.Equal(p.Skills["sk3"], []string{"claude"}) {
		t.Fatalf("unexpected merged Skills: %+v", p.Skills)
	}
	if !slices.Equal(p.Servers["mcp1"], []string{"claude", "codex"}) || !slices.Equal(p.Servers["mcp2"], []string{"claude"}) {
		t.Fatalf("unexpected merged Servers: %+v", p.Servers)
	}
	if !slices.Equal(p.Placed, []string{".agents/skills/sk1", ".claude/skills/sk1", ".claude/skills/sk2"}) {
		t.Fatalf("unexpected merged Placed: %v", p.Placed)
	}
	if !slices.Equal(p.MadeDirs, []string{".agents/skills", ".claude/skills"}) {
		t.Fatalf("unexpected merged MadeDirs: %v", p.MadeDirs)
	}
	if !slices.Equal(p.MadeFiles, []string{".codex/config.toml", ".mcp.json"}) {
		t.Fatalf("unexpected merged MadeFiles: %v", p.MadeFiles)
	}
	if !slices.Equal(p.WroteMCP[".mcp.json"], []string{"mcp1", "mcp2"}) || !slices.Equal(p.WroteMCP[".codex/config.toml"], []string{"mcp1"}) {
		t.Fatalf("unexpected merged WroteMCP: %+v", p.WroteMCP)
	}
	if got[1].Dir != `C:\Work\Other` {
		t.Fatalf("expected second project untouched, got %q", got[1].Dir)
	}
}

func TestReplaceGitExcludeBlocksCaseInsensitiveCleanup(t *testing.T) {
	t.Parallel()

	initial := strings.Join([]string{
		"*.log",
		"",
		`# >>> clowder: library items placed in C:\Temp\Proj (managed by clowder) >>>`,
		"/AGENTS.md",
		excludeBlockEnd,
		"",
		`# >>> clowder: library items placed in c:\temp\proj (managed by clowder) >>>`,
		"/CLAUDE.md",
		excludeBlockEnd,
		"",
		"*.tmp",
		"",
	}, "\n")

	replacement := strings.Join([]string{
		`# >>> clowder: library items placed in C:\Temp\Proj (managed by clowder) >>>`,
		"/AGENTS.md",
		"/CLAUDE.md",
		excludeBlockEnd,
	}, "\n")

	updated, changed := replaceGitExcludeBlocks(initial, `C:\Temp\Proj`, replacement, testWindowsSamePath)
	if !changed {
		t.Fatalf("expected exclude blocks to change")
	}
	if strings.Count(updated, excludeBlockBeginPrefix) != 1 {
		t.Fatalf("expected duplicate case-variant blocks collapsed to 1, got:\n%s", updated)
	}
	if !strings.Contains(updated, "*.log") || !strings.Contains(updated, "*.tmp") {
		t.Fatalf("user exclude rules must be preserved, got:\n%s", updated)
	}

	cleared, changed := replaceGitExcludeBlocks(initial, `c:\temp\proj`, "", testWindowsSamePath)
	if !changed {
		t.Fatalf("expected clearing duplicate blocks to report changed")
	}
	if strings.Contains(cleared, excludeBlockBeginPrefix) || strings.Contains(cleared, excludeBlockEnd) {
		t.Fatalf("expected all case-variant clowder blocks removed, got:\n%s", cleared)
	}
	if cleared != "*.log\n\n*.tmp\n" {
		t.Fatalf("unexpected cleaned exclude content: %q", cleared)
	}
}

func TestLibraryProjectPathNormalizationAndLoadDedupe(t *testing.T) {
	t.Parallel()

	homeDir := t.TempDir()
	libDir := filepath.Join(homeDir, ".clowder-l", "library")
	projDir := filepath.Join(homeDir, "my-project")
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
	if err := os.MkdirAll(filepath.Join(libDir, "skills", "demo-skill"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(libDir, "skills", "demo-skill", "SKILL.md"), []byte("# demo\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.UpsertMCP(MCPServer{Name: "demo-mcp", Transport: "stdio", Command: "echo", Agents: []string{"claude"}}); err != nil {
		t.Fatal(err)
	}

	variantTrailing := projDir + string(filepath.Separator)
	variantDotDot := filepath.Join(projDir, "nested", "..")

	if _, _, err := mgr.AddProject(projDir); err != nil {
		t.Fatalf("AddProject primary: %v", err)
	}
	if _, _, err := mgr.AddProject(variantTrailing); err != nil {
		t.Fatalf("AddProject trailing slash: %v", err)
	}
	if _, err := mgr.SetProjectInstructions(variantDotDot, "Project rule", []string{"codex"}); err != nil {
		t.Fatalf("SetProjectInstructions: %v", err)
	}
	if _, err := mgr.SetProjectSkill(variantTrailing, "demo-skill", []string{"claude"}); err != nil {
		t.Fatalf("SetProjectSkill: %v", err)
	}
	if _, err := mgr.SetProjectMCP(variantDotDot, "demo-mcp", []string{"claude"}); err != nil {
		t.Fatalf("SetProjectMCP: %v", err)
	}

	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Projects) != 1 {
		t.Fatalf("expected 1 deduplicated project, got %d: %+v", len(view.Projects), view.Projects)
	}
	if view.Projects[0].Instr != "Project rule" || len(view.Projects[0].Skills["demo-skill"]) != 1 || len(view.Projects[0].Servers["demo-mcp"]) != 1 {
		t.Fatalf("expected mutations via path variants to hit same project, got %+v", view.Projects[0])
	}

	if _, err := mgr.RemoveProject(variantDotDot); err != nil {
		t.Fatalf("RemoveProject via path variant: %v", err)
	}
	view, err = mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Projects) != 0 {
		t.Fatalf("expected 0 projects after removal, got %+v", view.Projects)
	}

	// Verify readLibraryFromDisk deduplicates duplicate equivalent entries from disk.
	rawLib := Library{
		Version: 1,
		Projects: []*Project{
			{
				Dir:         projDir,
				Instr:       "From first",
				InstrAgents: []string{"claude"},
				Skills:      map[string][]string{"demo-skill": {"claude"}},
			},
			{
				Dir:         variantDotDot,
				InstrAgents: []string{"codex"},
				Servers:     map[string][]string{"demo-mcp": {"claude"}},
			},
		},
	}
	b, err := json.MarshalIndent(rawLib, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(libDir, "library.json"), b, 0o644); err != nil {
		t.Fatal(err)
	}

	mgr2 := NewManager(libDir, Options{HomeDir: homeDir, DisablePATH: true})
	view2, err := mgr2.View()
	if err != nil {
		t.Fatal(err)
	}
	if len(view2.Projects) != 1 {
		t.Fatalf("expected disk load to dedupe projects to 1, got %d: %+v", len(view2.Projects), view2.Projects)
	}
	if !slices.Equal(view2.Projects[0].InstrAgents, []string{"claude", "codex"}) {
		t.Fatalf("expected merged InstrAgents, got %v", view2.Projects[0].InstrAgents)
	}
	if len(view2.Projects[0].Skills["demo-skill"]) != 1 || len(view2.Projects[0].Servers["demo-mcp"]) != 1 {
		t.Fatalf("expected merged skills and servers, got %+v", view2.Projects[0])
	}
}
