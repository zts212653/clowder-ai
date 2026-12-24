package library

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func TestLibraryProjectsAndSkillImportRejectUNCWithoutStat(t *testing.T) {
	homeDir := t.TempDir()
	libDir := filepath.Join(homeDir, ".clowder-l", "library")
	mgr := NewManager(libDir, Options{HomeDir: homeDir, DisablePATH: true})

	origStat := libraryPathStat
	var statCalls []string
	libraryPathStat = func(name string) (os.FileInfo, error) {
		statCalls = append(statCalls, name)
		return origStat(name)
	}
	t.Cleanup(func() { libraryPathStat = origStat })

	badPaths := []string{
		`\\192.0.2.1\share`,
		`//192.0.2.1/share`,
		`/\192.0.2.1/share`,
		`\/192.0.2.1\share`,
		`\\?\C:\Windows`,
		`\\.\pipe\foo`,
		`\??\C:\Windows`,
		`file://192.0.2.1/share`,
	}

	for _, raw := range badPaths {
		statCalls = nil
		if _, _, err := mgr.AddProject(raw); err == nil {
			t.Fatalf("AddProject(%q) succeeded, want error", raw)
		}
		if len(statCalls) != 0 {
			t.Fatalf("AddProject(%q) called os.Stat(%v); must reject before filesystem access", raw, statCalls)
		}

		statCalls = nil
		if _, err := mgr.SetProjectInstructions(raw, "hi", []string{"codex"}); err == nil {
			t.Fatalf("SetProjectInstructions(%q) succeeded, want error", raw)
		}
		if len(statCalls) != 0 {
			t.Fatalf("SetProjectInstructions(%q) called os.Stat(%v)", raw, statCalls)
		}

		statCalls = nil
		if _, err := mgr.SetProjectSkill(raw, "demo", []string{"codex"}); err == nil {
			t.Fatalf("SetProjectSkill(%q) succeeded, want error", raw)
		}
		if len(statCalls) != 0 {
			t.Fatalf("SetProjectSkill(%q) called os.Stat(%v)", raw, statCalls)
		}

		statCalls = nil
		if _, err := mgr.SetProjectMCP(raw, "demo", []string{"codex"}); err == nil {
			t.Fatalf("SetProjectMCP(%q) succeeded, want error", raw)
		}
		if len(statCalls) != 0 {
			t.Fatalf("SetProjectMCP(%q) called os.Stat(%v)", raw, statCalls)
		}

		statCalls = nil
		if _, _, _, err := mgr.resolveSkillImportRoot(context.Background(), raw); err == nil {
			t.Fatalf("resolveSkillImportRoot(%q) succeeded, want error", raw)
		}
		if len(statCalls) != 0 {
			t.Fatalf("resolveSkillImportRoot(%q) called os.Stat(%v)", raw, statCalls)
		}

		statCalls = nil
		if _, err := mgr.ImportFromMagpie(raw, true, false); err == nil {
			t.Fatalf("ImportFromMagpie(%q) succeeded, want error", raw)
		}
		if len(statCalls) != 0 {
			t.Fatalf("ImportFromMagpie(%q) called os.Stat(%v)", raw, statCalls)
		}
	}

	// Defense-in-depth: legacy library entry with UNC Dir must not trigger os.Stat during view, sync, or removal.
	legacy := &Library{
		Projects: []*Project{
			{Dir: `\\192.0.2.1\legacy-share`},
		},
	}
	statCalls = nil
	views := buildProjectViews(legacy)
	if len(statCalls) != 0 {
		t.Fatalf("buildProjectViews called os.Stat(%v) on legacy UNC project", statCalls)
	}
	if len(views) != 1 || views[0].Exists || views[0].InGit {
		t.Fatalf("expected legacy UNC project view exists=false inGit=false, got %+v", views)
	}

	statCalls = nil
	res := SyncResult{}
	mgr.syncProject(legacy, legacy.Projects[0], &res)
	if len(statCalls) != 0 {
		t.Fatalf("syncProject called os.Stat(%v) on legacy UNC project", statCalls)
	}
	if len(res.Problems) != 1 {
		t.Fatalf("expected 1 problem for legacy UNC project, got %+v", res.Problems)
	}

	statCalls = nil
	if _, err := mgr.removeProject(legacy, `\\192.0.2.1\legacy-share`); err != nil {
		t.Fatalf("removeProject on legacy UNC project failed: %v", err)
	}
	if len(statCalls) != 0 {
		t.Fatalf("removeProject called os.Stat(%v) on legacy UNC project", statCalls)
	}
	if len(legacy.Projects) != 0 {
		t.Fatalf("expected legacy UNC project to be removed, remaining=%+v", legacy.Projects)
	}
}

func TestImportFromMagpieRejectsTraversalSkillNameAndUNCProject(t *testing.T) {
	t.Parallel()
	homeDir := t.TempDir()
	libDir := filepath.Join(homeDir, ".clowder-l", "library")
	magpieDir := filepath.Join(homeDir, "magpie-src")
	if err := os.MkdirAll(filepath.Join(magpieDir, "library", "skills", "good-skill"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(magpieDir, "library", "skills", "good-skill", "SKILL.md"), []byte("# good\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Create a sibling directory outside magpie/library/skills that a "../escape" skill name would try to reach.
	outsideSkill := filepath.Join(magpieDir, "library", "escape")
	if err := os.MkdirAll(outsideSkill, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outsideSkill, "SKILL.md"), []byte("# secret\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	rawJSON := `{
		"skills": [
			{"name": "good-skill", "agents": ["claude"]},
			{"name": "../escape", "agents": ["claude"]},
			{"name": "CON.txt", "agents": ["claude"]}
		],
		"projects": [
			{"dir": "\\\\192.0.2.1\\share"}
		]
	}`
	if err := os.WriteFile(filepath.Join(magpieDir, "library.json"), []byte(rawJSON), 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(libDir, Options{HomeDir: homeDir, DisablePATH: true})
	res, err := mgr.ImportFromMagpie(magpieDir, false, false)
	if err != nil {
		t.Fatalf("ImportFromMagpie: %v", err)
	}
	if res.SkillsImported != 1 {
		t.Fatalf("expected only 1 valid skill imported, got %d (skipped=%v)", res.SkillsImported, res.Skipped)
	}
	if res.ProjectsImported != 0 {
		t.Fatalf("expected ProjectsImported=0 for skipped UNC project, got %d (skipped=%v)", res.ProjectsImported, res.Skipped)
	}
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Projects) != 0 {
		t.Fatalf("expected UNC project in Magpie JSON to be skipped, got %+v", view.Projects)
	}
}

func TestImportFromMagpieRejectsTraversalSetIDAndAlignsCounts(t *testing.T) {
	t.Parallel()
	homeDir := t.TempDir()
	libDir := filepath.Join(homeDir, "lib")
	srcDir := filepath.Join(homeDir, "source")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		t.Fatal(err)
	}
	rawJSON := `{
		"instructions": {"sets": [{"id": "../../fixture", "name": "evil", "on": true}]},
		"projects": [{"dir": "//invalid.example/share"}]
	}`
	if err := os.WriteFile(filepath.Join(srcDir, "library.json"), []byte(rawJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(libDir, Options{HomeDir: homeDir, DisablePATH: true})
	dry, err := mgr.ImportFromMagpie(srcDir, true, false)
	if err != nil {
		t.Fatalf("dry run: %v", err)
	}
	if dry.SetsImported != 0 || dry.ProjectsImported != 0 {
		t.Fatalf("dry run counts mismatch: sets=%d projects=%d skipped=%v", dry.SetsImported, dry.ProjectsImported, dry.Skipped)
	}

	res, err := mgr.ImportFromMagpie(srcDir, false, false)
	if err != nil {
		t.Fatalf("import: %v", err)
	}
	if res.SetsImported != 0 || res.ProjectsImported != 0 {
		t.Fatalf("import counts mismatch: sets=%d projects=%d skipped=%v", res.SetsImported, res.ProjectsImported, res.Skipped)
	}
	if _, err := os.Stat(filepath.Join(homeDir, "fixture.md")); !os.IsNotExist(err) {
		t.Fatalf("traversal instruction set ID wrote outside library dir: err=%v", err)
	}
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Projects) != 0 {
		t.Fatalf("expected 0 saved projects, got %+v", view.Projects)
	}
}

func TestSetProjectSkillAndSyncRejectTraversalSkillName(t *testing.T) {
	t.Parallel()
	homeDir := t.TempDir()
	mgr := NewManager(filepath.Join(homeDir, "lib"), Options{HomeDir: homeDir, DisablePATH: true})
	proj := filepath.Join(homeDir, "repo")
	if err := os.MkdirAll(proj, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(mgr.Dir(), "fixture"), 0o755); err != nil {
		t.Fatal(err)
	}

	if _, err := mgr.SetProjectSkill(proj, "../fixture", []string{"claude"}); err == nil {
		t.Fatal("SetProjectSkill accepted traversal skill name '../fixture', want error")
	}
	if _, err := os.Lstat(filepath.Join(proj, ".claude", "fixture")); !os.IsNotExist(err) {
		t.Fatalf("traversal skill name wrote outside skills dir: err=%v", err)
	}

	// Defense-in-depth: even if a legacy library.json contains a traversal skill name, sync must block it.
	legacyLib := &Library{
		Projects: []*Project{{
			Dir:    proj,
			Skills: map[string][]string{"../fixture": {"claude"}},
		}},
	}
	res := SyncResult{}
	mgr.syncProject(legacyLib, legacyLib.Projects[0], &res)
	if len(res.Problems) == 0 {
		t.Fatalf("expected sync problem for legacy traversal skill name, got %+v", res)
	}
	if _, err := os.Lstat(filepath.Join(proj, ".claude", "fixture")); !os.IsNotExist(err) {
		t.Fatalf("legacy sync placed traversal skill outside skills dir: err=%v", err)
	}
}

func TestPluginTargetRejectsUNCPathsBeforeReader(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	p := targetProbe{homeDir: home, usePATH: true}
	target := p.detectOnePluginTarget(PluginTargetSpec{
		ID:               "demo",
		ResolveBinary:    func() (string, bool) { return "demo", true },
		ConfigDirUnix:    home,
		ConfigDirWindows: home,
		InstructionsPath: `\\invalid.example\share\config.md`,
		MCPPath:          `//invalid.example/share/mcp.json`,
		SkillsDir:        `\\?\C:\Windows\skills`,
	})
	if target.InstructionsPath != "" || target.MCPPath != "" || target.SkillsDir != "" {
		t.Fatalf("expected UNC/device plugin target paths to be cleared, got %+v", target)
	}

	called := false
	target.toInfo(func(tgt *Target) (string, error) {
		called = true
		return "", nil
	})
	if called {
		t.Fatal("target.toInfo invoked reader even though InstructionsPath was UNC")
	}

	// Direct defense-in-depth check on toInfo + readTargetInstrText if a Target struct already holds a UNC path.
	direct := &Target{ID: "demo", Installed: true, InstructionsPath: `\\invalid.example\share\config.md`}
	direct.toInfo(func(tgt *Target) (string, error) {
		if procutil.IsUNCOrDevicePath(tgt.InstructionsPath) {
			called = true
		}
		return "", nil
	})
	if called {
		t.Fatal("target.toInfo passed UNC InstructionsPath directly to reader")
	}
	if _, err := readTargetInstrText(direct); err == nil {
		t.Fatal("readTargetInstrText accepted UNC InstructionsPath")
	}
}

func TestPluginTargetRejectedConfigDirDoesNotDefaultToHome(t *testing.T) {
	home := t.TempDir()
	p := targetProbe{homeDir: home, usePATH: true}
	spec := PluginTargetSpec{
		ID: "demo", ConfigDirEnv: "TEST_PLUGIN_CONFIG",
		InstructionsPath: "guide.md", MCPPath: "config.json", SkillsDir: "skills",
		ResolveBinary: func() (string, bool) { return "demo", true },
	}
	t.Setenv(spec.ConfigDirEnv, "//invalid.example/share")
	target := p.detectOnePluginTarget(spec)
	if target.InstructionsPath != "" || target.MCPPath != "" || target.SkillsDir != "" {
		t.Fatalf("relative paths resolved against rejected config directory: %+v", target)
	}
	t.Setenv(spec.ConfigDirEnv, "")
	if got := p.detectOnePluginTarget(spec).InstructionsPath; got != filepath.Join(home, "guide.md") {
		t.Fatalf("omitted config directory should default to home, got %q", got)
	}
}

func TestImportFromMagpieSkipsUNCInstructionFile(t *testing.T) {
	t.Parallel()
	home, src := t.TempDir(), t.TempDir()
	mgr := NewManager(filepath.Join(home, "lib"), Options{HomeDir: home, DisablePATH: true})
	data := `{"instructions":{"sets":[{"id":"valid","file":"//invalid.example/share/guide.md"}]}}`
	if err := os.WriteFile(filepath.Join(src, "library.json"), []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, dry := range []bool{true, false} {
		res, err := mgr.ImportFromMagpie(src, dry, false)
		if err != nil {
			t.Fatal(err)
		}
		if res.SetsImported != 0 || len(res.Skipped) != 1 {
			t.Fatalf("dry=%v: imported=%d skipped=%v", dry, res.SetsImported, res.Skipped)
		}
	}
}
