package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/cliupdate"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/storage"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"github.com/meow-club/clowder-ai-air/internal/usage"
)

func resetAllPluginRegistries(t *testing.T, runners *runtime.Registry) {
	t.Helper()
	t.Cleanup(func() {
		runtime.RegisterPluginSpecs(nil)
		if runners != nil {
			runners.SyncPluginRunners(nil)
		}
		storage.RegisterPluginCLISpecs(nil)
		store.RegisterPluginCatCafePresets(nil)
		library.RegisterPluginTargets(nil)
		accounts.RegisterPluginDrivers(nil)
		accounts.RegisterPluginProviderSyncers(nil)
		usage.RegisterPluginQuotaSpecs(nil)
		cliupdate.RegisterPluginSpecs(nil)
	})
}

func TestAttachPluginRegistriesFullDomainBridge(t *testing.T) {
	pluginsDir := t.TempDir()
	runners := runtime.NewDefaultRegistry()
	resetAllPluginRegistries(t, runners)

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

	mf := plugins.Manifest{
		SchemaVersion: 1,
		ID:            "demoacp",
		Version:       "1.2.3",
		Name:          "Demo ACP",
		Description:   "Pure declarative ACP harness",
		Color:         "#123456",
		Icon:          "assets/icon.png",
		CatCafe: &plugins.CatCafeSpec{
			Nickname:    "小试",
			Breed:       "测试猫",
			Avatar:      "assets/cat.jpg",
			AccentColor: "#123456",
		},
		Binary: plugins.BinarySpec{Name: "demoacp-cli"},
		Runtime: plugins.RuntimeSpec{
			Protocol:       "acp",
			Args:           []string{"--acp"},
			FallbackModels: []string{"demo-pro"},
			ACP:            &plugins.ACPConfig{Mode: "bypass"},
		},
		Library: &plugins.LibrarySpec{
			ConfigDir:    plugins.ConfigDirSpec{Unix: "~/.demoacp", Windows: "%APPDATA%/demoacp"},
			Instructions: "AGENTS.md",
			MCPPath:      "mcp.json",
			MCPFormat:    "claude",
			SkillsDir:    "skills",
			Project: &plugins.ProjectLibrarySpec{
				Instructions: []string{"AGENTS.md"},
				MCPPath:      ".demoacp/mcp.json",
				MCPFormat:    "claude",
				SkillsDir:    ".demoacp/skills",
			},
		},
		Accounts: &plugins.AccountsSpec{
			Kind:               "account",
			CanTokenAdd:        true,
			ConfigDirEnv:       "DEMOACP_HOME",
			CredentialFile:     "cred.json",
			SymlinkHostItems:   []string{"settings.json"},
			IsolateDefaultHome: true,
		},
		Usage: &plugins.UsageSpec{
			Mode:          "delegated",
			DelegatedNote: "Demo delegated quota",
		},
		CLIUpdate: &plugins.CLIUpdateSpec{
			InstallHint: "npm install -g demoacp-cli",
			NPM:         []string{"demoacp-cli"},
		},
	}
	raw, _ := json.MarshalIndent(mf, "", "  ")
	if err := os.WriteFile(filepath.Join(pdir, plugins.ManifestFileName), raw, 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := plugins.NewManager(pluginsDir, runners)
	AttachPluginRegistries(mgr)
	mgr.Reload()

	if pr, ok := store.CatCafePresetFor("demoacp"); !ok || pr.Nickname != "小试" || pr.Avatar != "/api/v1/plugins/demoacp/assets/cat.jpg" {
		t.Fatalf("cat cafe preset mismatch: ok=%v preset=%+v", ok, pr)
	}
	targets := library.DetectTargets(t.TempDir(), false)
	foundLib := false
	for _, tg := range targets {
		if tg.ID == "demoacp" {
			foundLib = true
			if tg.IconURL != "/api/v1/plugins/demoacp/assets/icon.png" {
				t.Fatalf("library target iconUrl mismatch: %q", tg.IconURL)
			}
			info := tg.ToInfo()
			if info.ProjectMCP != ".demoacp/mcp.json" || info.ProjectSkills != ".demoacp/skills" || info.ProjectInstr != "AGENTS.md" {
				t.Fatalf("library project info mismatch: %+v", info)
			}
		}
	}
	if !foundLib {
		t.Fatalf("demoacp missing from library.DetectTargets")
	}

	accMgr := newTestAccountsManager(filepath.Join(t.TempDir(), "accounts.json"))
	drv, ok := accMgr.Driver("demoacp")
	if !ok {
		t.Fatalf("demoacp account driver not registered")
	}
	spec, ok := runtime.FindSpec("demoacp")
	if !ok || drv.Capability(spec, true).Source != "plugin" {
		t.Fatal("plugin account capability must retain the runtime source")
	}
	acc, err := drv.AddToken(context.Background(), accMgr, `{"email":"tester@demo.dev","token":"tok-1"}`, "测试账号")
	if err != nil {
		t.Fatalf("declarative AddToken failed: %v", err)
	}
	if acc.User != "tester@demo.dev" {
		t.Fatalf("unexpected user: %q", acc.User)
	}
	profDir := filepath.Join(t.TempDir(), "prof")
	env, _, syncBack, err := drv.PrepareRuntime(context.Background(), accMgr, acc, profDir)
	if err != nil {
		t.Fatalf("declarative PrepareRuntime failed: %v", err)
	}
	if env["DEMOACP_HOME"] != profDir || syncBack == nil {
		t.Fatalf("unexpected PrepareRuntime env=%v syncBack=%v", env, syncBack != nil)
	}
	if iso, ok := drv.(accounts.DefaultHomeIsolator); !ok || !iso.IsolateDefaultHome() {
		t.Fatalf("expected demoacp driver to propagate IsolateDefaultHome=true")
	}

	foundQuota := false
	for _, qs := range usage.AllQuotaSpecs() {
		if qs.SpecID == "demoacp" {
			foundQuota = true
		}
	}
	if !foundQuota {
		t.Fatalf("demoacp missing from usage.AllQuotaSpecs")
	}

	foundUpd := false
	for _, cs := range cliupdate.AllSpecs() {
		if cs.ID == "demoacp" && cs.InstallHint == "npm install -g demoacp-cli" {
			foundUpd = true
		}
	}
	if !foundUpd {
		t.Fatalf("demoacp missing from cliupdate.AllSpecs")
	}

	if _, err := mgr.SetEnabled("demoacp", false); err != nil {
		t.Fatalf("SetEnabled(false): %v", err)
	}
	if _, ok := store.CatCafePresetFor("demoacp"); ok {
		t.Fatalf("disabled plugin should be removed from store CatCafe presets")
	}
}

func TestHelperPluginSyncProvidersHook(t *testing.T) {
	if os.Getenv("CLOWDER_PLUGIN_HOOK_HELPER") != "1" {
		return
	}
	var req struct {
		Action    string `json:"action"`
		ConfigDir string `json:"configDir"`
		Payload   struct {
			TargetID  string `json:"targetId"`
			Providers []struct {
				ID      string          `json:"id"`
				Targets map[string]bool `json:"targets"`
			} `json:"providers"`
		} `json:"payload"`
	}
	if err := json.NewDecoder(os.Stdin).Decode(&req); err != nil {
		fmt.Printf(`{"ok":false,"error":%q}`+"\n", err.Error())
		os.Exit(0)
	}
	if req.Action == "sync_providers" {
		_ = os.MkdirAll(req.ConfigDir, 0o755)
		var owned []string
		for _, p := range req.Payload.Providers {
			if p.Targets[req.Payload.TargetID] {
				f := "clowder-" + p.ID + ".txt"
				_ = os.WriteFile(filepath.Join(req.ConfigDir, f), []byte("synced"), 0o644)
				owned = append(owned, f)
			}
		}
		b, _ := json.Marshal(map[string]any{"ok": true, "result": map[string]any{"owned": owned}})
		fmt.Println(string(b))
		os.Exit(0)
	}
	fmt.Printf(`{"ok":false,"error":"unsupported action %s"}`+"\n", req.Action)
	os.Exit(0)
}

func TestAttachPluginRegistriesSyncProvidersHook(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	t.Setenv("CLOWDER_PLUGIN_HOOK_HELPER", "1")

	pluginsDir := t.TempDir()
	runners := runtime.NewDefaultRegistry()
	resetAllPluginRegistries(t, runners)

	pdir := filepath.Join(pluginsDir, "hookedcli")
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	cfgDir := filepath.Join(t.TempDir(), "hooked-cfg")
	t.Setenv("HOOKEDCLI_DIR", cfgDir)

	mf := plugins.Manifest{
		SchemaVersion: 1,
		ID:            "hookedcli",
		Version:       "0.1.0",
		Name:          "Hooked CLI",
		Binary:        plugins.BinarySpec{Name: "hookedcli"},
		Runtime:       plugins.RuntimeSpec{Protocol: "acp"},
		Accounts: &plugins.AccountsSpec{
			Kind:                "byok",
			AcceptsAPIProviders: true,
			ProviderConfigHint:  "~/.hookedcli/",
			ConfigDir:           plugins.ConfigDirSpec{Env: "HOOKEDCLI_DIR"},
		},
		Hook: &plugins.HookSpec{
			Command: []string{exe, "-test.run=^TestHelperPluginSyncProvidersHook$"},
			Actions: []string{"sync_providers"},
		},
	}
	raw, _ := json.MarshalIndent(mf, "", "  ")
	if err := os.WriteFile(filepath.Join(pdir, plugins.ManifestFileName), raw, 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := plugins.NewManager(pluginsDir, runners)
	AttachPluginRegistries(mgr)
	mgr.Reload()

	accMgr := newTestAccountsManager(filepath.Join(t.TempDir(), "accounts.json"))
	foundTarget := false
	for _, tg := range accMgr.ProviderTargets() {
		if tg.ID == "hookedcli" {
			foundTarget = true
		}
	}
	if !foundTarget {
		t.Fatalf("hookedcli missing from accounts.ProviderTargets()")
	}
	created, err := accMgr.CreateProvider(context.Background(), accounts.CreateAPIProviderRequest{
		Preset:   "custom",
		Name:     "Custom Test",
		Protocol: accounts.ProviderProtocolOpenAI,
		BaseURL:  "https://api.example.com/v1",
		APIKey:   "sk-test-1234567890",
		Targets:  map[string]bool{"hookedcli": true},
	})
	if err != nil {
		t.Fatalf("CreateProvider targeting hookedcli failed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(cfgDir, "clowder-"+created.ID+".txt")); err != nil {
		t.Fatalf("expected hook sync_providers to create file: %v", err)
	}
}

func TestPluginQuotaHookCapabilities(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		actions         []string
		account, direct bool
	}{
		{[]string{"probe_quota"}, true, false},
		{[]string{"fetch_usage"}, false, true},
		{[]string{"probe_quota", "fetch_usage"}, true, true},
	} {
		p := plugins.ActiveCLIPlugin{
			ID: "quota-plugin",
			Manifest: plugins.Manifest{
				ID:       "quota-plugin",
				Accounts: &plugins.AccountsSpec{SupportsQuota: true},
				Usage:    &plugins.UsageSpec{Mode: "direct"},
				Hook:     &plugins.HookSpec{Command: []string{"quota-plugin"}, Actions: tc.actions},
			},
		}
		cap := pluginToAccountDriver(p).Capability(runtime.AdapterSpec{ID: p.Manifest.ID}, true)
		if cap.SupportsQuota != tc.account || (pluginToQuotaSpec(p).Probe != nil) != tc.direct {
			t.Errorf("unexpected quota capabilities for %v", tc.actions)
		}
	}
}

func runConcurrent(fns ...func()) {
	var wg sync.WaitGroup
	for _, fn := range fns {
		wg.Go(fn)
	}
	wg.Wait()
}

func TestPluginCLIUpdateHooksBridge(t *testing.T) {
	if os.Getenv("CLOWDER_TEST_CLI_HOOK") == "1" {
		var req plugins.HookRequest
		if err := json.NewDecoder(os.Stdin).Decode(&req); err != nil {
			os.Exit(2)
		}
		switch req.Action {
		case "check_latest":
			_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"ok": true, "result": map[string]any{"version": "1.9.2"}})
		case "install_cli":
			fmt.Fprintln(os.Stderr, "PROGRESS:30:下载安装包")
			fmt.Fprintln(os.Stderr, "PROGRESS:85:静默安装")
			_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"ok": true, "result": map[string]any{"installed": true}})
		case "update_cli":
			fmt.Fprintln(os.Stderr, "PROGRESS:50:升级中")
			_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"ok": true, "result": map[string]any{"updated": true}})
		default:
			_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"ok": false, "error": "unexpected action " + req.Action})
		}
		os.Exit(0)
	}

	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("CLOWDER_TEST_CLI_HOOK", "1")

	pluginsDir := t.TempDir()
	runners := runtime.NewDefaultRegistry()
	resetAllPluginRegistries(t, runners)

	pdir := filepath.Join(pluginsDir, "intranetcli")
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	mf := plugins.Manifest{
		SchemaVersion: 1,
		ID:            "intranetcli",
		Version:       "1.0.0",
		Name:          "Intranet CLI",
		Binary:        plugins.BinarySpec{Name: "intranetcli"},
		Runtime:       plugins.RuntimeSpec{Protocol: "acp"},
		CLIUpdate: &plugins.CLIUpdateSpec{
			InstallURL:   "https://example.invalid/download",
			NativeSource: "releases.example.invalid",
			SelfUpdate: &plugins.SelfUpdateMatchSpec{
				PathContains: []string{"/intranet-cli/"},
				Args:         []string{"update", "--yes"},
			},
		},
		Hook: &plugins.HookSpec{
			Command: []string{exe, "-test.run=^TestPluginCLIUpdateHooksBridge$"},
			Actions: []string{"check_latest", "install_cli", "update_cli"},
		},
	}
	raw, _ := json.MarshalIndent(mf, "", "  ")
	if err := os.WriteFile(filepath.Join(pdir, plugins.ManifestFileName), raw, 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := plugins.NewManager(pluginsDir, runners)
	AttachPluginRegistries(mgr)
	mgr.Reload()

	var sp *cliupdate.Spec
	for _, s := range cliupdate.AllSpecs() {
		if s.ID == "intranetcli" {
			cp := s
			sp = &cp
			break
		}
	}
	if sp == nil {
		t.Fatal("intranetcli not registered in cliupdate.AllSpecs")
	}
	um := cliupdate.NewManager(cliupdate.Options{Specs: []cliupdate.Spec{*sp}})
	var cap *cliupdate.InstallCapability
	if items := um.Snapshot(context.Background()).CLIs; len(items) == 1 {
		cap = items[0].Install
	}
	if cap == nil || !cap.CanInstall || cap.Method != "native" || cap.Source != "releases.example.invalid" {
		t.Fatalf("unexpected install capability: %+v", cap)
	}
	if sp.LatestFunc == nil {
		t.Fatal("expected LatestFunc to be wired")
	}
	_, plan := cliupdate.DetectInstallPlan(context.Background(), *sp, "/opt/intranet-cli/bin/intranetcli", "1.9.1")
	if plan == nil || plan.UpgradeFn == nil {
		t.Fatalf("expected SelfUpgradeFn wired into plan.UpgradeFn: %+v", plan)
	}

	runConcurrent(
		func() {
			if latest, err := sp.LatestFunc(context.Background(), nil); err != nil || latest != "1.9.2" {
				t.Errorf("unexpected latest: %q err=%v", latest, err)
			}
		},
		func() {
			var steps []string
			if err := sp.NativeInstall(context.Background(), nil, func(step string, pct int) { steps = append(steps, fmt.Sprintf("%d:%s", pct, step)) }); err != nil {
				t.Errorf("NativeInstall failed: %v", err)
			} else if len(steps) < 3 || steps[1] != "30:下载安装包" || steps[2] != "85:静默安装" {
				t.Errorf("unexpected install progress steps: %v", steps)
			}
		},
		func() {
			var upSteps []string
			if err := plan.UpgradeFn(context.Background(), nil, func(step string, pct int) { upSteps = append(upSteps, fmt.Sprintf("%d:%s", pct, step)) }); err != nil {
				t.Errorf("plan.UpgradeFn failed: %v", err)
			} else if len(upSteps) < 2 || upSteps[1] != "50:升级中" {
				t.Errorf("unexpected upgrade progress steps: %v", upSteps)
			}
		},
	)

	// Verify update_cli hook also works when SelfCmd does not match the binary path.
	spNoSelfCmd := *sp
	spNoSelfCmd.SelfCmd = nil
	_, fallbackPlan := cliupdate.DetectInstallPlan(context.Background(), spNoSelfCmd, "/custom/location/intranetcli", "1.9.1")
	if fallbackPlan == nil || fallbackPlan.UpgradeFn == nil || fallbackPlan.Via != "self" {
		t.Fatalf("expected SelfUpgradeFn fallback plan without SelfCmd, got %+v", fallbackPlan)
	}
}

func TestPluginUnifiedConfigLibraryKeyPathAndAutoSymlinks(t *testing.T) {
	homeDir := t.TempDir()
	hostCfgDir := filepath.Join(homeDir, ".zedcli")
	if err := os.MkdirAll(filepath.Join(hostCfgDir, "skills", "s1"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(hostCfgDir, "authdir"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(hostCfgDir, "AGENTS.md"), []byte("rules\n"), 0o644)
	_ = os.WriteFile(filepath.Join(hostCfgDir, "settings.json"), []byte(`{"context_servers":{"ext":{"command":"npx","args":["-y","ext"]}}}`), 0o644)
	_ = os.WriteFile(filepath.Join(hostCfgDir, "authdir", "secret.json"), []byte(`{"token":"host"}`), 0o600)
	t.Setenv("ZEDCLI_HOME", hostCfgDir)

	pluginsDir := t.TempDir()
	runners := runtime.NewDefaultRegistry()
	resetAllPluginRegistries(t, runners)
	pdir := filepath.Join(pluginsDir, "zedcli")
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}

	mf := plugins.Manifest{
		SchemaVersion: 1,
		ID:            "zedcli",
		Version:       "1.0.0",
		Name:          "Zed CLI",
		ConfigDir:     &plugins.ConfigDirSpec{Env: "ZEDCLI_HOME", Unix: "~/.zedcli"},
		Binary:        plugins.BinarySpec{Name: "zedcli"},
		Runtime:       plugins.RuntimeSpec{Protocol: "acp", SystemPromptMode: "native_mutable"},
		Auth: &plugins.AuthManifest{
			Methods: []plugins.AuthMethodManifest{
				{ID: "browser", Label: "浏览器登录", Args: []string{"auth", "login"}},
				{ID: "acp", Label: "ACP 登录", Args: []string{"acp"}, ACPAuthMethod: "zed-browser", Command: "zedcli login --acp"},
			},
		},
		Library: &plugins.LibrarySpec{
			Instructions:         "AGENTS.md",
			OverrideInstructions: "AGENTS.override.md",
			Frontmatter:          "---\nalwaysApply: true\n---\n\n",
			MCPPath:              "settings.json",
			MCPPathOnEnv:         "authdir/should-not-symlink.json",
			MCPFormat:            "claude",
			MCPKeyPath:           []string{"context_servers"},
			NativeLazyMCP:        true,
			SkillsDir:            "skills",
			Project: &plugins.ProjectLibrarySpec{
				MCPPath:    ".zed/settings.json",
				MCPFormat:  "claude",
				MCPKeyPath: []string{"context_servers"},
			},
		},
		Accounts: &plugins.AccountsSpec{
			Kind:           "account",
			CanTokenAdd:    true,
			CredentialFile: "authdir/secret.json",
		},
	}
	raw, _ := json.MarshalIndent(mf, "", "  ")
	if err := os.WriteFile(filepath.Join(pdir, plugins.ManifestFileName), raw, 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := plugins.NewManager(pluginsDir, runners)
	AttachPluginRegistries(mgr)
	mgr.Reload()

	// 1. Runtime spec carries SystemPromptMode, ACPAuthMethod, and derived Command.
	sp, ok := runtime.FindSpec("zedcli")
	if !ok || sp.SystemPromptMode != runtime.SystemPromptNativeMutable {
		t.Fatalf("unexpected runtime spec: ok=%v mode=%q", ok, sp.SystemPromptMode)
	}
	methods := runtime.ResolvedAuthMethods(sp)
	if len(methods) != 2 || methods[0].Command != "zedcli auth login" || methods[1].ACPAuthMethod != "zed-browser" || methods[1].Command != "zedcli login --acp" {
		t.Fatalf("unexpected resolved auth methods: %+v", methods)
	}

	// 2. Agent templates include active plugin adapters.
	cat := buildAgentTemplatesCatalog("default", "zh-CN")
	foundTmpl := false
	for _, id := range cat.Adapters {
		if id == "zedcli" {
			foundTmpl = true
		}
	}
	if !foundTmpl {
		t.Fatalf("expected zedcli in agent templates catalog, got %v", cat.Adapters)
	}

	// 3. Library custom MCPKeyPath + NativeLazyMCP + OverridePath work end to end.
	if !library.NativeLazyTarget("zedcli") {
		t.Fatal("expected NativeLazyTarget(zedcli)=true")
	}
	libMgr := library.NewManager(filepath.Join(t.TempDir(), "lib"), library.Options{HomeDir: homeDir, DisablePATH: true})
	// Direct keyPath sync & discovery without env override so settings.json is targeted.
	t.Setenv("ZEDCLI_HOME", "")
	if err := os.MkdirAll(filepath.Join(homeDir, ".zedcli"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := libMgr.UpsertMCP(library.MCPServer{Name: "srv1", Transport: "stdio", Command: "echo", Args: []string{"hi"}, Agents: []string{"zedcli"}}); err != nil {
		t.Fatalf("UpsertMCP failed: %v", err)
	}
	view, err := libMgr.View()
	if err != nil {
		t.Fatalf("library View failed: %v", err)
	}
	foundExt := false
	for _, d := range view.DiscoveredMCP {
		if d.AgentID == "zedcli" && d.Name == "ext" {
			foundExt = true
		}
	}
	if !foundExt {
		t.Fatalf("expected custom mcpKeyPath discovery to find 'ext', got %+v", view.DiscoveredMCP)
	}
	writtenSettings, _ := os.ReadFile(filepath.Join(homeDir, ".zedcli", "settings.json"))
	if !bytes.Contains(writtenSettings, []byte(`"context_servers"`)) || !bytes.Contains(writtenSettings, []byte(`"srv1"`)) {
		t.Fatalf("expected srv1 under context_servers, got %s", string(writtenSettings))
	}

	// 4. Isolated account profile inherits ConfigDirEnv & auto-symlinks library items without leaking credentialFile dir.
	t.Setenv("ZEDCLI_HOME", hostCfgDir)
	mgr.Reload()
	accMgr := newTestAccountsManager(filepath.Join(t.TempDir(), "accounts.json"))
	drv, ok := accMgr.Driver("zedcli")
	if !ok {
		t.Fatal("zedcli driver missing")
	}
	acc, err := drv.AddToken(context.Background(), accMgr, `{"email":"a@zed.dev","token":"tok-2"}`, "")
	if err != nil {
		t.Fatal(err)
	}
	profDir := filepath.Join(t.TempDir(), "prof")
	env, _, _, err := drv.PrepareRuntime(context.Background(), accMgr, acc, profDir)
	if err != nil {
		t.Fatalf("PrepareRuntime failed: %v", err)
	}
	if env["ZEDCLI_HOME"] != profDir {
		t.Fatalf("expected inherited ConfigDirEnv ZEDCLI_HOME=%q, got %v", profDir, env)
	}
	if _, err := os.Stat(filepath.Join(profDir, "AGENTS.md")); err != nil {
		t.Fatalf("expected auto-symlinked AGENTS.md in profileDir: %v", err)
	}
	if _, err := os.Stat(filepath.Join(profDir, "skills", "s1")); err != nil {
		t.Fatalf("expected auto-symlinked skills in profileDir: %v", err)
	}
	// authdir contains credentialFile so it MUST NOT be symlinked to host.
	if fi, err := os.Lstat(filepath.Join(profDir, "authdir")); err != nil || fi.Mode()&os.ModeSymlink != 0 {
		t.Fatalf("authdir must be an isolated real dir, not host symlink: fi=%v err=%v", fi, err)
	}
}

func TestPluginIsolatedLoginAndCustomMCPHooksBridge(t *testing.T) {
	if os.Getenv("CLOWDER_TEST_EXT_HOOKS") == "1" {
		var req plugins.HookRequest
		if err := json.NewDecoder(os.Stdin).Decode(&req); err != nil {
			os.Exit(2)
		}
		payload, _ := req.Payload.(map[string]any)
		switch req.Action {
		case "prepare_isolated_login":
			if os.Getenv("CLOWDER_TEST_FAIL_ISO") == "1" {
				_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"ok": false, "error": "boom"})
				os.Exit(0)
			}
			tmp, _ := payload["tempDir"].(string)
			_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
				"ok":     true,
				"result": map[string]any{"extraEnv": map[string]string{"XDG_DATA_HOME": tmp}, "stripEnv": []string{"SECRET_KEY"}},
			})
		case "import_isolated_login":
			tmp, _ := payload["tempDir"].(string)
			alias, _ := payload["alias"].(string)
			raw, _ := os.ReadFile(filepath.Join(tmp, "vault.txt"))
			_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
				"ok": true,
				"result": map[string]any{
					"user":  "hookuser@example.com",
					"alias": alias,
					"auth":  map[string]string{"raw": strings.TrimSpace(string(raw))},
				},
			})
		case "read_mcp":
			p, _ := payload["path"].(string)
			raw, _ := os.ReadFile(p)
			var srvs []library.MCPServer
			for _, ln := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
				if name, cmd, ok := strings.Cut(ln, "="); ok && name != "" {
					srvs = append(srvs, library.MCPServer{Name: name, Transport: "stdio", Command: cmd})
				}
			}
			_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"ok": true, "result": map[string]any{"servers": srvs}})
		case "sync_mcp":
			p, _ := payload["path"].(string)
			desired, _ := payload["desired"].(map[string]any)
			ownedRaw, _ := payload["owned"].([]any)
			ownedSet := map[string]bool{}
			for _, o := range ownedRaw {
				if s, ok := o.(string); ok {
					ownedSet[s] = true
				}
			}
			existing := map[string]string{}
			if b, err := os.ReadFile(p); err == nil {
				for _, ln := range strings.Split(strings.TrimSpace(string(b)), "\n") {
					if k, v, ok := strings.Cut(ln, "="); ok && k != "" {
						existing[k] = v
					}
				}
			}
			for name := range ownedSet {
				if _, want := desired[name]; !want {
					delete(existing, name)
				}
			}
			var written []string
			for name, v := range desired {
				if mp, ok := v.(map[string]any); ok {
					cmd, _ := mp["command"].(string)
					existing[name] = cmd
					written = append(written, name)
				}
			}
			var lines []string
			for k, v := range existing {
				lines = append(lines, k+"="+v)
			}
			_ = os.MkdirAll(filepath.Dir(p), 0o755)
			_ = os.WriteFile(p, []byte(strings.Join(lines, "\n")+"\n"), 0o600)
			_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
				"ok":     true,
				"result": map[string]any{"written": written, "changed": true},
			})
		}
		os.Exit(0)
	}

	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("CLOWDER_TEST_EXT_HOOKS", "1")

	homeDir := t.TempDir()
	cfgDir := filepath.Join(homeDir, ".customcli")
	if err := os.MkdirAll(cfgDir, 0o755); err != nil {
		t.Fatal(err)
	}
	mcpFile := filepath.Join(cfgDir, "servers.kv")
	_ = os.WriteFile(mcpFile, []byte("preexisting=/usr/bin/pre\n"), 0o600)

	pluginsDir := t.TempDir()
	runners := runtime.NewDefaultRegistry()
	resetAllPluginRegistries(t, runners)
	pdir := filepath.Join(pluginsDir, "customcli")
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	mf := plugins.Manifest{
		SchemaVersion: 1,
		ID:            "customcli",
		Version:       "1.0.0",
		Name:          "Custom CLI",
		ConfigDir:     &plugins.ConfigDirSpec{Unix: "~/.customcli"},
		Binary:        plugins.BinarySpec{Name: "customcli"},
		Runtime:       plugins.RuntimeSpec{Protocol: "acp"},
		Library:       &plugins.LibrarySpec{MCPPath: "servers.kv"},
		Accounts:      &plugins.AccountsSpec{Kind: "account", CanOAuthAdd: true},
		Hook: &plugins.HookSpec{
			Command: []string{exe, "-test.run=^TestPluginIsolatedLoginAndCustomMCPHooksBridge$"},
			Actions: []string{"prepare_isolated_login", "import_isolated_login", "read_mcp", "sync_mcp"},
		},
	}
	raw, _ := json.MarshalIndent(mf, "", "  ")
	if err := os.WriteFile(filepath.Join(pdir, plugins.ManifestFileName), raw, 0o644); err != nil {
		t.Fatal(err)
	}
	mgr := plugins.NewManager(pluginsDir, runners)
	AttachPluginRegistries(mgr)
	mgr.Reload()

	// Run independent OAuth isolated-login hooks and custom MCP hooks concurrently.
	accMgr := newTestAccountsManager(filepath.Join(t.TempDir(), "accounts.json"))
	drv, ok := accMgr.Driver("customcli")
	if !ok {
		t.Fatal("customcli driver missing")
	}
	libDir := filepath.Join(t.TempDir(), "lib")
	libMgr := library.NewManager(libDir, library.Options{HomeDir: homeDir, DisablePATH: true})

	runConcurrent(
		func() {
			tmpDir, env, strip, err := drv.PrepareIsolatedLogin(accMgr)
			if err != nil {
				t.Errorf("PrepareIsolatedLogin via hook failed: %v", err)
				return
			}
			defer os.RemoveAll(tmpDir)
			if env["XDG_DATA_HOME"] != tmpDir || len(strip) != 1 || strip[0] != "SECRET_KEY" {
				t.Errorf("unexpected isolated login env=%v strip=%v", env, strip)
				return
			}
			_ = os.WriteFile(filepath.Join(tmpDir, "vault.txt"), []byte("tok-xyz"), 0o600)
			if acc, err := drv.ImportFromIsolatedDir(context.Background(), accMgr, tmpDir, "小号"); err != nil || acc.User != "hookuser@example.com" || acc.Alias != "小号" {
				t.Errorf("ImportFromIsolatedDir via hook failed: acc=%+v err=%v", acc, err)
			}
		},
		func() {
			view, err := libMgr.View()
			if err != nil {
				t.Errorf("View failed: %v", err)
				return
			}
			foundPre := false
			for _, d := range view.DiscoveredMCP {
				if d.AgentID == "customcli" && d.Name == "preexisting" && d.Command == "/usr/bin/pre" {
					foundPre = true
				}
			}
			if !foundPre {
				t.Errorf("read_mcp hook did not surface preexisting server: %+v", view.DiscoveredMCP)
				return
			}
			if _, err := libMgr.UpsertMCP(library.MCPServer{Name: "added", Transport: "stdio", Command: "/bin/added", Agents: []string{"customcli"}}); err != nil {
				t.Errorf("UpsertMCP via sync_mcp hook failed: %v", err)
				return
			}
			if content, _ := os.ReadFile(mcpFile); !bytes.Contains(content, []byte("added=/bin/added")) || !bytes.Contains(content, []byte("preexisting=/usr/bin/pre")) {
				t.Errorf("unexpected custom MCP file content after upsert: %s", string(content))
				return
			}
			if _, err := libMgr.DeleteMCP("added"); err != nil {
				t.Errorf("DeleteMCP via sync_mcp hook failed: %v", err)
				return
			}
			if content, _ := os.ReadFile(mcpFile); bytes.Contains(content, []byte("added=")) || !bytes.Contains(content, []byte("preexisting=/usr/bin/pre")) {
				t.Errorf("expected 'added' removed and 'preexisting' preserved: %s", string(content))
			}
		},
	)

	// Failure path must return error cleanly.
	t.Setenv("CLOWDER_TEST_FAIL_ISO", "1")
	if _, _, _, err := drv.PrepareIsolatedLogin(accMgr); err == nil {
		t.Fatal("expected PrepareIsolatedLogin error when hook fails")
	}
	t.Setenv("CLOWDER_TEST_FAIL_ISO", "")
}
