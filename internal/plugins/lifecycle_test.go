package plugins

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestManifestSkillsAndLifecycleHookValidation(t *testing.T) {
	t.Parallel()
	mf := Manifest{
		SchemaVersion: ExtensionSchemaVer,
		ID:            "tool-pack",
		Name:          "Tool Pack",
		Version:       "1.0.0",
		Kind:          "extension",
		Skills:        []string{"skills/hcloud"},
		MCPServers: []BundledMCPManifest{
			{Name: "octo-mcp", Transport: "stdio", Command: "octo-mcp", Args: []string{"--stdio"}},
			{Name: "remote-mcp", URL: "https://example.com/mcp"},
		},
		Hook: &HookSpec{
			Command: []string{"node", "hook.mjs"},
			Actions: []string{"install", "update", "uninstall"},
		},
	}
	if err := mf.Validate(); err != nil {
		t.Fatalf("expected valid lifecycle+skill extension manifest, got: %v", err)
	}
	if mf.Hook == nil {
		t.Fatal("expected lifecycle hook to be preserved when Host is nil")
	}

	// Non-lifecycle hook without Host must still be stripped (preserves UI-only extension isolation).
	uiOnly := Manifest{
		SchemaVersion: ExtensionSchemaVer,
		ID:            "ui-only",
		Name:          "UI Only",
		Kind:          "extension",
		Hook:          &HookSpec{Command: []string{"node", "x.mjs"}},
	}
	if err := uiOnly.Validate(); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if uiOnly.Hook != nil {
		t.Fatalf("expected non-lifecycle hook to be stripped on UI-only extension")
	}

	// Path traversal and duplicate skill names must be rejected.
	for _, bad := range [][]string{{"../escape"}, {"/abs/skill"}, {"skills/dup", "other/dup"}} {
		m := mf
		m.Skills = bad
		if err := m.Validate(); err == nil {
			t.Fatalf("expected error for invalid skills %v", bad)
		}
	}

	// Invalid MCP declarations must be rejected.
	for _, bad := range [][]BundledMCPManifest{
		{{Name: "clowder-router", Command: "x"}},
		{{Name: "../bad", Command: "x"}},
		{{Name: "no-cmd", Transport: "stdio"}},
		{{Name: "bad-url", Transport: "http", URL: "ftp://example.com"}},
		{{Name: "dup", Command: "a"}, {Name: "dup", Command: "b"}},
	} {
		m := mf
		m.MCPServers = bad
		if err := m.Validate(); err == nil {
			t.Fatalf("expected error for invalid mcpServers %+v", bad)
		}
	}
}

func TestExtensionLifecycleHooksAndBundledSkills(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Fatalf("node is required for lifecycle hook test: %v", err)
	}

	tmp := t.TempDir()
	srcDir := filepath.Join(tmp, "src-plugin")
	skillDir := filepath.Join(srcDir, "skills", "demo-tool")
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte("---\nname: demo-tool\ndescription: Demo tool skill\n---\n# Demo\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	logFile := filepath.Join(tmp, "lifecycle.log")
	hookJS := `
import fs from "node:fs";
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", c => buf += c);
process.stdin.on("end", () => {
  const req = JSON.parse(buf || "{}");
  if (process.env.FAIL_INSTALL === "1" && req.action === "install") {
    console.log(JSON.stringify({ ok: false, error: "simulated install error" }));
    return;
  }
  fs.appendFileSync(` + "`" + strings.ReplaceAll(logFile, `\`, `\\`) + "`" + `, req.action + ":" + (req.payload?.version || "") + "\n");
  console.log(JSON.stringify({ ok: true, result: { action: req.action } }));
});
`
	if err := os.WriteFile(filepath.Join(srcDir, "hook.mjs"), []byte(hookJS), 0o644); err != nil {
		t.Fatal(err)
	}

	writeManifest := func(ver string) {
		mf := Manifest{
			SchemaVersion: ExtensionSchemaVer,
			ID:            "demo-pack",
			Name:          "Demo Pack",
			Version:       ver,
			Kind:          "extension",
			Skills:        []string{"skills/demo-tool"},
			MCPServers: []BundledMCPManifest{
				{Name: "demo-mcp", Transport: "stdio", Command: "node", Args: []string{"${PLUGIN_DIR}/mcp.js"}},
			},
			Hook: &HookSpec{
				Command:        []string{"node", "hook.mjs"},
				TimeoutSeconds: 15,
				Actions:        []string{"install", "update", "uninstall"},
			},
		}
		b, _ := json.MarshalIndent(mf, "", "  ")
		if err := os.WriteFile(filepath.Join(srcDir, ManifestFileName), b, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	writeManifest("1.0.0")

	pluginsDir := filepath.Join(tmp, "plugins")
	mgr := NewManager(pluginsDir, nil)
	var syncedLibs []BundledLibrary
	mgr.SetLibrarySyncer(func(lib BundledLibrary) {
		syncedLibs = append(syncedLibs, BundledLibrary{
			Skills:     append([]BundledSkill(nil), lib.Skills...),
			MCPServers: append([]BundledMCPServer(nil), lib.MCPServers...),
		})
	})

	// 1. Failed install rolls back cleanly without leaving orphan files.
	t.Setenv("FAIL_INSTALL", "1")
	if _, err := mgr.Install(context.Background(), InstallRequest{Source: srcDir}); err == nil {
		t.Fatal("expected install to fail when install hook returns ok=false")
	}
	if _, err := os.Stat(filepath.Join(pluginsDir, "demo-pack")); !os.IsNotExist(err) {
		t.Fatalf("expected failed install directory to be rolled back, stat err=%v", err)
	}
	t.Setenv("FAIL_INSTALL", "")

	// 2. Successful install runs install hook and syncs bundled skills + MCP servers.
	res, err := mgr.Install(context.Background(), InstallRequest{Source: srcDir})
	if err != nil {
		t.Fatalf("Install failed: %v", err)
	}
	last := syncedLibs[len(syncedLibs)-1]
	if len(res.Installed) != 1 || len(last.Skills) != 1 || len(last.MCPServers) != 1 {
		t.Fatalf("expected 1 installed plugin, 1 skill, 1 MCP server, got res=%+v last=%+v", res, last)
	}
	if got := last.Skills[0]; got.PluginID != "demo-pack" || got.Name != "demo-tool" {
		t.Fatalf("unexpected bundled skill: %+v", got)
	}
	if got := last.MCPServers[0]; got.PluginID != "demo-pack" || got.Name != "demo-mcp" || !strings.HasSuffix(got.Args[0], "/mcp.js") || strings.Contains(got.Args[0], "${PLUGIN_DIR}") {
		t.Fatalf("unexpected bundled MCP server (expected ${PLUGIN_DIR} expanded): %+v", got)
	}

	// 3. Update runs update hook.
	writeManifest("1.1.0")
	if _, updRes, err := mgr.Update(context.Background(), "demo-pack"); err != nil || updRes.Status != "updated" {
		t.Fatalf("Update failed: res=%+v err=%v", updRes, err)
	}

	// 4. Disable withdraws bundled skills + MCP; re-enable restores them.
	if _, err := mgr.SetEnabled("demo-pack", false); err != nil {
		t.Fatalf("disable failed: %v", err)
	}
	if last = syncedLibs[len(syncedLibs)-1]; len(last.Skills) != 0 || len(last.MCPServers) != 0 {
		t.Fatalf("expected 0 bundled resources while disabled, got %+v", last)
	}
	if _, err := mgr.SetEnabled("demo-pack", true); err != nil {
		t.Fatalf("re-enable failed: %v", err)
	}
	if last = syncedLibs[len(syncedLibs)-1]; len(last.Skills) != 1 || len(last.MCPServers) != 1 {
		t.Fatalf("expected bundled resources restored after re-enable, got %+v", last)
	}

	// 5. Remove runs uninstall hook before deleting directory and withdraws bundled skills + MCP.
	if err := mgr.RemoveContext(context.Background(), "demo-pack"); err != nil {
		t.Fatalf("RemoveContext failed: %v", err)
	}
	if last = syncedLibs[len(syncedLibs)-1]; len(last.Skills) != 0 || len(last.MCPServers) != 0 {
		t.Fatalf("expected 0 bundled resources after remove, got %+v", last)
	}

	rawLog, err := os.ReadFile(logFile)
	if err != nil {
		t.Fatalf("read lifecycle log: %v", err)
	}
	want := "install:1.0.0\nupdate:1.1.0\nuninstall:1.1.0\n"
	if string(rawLog) != want {
		t.Fatalf("lifecycle log mismatch:\ngot:\n%s\nwant:\n%s", string(rawLog), want)
	}
}

func TestCLIHarnessCapabilitiesAndLifecycleTimeout(t *testing.T) {
	t.Parallel()
	linkOnly := Manifest{
		SchemaVersion: CurrentSchemaVer,
		ID:            "linkonly",
		Name:          "Link Only",
		Binary:        BinarySpec{Name: "linkonly"},
		Runtime:       RuntimeSpec{Protocol: "acp"},
		CLIUpdate:     &CLIUpdateSpec{InstallURL: "https://example.invalid/download", InstallHint: "visit site"},
		Usage:         &UsageSpec{Mode: "delegated"},
	}
	caps := cliHarnessCapabilities(linkOnly)
	if slices.Contains(caps, "一键安装") || slices.Contains(caps, "版本升级") || slices.Contains(caps, "用量管理") {
		t.Fatalf("link-only manifest must not claim one-click install/upgrade/usage: %v", caps)
	}

	full := Manifest{
		SchemaVersion: CurrentSchemaVer,
		ID:            "fullcli",
		Name:          "Full CLI",
		Binary:        BinarySpec{Name: "fullcli"},
		Runtime:       RuntimeSpec{Protocol: "acp"},
		Usage:         &UsageSpec{Mode: "direct"},
		Hook: &HookSpec{
			Command:        []string{"node", "hook.mjs"},
			TimeoutSeconds: 20,
			Actions:        []string{"install", "update", "uninstall", "install_cli", "check_latest", "update_cli", "fetch_usage"},
		},
	}
	fullCaps := cliHarnessCapabilities(full)
	for _, want := range []string{"一键安装", "版本升级", "用量管理", "工具生命周期"} {
		if !slices.Contains(fullCaps, want) {
			t.Fatalf("expected capability %q in %v", want, fullCaps)
		}
	}

	if got := lifecycleHookTimeout(full.Hook, lifecycleActionInstall); got != 5*time.Minute {
		t.Fatalf("expected 5m minimum timeout for install lifecycle hook, got %v", got)
	}
	if got := lifecycleHookTimeout(full.Hook, lifecycleActionUninstall); got != 60*time.Second {
		t.Fatalf("expected 60s minimum timeout for uninstall lifecycle hook, got %v", got)
	}
	if got := lifecycleHookTimeout(&HookSpec{TimeoutSeconds: 600}, lifecycleActionInstall); got != 10*time.Minute {
		t.Fatalf("expected explicit larger timeoutSeconds to be honored, got %v", got)
	}
}
