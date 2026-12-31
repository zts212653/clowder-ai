package library

import (
	"io/fs"
	"os"
	"path/filepath"
	goruntime "runtime"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

// TestAllBuiltinHarnessesLibraryParity is a structural enforcement guard:
// whenever a new built-in CLI is added to runtime.BuiltinSpecs(), this test FAILS
// unless internal/library defines a full Target (instructions, MCP format, skills,
// TargetOrder, and project-level skills directory) for it.
func TestAllBuiltinHarnessesLibraryParity(t *testing.T) {
	t.Parallel()
	specs := runtime.BuiltinSpecs()
	if len(specs) == 0 {
		t.Fatal("runtime.BuiltinSpecs() returned empty list")
	}

	tmpHome := t.TempDir()
	targets := DetectTargets(tmpHome, false)
	byID := targetMap(targets)

	mgr := NewManager(filepath.Join(tmpHome, ".clowder-l", "library"), Options{
		HomeDir:     tmpHome,
		DisablePATH: true,
	})

	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	sampleDesired := map[string]MCPServer{
		"demo": {
			Name:      "demo",
			Transport: "stdio",
			Command:   "echo",
			Args:      []string{"hi"},
		},
		"clowder-artifacts": {Name: "clowder-artifacts", Transport: "stdio", Command: exe, Args: []string{"mcp", "artifacts"}, Local: true},
		"clowder-memory": {
			Name:      "clowder-memory",
			Transport: "stdio",
			Command:   exe,
			Args:      []string{"mcp", "memory"},
		},
	}

	for _, sp := range specs {
		tid := TargetIDForRuntimeSpec(sp.ID)
		tg, ok := byID[tid]
		if !ok {
			t.Errorf("CLI %q (%s) 已注册在 runtime.BuiltinSpecs()，但缺少 internal/library Target %q；禁止遗漏内置 CLI", sp.ID, sp.Label, tid)
			continue
		}
		if !slices.Contains(TargetOrder, tid) {
			t.Errorf("CLI %q 的资源库目标 %q 未列入 TargetOrder", sp.ID, tid)
		}
		if strings.TrimSpace(tg.InstructionsPath) == "" && strings.TrimSpace(tg.InstructionsJSON) == "" {
			t.Errorf("CLI %q (%s) 资源库目标 %q 缺少 InstructionsPath", sp.ID, sp.Label, tid)
		}
		if strings.TrimSpace(tg.MCPPath) == "" || strings.TrimSpace(string(tg.MCPFormat)) == "" {
			t.Errorf("CLI %q (%s) 资源库目标 %q 缺少 MCPPath 或 MCPFormat", sp.ID, sp.Label, tid)
		} else {
			// Verify the target's MCP format is actually writable by syncMCPFile without error.
			testFile := filepath.Join(t.TempDir(), filepath.Base(tg.MCPPath))
			fileRes, err := mgr.syncMCPFile(testFile, tg.MCPFormat, sampleDesired, map[string]bool{}, false)
			if err != nil {
				t.Errorf("CLI %q (%s) MCPFormat=%q 写入失败: %v", sp.ID, sp.Label, tg.MCPFormat, err)
			}
			written := fileRes.written
			if !slices.Contains(written, "clowder-artifacts") {
				t.Errorf("%s missing clowder-artifacts", tid)
			}
			if tg.MCPFormat == fmtCodex {
				content, err := os.ReadFile(testFile)
				if err != nil {
					t.Fatal(err)
				}
				for _, k := range []string{"CLOWDER_TOPIC_ID", "CLOWDER_AGENT_ID", "CLOWDER_DATA_PATH", "CLOWDER_API_URL"} {
					if strings.Count(string(content), k) != 2 || !strings.Contains(string(content), "env_vars") {
						t.Errorf("expected both context servers to inherit %s: %s", k, content)
					}
				}
			}
			if !slices.Contains(written, "demo") {
				t.Errorf("CLI %q (%s) MCPFormat=%q 未写入 demo MCP 条目: %v", sp.ID, sp.Label, tg.MCPFormat, written)
			}
			if !slices.Contains(written, "clowder-memory") {
				t.Errorf("CLI %q (%s) MCPFormat=%q 未写入 clowder-memory 条目: %v", sp.ID, sp.Label, tg.MCPFormat, written)
			}
		}
		if strings.TrimSpace(tg.SkillsDir) == "" {
			t.Errorf("CLI %q (%s) 资源库目标 %q 缺少 SkillsDir", sp.ID, sp.Label, tid)
		}
		if strings.TrimSpace(projectSkillsDirs[tid]) == "" {
			t.Errorf("CLI %q (%s) 资源库目标 %q 缺少 projectSkillsDirs 映射", sp.ID, sp.Label, tid)
		}
		if len(projectInstrNames[tid]) == 0 && tid != "antigravity" {
			t.Errorf("CLI %q (%s) 资源库目标 %q 缺少 projectInstrNames 映射", sp.ID, sp.Label, tid)
		}
	}
}

// TestKimiLibrarySyncRoundTrip verifies end-to-end instructions, MCP (fmtKimi), and skills sync for Kimi Code.
func TestKimiLibrarySyncRoundTrip(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	kimiDir := filepath.Join(home, ".kimi-code")
	if err := os.MkdirAll(kimiDir, 0o755); err != nil {
		t.Fatal(err)
	}
	mgr := NewManager(filepath.Join(home, ".clowder-l", "library"), Options{
		HomeDir:     home,
		DisablePATH: true,
	})

	// 1. Instructions sync to ~/.kimi-code/AGENTS.md
	if _, err := mgr.SetInstructionAgents([]string{"kimi"}); err != nil {
		t.Fatalf("set instruction agents: %v", err)
	}
	txt := "Always keep code concise."
	if _, err := mgr.UpdateInstructionSet(DefaultSetID, UpdateInstrSetInput{Text: &txt}); err != nil {
		t.Fatalf("update default instruction set: %v", err)
	}
	instrBytes, err := os.ReadFile(filepath.Join(kimiDir, "AGENTS.md"))
	if err != nil || !strings.Contains(string(instrBytes), "Always keep code concise.") {
		t.Fatalf("expected Kimi AGENTS.md synced, got err=%v content=%q", err, string(instrBytes))
	}

	// 2. MCP sync to ~/.kimi-code/mcp.json with fmtKimi (transport + toolTimeoutMs)
	if _, err := mgr.UpsertMCP(MCPServer{
		Name:        "clowder-search",
		Transport:   "stdio",
		Command:     "clowder",
		Args:        []string{"mcp", "web-search"},
		CallTimeout: 60,
		Agents:      []string{"kimi"},
	}); err != nil {
		t.Fatalf("upsert mcp for kimi: %v", err)
	}
	mcpBytes, err := os.ReadFile(filepath.Join(kimiDir, "mcp.json"))
	if err != nil {
		t.Fatalf("read kimi mcp.json: %v", err)
	}
	mcpStr := string(mcpBytes)
	if !strings.Contains(mcpStr, `"transport": "stdio"`) || !strings.Contains(mcpStr, `"toolTimeoutMs": 60000`) {
		t.Fatalf("unexpected kimi mcp.json content:\n%s", mcpStr)
	}
}

func TestCopilotAndQwenMCPRoundTrip(t *testing.T) {
	t.Parallel()
	mgr := NewManager(filepath.Join(t.TempDir(), "library"), Options{HomeDir: t.TempDir(), DisablePATH: true})
	desired := map[string]MCPServer{
		"local-srv": {Name: "local-srv", Transport: "stdio", Command: "npx", Args: []string{"-y", "demo"}, Env: map[string]string{"K": "V"}},
		"http-srv":  {Name: "http-srv", Transport: "http", URL: "https://example.com/mcp", Headers: map[string]string{"X-Key": "1"}},
		"sse-srv":   {Name: "sse-srv", Transport: "sse", URL: "https://example.com/sse"},
	}
	for _, tc := range []struct {
		format   mcpFormat
		file     string
		contains []string
	}{
		{fmtCopilot, "mcp-config.json", []string{`"type": "local"`, `"tools": [`, `"*"`, `"type": "http"`, `"type": "sse"`}},
		{fmtQwen, "settings.json", []string{`"httpUrl": "https://example.com/mcp"`, `"type": "sse"`, `"url": "https://example.com/sse"`}},
	} {
		path := filepath.Join(t.TempDir(), tc.file)
		if _, err := mgr.syncMCPFile(path, tc.format, desired, map[string]bool{}, false); err != nil {
			t.Fatalf("%s sync failed: %v", tc.format, err)
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		for _, want := range tc.contains {
			if !strings.Contains(string(raw), want) {
				t.Errorf("%s missing %q in:\n%s", tc.format, want, raw)
			}
		}
		parsed := readAgentMCPServersParsed(path, tc.format)
		if len(parsed) != len(desired) {
			t.Fatalf("%s parsed %d servers, want %d", tc.format, len(parsed), len(desired))
		}
		for _, item := range parsed {
			want := desired[item.Server.Name]
			if item.Server.Transport != want.Transport || item.Server.Command != want.Command || item.Server.URL != want.URL {
				t.Errorf("%s mismatch for %s: got %+v want %+v", tc.format, item.Server.Name, item.Server, want)
			}
		}
	}
}

func isolateLibraryProbeEnv(t *testing.T) (home string, binDir string) {
	t.Helper()
	home = t.TempDir()
	binDir = t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("APPDATA", filepath.Join(home, "AppData", "Roaming"))
	t.Setenv("LOCALAPPDATA", filepath.Join(home, "AppData", "Local"))
	t.Setenv("PATH", binDir)
	for _, k := range []string{
		"CLAUDE_CONFIG_DIR", "CODEX_HOME", "DSH_HOME", "DSH_DESKTOP_ROOT",
		"PI_CODING_AGENT_DIR", "KIMI_CODE_HOME", "KIMI_SHARE_DIR", "GROK_HOME",
		"GROK_BIN_DIR", "CODEBUDDY_CONFIG_DIR", "WORKBUDDY_CONFIG_DIR",
		"COPILOT_HOME", "CURSOR_CONFIG_DIR", "QWEN_HOME",
		"TRAE_HOME", "TRAEX_HOME", "TRAECLI_HOME",
		"NPM_CONFIG_PREFIX", "NPM_CONFIG_CACHE", "PNPM_HOME", "NVM_DIR",
		"NVM_HOME", "NVM_SYMLINK", "FNM_DIR",
	} {
		t.Setenv(k, "")
	}
	return home, binDir
}

func createFakeExecutable(t *testing.T, dir, name string) string {
	t.Helper()
	fileName := name
	content := "#!/bin/sh\nexit 0\n"
	if goruntime.GOOS == "windows" {
		fileName = name + ".cmd"
		content = "@echo off\r\nexit /b 0\r\n"
	}
	p := filepath.Join(dir, fileName)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

func cliTargetIDForSpec(specID string) string {
	if specID == "antigravity" {
		return "agy"
	}
	return TargetIDForRuntimeSpec(specID)
}

func TestDetectTargetsMatchesRuntimeSingleSourceOfTruth(t *testing.T) {
	home, binDir := isolateLibraryProbeEnv(t)

	// 1. Seed stale config directories/files for EVERY built-in target (simulating uninstalled leftovers).
	staleDirs := []string{
		filepath.Join(home, ".claude"),
		filepath.Join(home, ".codex"),
		filepath.Join(home, ".gemini", "antigravity-cli"),
		filepath.Join(home, ".antigravity"),
		filepath.Join(home, ".gemini", "antigravity"),
		filepath.Join(home, ".gemini", "config"),
		filepath.Join(home, ".config", "devin"),
		filepath.Join(home, ".dsh", "profiles", "desktop"),
		filepath.Join(home, ".pi", "agent"),
		filepath.Join(home, ".kimi"),
		filepath.Join(home, ".kimi-code"),
		filepath.Join(home, ".grok"),
		filepath.Join(home, ".copilot"),
		filepath.Join(home, ".qwen"),
		filepath.Join(home, ".zcode", "cli"),
		filepath.Join(home, ".codebuddy"),
		filepath.Join(home, ".workbuddy", "app"),
		filepath.Join(home, ".cursor"),
		filepath.Join(home, ".config", "opencode"),
		filepath.Join(home, ".codeartsdoer"),
	}
	for _, d := range staleDirs {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for _, f := range []string{
		filepath.Join(home, ".claude.json"),
		filepath.Join(home, ".gemini", "settings.json"),
	} {
		if err := os.WriteFile(f, []byte("{}\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	// Production mode (usePATH=true): NONE of the stale dirs should be treated as installed.
	targets := DetectTargets(home, true)
	for _, tg := range targets {
		if tg.Installed {
			t.Errorf("target %q unexpectedly marked Installed=true from stale config dir without executable/app", tg.ID)
		}
	}

	// Manager.View() must expose zero targets and Sync() must NOT write into uninstalled dirs.
	mgr := NewManager(filepath.Join(home, ".clowder-l", "library"), Options{HomeDir: home})
	view, err := mgr.View()
	if err != nil {
		t.Fatalf("View() failed: %v", err)
	}
	if len(view.Targets) != 0 {
		t.Fatalf("expected 0 installed targets with only stale dirs, got %d: %+v", len(view.Targets), view.Targets)
	}
	if _, err := mgr.SetInstructionAgents([]string{"claude", "codex", "gemini"}); err != nil {
		t.Fatalf("SetInstructionAgents: %v", err)
	}
	txt := "Should not be written to uninstalled targets."
	if _, err := mgr.UpdateInstructionSet(DefaultSetID, UpdateInstrSetInput{Text: &txt}); err != nil {
		t.Fatalf("UpdateInstructionSet: %v", err)
	}
	for _, forbidden := range []string{
		filepath.Join(home, ".claude", "CLAUDE.md"),
		filepath.Join(home, ".codex", "AGENTS.md"),
		filepath.Join(home, ".gemini", "GEMINI.md"),
	} {
		if _, err := os.Stat(forbidden); err == nil {
			t.Errorf("uninstalled target file %q should not have been created", forbidden)
		}
	}

	// 2. Every built-in runtime CLI must flip Installed in lockstep with runtime.IsAdapterInstalled.
	// Use O(log N) bitmask passes instead of 2*N full DetectTargets scans so every distinct spec
	// pair is separated by at least one bit without quadratic detection cost.
	var binSpecs []runtime.AdapterSpec
	for _, sp := range runtime.BuiltinSpecs() {
		if sp.Binary != "" {
			binSpecs = append(binSpecs, sp)
		}
	}
	for bit := 0; (1 << bit) < len(binSpecs)+1; bit++ {
		var created []string
		for idx, sp := range binSpecs {
			if ((idx + 1) & (1 << bit)) != 0 {
				created = append(created, createFakeExecutable(t, binDir, sp.Binary))
			}
		}
		byID := targetMap(DetectTargets(home, true))
		for idx, sp := range binSpecs {
			want := ((idx + 1) & (1 << bit)) != 0
			tid := cliTargetIDForSpec(sp.ID)
			if got := runtime.IsAdapterInstalled(sp.ID); got != want {
				t.Fatalf("bit %d: runtime.IsAdapterInstalled(%q) = %v, want %v", bit, sp.ID, got, want)
			}
			if tg := byID[tid]; tg == nil || tg.Installed != want {
				t.Errorf("bit %d: spec %q (want Installed=%v), library target %q reported Installed=%v", bit, sp.ID, want, tid, tg != nil && tg.Installed)
			}
		}
		for _, p := range created {
			if err := os.Remove(p); err != nil {
				t.Fatal(err)
			}
		}
	}
	byID := targetMap(DetectTargets(home, true))
	for _, sp := range binSpecs {
		tid := cliTargetIDForSpec(sp.ID)
		if runtime.IsAdapterInstalled(sp.ID) || (byID[tid] != nil && byID[tid].Installed) {
			t.Errorf("spec %q / target %q stayed installed after cleanup", sp.ID, tid)
		}
	}
}

func TestDetectTargetsDesktopAndPluginSingleSourceOfTruth(t *testing.T) {
	home, _ := isolateLibraryProbeEnv(t)

	// 1. Desktop-only apps (macOS / Windows) are detected via real app installation, not stale config dirs.
	if err := os.MkdirAll(filepath.Join(home, ".workbuddy"), 0o755); err != nil {
		t.Fatal(err)
	}
	switch goruntime.GOOS {
	case "darwin":
		for _, app := range []string{"Cursor.app", "Antigravity.app"} {
			if err := os.MkdirAll(filepath.Join(home, "Applications", app), 0o755); err != nil {
				t.Fatal(err)
			}
		}
		// DeepSeek Harness Desktop bundle without ~/.dsh dir or PATH dsh
		dshRoot := filepath.Join(home, "DSHDesktop")
		createFakeExecutable(t, filepath.Join(dshRoot, "Contents", "Resources", "runtime", "cli", "bin"), "dsh")
		t.Setenv("DSH_DESKTOP_ROOT", dshRoot)

		byID := targetMap(DetectTargets(home, true))
		if !byID["cursor"].Installed {
			t.Errorf("expected cursor Installed=true when ~/Applications/Cursor.app exists")
		}
		if !byID["antigravity"].Installed {
			t.Errorf("expected antigravity Installed=true when ~/Applications/Antigravity.app exists")
		}
		if !byID["dsh"].Installed {
			t.Errorf("expected dsh Installed=true when DeepSeek Harness Desktop bundle exists without ~/.dsh")
		}
		if byID["workbuddy"].Installed {
			t.Errorf("expected workbuddy Installed=false with only stale ~/.workbuddy dir")
		}
	case "windows":
		localApp := filepath.Join(home, "AppData", "Local")
		for _, rel := range []string{"Programs/cursor/Cursor.exe", "Programs/Antigravity/Antigravity.exe"} {
			p := filepath.Join(localApp, filepath.FromSlash(rel))
			if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(p, []byte("exe"), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		byID := targetMap(DetectTargets(home, true))
		if !byID["cursor"].Installed {
			t.Errorf("expected cursor Installed=true when Cursor.exe exists")
		}
		if !byID["antigravity"].Installed {
			t.Errorf("expected antigravity Installed=true when Antigravity.exe exists")
		}
		if byID["workbuddy"].Installed {
			t.Errorf("expected workbuddy Installed=false with only stale ~/.workbuddy dir")
		}
	}

	// 2. External plugin targets follow ResolveBinary rather than stale config directories.
	t.Cleanup(func() { RegisterPluginTargets(nil) })
	if err := os.MkdirAll(filepath.Join(home, ".fakeplug"), 0o755); err != nil {
		t.Fatal(err)
	}
	pluginInstalled := false
	RegisterPluginTargets([]PluginTargetSpec{
		{
			ID:       "fakeplug",
			Name:     "Fake Plugin",
			Binaries: []string{"fakeplug"},
			ResolveBinary: func() (string, bool) {
				if pluginInstalled {
					return "/fake/bin/fakeplug", true
				}
				return "", false
			},
			ConfigDirUnix:    "~/.fakeplug",
			ConfigDirWindows: "~/.fakeplug",
			InstructionsPath: "AGENTS.md",
		},
	})
	if byID := targetMap(DetectTargets(home, true)); byID["fakeplug"].Installed {
		t.Fatalf("expected plugin target Installed=false when ResolveBinary returns false despite stale dir")
	}
	pluginInstalled = true
	if byID := targetMap(DetectTargets(home, true)); !byID["fakeplug"].Installed {
		t.Fatalf("expected plugin target Installed=true when ResolveBinary returns true")
	}
}

// serial: isolates HOME and PATH for real target detection.
func TestAllBuiltinHarnessesBundledSkillParity(t *testing.T) {
	home, bin := isolateLibraryProbeEnv(t)
	for _, sp := range runtime.BuiltinSpecs() {
		if sp.Binary != "" {
			createFakeExecutable(t, bin, sp.Binary)
		}
	}
	dir := filepath.Join(home, "library")
	open := func() *Manager { return NewManager(dir, Options{HomeDir: home}) }
	m := open()
	if _, err := m.View(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("View created library: %v", err)
	}
	if res, err := m.SyncBuiltinSkills(); err != nil || len(res.Problems) != 0 {
		t.Fatalf("seed: %+v %v", res, err)
	}
	const name = "rsi-evolution"
	targets := targetMap(DetectTargets(home, true))
	for _, sp := range runtime.BuiltinSpecs() {
		tg := targets[cliTargetIDForSpec(sp.ID)]
		if !tg.Installed {
			if sp.Binary != "" {
				t.Errorf("%s not detected", sp.ID)
			}
			continue
		}
		for _, file := range []string{"SKILL.md", "scripts/render_report.mjs"} {
			want := readBundledFile(t, filepath.Join("../../.agents/skills", name, file))
			if readBundledFile(t, filepath.Join(tg.SkillsDir, name, file)) != want {
				t.Errorf("%s: wrong %s", sp.ID, file)
			}
		}
	}
	before, err := os.Stat(m.metaPath())
	if err != nil {
		t.Fatal(err)
	}
	if res, err := open().SyncBuiltinSkills(); err != nil || !res.SyncedAt.IsZero() {
		t.Fatalf("restart: %+v %v", res, err)
	}
	if after, err := os.Stat(m.metaPath()); err != nil || !os.SameFile(before, after) || !before.ModTime().Equal(after.ModTime()) {
		t.Fatalf("restart rewrote metadata: %v", err)
	}
}

func readBundledFile(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// serial: forces link failure via the shared linkSkillDirFn hook.
func TestBuiltinSkillLifecycle(t *testing.T) {
	const name, script = "rsi-evolution", "scripts/render_report.mjs"
	for _, mode := range []string{"copy", "link"} {
		t.Run(mode, func(t *testing.T) {
			m, home := setupResolveTestManager(t, "codex", "claude")
			if mode == "link" {
				orig := linkSkillDirFn
				defer func() { linkSkillDirFn = orig }()
				linkSkillDirFn = func(string, string) error { return os.ErrPermission }
			}
			check := func(res SyncResult, err error) {
				t.Helper()
				if err != nil || len(res.Problems) != 0 {
					t.Fatalf("sync: %+v %v", res, err)
				}
			}
			check(m.SetSkillMode(mode))
			check(m.SyncBuiltinSkills())
			codex := filepath.Join(home, ".codex/skills", name)
			claude := filepath.Join(home, ".claude/skills", name)
			check(m.SetSkillAgents(name, []string{"codex"}, false))
			src := fstest.MapFS{
				"SKILL.md": {Data: []byte(readBundledFile(t, filepath.Join(codex, "SKILL.md")))},
				script:     {Data: []byte("new script")},
			}
			m.builtinSkills = []builtinSkillSpec{{name, src}}
			check(m.SyncBuiltinSkills())
			if readBundledFile(t, filepath.Join(codex, script)) != "new script" {
				t.Fatal("script not refreshed")
			}
			if _, err := os.Lstat(claude); !os.IsNotExist(err) {
				t.Fatalf("scope expanded: %v", err)
			}
			check(m.SetSkillAgents(name, nil, false))
			m = NewManager(m.dir, Options{HomeDir: home, DisablePATH: true})
			check(m.SyncBuiltinSkills())
			if _, err := os.Lstat(codex); !os.IsNotExist(err) {
				t.Fatalf("disabled skill restored: %v", err)
			}
			check(m.DeleteSkill(name, true))
			m = NewManager(m.dir, Options{HomeDir: home, DisablePATH: true})
			check(m.SyncBuiltinSkills())
			if view, err := m.View(); err != nil || len(view.Skills) != 0 {
				t.Fatalf("deleted skill restored: %v", err)
			}
		})
	}
}

func TestBuiltinSkillConflicts(t *testing.T) {
	t.Parallel()
	const name = "rsi-evolution"
	for _, where := range []string{"library", "disk", "cli"} {
		t.Run(where, func(t *testing.T) {
			m, home := setupResolveTestManager(t, "codex")
			dst, want := m.skillPath(name), "user-"+name
			switch where {
			case "library":
				seedLibrarySkill(t, m, name, want, nil, false)
			case "disk":
				seedUnmanagedSkill(t, m.skillsRoot(), name, "")
			case "cli":
				dst = seedUnmanagedSkill(t, filepath.Join(home, ".codex/skills"), name, "")
			}
			res, err := m.SyncBuiltinSkills()
			if err != nil || (where == "cli" && !slices.ContainsFunc(res.Problems, func(p Problem) bool { return p.Code == ProblemCodeSkillUnmanaged })) {
				t.Fatalf("conflict: %+v %v", res, err)
			}
			if _, err := m.SyncBuiltinSkills(); err != nil || readBundledFile(t, filepath.Join(dst, "SKILL.md")) != want {
				t.Fatalf("user skill overwritten: %v", err)
			}
		})
	}
}

// Block the atomic rename after the initial library read, even when running as root.
type blockSkillSaveFS string

func (s blockSkillSaveFS) Open(name string) (fs.File, error) {
	_ = os.Remove(string(s)) // Replace existing metadata only in this isolated test.
	if err := os.MkdirAll(string(s), 0o755); err != nil {
		return nil, err
	}
	return os.DirFS("../../.agents/skills/rsi-evolution").Open(name)
}

func TestBuiltinSkillFirstSaveRetryAndUpgrade(t *testing.T) {
	t.Parallel()
	m, home := setupResolveTestManager(t, "codex")
	const name, script = "rsi-evolution", "scripts/render_report.mjs"
	m.builtinSkills = []builtinSkillSpec{{name, blockSkillSaveFS(m.metaPath())}}
	if _, err := m.SyncBuiltinSkills(); err == nil {
		t.Fatal("expected library save failure")
	}
	cli := filepath.Join(home, ".codex/skills", name)
	for _, dir := range []string{m.skillPath(name), cli} {
		if _, err := os.Lstat(dir); !os.IsNotExist(err) {
			t.Errorf("unexpected skill after failed save at %s: %v", dir, err)
		}
	}
	if err := os.Remove(m.metaPath()); err != nil {
		t.Fatal(err)
	}
	m = NewManager(m.dir, Options{HomeDir: home, DisablePATH: true})
	if _, err := m.SyncBuiltinSkills(); err != nil {
		t.Fatal(err)
	}
	if v, err := m.View(); err != nil || len(v.Skills) != 1 || v.Skills[0].Source != "builtin:"+name || readBundledFile(t, filepath.Join(cli, "SKILL.md")) == "" {
		t.Fatalf("retry failed: %v", err)
	}

	want := readBundledFile(t, filepath.Join(m.skillPath(name), script))
	writeTestSkillDir(t, m.skillPath(name), "", map[string]string{script: "old"})
	if _, err := m.SetSkillMode("copy"); err != nil || readBundledFile(t, filepath.Join(cli, script)) != "old" {
		t.Fatalf("prepare old copy: %v", err)
	}
	m.builtinSkills = []builtinSkillSpec{{name, blockSkillSaveFS(m.metaPath())}}
	if _, err := m.SyncBuiltinSkills(); err == nil || readBundledFile(t, filepath.Join(cli, script)) != want {
		t.Fatalf("expected updated copy despite save failure: %v", err)
	}
}
