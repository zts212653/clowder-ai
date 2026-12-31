package plugins

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

func resetPluginRegistries(t *testing.T, runners *runtime.Registry) {
	t.Helper()
	t.Cleanup(func() {
		runtime.RegisterPluginSpecs(nil)
		if runners != nil {
			runners.SyncPluginRunners(nil)
		}
	})
}

func TestDeclarativePluginFullPipelineAndAssetSafety(t *testing.T) {
	// Both package types reload the process-wide runtime registry. Exercise them serially.
	t.Run("theme package", testAppearancePackageLifecycle)
	t.Run("theme transfer", testThemeTransfer)
	t.Run("theme concurrent create", testThemeParallelCreate)
	t.Run("theme registry integrity", testThemeRegistry)
	t.Run("theme batch rollback", testThemeBatchConflict)

	pluginsDir := t.TempDir()
	runners := runtime.NewDefaultRegistry()
	resetPluginRegistries(t, runners)

	pdir := filepath.Join(pluginsDir, "demoacp")
	if err := os.MkdirAll(filepath.Join(pdir, "assets"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pdir, "assets", "icon.png"), []byte("pngdata"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pdir, "assets", "cat.jpg"), []byte("jpgdata"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pdir, "secret.txt"), []byte("nope"), 0o600); err != nil {
		t.Fatal(err)
	}

	mf := Manifest{
		SchemaVersion: 1,
		ID:            "demoacp",
		Version:       "1.2.3",
		Name:          "Demo ACP",
		Description:   "Pure declarative ACP harness",
		Color:         "#123456",
		Icon:          "assets/icon.png",
		CatCafe: &CatCafeSpec{
			Nickname:    "小试",
			Breed:       "测试猫",
			Avatar:      "assets/cat.jpg",
			AccentColor: "#123456",
		},
		Binary: BinarySpec{Name: "demoacp-cli"},
		Runtime: RuntimeSpec{
			Protocol:       "acp",
			Args:           []string{"--acp"},
			FallbackModels: []string{"demo-pro"},
			ACP:            &ACPConfig{Mode: "bypass"},
		},
		Library: &LibrarySpec{
			ConfigDir:    ConfigDirSpec{Unix: "~/.demoacp", Windows: "%APPDATA%/demoacp"},
			Instructions: "AGENTS.md",
			MCPPath:      "mcp.json",
			MCPFormat:    "claude",
			SkillsDir:    "skills",
			Project: &ProjectLibrarySpec{
				Instructions: []string{"AGENTS.md"},
				MCPPath:      ".demoacp/mcp.json",
				MCPFormat:    "claude",
				SkillsDir:    ".demoacp/skills",
			},
		},
		Accounts: &AccountsSpec{
			Kind:             "account",
			CanTokenAdd:      true,
			ConfigDirEnv:     "DEMOACP_HOME",
			CredentialFile:   "cred.json",
			SymlinkHostItems: []string{"settings.json"},
		},
		Usage: &UsageSpec{
			Mode:          "delegated",
			DelegatedNote: "Demo delegated quota",
		},
		CLIUpdate: &CLIUpdateSpec{
			InstallHint: "npm install -g demoacp-cli",
			NPM:         []string{"demoacp-cli"},
		},
	}
	raw, _ := json.MarshalIndent(mf, "", "  ")
	if err := os.WriteFile(filepath.Join(pdir, ManifestFileName), raw, 0o644); err != nil {
		t.Fatal(err)
	}

	// Add a broken plugin alongside to ensure isolation.
	brokenDir := filepath.Join(pluginsDir, "brokenone")
	if err := os.MkdirAll(brokenDir, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(brokenDir, ManifestFileName), []byte("{invalid"), 0o644)

	mgr := NewManager(pluginsDir, runners)
	var synced []ActiveCLIPlugin
	mgr.SetRegistrySyncer(func(active []ActiveCLIPlugin) { synced = append([]ActiveCLIPlugin(nil), active...) })
	reloads := 0
	mgr.OnReload(func() { reloads++ })
	list := mgr.Reload()
	if reloads != 1 {
		t.Fatalf("expected 1 reload callback, got %d", reloads)
	}
	if len(list) != 2 {
		t.Fatalf("expected 2 plugins listed (1 active + 1 error), got %d", len(list))
	}

	// Verify runtime spec, runner, and host registry syncer received demoacp.
	if sp, ok := runtime.FindSpec("demoacp"); !ok || sp.IconURL != "/api/v1/plugins/demoacp/assets/icon.png" {
		t.Fatalf("runtime spec missing or wrong iconURL: ok=%v spec=%+v", ok, sp)
	}
	if _, err := runners.Get("demoacp"); err != nil {
		t.Fatalf("runner not registered: %v", err)
	}
	if _, _, _, _, requireModel := buildPluginACPOptions(&ACPConfig{Mode: "bypass", RequireModelOptionSuccess: true}); !requireModel {
		t.Fatalf("expected buildPluginACPOptions to preserve requireModelOptionSuccess")
	}
	if len(synced) != 1 || synced[0].ID != "demoacp" || synced[0].AvatarURL != "/api/v1/plugins/demoacp/assets/cat.jpg" {
		t.Fatalf("unexpected synced active CLI plugins: %+v", synced)
	}

	// Verify asset path safety.
	if got, err := mgr.ResolveAssetPath("demoacp", "assets/icon.png"); err != nil || !strings.HasSuffix(got, "icon.png") {
		t.Fatalf("ResolveAssetPath valid asset failed: path=%q err=%v", got, err)
	}
	if _, err := mgr.ResolveAssetPath("demoacp", "../secret.txt"); err == nil {
		t.Fatalf("expected traversal rejection")
	}
	if _, err := mgr.ResolveAssetPath("demoacp", "clowder-plugin.json"); err == nil {
		t.Fatalf("expected non-image file rejection")
	}

	// Disable -> removed from active registries.
	if info, err := mgr.SetEnabled("demoacp", false); err != nil || info.Status != "disabled" {
		t.Fatalf("SetEnabled(false) failed: info=%+v err=%v", info, err)
	}
	if _, ok := runtime.FindSpec("demoacp"); ok {
		t.Fatalf("disabled plugin should not remain in runtime.AllSpecs")
	}
	if _, err := runners.Get("demoacp"); err == nil {
		t.Fatalf("disabled plugin runner should be unregistered")
	}

	// Re-enable and remove.
	if _, err := mgr.SetEnabled("demoacp", true); err != nil {
		t.Fatal(err)
	}
	if err := mgr.Remove("demoacp"); err != nil {
		t.Fatal(err)
	}
	if _, ok := runtime.FindSpec("demoacp"); ok {
		t.Fatalf("removed plugin still in runtime.AllSpecs")
	}
}

func TestLanguageAgnosticHookProtocol(t *testing.T) {
	nodePath, err := exec.LookPath("node")
	if err != nil || nodePath == "" {
		t.Skip("node not available in PATH")
	}

	pluginsDir := t.TempDir()
	runners := runtime.NewDefaultRegistry()
	resetPluginRegistries(t, runners)

	pdir := filepath.Join(pluginsDir, "hookedcli")
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	hookScript := `
import fs from "node:fs";
import path from "node:path";

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const req = JSON.parse(Buffer.concat(chunks).toString("utf8"));

if (req.action === "check_auth") {
  console.log(JSON.stringify({ ok: true, result: { state: "logged_in", account: "hook-user" } }));
} else if (req.action === "probe_models") {
  console.log(JSON.stringify({ ok: true, result: {
    defaultModel: "m1",
    defaultModelLabel: "Model One",
    options: [{ id: "m1", label: "Model One", isDefault: true }]
  }}));
} else if (req.action === "sync_providers") {
  const dir = req.configDir;
  fs.mkdirSync(dir, { recursive: true });
  const owned = [];
  for (const p of (req.payload.providers || [])) {
    if (p.targets && p.targets[req.payload.targetId]) {
      const f = "clowder-" + p.id + ".txt";
      fs.writeFileSync(path.join(dir, f), "synced");
      owned.push(f);
    }
  }
  console.log(JSON.stringify({ ok: true, result: { owned } }));
} else {
  console.log(JSON.stringify({ ok: false, error: "unsupported action " + req.action }));
}
`
	if err := os.WriteFile(filepath.Join(pdir, "hook.mjs"), []byte(hookScript), 0o644); err != nil {
		t.Fatal(err)
	}
	cfgDir := filepath.Join(t.TempDir(), "hooked-cfg")
	t.Setenv("HOOKEDCLI_DIR", cfgDir)

	mf := Manifest{
		SchemaVersion: 1,
		ID:            "hookedcli",
		Version:       "0.1.0",
		Name:          "Hooked CLI",
		Binary:        BinarySpec{Name: "hookedcli"},
		Runtime:       RuntimeSpec{Protocol: "acp"},
		Accounts: &AccountsSpec{
			Kind:                "byok",
			AcceptsAPIProviders: true,
			ProviderConfigHint:  "~/.hookedcli/",
			ConfigDir:           ConfigDirSpec{Env: "HOOKEDCLI_DIR"},
		},
		Hook: &HookSpec{
			Command: []string{"node", "hook.mjs"},
			Actions: []string{"check_auth", "probe_models", "sync_providers"},
		},
	}
	raw, _ := json.MarshalIndent(mf, "", "  ")
	if err := os.WriteFile(filepath.Join(pdir, ManifestFileName), raw, 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(pluginsDir, runners)
	mgr.Reload()

	sp, ok := runtime.FindSpec("hookedcli")
	if !ok {
		t.Fatal("hookedcli spec not found")
	}
	authSt := sp.Auth.CheckAuth(context.Background(), "")
	if authSt.State != runtime.AuthStateLoggedIn || authSt.Account != "hook-user" {
		t.Fatalf("unexpected hook check_auth result: %+v", authSt)
	}
	probed, ok := sp.ProbeModels(context.Background(), "")
	if !ok || len(probed.Options) != 1 || probed.DefaultModel != "m1" {
		t.Fatalf("unexpected hook probe_models result: ok=%v res=%+v", ok, probed)
	}
}

func TestResolveLaunchHookAndStreamingStderr(t *testing.T) {
	if os.Getenv("CLOWDER_TEST_RESOLVE_LAUNCH_HOOK") == "1" {
		var req HookRequest
		if err := json.NewDecoder(os.Stdin).Decode(&req); err != nil {
			os.Exit(2)
		}
		switch req.Action {
		case "resolve_launch":
			if payload, _ := req.Payload.(map[string]any); payload != nil {
				if mode, _ := payload["cwd"].(string); strings.Contains(mode, "fallback-default") {
					_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
						"ok": true,
						"result": map[string]any{
							"extraEnv": map[string]string{
								"HOOK_IS_SCRATCH":  fmt.Sprint(payload["isScratch"]),
								"HOOK_CWD":         fmt.Sprint(payload["cwd"]),
								"HOOK_SCRATCH_DIR": fmt.Sprint(payload["scratchDir"]),
							},
						},
					})
					os.Exit(0)
				}
			}
			_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
				"ok": true,
				"result": map[string]any{
					"binary":   "/opt/custom/relay",
					"args":     []string{"-m", "relay_cli.acp_backend"},
					"extraEnv": map[string]string{"RELAY_ACP_MODE": "1"},
				},
			})
		case "install_cli":
			fmt.Fprintln(os.Stderr, "PROGRESS:40:下载安装包")
			fmt.Fprintln(os.Stderr, "PROGRESS:90:正在安装")
			_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
				"ok":     true,
				"result": map[string]any{"arch": req.Arch, "installed": true},
			})
		default:
			_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"ok": false, "error": "unsupported " + req.Action})
		}
		os.Exit(0)
	}

	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("CLOWDER_TEST_RESOLVE_LAUNCH_HOOK", "1")

	pluginsDir := t.TempDir()
	runners := runtime.NewDefaultRegistry()
	resetPluginRegistries(t, runners)

	pdir := filepath.Join(pluginsDir, "launchhook")
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	mf := Manifest{
		SchemaVersion: 1,
		ID:            "launchhook",
		Version:       "1.0.0",
		Name:          "Launch Hook",
		Binary:        BinarySpec{Name: "launchhook"},
		Runtime:       RuntimeSpec{Protocol: "acp", Args: []string{"--acp"}},
		Hook: &HookSpec{
			Command: []string{exe, "-test.run=^TestResolveLaunchHookAndStreamingStderr$"},
			Actions: []string{"resolve_launch", "install_cli"},
		},
	}
	raw, _ := json.MarshalIndent(mf, "", "  ")
	if err := os.WriteFile(filepath.Join(pdir, ManifestFileName), raw, 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(pluginsDir, runners)
	mgr.Reload()

	p := mgr.loaded["launchhook"]
	if p == nil {
		t.Fatal("launchhook plugin not loaded")
	}
	scratchDir := filepath.Join(t.TempDir(), "fallback-default-scratch")
	if err := os.MkdirAll(scratchDir, 0o755); err != nil {
		t.Fatal(err)
	}
	projectDir := filepath.Join(t.TempDir(), "fallback-default-project")
	if err := os.MkdirAll(projectDir, 0o755); err != nil {
		t.Fatal(err)
	}

	isolatedDir := filepath.Join(t.TempDir(), "fallback-default-isolated")
	if err := os.MkdirAll(isolatedDir, 0o755); err != nil {
		t.Fatal(err)
	}

	var wg sync.WaitGroup
	wg.Go(func() {
		bin, args, extraEnv, err := p.resolveACPLaunch(context.Background(), runtime.RunRequest{})
		if err != nil || bin != "/opt/custom/relay" || len(args) != 2 || args[0] != "-m" || args[1] != "relay_cli.acp_backend" || extraEnv["RELAY_ACP_MODE"] != "1" {
			t.Errorf("unexpected resolveACPLaunch result: bin=%q args=%v env=%v err=%v", bin, args, extraEnv, err)
		}
	})
	wg.Go(func() {
		_, _, extraEnv, err := p.resolveACPLaunch(context.Background(), runtime.RunRequest{Cwd: isolatedDir, IsScratch: true})
		if err != nil || extraEnv["HOOK_IS_SCRATCH"] != "true" || extraEnv["HOOK_CWD"] != isolatedDir || extraEnv["HOOK_SCRATCH_DIR"] != isolatedDir {
			t.Errorf("unexpected isolated scratch resolveACPLaunch payload: env=%v err=%v", extraEnv, err)
		}
	})
	wg.Go(func() {
		bin, args, extraEnv, err := p.resolveACPLaunch(context.Background(), runtime.RunRequest{Cwd: scratchDir, Env: map[string]string{"CLOWDER_SCRATCH_DIR": scratchDir}})
		if err != nil || bin != "launchhook" || len(args) != 1 || args[0] != "--acp" || extraEnv["HOOK_IS_SCRATCH"] != "true" || extraEnv["HOOK_CWD"] != scratchDir {
			t.Errorf("unexpected scratch resolveACPLaunch fallback: bin=%q args=%v env=%v err=%v", bin, args, extraEnv, err)
		}
	})
	wg.Go(func() {
		_, _, extraEnv, err := p.resolveACPLaunch(context.Background(), runtime.RunRequest{Cwd: projectDir, Env: map[string]string{"CLOWDER_SCRATCH_DIR": scratchDir}})
		if err != nil || extraEnv["HOOK_IS_SCRATCH"] != "false" || extraEnv["HOOK_CWD"] != projectDir {
			t.Errorf("unexpected project resolveACPLaunch payload: env=%v err=%v", extraEnv, err)
		}
	})
	wg.Go(func() {
		var stderrLines []string
		res, err := p.toActiveCLIPlugin().InvokeLongHook(context.Background(), 30*time.Second, HookRequest{Action: "install_cli"}, func(line string) { stderrLines = append(stderrLines, line) })
		var doc struct {
			Arch      string `json:"arch"`
			Installed bool   `json:"installed"`
		}
		if err != nil || len(stderrLines) != 2 || stderrLines[0] != "PROGRESS:40:下载安装包" || stderrLines[1] != "PROGRESS:90:正在安装" || json.Unmarshal(res, &doc) != nil || !doc.Installed || doc.Arch == "" {
			t.Errorf("unexpected install_cli hook result: lines=%v res=%s err=%v", stderrLines, string(res), err)
		}
	})
	wg.Wait()
}

func TestGitCollectionInstallCheckAndUpdate(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not available")
	}

	runGit := func(dir string, args ...string) {
		t.Helper()
		cmd := procutil.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=Test",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=Test",
			"GIT_COMMITTER_EMAIL=test@example.com",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}

	// Build a real local git repository containing 5 plugins + 1 colliding builtin ID ("claude").
	repoDir := t.TempDir()
	runGit(repoDir, "init")
	writePlugin := func(subdir, id, version string) {
		p := filepath.Join(repoDir, subdir)
		if err := os.MkdirAll(p, 0o755); err != nil {
			t.Fatal(err)
		}
		mf := Manifest{
			SchemaVersion: 1,
			ID:            id,
			Version:       version,
			Name:          strings.ToUpper(id),
			Binary:        BinarySpec{Name: id},
			Runtime:       RuntimeSpec{Protocol: "acp"},
		}
		b, _ := json.MarshalIndent(mf, "", "  ")
		if err := os.WriteFile(filepath.Join(p, ManifestFileName), b, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	writePlugin("plugins/alpha", "alpha", "1.0.0")
	writePlugin("plugins/beta", "beta", "1.0.0")
	for _, id := range []string{"gamma", "delta", "epsilon"} {
		writePlugin("plugins/"+id, id, "1.0.0")
	}
	writePlugin("plugins/claude", "claude", "1.0.0") // must be skipped!

	col := CollectionManifest{
		SchemaVersion: 1,
		Name:          "Test Collection",
		Plugins: []CollectionPluginItem{
			{ID: "alpha", Path: "plugins/alpha"},
			{ID: "beta", Path: "plugins/beta"},
			{ID: "claude", Path: "plugins/claude"},
			{ID: "gamma", Path: "plugins/gamma"}, {ID: "delta", Path: "plugins/delta"}, {ID: "epsilon", Path: "plugins/epsilon"},
		},
	}
	colBytes, _ := json.MarshalIndent(col, "", "  ")
	if err := os.WriteFile(filepath.Join(repoDir, CollectionFileName), colBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(repoDir, "add", ".")
	runGit(repoDir, "commit", "-m", "initial v1.0.0")

	pluginsDir := t.TempDir()
	runners := runtime.NewDefaultRegistry()
	resetPluginRegistries(t, runners)
	mgr := NewManager(pluginsDir, runners)

	repoURL := "file://" + filepath.ToSlash(repoDir)
	res, err := mgr.Install(context.Background(), InstallRequest{Source: repoURL})
	if err != nil {
		t.Fatalf("Install from git collection failed: %v", err)
	}
	if len(res.Installed) != 5 || len(res.Skipped) != 1 {
		t.Fatalf("expected 5 installed & 1 skipped (builtin collision), got installed=%d skipped=%v", len(res.Installed), res.Skipped)
	}

	ctx := context.Background()
	check := func(want int, kind string) {
		t.Helper()
		checks := mgr.CheckUpdates(ctx, "")
		count := 0
		for _, c := range checks {
			if c.Error != "" || !c.Checkable {
				t.Fatalf("unexpected check %+v", c)
			}
			if c.UpdateAvailable {
				count++
				if c.ChangeType != kind {
					t.Fatalf("unexpected change %+v", c)
				}
			}
		}
		if len(checks) != 5 || count != want {
			t.Fatalf("want %d changes: %+v", want, checks)
		}
	}
	commit := func(msg string) { runGit(repoDir, "add", "."); runGit(repoDir, "commit", "-m", msg) }
	check(0, "none")
	before := mgr.List()[0]
	if err := os.WriteFile(filepath.Join(repoDir, "README.md"), []byte("docs"), 0644); err != nil {
		t.Fatal(err)
	}
	commit("docs only")
	check(0, "none")
	after := mgr.List()[0]
	if before.Commit == after.Commit || before.UpdatedAt != after.UpdatedAt {
		t.Fatalf("baseline: %+v -> %+v", before, after)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "plugins", "alpha", "hook.txt"), []byte("line\n"), 0644); err != nil {
		t.Fatal(err)
	}
	commit("same version revision")
	check(1, "content")
	updatedList, errs, results := mgr.UpdateAll(ctx)
	if len(updatedList) != 1 || updatedList[0].ID != "alpha" || len(errs) != 0 || len(results) != 5 {
		t.Fatalf("%+v %v", results, errs)
	}
	data, err := os.ReadFile(filepath.Join(pluginsDir, "alpha", "hook.txt"))
	if err != nil || string(data) != "line\n" {
		t.Fatalf("checkout: %q %v", data, err)
	}
	writePlugin("plugins/alpha", "alpha", "1.1.0")
	writePlugin("plugins/beta", "beta", "1.1.0")
	commit("two version upgrades")
	check(2, "version")
	updatedList, errs, results = mgr.UpdateAll(ctx, " Alpha ", "alpha", "unknown")
	if len(updatedList) != 1 || updatedList[0].ID != "alpha" || len(results) != 2 || len(errs) != 1 || results[1].ID != "unknown" || results[1].Status != "failed" {
		t.Fatalf("scoped update: %+v %v", results, errs)
	}
	check(1, "version")
	updated, _, err := mgr.Update(context.Background(), "alpha")
	if err != nil {
		t.Fatalf("Update alpha failed: %v", err)
	}
	if updated.Version != "1.1.0" {
		t.Fatalf("expected alpha version 1.1.0 after update, got %q", updated.Version)
	}
	if err := os.Remove(filepath.Join(repoDir, "plugins", "gamma", ManifestFileName)); err != nil {
		t.Fatal(err)
	}
	commit("broken sibling")
	updatedList, errs, results = mgr.UpdateAll(ctx)
	if len(updatedList) != 1 || updatedList[0].ID != "beta" || len(errs) != 1 || !strings.Contains(errs[0], "gamma") {
		t.Fatalf("%+v %v", results, errs)
	}
}

func TestExtensionIcon(t *testing.T) {
	t.Parallel()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, "qext")
	if err := os.MkdirAll(filepath.Join(dir, "assets"), 0755); err != nil {
		t.Fatal(err)
	}
	write := func(rel, body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, rel), []byte(body), 0644); err != nil {
			t.Fatal(err)
		}
	}
	raw := `{"schemaVersion":2,"kind":"extension","id":"qext","name":"Quick","icon":"assets/icon.png","color":" #0F766E ","uiSlots":[{"slot":"composer_toolbar","entry":"dist/index.html","title":"Quick"}]}`
	write("clowder-plugin.json", raw)
	write("icon.png", "shadow")
	write("assets/other.png", "private")
	m := NewManager(root, nil)
	m.Reload()
	if got := m.List()[0].IconURL; got != "" {
		t.Fatalf("missing icon: %q", got)
	}
	write("assets/icon.png", "icon")
	m.Reload()
	if p := m.List()[0]; p.IconURL != "/api/v1/plugins/qext/assets/icon.png" || p.Color != "#0F766E" {
		t.Fatalf("bad icon metadata: %+v", p)
	}
	for _, rel := range []string{"icon.png", "assets/icon.png"} {
		if got, err := m.ResolveAssetPath("qext", rel); err != nil || got != filepath.Join(dir, "assets", "icon.png") {
			t.Errorf("%s: %q %v", rel, got, err)
		}
	}
	for _, rel := range []string{"other.png", "../icon.png", "assets/other.png"} {
		if _, err := m.ResolveAssetPath("qext", rel); err == nil {
			t.Errorf("served %s", rel)
		}
	}
	write("clowder-plugin.json", strings.Replace(raw, "assets/icon.png", "icon.png", 1))
	m.Reload()
	if got, err := m.ResolveAssetPath("qext", "icon.png"); err != nil || got != filepath.Join(dir, "icon.png") {
		t.Fatalf("top-level icon shadowed: %q %v", got, err)
	}
	dp, ok := buildDiscoveredFromManifest([]byte(raw), DiscoveredPlugin{Repo: "owner/repo", DefaultBranch: "main"}, "plugins/qext", "", nil)
	if !ok || !strings.HasSuffix(dp.IconURL, "/plugins/qext/assets/icon.png") || strings.Join(dp.Capabilities, ",") != "ui-slot" {
		t.Fatalf("bad discovery: %+v", dp)
	}
	for _, rel := range []string{"../icon.png", "/icon.png", "dist/index.html"} {
		write("clowder-plugin.json", strings.Replace(raw, "assets/icon.png", rel, 1))
		if _, err := ParseManifest(dir); err == nil {
			t.Errorf("accepted %s", rel)
		}
	}
	m.Reload()
	if _, err := m.ResolveAssetPath("qext", "other.png"); err == nil {
		t.Fatal("served asset from a plugin with an invalid manifest")
	}
}

func TestLocalContentAndUnsupportedUpdates(t *testing.T) {
	ctx := context.Background()
	src := t.TempDir()
	mf := []byte(`{"schemaVersion":1,"id":"sample","binary":{"name":"sample"},"runtime":{"protocol":"acp"},"version":"1.0.0","name":"Sample"}`)
	if err := os.WriteFile(filepath.Join(src, ManifestFileName), mf, 0644); err != nil {
		t.Fatal(err)
	}
	mgr := NewManager(t.TempDir(), nil)
	resetPluginRegistries(t, mgr.runners)
	if _, err := mgr.Install(ctx, InstallRequest{Source: src}); err != nil {
		t.Fatal(err)
	}
	hook := filepath.Join(src, "sample.txt")
	if err := os.WriteFile(hook, []byte("new"), 0644); err != nil {
		t.Fatal(err)
	}
	if got := mgr.CheckUpdates(ctx, "sample"); len(got) != 1 || got[0].ChangeType != "content" {
		t.Fatalf("%+v", got)
	}
	results := make(chan PluginUpdateResult, 2)
	for i := 0; i < 2; i++ {
		go func() { _, r, _ := mgr.Update(ctx, "sample"); results <- r }()
	}
	a, b := <-results, <-results
	if !(a.Status == "updated" && b.Status == "unchanged" || a.Status == "unchanged" && b.Status == "updated") {
		t.Fatalf("%+v %+v", a, b)
	}
	if err := os.Remove(hook); err != nil {
		t.Fatal(err)
	}
	if got := mgr.CheckUpdates(ctx, "sample"); got[0].ChangeType != "content" {
		t.Fatalf("deletion: %+v", got)
	}
	reg := mgr.readRegistryLocked()
	for _, kind := range []string{"archive", "manual"} {
		e := reg.Plugins["sample"]
		e.SourceType = kind
		e.Source = "https://example.invalid/plugin.zip"
		reg.Plugins["sample"] = e
		if kind == "manual" {
			delete(reg.Plugins, "sample")
		}
		if err := mgr.writeRegistryLocked(reg); err != nil {
			t.Fatal(err)
		}
		mgr.Reload()
		got := mgr.CheckUpdates(ctx, "sample")
		if len(got) != 1 || got[0].Checkable || got[0].UpdateAvailable || got[0].ChangeType != "none" || got[0].Error != "" {
			t.Fatalf("%+v", got)
		}
		_, errs, results := mgr.UpdateAll(ctx, "sample")
		if len(errs) != 1 || len(results) != 1 || results[0].Status != "failed" {
			t.Fatalf("%s: %+v %v", kind, results, errs)
		}
		if _, _, err := mgr.Update(ctx, "sample"); err == nil || !strings.Contains(err.Error(), "重新安装") {
			t.Fatalf("%v", err)
		}
	}
}

func TestBundledSeedWithSourceCheckAndUpdate(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	pluginsDir := t.TempDir()
	bundledRoot := t.TempDir()
	remoteSrc := t.TempDir()

	writeManifest := func(dir, ver string) {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		raw := fmt.Sprintf(`{"schemaVersion":2,"id":"app-bundled","name":"App Bundled","version":%q,"kind":"extension"}`, ver)
		if err := os.WriteFile(filepath.Join(dir, ManifestFileName), []byte(raw), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	writeManifest(filepath.Join(bundledRoot, "app-bundled"), "1.2.0")
	writeManifest(filepath.Join(remoteSrc, "app-bundled"), "1.3.0")

	seedReg := RegistryFile{
		Version: 1,
		Plugins: map[string]RegistryEntry{
			"app-bundled": {ID: "app-bundled", SourceType: "local", Source: filepath.Join(remoteSrc, "app-bundled")},
		},
	}
	rawReg, _ := json.Marshal(seedReg)
	if err := os.WriteFile(filepath.Join(bundledRoot, RegistryFileName), rawReg, 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(pluginsDir, nil)
	mgr.SetBundledDirs(bundledRoot)
	mgr.Reload()

	got := mgr.CheckUpdates(ctx, "")
	if len(got) != 1 || got[0].ID != "app-bundled" || !got[0].Checkable || !got[0].UpdateAvailable || got[0].LatestVersion != "1.3.0" {
		t.Fatalf("expected seeded plugin with provenance to check updates normally, got %+v", got)
	}
	info, res, err := mgr.Update(ctx, "app-bundled")
	if err != nil || info.Version != "1.3.0" || res.Status != "updated" {
		t.Fatalf("expected seeded plugin update to succeed: info=%+v res=%+v err=%v", info, res, err)
	}
}

func TestConcurrentInstallPreservesAllPluginsAndRegistrySync(t *testing.T) {
	ctx := context.Background()
	pluginsDir := t.TempDir()
	runners := runtime.NewDefaultRegistry()
	resetPluginRegistries(t, runners)

	mgr := NewManager(pluginsDir, runners)
	var syncMu sync.Mutex
	var lastSynced []string
	mgr.SetRegistrySyncer(func(active []ActiveCLIPlugin) {
		// Slow down registry sync so any unserialized concurrent Reload would risk overwriting newer snapshots.
		time.Sleep(15 * time.Millisecond)
		ids := make([]string, 0, len(active))
		for _, item := range active {
			ids = append(ids, item.ID)
		}
		syncMu.Lock()
		lastSynced = ids
		syncMu.Unlock()
	})

	const count = 4
	sources := make([]string, count)
	for i := 0; i < count; i++ {
		id := fmt.Sprintf("paracli%d", i+1)
		src := filepath.Join(t.TempDir(), id)
		if err := os.MkdirAll(src, 0o755); err != nil {
			t.Fatal(err)
		}
		mf := fmt.Sprintf(`{"schemaVersion":1,"id":%q,"binary":{"name":%q},"runtime":{"protocol":"acp"},"version":"1.0.%d","name":"Para %d"}`, id, id, i, i+1)
		if err := os.WriteFile(filepath.Join(src, ManifestFileName), []byte(mf), 0o644); err != nil {
			t.Fatal(err)
		}
		sources[i] = src
	}

	var wg sync.WaitGroup
	errs := make(chan error, count)
	for _, src := range sources {
		wg.Add(1)
		go func(s string) {
			defer wg.Done()
			_, err := mgr.Install(ctx, InstallRequest{Source: s})
			if err != nil {
				errs <- err
			}
		}(src)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent install failed: %v", err)
	}

	list, rev := mgr.ListSnapshot()
	if len(list) != count {
		t.Fatalf("expected %d installed plugins, got %d: %+v", count, len(list), list)
	}
	if rev < count {
		t.Fatalf("expected revision >= %d, got %d", count, rev)
	}
	syncMu.Lock()
	synced := append([]string(nil), lastSynced...)
	syncMu.Unlock()
	if len(synced) != count {
		t.Fatalf("final registry sync lost plugins: got %v (want %d)", synced, count)
	}
	reg := mgr.readRegistryLocked()
	if len(reg.Plugins) != count {
		t.Fatalf("expected %d registry entries on disk, got %d", count, len(reg.Plugins))
	}
}

func TestConcurrentInstallSamePluginID(t *testing.T) {
	ctx := context.Background()
	src := filepath.Join(t.TempDir(), "dupcli")
	if err := os.MkdirAll(src, 0o755); err != nil {
		t.Fatal(err)
	}
	mf := `{"schemaVersion":1,"id":"dupcli","binary":{"name":"dupcli"},"runtime":{"protocol":"acp"},"version":"1.0.0","name":"Dup CLI"}`
	if err := os.WriteFile(filepath.Join(src, ManifestFileName), []byte(mf), 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(t.TempDir(), nil)
	resetPluginRegistries(t, mgr.runners)

	var wg sync.WaitGroup
	errs := make(chan error, 3)
	for i := 0; i < 3; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := mgr.Install(ctx, InstallRequest{Source: src}); err != nil {
				errs <- err
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent same-id install failed: %v", err)
	}
	if list := mgr.List(); len(list) != 1 || list[0].ID != "dupcli" || list[0].Status != "active" {
		t.Fatalf("unexpected plugin state after same-id concurrent install: %+v", list)
	}
}

func TestNormalizeSourceAndInstallWindowsFileURIs(t *testing.T) {
	t.Parallel()
	allowed := []struct {
		raw  string
		want string
	}{
		{raw: "file://C:/Users/alice/plugin-repo", want: "file://C:/Users/alice/plugin-repo"},
		{raw: "file://c:/Users/alice/plugin-repo", want: "file://c:/Users/alice/plugin-repo"},
		{raw: "file:///C:/Users/alice/plugin-repo", want: "file:///C:/Users/alice/plugin-repo"},
		{raw: "FILE://D:/repos/clowder-plugin", want: "FILE://D:/repos/clowder-plugin"},
		{raw: "file://localhost/C:/Users/alice/plugin-repo", want: "file:///C:/Users/alice/plugin-repo"},
		{raw: "file://LOCALHOST/tmp/plugin-repo", want: "file:///tmp/plugin-repo"},
		{raw: "FILE://LocalHost/C:/My%20Plugins/my%20repo", want: "file:///C:/My%20Plugins/my%20repo"},
		{raw: "file://localhost/tmp/my%20plugin%20repo", want: "file:///tmp/my%20plugin%20repo"},
		{raw: "file://localhost/C:/dir%2520name/repo", want: "file:///C:/dir%2520name/repo"},
	}
	for _, tc := range allowed {
		srcType, norm := normalizeSource(tc.raw)
		if srcType != "git" || norm != tc.want {
			t.Errorf("normalizeSource(%q) = (%q, %q), want (\"git\", %q)", tc.raw, srcType, norm, tc.want)
		}
	}

	mgr := NewManager(t.TempDir(), nil)
	blocked := []string{
		"file://server/share/repo",
		"file://192.0.2.1/share/repo",
		"file:////192.0.2.1/share/repo",
		`file:///\\192.0.2.1\share\repo`,
		`file://C:\\192.0.2.1\share`,
		`file://C://192.0.2.1/share`,
		`file://C:/\\192.0.2.1\share`,
		`file://C:/??/C:/Windows`,
		"file://C:80/share",
		"file://user@C:/Users/alice/repo",
		"file://user@localhost/C:/Users/alice/repo",
		"file://localhost:80/C:/Users/alice/repo",
		"file://localhost//server/share",
		`file://localhost/\\server\share`,
		"file://localhost/%2Fserver/share",
		"file://localhost",
		"file://localhost/C:/bad%zz",
	}
	for _, raw := range blocked {
		if srcType, norm := normalizeSource(raw); srcType != "" || norm != "" {
			t.Errorf("normalizeSource(%q) = (%q, %q), want empty", raw, srcType, norm)
		}
		if _, err := mgr.Install(context.Background(), InstallRequest{Source: raw}); err == nil {
			t.Errorf("Install(%q) unexpectedly succeeded", raw)
		}
	}
}

func TestLegacyLocalhostFileURIRegistryCheckAndUpdate(t *testing.T) {
	runGit := func(dir string, args ...string) {
		t.Helper()
		cmd := procutil.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=Test",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=Test",
			"GIT_COMMITTER_EMAIL=test@example.com",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}

	repoDir := filepath.Join(t.TempDir(), "plugin repo")
	if err := os.MkdirAll(repoDir, 0o755); err != nil {
		t.Fatal(err)
	}
	runGit(repoDir, "init")
	writeManifest := func(ver string) {
		mf := fmt.Sprintf(`{"schemaVersion":1,"id":"legacyfile","version":%q,"name":"Legacy File","binary":{"name":"legacyfile"},"runtime":{"protocol":"acp"}}`, ver)
		if err := os.WriteFile(filepath.Join(repoDir, ManifestFileName), []byte(mf), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	writeManifest("1.0.0")
	runGit(repoDir, "add", ".")
	runGit(repoDir, "commit", "-m", "v1.0.0")

	pluginsDir := t.TempDir()
	runners := runtime.NewDefaultRegistry()
	resetPluginRegistries(t, runners)
	mgr := NewManager(pluginsDir, runners)

	slashPath := strings.TrimPrefix(filepath.ToSlash(repoDir), "/")
	localhostURI := "file://localhost/" + strings.ReplaceAll(slashPath, " ", "%20")
	res, err := mgr.Install(context.Background(), InstallRequest{Source: localhostURI})
	if err != nil {
		t.Fatalf("Install(%q) failed: %v", localhostURI, err)
	}
	if len(res.Installed) != 1 || res.Installed[0].SourceType != "git" {
		t.Fatalf("unexpected install result: %+v", res.Installed)
	}
	if !strings.HasPrefix(res.Installed[0].Source, "file:///") || strings.Contains(strings.ToLower(res.Installed[0].Source), "file://localhost/") {
		t.Fatalf("expected normalized file:/// source, got %q", res.Installed[0].Source)
	}

	// Simulate an existing registry.json entry written before localhost normalization.
	reg := mgr.readRegistryLocked()
	entry := reg.Plugins["legacyfile"]
	entry.Source = localhostURI
	reg.Plugins["legacyfile"] = entry
	if err := mgr.writeRegistryLocked(reg); err != nil {
		t.Fatal(err)
	}
	mgr.Reload()

	writeManifest("1.1.0")
	runGit(repoDir, "add", ".")
	runGit(repoDir, "commit", "-m", "v1.1.0")

	checks := mgr.CheckUpdates(context.Background(), "legacyfile")
	if len(checks) != 1 || checks[0].Error != "" || !checks[0].UpdateAvailable || checks[0].LatestVersion != "1.1.0" {
		t.Fatalf("CheckUpdates for legacy localhost file:// URI failed: %+v", checks)
	}
	updated, updRes, err := mgr.Update(context.Background(), "legacyfile")
	if err != nil || updRes.Status != "updated" || updated.Version != "1.1.0" {
		t.Fatalf("Update for legacy localhost file:// URI failed: info=%+v res=%+v err=%v", updated, updRes, err)
	}

	// Remote file:// URI injected into registry.json must still be rejected during CheckUpdates.
	reg = mgr.readRegistryLocked()
	entry = reg.Plugins["legacyfile"]
	entry.Source = "file://server/share/repo"
	reg.Plugins["legacyfile"] = entry
	if err := mgr.writeRegistryLocked(reg); err != nil {
		t.Fatal(err)
	}
	mgr.Reload()

	badChecks := mgr.CheckUpdates(context.Background(), "legacyfile")
	if len(badChecks) != 1 || badChecks[0].Error == "" {
		t.Fatalf("expected CheckUpdates to reject remote file:// URI in registry, got %+v", badChecks)
	}
}

func TestManifestUnifiedConfigDirAndValidation(t *testing.T) {
	t.Parallel()
	mf := Manifest{
		ID:        "cfgtest",
		Name:      "Cfg Test",
		ConfigDir: &ConfigDirSpec{Env: "CFGTEST_HOME", Unix: "~/.cfgtest", Windows: "%APPDATA%/cfgtest"},
		Binary:    BinarySpec{Name: "cfgtest"},
		Runtime:   RuntimeSpec{Protocol: "acp", SystemPromptMode: "native_mutable"},
		Library:   &LibrarySpec{Instructions: "AGENTS.md", MCPKeyPath: []string{"context_servers"}},
		Accounts:  &AccountsSpec{Kind: "account"},
	}
	if err := mf.Validate(); err != nil {
		t.Fatalf("expected valid manifest: %v", err)
	}
	if got := mf.EffectiveLibraryConfigDir(); got.Env != "CFGTEST_HOME" || got.Unix != "~/.cfgtest" {
		t.Fatalf("library configDir did not inherit top-level configDir: %+v", got)
	}
	if got := mf.EffectiveAccountsConfigDir(); got.Env != "CFGTEST_HOME" || got.Unix != "~/.cfgtest" {
		t.Fatalf("accounts configDir did not inherit top-level configDir: %+v", got)
	}

	for _, bad := range []Manifest{
		{ID: "badmode", Name: "Bad", Binary: BinarySpec{Name: "b"}, Runtime: RuntimeSpec{SystemPromptMode: "invalid"}},
		{ID: "badkp", Name: "Bad", Binary: BinarySpec{Name: "b"}, Library: &LibrarySpec{MCPKeyPath: []string{"mcp", " "}}},
		{ID: "badpkp", Name: "Bad", Binary: BinarySpec{Name: "b"}, Library: &LibrarySpec{Project: &ProjectLibrarySpec{MCPKeyPath: []string{""}}}},
		{ID: "baderrp", Name: "Bad", Binary: BinarySpec{Name: "b"}, Runtime: RuntimeSpec{ACP: &ACPConfig{ErrorTextPrefixes: []string{"[Session\nError]"}}}},
	} {
		if err := bad.Validate(); err == nil {
			t.Errorf("expected Validate() error for %+v", bad)
		}
	}

	okErrP := Manifest{
		ID: "errp", Name: "ErrP", Binary: BinarySpec{Name: "b"},
		Runtime: RuntimeSpec{ACP: &ACPConfig{ErrorTextPrefixes: []string{" [Session Error] ", "", "[session error]"}}},
	}
	if err := okErrP.Validate(); err != nil {
		t.Fatalf("expected valid errorTextPrefixes: %v", err)
	}
	_, _, gotPrefixes, _, _ := buildPluginACPOptions(okErrP.Runtime.ACP)
	if len(gotPrefixes) != 1 || gotPrefixes[0] != "[Session Error]" {
		t.Fatalf("unexpected normalized errorTextPrefixes: %#v", gotPrefixes)
	}
}

// serial: mutates global plugin registries via resetPluginRegistries.
func TestSupersededLegacyPluginGracefulTransition(t *testing.T) {
	pluginsDir := t.TempDir()
	legacyDir := filepath.Join(pluginsDir, "codearts")
	if err := os.MkdirAll(legacyDir, 0o755); err != nil {
		t.Fatal(err)
	}
	manifest := `{"schemaVersion":1,"id":"codearts","version":"1.1.1","name":"CodeArts","kind":"cli-harness","binary":{"name":"codearts"},"runtime":{"protocol":"acp"}}`
	if err := os.WriteFile(filepath.Join(legacyDir, ManifestFileName), []byte(manifest), 0o644); err != nil {
		t.Fatal(err)
	}
	runners := runtime.NewDefaultRegistry()
	resetPluginRegistries(t, runners)
	mgr := NewManager(pluginsDir, runners)
	mgr.Reload()

	list := mgr.List()
	if len(list) != 1 {
		t.Fatalf("expected 1 plugin entry, got %d", len(list))
	}
	got := list[0]
	if !got.SupersededByBuiltin || got.Status != "builtin" || got.Enabled || got.Error != "" {
		t.Fatalf("expected graceful superseded builtin status without error, got %+v", got)
	}
	if _, err := mgr.SetEnabled("codearts", true); err == nil {
		t.Fatal("expected enabling a superseded plugin to fail")
	}
	// Built-in runner must remain intact and never shadowed by legacy plugin.
	if len(runtime.PluginSpecs()) != 0 {
		t.Fatalf("superseded plugin must not register runtime specs: %+v", runtime.PluginSpecs())
	}
	if err := mgr.Remove("codearts"); err != nil {
		t.Fatalf("Remove legacy superseded plugin failed: %v", err)
	}
	if len(mgr.List()) != 0 {
		t.Fatalf("expected legacy plugin removed, got %+v", mgr.List())
	}
}
