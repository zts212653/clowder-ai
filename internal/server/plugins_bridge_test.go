package server

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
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
			Kind:             "account",
			CanTokenAdd:      true,
			ConfigDirEnv:     "DEMOACP_HOME",
			CredentialFile:   "cred.json",
			SymlinkHostItems: []string{"settings.json"},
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

	accMgr := accounts.NewManager(filepath.Join(t.TempDir(), "accounts.json"))
	drv, ok := accMgr.Driver("demoacp")
	if !ok {
		t.Fatalf("demoacp account driver not registered")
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

	accMgr := accounts.NewManager(filepath.Join(t.TempDir(), "accounts.json"))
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
	latest, err := sp.LatestFunc(context.Background(), nil)
	if err != nil || latest != "1.9.2" {
		t.Fatalf("unexpected latest: %q err=%v", latest, err)
	}

	var steps []string
	if err := sp.NativeInstall(context.Background(), nil, func(step string, pct int) {
		steps = append(steps, fmt.Sprintf("%d:%s", pct, step))
	}); err != nil {
		t.Fatalf("NativeInstall failed: %v", err)
	}
	if len(steps) < 3 || steps[1] != "30:下载安装包" || steps[2] != "85:静默安装" {
		t.Fatalf("unexpected install progress steps: %v", steps)
	}

	_, plan := cliupdate.DetectInstallPlan(context.Background(), *sp, "/opt/intranet-cli/bin/intranetcli", "1.9.1")
	if plan == nil || plan.UpgradeFn == nil {
		t.Fatalf("expected SelfUpgradeFn wired into plan.UpgradeFn: %+v", plan)
	}
	var upSteps []string
	if err := plan.UpgradeFn(context.Background(), nil, func(step string, pct int) {
		upSteps = append(upSteps, fmt.Sprintf("%d:%s", pct, step))
	}); err != nil {
		t.Fatalf("plan.UpgradeFn failed: %v", err)
	}
	if len(upSteps) < 2 || upSteps[1] != "50:升级中" {
		t.Fatalf("unexpected upgrade progress steps: %v", upSteps)
	}

	// Verify update_cli hook also works when SelfCmd does not match the binary path.
	spNoSelfCmd := *sp
	spNoSelfCmd.SelfCmd = nil
	_, fallbackPlan := cliupdate.DetectInstallPlan(context.Background(), spNoSelfCmd, "/custom/location/intranetcli", "1.9.1")
	if fallbackPlan == nil || fallbackPlan.UpgradeFn == nil || fallbackPlan.Via != "self" {
		t.Fatalf("expected SelfUpgradeFn fallback plan without SelfCmd, got %+v", fallbackPlan)
	}
}
