package cliupdate

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	goruntime "runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

// TestAllBuiltinHarnessesCLIUpdateParity enforces the AGENTS.md cross-CLI parity redline:
// every built-in CLI in runtime.BuiltinSpecs() MUST have a registered CLI update spec
// in cliupdate.BuiltinSpecs(), with no omissions or stale orphan entries.
func TestAllBuiltinHarnessesCLIUpdateParity(t *testing.T) {
	t.Parallel()
	base := runtime.BuiltinSpecs()
	defs := builtinSpecDefs()
	specs := BuiltinSpecs()

	if len(specs) != len(base) {
		t.Fatalf("cliupdate.BuiltinSpecs() len=%d, want %d (matching runtime.BuiltinSpecs())", len(specs), len(base))
	}

	seen := make(map[string]bool, len(base))
	for i, b := range base {
		seen[b.ID] = true
		if _, ok := defs[b.ID]; !ok {
			t.Errorf("built-in harness %q (%s) missing from cliupdate.builtinSpecDefs()", b.ID, b.Label)
			continue
		}
		sp := specs[i]
		if sp.SelfCmd != nil && sp.LatestFunc == nil && len(sp.NPM) == 0 && sp.PyPI == "" {
			t.Errorf("%s missing version source", sp.ID)
		}
		if sp.ID != b.ID {
			t.Errorf("spec[%d].ID = %q, want canonical order %q", i, sp.ID, b.ID)
		}
		if strings.TrimSpace(sp.Label) == "" {
			t.Errorf("spec %q has empty Label", sp.ID)
		}
		if strings.TrimSpace(sp.InstallHint) == "" {
			t.Errorf("spec %q has empty InstallHint", sp.ID)
		}
	}

	for id := range defs {
		if !seen[id] {
			t.Errorf("orphan cliupdate spec %q is not present in runtime.BuiltinSpecs()", id)
		}
	}
}

func TestCodeArtsManifestVersion(t *testing.T) {
	t.Parallel()
	manifest := `[
		{"os":"darwin","arch":"arm64","url":"https://obs.example/codearts-install-26.12.8.5-darwin-arm64.tar.gz"},
		{"os":"win32","arch":"x64","url":"https://obs.example/codearts-install-26.12.8.5-win32-x64.zip"}
	]`
	if v, ok := parseCodeArtsManifestVersion([]byte(manifest), "darwin", []string{"arm64"}); !ok || v != "26.12.8" {
		t.Fatalf("darwin/arm64 = (%q, %v), want 26.12.8", v, ok)
	}
	if v, ok := parseCodeArtsManifestVersion([]byte(manifest), "win32", []string{"x64", "x64-baseline"}); !ok || v != "26.12.8" {
		t.Fatalf("win32/x64 = (%q, %v), want 26.12.8", v, ok)
	}
}

func TestVersionComparisonAndParsing(t *testing.T) {
	t.Parallel()
	cases := []struct {
		raw  string
		want string
	}{
		{"claude 2.1.341 (Claude Code)", "2.1.341"},
		{"\x1b[32mcodex-cli v0.177.1\x1b[0m", "0.177.1"},
		{"1.0.87-rc.1", "1.0.87-rc.1"},
		{"no version here", ""},
	}
	for _, tc := range cases {
		if got := ParseVersion(tc.raw); got != tc.want {
			t.Errorf("ParseVersion(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}

	cmpCases := []struct {
		a, b string
		want bool
	}{
		{"2.1.348", "2.1.341", true},
		{"2.1.341", "2.1.348", false},
		{"2.1.341", "2.1.341", false},
		{"1.0.87", "1.0.87-rc.1", true},
		{"1.0.87-rc.1", "1.0.87", false},
		{"1.0.87-rc.10", "1.0.87-rc.2", true},
		{"v0.179.0", "0.177.1", true},
		{"", "1.0.0", false},
	}
	for _, tc := range cmpCases {
		if got := Newer(tc.a, tc.b); got != tc.want {
			t.Errorf("Newer(%q, %q) = %v, want %v", tc.a, tc.b, got, tc.want)
		}
	}
}

func TestSkippedVersionProbeReadsBrewPath(t *testing.T) {
	t.Parallel()
	sp := builtinSpecDefs()["opencode"]
	sp.SkipVersionProbe = true
	mgr := &Manager{probeVersionFn: func(context.Context, string, []string) (string, int, error) {
		t.Error("must not run --version")
		return "", 0, nil
	}}
	for path, want := range map[string]string{
		"/opt/homebrew/Cellar/opencode/1.17.13/bin/opencode":   "1.17.13",
		"/opt/homebrew/Cellar/opencode/1.17.13_1/bin/opencode": "1.17.13",
		"/Users/me/.opencode/bin/opencode":                     "",
	} {
		if got := mgr.readInstalledVersion(t.Context(), sp, path, path); got != want {
			t.Errorf("readInstalledVersion(%q) = %q, want %q", path, got, want)
		}
	}
}

func TestDetectInstallPlan(t *testing.T) {
	tmp := t.TempDir()
	defs := builtinSpecDefs()

	// 1. Claude self-installer layout
	claudeReal := filepath.Join(tmp, ".local", "share", "claude", "versions", "2.1.341", "claude")
	mustWriteFile(t, claudeReal, "#!/bin/sh\n")
	claudeSpec := defs["claude"]
	_, plan := DetectInstallPlan(context.Background(), claudeSpec, claudeReal, "2.1.341")
	if plan == nil || plan.Via != "self" || plan.Pkg != "@anthropic-ai/claude-code" || plan.CommandString() != "claude update" {
		t.Fatalf("claude self plan = %#v", plan)
	}

	// 2. Codex Homebrew Cask layout
	brewPrefix := filepath.Join(tmp, "homebrew")
	brewBin := filepath.Join(brewPrefix, "bin", "brew")
	mustWriteFile(t, brewBin, "#!/bin/sh\n")
	codexReal := filepath.Join(brewPrefix, "Caskroom", "codex", "0.177.1", "bin", "codex")
	mustWriteFile(t, codexReal, "#!/bin/sh\n")
	codexSpec := defs["codex"]
	_, plan = DetectInstallPlan(context.Background(), codexSpec, codexReal, "0.177.1")
	if plan == nil || plan.Via != "brew" || !plan.Cask || plan.Pkg != "codex" || plan.CommandString() != "brew upgrade --cask codex" {
		t.Fatalf("codex brew plan = %#v", plan)
	}

	// 3. DeepSeek npm install inside node_modules
	nodePrefix := filepath.Join(tmp, "node-env")
	npmBin := filepath.Join(nodePrefix, "bin", "npm")
	mustWriteFile(t, npmBin, "#!/bin/sh\necho 10.9.0\n")
	_ = os.Chmod(npmBin, 0o755)
	dshEntry := filepath.Join(nodePrefix, "lib", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js")
	mustWriteFile(t, dshEntry, "#!/usr/bin/env node\n")
	mustWriteFile(t, filepath.Join(nodePrefix, "lib", "node_modules", "@deepseek-ai", "dsh", "package.json"), `{"version":"1.4.2"}`)
	dshSpec := defs["deepseek"]
	_, plan = DetectInstallPlan(context.Background(), dshSpec, dshEntry, "1.4.2")
	if plan == nil || plan.Via != "npm" || plan.Pkg != "@deepseek-ai/dsh" {
		t.Fatalf("deepseek npm plan = %#v", plan)
	}
	if v := npmPackageVersion(dshEntry, dshSpec.NPM); v != "1.4.2" {
		t.Fatalf("npmPackageVersion = %q, want 1.4.2", v)
	}

	// 4. OpenCode v1 vs v2 line routing
	ocBin := filepath.Join(tmp, ".opencode", "bin", "opencode")
	mustWriteFile(t, ocBin, "#!/bin/sh\n")
	ocSpec := defs["opencode"]
	_, planV1 := DetectInstallPlan(context.Background(), ocSpec, ocBin, "1.19.0")
	_, planV2 := DetectInstallPlan(context.Background(), ocSpec, ocBin, "2.2.0")
	if planV1 == nil || planV1.Pkg != "opencode-ai" {
		t.Fatalf("opencode v1 plan = %#v, want opencode-ai", planV1)
	}
	if planV2 == nil || planV2.Pkg != "@opencode/cli" {
		t.Fatalf("opencode v2 plan = %#v, want @opencode/cli", planV2)
	}

	// 5. Pi official managed installer layout (~/.pi/agent/bin/pi -> pi update self)
	piBin := filepath.Join(tmp, ".pi", "agent", "bin", "pi")
	mustWriteFile(t, piBin, "#!/bin/sh\n")
	_, piPlan := DetectInstallPlan(context.Background(), defs["pi"], piBin, "1.8.0")
	if piPlan == nil || piPlan.Via != "self" || piPlan.Pkg != "@earendil-works/pi-coding-agent" || piPlan.CommandString() != "pi update self" {
		t.Fatalf("pi self plan = %#v", piPlan)
	}

	// 6. Antigravity official installer layouts (~/.local/bin/agy & %LOCALAPPDATA%\agy\bin\agy.exe)
	//    support `agy update` self-upgrades, while unrelated custom paths remain manual.
	agyUnixBin := filepath.Join(tmp, ".local", "bin", "agy")
	mustWriteFile(t, agyUnixBin, "#!/bin/sh\n")
	_, agyUnixPlan := DetectInstallPlan(context.Background(), defs["antigravity"], agyUnixBin, "1.6.1")
	if agyUnixPlan == nil || agyUnixPlan.Via != "self" || agyUnixPlan.CommandString() != "agy update" || agyUnixPlan.LatestFn == nil {
		t.Fatalf("antigravity unix self plan = %#v, want self `agy update` with LatestFn", agyUnixPlan)
	}
	agyWinBin := filepath.Join(tmp, "AppData", "Local", "agy", "bin", "agy.exe")
	mustWriteFile(t, agyWinBin, "bin")
	_, agyWinPlan := DetectInstallPlan(context.Background(), defs["antigravity"], agyWinBin, "1.6.1")
	if agyWinPlan == nil || agyWinPlan.Via != "self" || agyWinPlan.CommandString() != "agy.exe update" || agyWinPlan.LatestFn == nil {
		t.Fatalf("antigravity windows self plan = %#v, want self `agy.exe update` with LatestFn", agyWinPlan)
	}
	agyCustomBin := filepath.Join(tmp, "Applications", "Antigravity.app", "Contents", "Resources", "app", "bin", "agy")
	mustWriteFile(t, agyCustomBin, "#!/bin/sh\n")
	_, agyCustomPlan := DetectInstallPlan(context.Background(), defs["antigravity"], agyCustomBin, "1.6.1")
	if agyCustomPlan != nil {
		t.Fatalf("antigravity desktop/custom plan = %#v, want nil", agyCustomPlan)
	}

	// 7. Devin Windows official installer layout (%LOCALAPPDATA%\devin\cli\bin\devin.exe)
	devinWin := filepath.Join(tmp, "AppData", "Local", "devin", "cli", "bin", "devin.exe")
	mustWriteFile(t, devinWin, "bin")
	_, devinPlan := DetectInstallPlan(context.Background(), defs["devin"], devinWin, "3000.14.30821")
	if devinPlan == nil || devinPlan.Via != "self" || devinPlan.UpgradeFn == nil || devinPlan.CommandString() == "" {
		t.Fatalf("devin windows self plan = %#v", devinPlan)
	}

	// 8. Claude WinGet package layout
	origWinGet := resolveWinGetBinFn
	t.Cleanup(func() { resolveWinGetBinFn = origWinGet })
	resolveWinGetBinFn = func() (string, bool) { return "winget", true }
	claudeWG := filepath.Join(tmp, "AppData", "Local", "Microsoft", "WinGet", "Packages", "Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe", "claude.exe")
	mustWriteFile(t, claudeWG, "bin")
	_, claudeWGPlan := DetectInstallPlan(context.Background(), defs["claude"], claudeWG, "2.1.334")
	if claudeWGPlan == nil || claudeWGPlan.Via != "winget" || claudeWGPlan.Pkg != "Anthropic.ClaudeCode" || !strings.Contains(claudeWGPlan.CommandString(), "winget upgrade --id Anthropic.ClaudeCode") {
		t.Fatalf("claude winget plan = %#v", claudeWGPlan)
	}

	// 8b. T0 built-in CLIs (copilot self/winget, cursor unix/windows self, qwen/codebuddy npm)
	copilotUnix := filepath.Join(tmp, ".local", "bin", "copilot")
	mustWriteFile(t, copilotUnix, "#!/bin/sh\n")
	_, copilotPlan := DetectInstallPlan(context.Background(), defs["copilot"], copilotUnix, "1.0.129")
	if copilotPlan == nil || copilotPlan.Via != "self" || copilotPlan.Pkg != "@github/copilot" || copilotPlan.CommandString() != "copilot update" {
		t.Fatalf("copilot unix self plan = %#v", copilotPlan)
	}
	copilotWG := filepath.Join(tmp, "AppData", "Local", "Microsoft", "WinGet", "Packages", "GitHub.Copilot_8wekyb3d8bbwe", "copilot.exe")
	mustWriteFile(t, copilotWG, "bin")
	_, copilotWGPlan := DetectInstallPlan(context.Background(), defs["copilot"], copilotWG, "1.0.129")
	if copilotWGPlan == nil || copilotWGPlan.Via != "winget" || copilotWGPlan.Pkg != "GitHub.Copilot" {
		t.Fatalf("copilot winget plan = %#v", copilotWGPlan)
	}
	for _, tc := range []struct {
		path    string
		wantCmd string
	}{
		{filepath.Join(tmp, ".local", "bin", "cursor-agent"), "cursor-agent update"},
		{filepath.Join(tmp, "AppData", "Local", "cursor-agent", "cursor-agent.exe"), "cursor-agent.exe update"},
	} {
		mustWriteFile(t, tc.path, "bin")
		_, plan := DetectInstallPlan(context.Background(), defs["cursor"], tc.path, "2026.12.23")
		if plan == nil || plan.Via != "self" || plan.LatestFn == nil || plan.CommandString() != tc.wantCmd {
			t.Fatalf("cursor plan for %s = %#v, want self %q with LatestFn", tc.path, plan, tc.wantCmd)
		}
	}
	for _, tc := range []struct {
		path    string
		wantCmd string
	}{
		{filepath.Join(tmp, ".local", "bin", "traecli"), "traecli update"},
		{filepath.Join(tmp, ".local", "share", "traecli", "releases", "0.226.0", "traex"), "traex update"},
		{filepath.Join(tmp, "AppData", "Local", "Programs", "TraeCLI", "bin", "traex.exe"), "traex.exe update"},
	} {
		mustWriteFile(t, tc.path, "bin")
		_, plan := DetectInstallPlan(context.Background(), defs["trae"], tc.path, "0.226.0")
		if plan == nil || plan.Via != "self" || plan.LatestFn == nil || plan.CommandString() != tc.wantCmd {
			t.Fatalf("trae plan for %s = %#v, want self %q with LatestFn", tc.path, plan, tc.wantCmd)
		}
	}
	for _, tc := range []struct {
		id, pkg, entry string
	}{
		{"qwen", "@qwen-code/qwen-code", filepath.Join(nodePrefix, "lib", "node_modules", "@qwen-code", "qwen-code", "dist", "cli.js")},
		{"codebuddy", "@tencent-ai/codebuddy-code", filepath.Join(nodePrefix, "lib", "node_modules", "@tencent-ai", "codebuddy-code", "cli.js")},
	} {
		mustWriteFile(t, tc.entry, "#!/usr/bin/env node\n")
		mustWriteFile(t, filepath.Join(nodePrefix, "lib", "node_modules", filepath.FromSlash(tc.pkg), "package.json"), `{"version":"1.2.3"}`)
		_, plan := DetectInstallPlan(context.Background(), defs[tc.id], tc.entry, "1.2.3")
		if goruntime.GOOS != "windows" && (plan == nil || plan.Via != "npm" || plan.Pkg != tc.pkg) {
			t.Fatalf("%s npm plan = %#v", tc.id, plan)
		}
		if v := npmPackageVersion(tc.entry, defs[tc.id].NPM); v != "1.2.3" {
			t.Fatalf("%s npmPackageVersion = %q, want 1.2.3", tc.id, v)
		}
	}

	// 9. Windows mise unwrapped npm shim (bin = mise/shims/pi.exe, real = mise/installs/node/24.21.0/pi)
	if stripShimExt("pi.exe") != "pi" || stripShimExt("dsh.CMD") != "dsh" || stripShimExt("claude") != "claude" {
		t.Fatalf("unexpected stripShimExt behavior")
	}
	miseNodeDir := filepath.Join(tmp, "mise", "installs", "node", "24.21.0")
	miseRealShim := filepath.Join(miseNodeDir, "pi")
	mustWriteFile(t, miseRealShim, "#!/bin/sh\nexec node \"$basedir/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js\" \"$@\"\n")
	mustWriteFile(t, filepath.Join(miseNodeDir, "npm.cmd"), "@echo off\n")
	mustWriteFile(t, filepath.Join(miseNodeDir, "node_modules", "@earendil-works", "pi-coding-agent", "package.json"), `{"version":"1.9.1"}`)
	miseBin := filepath.Join(tmp, "mise", "shims", "pi.exe")
	mustWriteFile(t, miseBin, "MZ-binary-shim")
	if v := npmPackageVersion(miseRealShim, defs["pi"].NPM); v != "1.9.1" {
		t.Fatalf("npmPackageVersion(shim) = %q, want 1.9.1", v)
	}
	if modDir := findNodeModulesForShim(miseRealShim, "@earendil-works/pi-coding-agent"); modDir == "" {
		t.Fatalf("findNodeModulesForShim returned empty for %s", miseRealShim)
	}
	// Directly test planFromNodeModules when realPath is the unwrapped shim and bin is the opaque .exe shim.
	p := planFromNodeModules(context.Background(), "@earendil-works/pi-coding-agent", false, miseBin, filepath.ToSlash(miseRealShim), []string{"mise", "reshim"}, "mise")
	if goruntime.GOOS == "windows" && p == nil {
		t.Fatalf("expected non-nil mise npm plan on windows")
	}
	if p != nil && (p.Via != "npm" || p.ViaLabel != "npm · mise" || p.Pkg != "@earendil-works/pi-coding-agent") {
		t.Fatalf("unexpected mise npm plan = %#v", p)
	}
}

func TestDetectInstallPlanKimiNativeAndLegacyPythonTools(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("KIMI_INSTALL_DIR", "")
	t.Setenv("PATH", t.TempDir())
	kimi := builtinSpecDefs()["kimi"]
	name := exeName("kimi")

	custom := t.TempDir()
	for _, tc := range []struct {
		dir, env string
		native   bool
	}{
		{filepath.Join(home, ".kimi-code", "bin"), "", true},
		{filepath.Join(home, ".kimi", "bin"), "", false},
		{filepath.Join(home, ".kimi-code-other", "bin"), "", false},
		{filepath.Join(custom, "bin"), custom, true},
		{filepath.Join(t.TempDir(), "bin"), "", false},
	} {
		t.Setenv("KIMI_INSTALL_DIR", tc.env)
		bin := filepath.Join(tc.dir, name)
		mustWriteFile(t, bin, "bin")
		_, plan := DetectInstallPlan(context.Background(), kimi, bin, "2.10.1")
		if !tc.native {
			if plan != nil {
				t.Fatalf("kimi non-native path %q plan = %#v, want nil", bin, plan)
			}
			continue
		}
		if plan == nil || plan.Via != "self" || plan.LatestFn == nil || !slices.Equal(plan.Cmd, []string{bin, "upgrade", "--yes"}) {
			t.Fatalf("kimi native path %q plan = %#v", bin, plan)
		}
	}

	// Existing uv/pipx kimi-cli installs remain detectable and upgradable.
	toolDir := t.TempDir()
	for _, name := range []string{"uv", "pipx"} {
		if err := os.WriteFile(filepath.Join(toolDir, exeName(name)), []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", toolDir)
	for _, tc := range []struct {
		tool, sub string
		args      []string
	}{
		{"uv", filepath.Join("uv", "tools", "kimi-cli", "bin"), []string{"tool", "upgrade", "kimi-cli"}},
		{"pipx", filepath.Join("pipx", "venvs", "kimi-cli", "bin"), []string{"upgrade", "kimi-cli"}},
	} {
		bin := filepath.Join(t.TempDir(), tc.sub, name)
		mustWriteFile(t, bin, "#!/bin/sh\n")
		_, plan := DetectInstallPlan(context.Background(), kimi, bin, "0.24.1")
		want := append([]string{filepath.Join(toolDir, exeName(tc.tool))}, tc.args...)
		if plan == nil || plan.Via != tc.tool || plan.Pkg != "kimi-cli" || !slices.Equal(plan.Cmd, want) {
			t.Fatalf("kimi legacy %s plan = %#v, want %q", tc.tool, plan, want)
		}
	}
}

func TestFetchKimiLatest(t *testing.T) {
	origURL := kimiLatestURL
	t.Cleanup(func() { kimiLatestURL = origURL })

	for _, tc := range []struct {
		status int
		body   string
		ok     bool
	}{
		{http.StatusOK, "2.10.1\n", true},
		{http.StatusServiceUnavailable, "2.10.1\n", false},
		{http.StatusOK, "<html>not a version</html>\n", false},
		{http.StatusOK, "2.10.1 extra\n", false},
		{http.StatusOK, "\n", false},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(tc.status)
			_, _ = w.Write([]byte(tc.body))
		}))
		kimiLatestURL = srv.URL
		got, err := fetchKimiLatest(context.Background(), srv.Client())
		srv.Close()
		if tc.ok && (err != nil || got != "2.10.1") {
			t.Fatalf("fetchKimiLatest(%q) = %q, %v; want 2.10.1", tc.body, got, err)
		}
		if !tc.ok && err == nil {
			t.Fatalf("fetchKimiLatest(%q) = %q, want error", tc.body, got)
		}
	}
}

func TestFetchAntigravityLatest(t *testing.T) {
	for _, tc := range []struct {
		goos, goarch string
		musl         bool
		want         string
		wantErr      bool
	}{
		{"windows", "amd64", false, "windows_amd64", false},
		{"windows", "arm64", false, "windows_arm64", false},
		{"darwin", "amd64", false, "darwin_amd64", false},
		{"darwin", "arm64", false, "darwin_arm64", false},
		{"linux", "amd64", false, "linux_amd64", false},
		{"linux", "arm64", false, "linux_arm64", false},
		{"linux", "amd64", true, "linux_amd64_musl", false},
		{"linux", "arm64", true, "linux_arm64_musl", false},
		{"linux", "386", false, "", true},
		{"freebsd", "amd64", false, "", true},
	} {
		got, err := antigravityManifestPlatform(tc.goos, tc.goarch, tc.musl)
		if tc.wantErr {
			if err == nil {
				t.Fatalf("antigravityManifestPlatform(%s,%s,%v) = %q, want error", tc.goos, tc.goarch, tc.musl, got)
			}
			continue
		}
		if err != nil || got != tc.want {
			t.Fatalf("antigravityManifestPlatform(%s,%s,%v) = %q, %v; want %q", tc.goos, tc.goarch, tc.musl, got, err, tc.want)
		}
	}

	orig := antigravityManifestBase
	t.Cleanup(func() { antigravityManifestBase = orig })

	platform, err := antigravityManifestPlatform(goruntime.GOOS, goruntime.GOARCH, isLinuxMusl())
	if err != nil {
		t.Skipf("unsupported test platform: %v", err)
	}

	for _, tc := range []struct {
		status int
		body   string
		ok     bool
	}{
		{
			http.StatusOK,
			`{"version":"1.6.1","url":"https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.1/windows-x64/cli_windows_x64.exe","sha512":"deadbeef"}`,
			true,
		},
		{http.StatusOK, `{"version":""}`, false},
		{http.StatusOK, `<html>bad gateway</html>`, false},
		{http.StatusNotFound, `not found`, false},
	} {
		var gotPath string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			gotPath = r.URL.Path
			w.WriteHeader(tc.status)
			_, _ = w.Write([]byte(tc.body))
		}))
		antigravityManifestBase = srv.URL
		got, err := fetchAntigravityLatest(context.Background(), srv.Client())
		srv.Close()
		if gotPath != "/"+platform+".json" {
			t.Fatalf("requested path = %q, want /%s.json", gotPath, platform)
		}
		if tc.ok && (err != nil || got != "1.6.1") {
			t.Fatalf("fetchAntigravityLatest(%q) = %q, %v; want 1.6.1", tc.body, got, err)
		}
		if !tc.ok && err == nil {
			t.Fatalf("fetchAntigravityLatest(%q) = %q, want error", tc.body, got)
		}
	}
}

func TestParseWinGetListLatest(t *testing.T) {
	t.Parallel()
	updatableOut := "\r\nName        Id                   Version Available Source\r\n" +
		"---------------------------------------------------------\r\n" +
		"Claude Code Anthropic.ClaudeCode 2.1.334 2.1.345   winget\r\n"
	got, err := parseWinGetListLatest(updatableOut, "Anthropic.ClaudeCode")
	if err != nil || got != "2.1.345" {
		t.Fatalf("parseWinGetListLatest(updatable) = %q, %v; want 2.1.345", got, err)
	}

	upToDateOut := "名称        ID                   版本    源\n" +
		"--------------------------------------------\n" +
		"Claude Code Anthropic.ClaudeCode 2.1.345 winget\n"
	got, err = parseWinGetListLatest(upToDateOut, "Anthropic.ClaudeCode")
	if err != nil || got != "2.1.345" {
		t.Fatalf("parseWinGetListLatest(up-to-date) = %q, %v; want 2.1.345", got, err)
	}
}

func TestManagerCheckAndSingleUpgradeWithWorkingGuard(t *testing.T) {
	t.Parallel()
	var currentVer atomic.Value
	currentVer.Store("0.177.1")
	updatedNotified := ""
	working := map[string][]WorkingTopicRef{
		"codex": {{TopicID: "tp_1", Title: "额度卡片时间滑块与配速", AgentID: "codex", AgentName: "砚砚"}},
	}

	specs := []Spec{
		{ID: "codex", Label: "Codex", Binary: "codex", InstallHint: "npm i -g @openai/codex"},
	}
	mgr := NewManager(Options{
		Specs: specs,
		WorkingTopicsFn: func(context.Context) map[string][]WorkingTopicRef {
			return working
		},
		OnUpdated: func(id string) { updatedNotified = id },
	})
	mgr.resolveBinFn = func(sp Spec) (string, bool) { return "/fake/bin/codex", true }
	mgr.detectPlanFn = func(_ context.Context, sp Spec, bin, _ string) (string, *InstallPlan) {
		return bin, &InstallPlan{
			Via:      "brew",
			ViaLabel: "Homebrew Cask",
			Pkg:      "codex",
			Cask:     true,
			Cmd:      []string{"brew", "upgrade", "--cask", "codex"},
		}
	}
	mgr.probeVersionFn = func(_ context.Context, _ string, _ []string) (string, int, error) {
		return "codex " + currentVer.Load().(string), 0, nil
	}
	mgr.latestFn = func(_ context.Context, _ Spec, _ *InstallPlan) (string, error) {
		return "0.179.0", nil
	}
	mgr.runCmdFn = func(_ context.Context, cmd []string, _ []string) ([]byte, error) {
		currentVer.Store("0.179.0")
		return []byte("upgraded"), nil
	}

	snap := mgr.CheckAll(context.Background(), true)
	if snap.UpdatableCount != 1 || len(snap.CLIs) != 1 || !snap.CLIs[0].UpdateAvailable {
		t.Fatalf("unexpected CheckAll snapshot: %+v", snap)
	}
	if len(snap.CLIs[0].WorkingTopics) != 1 {
		t.Fatalf("expected working topics attached, got %+v", snap.CLIs[0].WorkingTopics)
	}

	// Without force -> blocked by WorkingTopicsError
	_, err := mgr.UpdateOne(context.Background(), "codex", false)
	var wtErr *WorkingTopicsError
	if !errors.As(err, &wtErr) || len(wtErr.Topics) != 1 {
		t.Fatalf("expected WorkingTopicsError, got %v", err)
	}

	// With force -> succeeds and notifies OnUpdated
	after, err := mgr.UpdateOne(context.Background(), "codex", true)
	if err != nil {
		t.Fatalf("forced UpdateOne failed: %v", err)
	}
	if after.Version != "0.179.0" || after.UpdateAvailable {
		t.Fatalf("after upgrade = %+v", after)
	}
	if updatedNotified != "codex" {
		t.Fatalf("OnUpdated got %q, want codex", updatedNotified)
	}
}

func TestManagerUpdateAllParallelAcrossManagersAndSerialWithinSame(t *testing.T) {
	t.Parallel()
	var verMu sync.Mutex
	vers := map[string]string{
		"claude":   "2.1.341",
		"codex":    "0.177.1",
		"pi":       "1.9.1",
		"deepseek": "1.4.2",
	}
	latests := map[string]string{
		"claude":   "2.1.348",
		"codex":    "0.179.0",
		"pi":       "1.10.0",
		"deepseek": "1.5.0",
	}
	var totalInFlight, totalMax atomic.Int32
	var npmInFlight, npmMax atomic.Int32
	var sawWaitingStep atomic.Bool

	specs := []Spec{
		{ID: "claude", Label: "Claude Code", Binary: "claude", InstallHint: "claude"},
		{ID: "codex", Label: "Codex", Binary: "codex", InstallHint: "codex"},
		{ID: "pi", Label: "Pi", Binary: "pi", InstallHint: "pi"},
		{ID: "deepseek", Label: "DeepSeek (DSH)", Binary: "dsh", InstallHint: "dsh"},
	}
	mgr := NewManager(Options{
		Specs: specs,
		WorkingTopicsFn: func(context.Context) map[string][]WorkingTopicRef {
			return map[string][]WorkingTopicRef{
				"codex": {{TopicID: "t1", Title: "正在跑实验"}},
			}
		},
		OnChange: func(snap Snapshot) {
			for _, c := range snap.CLIs {
				if strings.Contains(c.Step, "等待同类升级完成") {
					sawWaitingStep.Store(true)
				}
			}
		},
	})
	mgr.resolveBinFn = func(sp Spec) (string, bool) { return "/fake/" + sp.ID, true }
	mgr.detectPlanFn = func(_ context.Context, sp Spec, bin, _ string) (string, *InstallPlan) {
		switch sp.ID {
		case "claude":
			return bin, &InstallPlan{Via: "winget", ViaLabel: "WinGet", Pkg: "Anthropic.ClaudeCode", Cmd: []string{"winget", "upgrade", "claude"}}
		case "pi", "deepseek":
			return bin, &InstallPlan{Via: "npm", ViaLabel: "npm · mise", Pkg: sp.ID, Prefix: "/mise/node", Cmd: []string{"npm", "install", sp.ID}}
		default:
			return bin, &InstallPlan{Via: "self", ViaLabel: "官方安装", Pkg: sp.ID, Cmd: []string{sp.Binary, "update"}}
		}
	}
	mgr.probeVersionFn = func(_ context.Context, bin string, _ []string) (string, int, error) {
		id := filepath.Base(bin)
		verMu.Lock()
		v := vers[id]
		verMu.Unlock()
		return v, 0, nil
	}
	mgr.latestFn = func(_ context.Context, sp Spec, _ *InstallPlan) (string, error) {
		return latests[sp.ID], nil
	}
	mgr.runCmdFn = func(_ context.Context, cmd []string, _ []string) ([]byte, error) {
		cur := totalInFlight.Add(1)
		for {
			prev := totalMax.Load()
			if cur <= prev || totalMax.CompareAndSwap(prev, cur) {
				break
			}
		}
		defer totalInFlight.Add(-1)

		isNPM := cmd[0] == "npm"
		if isNPM {
			nc := npmInFlight.Add(1)
			for {
				prev := npmMax.Load()
				if nc <= prev || npmMax.CompareAndSwap(prev, nc) {
					break
				}
			}
			defer npmInFlight.Add(-1)
		}

		time.Sleep(45 * time.Millisecond)

		target := cmd[len(cmd)-1]
		if target == "deepseek" {
			return []byte("npm error ETIMEDOUT\nregistry unreachable"), errors.New("exit status 1")
		}
		verMu.Lock()
		if target == "claude" {
			vers["claude"] = "2.1.348"
		} else if target == "pi" {
			vers["pi"] = "1.10.0"
		}
		verMu.Unlock()
		return []byte("ok"), nil
	}

	mgr.CheckAll(context.Background(), true)
	snap := mgr.UpdateAll(context.Background(), false)

	if totalMax.Load() < 2 {
		t.Fatalf("expected independent package managers (winget + npm) to upgrade in parallel, maxConcurrent=%d", totalMax.Load())
	}
	if npmMax.Load() > 1 {
		t.Fatalf("same npm prefix upgrades overlapped: npmMax=%d", npmMax.Load())
	}
	if !sawWaitingStep.Load() {
		t.Fatalf("expected queued same-manager CLI to publish waiting step status")
	}
	if snap.Batch == nil || snap.Batch.Running {
		t.Fatalf("expected completed batch, got %+v", snap.Batch)
	}
	if len(snap.Batch.Changed) != 2 {
		t.Fatalf("batch.Changed = %+v, want 2 (claude + pi)", snap.Batch.Changed)
	}
	if len(snap.Batch.Skipped) != 1 || !strings.Contains(snap.Batch.Skipped[0], "Codex") {
		t.Fatalf("batch.Skipped = %+v", snap.Batch.Skipped)
	}
	if len(snap.Batch.Failed) != 1 || snap.Batch.Failed[0].ID != "deepseek" {
		t.Fatalf("batch.Failed = %+v", snap.Batch.Failed)
	}
}

func TestManagerNPMOptionalDepAutoMend(t *testing.T) {
	t.Parallel()
	broken := true
	mendSeen := false
	specs := []Spec{
		{ID: "claude", Label: "Claude Code", Binary: "claude", NPM: []string{"@anthropic-ai/claude-code"}, InstallHint: "npm"},
	}
	mgr := NewManager(Options{Specs: specs})
	mgr.resolveBinFn = func(sp Spec) (string, bool) { return "/fake/claude", true }
	mgr.detectPlanFn = func(_ context.Context, sp Spec, bin, _ string) (string, *InstallPlan) {
		return bin, &InstallPlan{
			Via:      "npm",
			ViaLabel: "npm",
			Pkg:      "@anthropic-ai/claude-code",
			Cmd:      []string{"npm", "install", "-g", "--prefix", "/fake", "@anthropic-ai/claude-code@latest"},
		}
	}
	ver := "2.1.341"
	mgr.probeVersionFn = func(_ context.Context, _ string, _ []string) (string, int, error) {
		if ver == "2.1.348" && broken {
			return "claude native binary not installed", 1, errors.New("exit status 1")
		}
		return ver, 0, nil
	}
	mgr.latestFn = func(_ context.Context, _ Spec, _ *InstallPlan) (string, error) { return "2.1.348", nil }
	mgr.runCmdFn = func(_ context.Context, cmd []string, _ []string) ([]byte, error) {
		for _, a := range cmd {
			if a == "--include=optional" {
				mendSeen = true
				broken = false
			}
		}
		ver = "2.1.348"
		return []byte("added 1 package"), nil
	}

	mgr.CheckAll(context.Background(), true)
	after, err := mgr.UpdateOne(context.Background(), "claude", true)
	if err != nil {
		t.Fatalf("expected auto-mend to succeed, got %v", err)
	}
	if !mendSeen || after.Version != "2.1.348" {
		t.Fatalf("mendSeen=%v after=%+v", mendSeen, after)
	}
}

func TestRegistryFetchers(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/@openai/codex/latest":
			_, _ = w.Write([]byte(`{"version":"0.179.0"}`))
		case "/kimi-cli/json":
			_, _ = w.Write([]byte(`{"info":{"version":"0.24.1"}}`))
		case "/stable":
			_, _ = w.Write([]byte("1.0.115\n"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	oldNPM, oldPyPI, oldGrok := npmDefaultRegistry, pypiBaseURL, grokReleaseBases
	t.Cleanup(func() {
		npmDefaultRegistry = oldNPM
		pypiBaseURL = oldPyPI
		grokReleaseBases = oldGrok
	})
	t.Setenv("NPM_CONFIG_REGISTRY", srv.URL)
	pypiBaseURL = srv.URL
	grokReleaseBases = []string{srv.URL + "/"}

	v, err := fetchNPMLatest(context.Background(), srv.Client(), "@openai/codex")
	if err != nil || v != "0.179.0" {
		t.Fatalf("fetchNPMLatest = %q, %v", v, err)
	}
	v, err = fetchPyPILatest(context.Background(), srv.Client(), "kimi-cli")
	if err != nil || v != "0.24.1" {
		t.Fatalf("fetchPyPILatest = %q, %v", v, err)
	}
	v, err = fetchGrokLatest(context.Background(), srv.Client())
	if err != nil || v != "1.0.115" {
		t.Fatalf("fetchGrokLatest = %q, %v", v, err)
	}
}

// serial: overrides package-level acpRegistryURL.
func TestFetchCursorLatest(t *testing.T) {
	orig := acpRegistryURL
	t.Cleanup(func() { acpRegistryURL = orig })
	for _, tc := range []struct {
		status int
		body   string
		want   string
		ok     bool
	}{
		{http.StatusOK, `{"agents":[{"id":"other","version":"1.0.0"},{"id":"cursor","version":"2026.12.23"}]}`, "2026.12.23", true},
		{http.StatusOK, `{"agents":[{"id":"cursor","version":""}]}`, "", false},
		{http.StatusOK, `{"agents":[]}`, "", false},
		{http.StatusServiceUnavailable, `down`, "", false},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(tc.status)
			_, _ = w.Write([]byte(tc.body))
		}))
		acpRegistryURL = srv.URL
		got, err := fetchCursorLatest(context.Background(), srv.Client())
		srv.Close()
		if tc.ok && (err != nil || got != tc.want) {
			t.Fatalf("fetchCursorLatest(%q) = %q, %v; want %q", tc.body, got, err, tc.want)
		}
		if !tc.ok && err == nil {
			t.Fatalf("fetchCursorLatest(%q) = %q, want error", tc.body, got)
		}
	}
}

// serial: overrides package-level traeLatestURL.
func TestFetchTraeLatest(t *testing.T) {
	orig := traeLatestURL
	t.Cleanup(func() { traeLatestURL = orig })
	for _, tc := range []struct {
		status int
		body   string
		want   string
		ok     bool
	}{
		{http.StatusOK, `{"product":"traecli","version":"0.226.0"}`, "0.226.0", true},
		{http.StatusOK, `{"version":""}`, "", false},
		{http.StatusServiceUnavailable, `down`, "", false},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(tc.status)
			_, _ = w.Write([]byte(tc.body))
		}))
		traeLatestURL = srv.URL
		got, err := fetchTraeLatest(context.Background(), srv.Client())
		srv.Close()
		if tc.ok && (err != nil || got != tc.want) {
			t.Fatalf("fetchTraeLatest(%q) = %q, %v; want %q", tc.body, got, err, tc.want)
		}
		if !tc.ok && err == nil {
			t.Fatalf("fetchTraeLatest(%q) = %q, want error", tc.body, got)
		}
	}
}

func TestDeepSeekDesktopCLIUpdateStatus(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	launcher := filepath.Join(root, "DeepSeek Harness.app", "Contents", "Resources", "runtime", "cli", "bin", "dsh")
	runtimeJSON := filepath.Join(root, "DeepSeek Harness.app", "Contents", "Resources", "runtime", "primary-runtime", "runtime.json")
	mustWriteFile(t, launcher, "#!/bin/sh\necho 0.2.2-rc.5\n")
	mustWriteFile(t, runtimeJSON, `{"desktopVersion":"0.2.2-rc.5"}`)

	mgr := NewManager(Options{})
	mgr.specs = []Spec{{ID: "deepseek", Label: "DeepSeek (DSH)", Binary: "dsh", NPM: []string{"@deepseek-ai/dsh"}}}
	mgr.specByID = map[string]Spec{"deepseek": mgr.specs[0]}
	mgr.items = map[string]CLIStatus{"deepseek": {ID: "deepseek", Label: "DeepSeek (DSH)", Binary: "dsh", State: "idle"}}
	mgr.resolveBinFn = func(sp Spec) (string, bool) { return launcher, true }
	mgr.probeVersionFn = func(_ context.Context, _ string, _ []string) (string, int, error) {
		t.Fatalf("expected runtime.json fast path without spawning dsh --version")
		return "", 0, nil
	}

	snap := mgr.CheckAll(context.Background(), true)
	if len(snap.CLIs) != 1 {
		t.Fatalf("expected 1 CLI, got %+v", snap.CLIs)
	}
	got := snap.CLIs[0]
	if !got.Installed || got.Via != "desktop" || got.ViaLabel != "桌面版内置" || got.Version != "v0.2.2-rc.5" || got.Command != "" {
		t.Fatalf("unexpected desktop DSH status: %+v", got)
	}
}

func TestCodexDesktopCLIUpdateStatus(t *testing.T) {
	t.Parallel()
	sp := Spec{ID: "codex", NPM: []string{"@openai/codex"}}
	bin := filepath.Join(t.TempDir(), "OpenAI.Codex_26.1215.2850.0_x64__2p2nqsd0c76g0", "app", "resources", "codex.exe")
	mgr := NewManager(Options{Specs: []Spec{sp}})
	mgr.resolveBinFn = func(Spec) (string, bool) { return bin, true }
	mgr.probeVersionFn = func(context.Context, string, []string) (string, int, error) { return "codex-cli 0.120.0", 0, nil }
	got := mgr.CheckAll(context.Background(), true).CLIs[0]
	if !got.Installed || got.Via != "desktop" || got.ViaLabel != "桌面版内置" || got.Version != "0.120.0" || got.Command != "" {
		t.Fatalf("unexpected desktop Codex status: %+v", got)
	}
}

func mustWriteFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestScanLocalAllSkipsRemoteAndAllowsConcurrentCheckAll(t *testing.T) {
	t.Parallel()
	tmp := t.TempDir()
	pkgDir := filepath.Join(tmp, "lib", "node_modules", "@test", "claude")
	binPath := filepath.Join(pkgDir, "bin.js")
	mustWriteFile(t, binPath, "#!/usr/bin/env node\n")
	mustWriteFile(t, filepath.Join(pkgDir, "package.json"), `{"version":"2.1.10"}`)

	var remoteCalls atomic.Int32
	gate := make(chan struct{})
	probeEntered := make(chan struct{}, 1)
	var gateOnce sync.Once

	sp := Spec{
		ID:            "claude",
		Label:         "Claude Code",
		Binary:        "claude",
		NPM:           []string{"@test/claude"},
		InstallHint:   "claude",
		ResolveBinary: func() (string, bool) { return binPath, true },
	}
	mgr := NewManager(Options{Specs: []Spec{sp}})
	mgr.latestFn = func(_ context.Context, _ Spec, _ *InstallPlan) (string, error) {
		remoteCalls.Add(1)
		return "2.1.20", nil
	}

	if mgr.HasLocalScan() {
		t.Fatalf("expected HasLocalScan=false before first scan")
	}

	// 1. ScanLocalAll populates local install info without invoking remote version lookups.
	snap := mgr.ScanLocalAll(context.Background())
	if !mgr.HasLocalScan() {
		t.Fatalf("expected HasLocalScan=true after ScanLocalAll")
	}
	if remoteCalls.Load() != 0 {
		t.Fatalf("expected 0 remote version calls during ScanLocalAll, got %d", remoteCalls.Load())
	}
	if snap.CheckedAt != "" || snap.UpdatableCount != 0 {
		t.Fatalf("expected CheckedAt='' and UpdatableCount=0 after ScanLocalAll, got %+v", snap)
	}
	if len(snap.CLIs) != 1 || !snap.CLIs[0].Installed || snap.CLIs[0].Version != "2.1.10" || snap.CLIs[0].Latest != "" || snap.CLIs[0].UpdateAvailable {
		t.Fatalf("unexpected local scan CLI status: %+v", snap.CLIs)
	}

	// 2. A manual CheckAll arriving while ScanLocalAll is in flight must wait and run remote lookup.
	mgr2 := NewManager(Options{Specs: []Spec{sp}})
	mgr2.detectPlanFn = func(ctx context.Context, s Spec, bin, ver string) (string, *InstallPlan) {
		gateOnce.Do(func() {
			probeEntered <- struct{}{}
			<-gate
		})
		return DetectInstallPlan(ctx, s, bin, ver)
	}
	mgr2.latestFn = func(_ context.Context, _ Spec, _ *InstallPlan) (string, error) {
		remoteCalls.Add(1)
		return "2.1.20", nil
	}

	localDone := make(chan Snapshot, 1)
	go func() {
		localDone <- mgr2.ScanLocalAll(context.Background())
	}()

	select {
	case <-probeEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("ScanLocalAll did not start")
	}

	remoteDone := make(chan Snapshot, 1)
	go func() {
		remoteDone <- mgr2.CheckAll(context.Background(), true)
	}()

	close(gate)
	<-localDone

	var fullSnap Snapshot
	select {
	case fullSnap = <-remoteDone:
	case <-time.After(3 * time.Second):
		t.Fatal("concurrent CheckAll did not finish after ScanLocalAll")
	}
	if remoteCalls.Load() == 0 {
		t.Fatalf("expected CheckAll to execute remote lookup after ScanLocalAll completed")
	}
	if fullSnap.CheckedAt == "" || fullSnap.UpdatableCount != 1 || fullSnap.CLIs[0].Latest != "2.1.20" || !fullSnap.CLIs[0].UpdateAvailable {
		t.Fatalf("unexpected CheckAll result: %+v", fullSnap)
	}
}

func TestAgyVersionAndExplicitUpdateEnv(t *testing.T) {
	t.Setenv("AGY_CLI_DISABLE_AUTO_UPDATE", "1")
	defs := map[string]Spec{}
	for _, spec := range BuiltinSpecs() {
		defs[spec.ID] = spec
	}
	sp := defs["antigravity"]
	bin := filepath.Join(t.TempDir(), ".local", "bin", "agy")
	mustWriteFile(t, bin, "")
	mgr := NewManager(Options{Specs: []Spec{sp}})
	mgr.resolveBinFn = func(Spec) (string, bool) { return bin, true }
	version := "1.6.1"
	mgr.probeVersionFn = func(_ context.Context, path string, env []string) (string, int, error) {
		if slices.Contains(env, "AGY_CLI_DISABLE_AUTO_UPDATE=true") != (path == bin) {
			t.Errorf("unexpected update override for %s", path)
		}
		return version, 0, nil
	}
	mgr.readInstalledVersion(t.Context(), defs["codex"], "codex", "codex")
	mgr.latestFn = func(context.Context, Spec, *InstallPlan) (string, error) { return "1.6.2", nil }
	mgr.runCmdFn = func(_ context.Context, cmd, env []string) ([]byte, error) {
		if !slices.Equal(cmd, []string{bin, "update"}) || !slices.Contains(env, "AGY_CLI_DISABLE_AUTO_UPDATE=1") {
			t.Errorf("unexpected command or changed host env: %v", cmd)
		}
		version = "1.6.2"
		return nil, nil
	}
	mgr.CheckAll(t.Context(), true)
	if _, err := mgr.UpdateOne(t.Context(), "antigravity", true); err != nil {
		t.Fatal(err)
	}
	if version != "1.6.2" {
		t.Fatal("missing explicit update")
	}
}

func TestManagerRecordErrorGuardsUnknownAndActive(t *testing.T) {
	t.Parallel()
	var changes atomic.Int32
	mgr := NewManager(Options{
		Specs: []Spec{
			{ID: "demo", Label: "Demo CLI", Binary: "demo", InstallHint: "demo"},
		},
		OnChange: func(Snapshot) {
			changes.Add(1)
		},
	})

	// Unknown ID must be a no-op (no dirty entry, no revision bump, no OnChange).
	rev0 := mgr.Snapshot(context.Background()).Revision
	mgr.RecordError(context.Background(), "ghost", "boom", "trace")
	snap := mgr.Snapshot(context.Background())
	if snap.Revision != rev0 || len(snap.CLIs) != 1 || changes.Load() != 0 {
		t.Fatalf("unknown RecordError mutated state: rev %d->%d changes=%d clis=%+v", rev0, snap.Revision, changes.Load(), snap.CLIs)
	}

	// Known idle CLI persists error and emits change.
	mgr.RecordError(context.Background(), "demo", "upgrade blocked", "stderr tail")
	snap = mgr.Snapshot(context.Background())
	if snap.Revision <= rev0 || changes.Load() != 1 {
		t.Fatalf("expected RecordError to bump revision and emit change: rev %d->%d changes=%d", rev0, snap.Revision, changes.Load())
	}
	if snap.CLIs[0].State != "error" || snap.CLIs[0].Error != "upgrade blocked" || snap.CLIs[0].ErrorOutput != "stderr tail" {
		t.Fatalf("unexpected CLI status after RecordError: %+v", snap.CLIs[0])
	}

	// Active operation must not be clobbered by RecordError.
	mgr.mu.Lock()
	cur := mgr.items["demo"]
	cur.State = "updating"
	cur.Step = "升级中…"
	cur.Error = ""
	mgr.items["demo"] = cur
	mgr.mu.Unlock()
	revActive := mgr.Snapshot(context.Background()).Revision

	mgr.RecordError(context.Background(), "demo", "late error", "")
	snap = mgr.Snapshot(context.Background())
	if snap.Revision != revActive || changes.Load() != 1 || snap.CLIs[0].State != "updating" || snap.CLIs[0].Error != "" {
		t.Fatalf("RecordError clobbered active CLI state: rev %d->%d changes=%d status=%+v", revActive, snap.Revision, changes.Load(), snap.CLIs[0])
	}
}

// A failed upgrade must show the line that says why, not only the advice printed after it.
func TestUpgradeFailureOutputStartsAtErrorLine(t *testing.T) {
	t.Parallel()
	brewAdvice := `Update them from Software Update in System Settings.

If that doesn't show you any updates, run:
  sudo rm -rf /Library/Developer/CommandLineTools
  sudo xcode-select --install

Alternatively, manually download them from:
  https://developer.apple.com/download/all/.
You should download the Command Line Tools for Xcode 27.0.
`
	cases := []struct {
		name, out, first, last string
		lines                  int
	}{
		{"brew", "==> Fetching opencode\nError: Your Command Line Tools are below the minimum supported version.\n\n" + brewAdvice,
			"Error: Your Command Line Tools are below the minimum supported version.", "You should download the Command Line Tools for Xcode 27.0.", 8},
		{"npm", "npm warn deprecated x\nnpm error code EPERM\nnpm error syscall mkdir\n" + strings.Repeat("npm error at frame\n", 20) + "npm error A complete log of this run can be found in: x.log",
			"npm error code EPERM", "npm error A complete log of this run can be found in: x.log", 23},
		{"no error line keeps the last four", "a\nb\nc\nd\ne\nf", "c", "f", 4},
		{"error near the end keeps the last four", "a\nb\nc\nd\nerror: boom", "b", "error: boom", 4},
		{"distant error does not hide the ending", "Error: old\n" + strings.Repeat("noise\n", 40) + "w\nx\ny\nz", "w", "z", 4},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			mgr := NewManager(Options{Specs: []Spec{{ID: "opencode", Label: "OpenCode", Binary: "opencode"}}})
			mgr.resolveBinFn = func(Spec) (string, bool) { return "/fake/bin/opencode", true }
			mgr.detectPlanFn = func(_ context.Context, _ Spec, bin, _ string) (string, *InstallPlan) {
				return bin, &InstallPlan{Via: "brew", Pkg: "opencode", Cmd: []string{"brew", "upgrade", "opencode"}}
			}
			mgr.probeVersionFn = func(context.Context, string, []string) (string, int, error) { return "1.17.13", 0, nil }
			mgr.latestFn = func(context.Context, Spec, *InstallPlan) (string, error) { return "1.19.6", nil }
			mgr.runCmdFn = func(context.Context, []string, []string) ([]byte, error) {
				return []byte(tc.out), errors.New("exit status 1")
			}
			st, err := mgr.UpdateOne(context.Background(), "opencode", true)
			got := strings.Split(st.ErrorOutput, "\n")
			if err == nil || len(got) != tc.lines || got[0] != tc.first || got[len(got)-1] != tc.last {
				t.Fatalf("err=%v, %d lines:\n%s", err, len(got), st.ErrorOutput)
			}
		})
	}
}
