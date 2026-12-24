package cliupdate

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync/atomic"
	"testing"
)

func TestResolveInstallPlanAcrossOS(t *testing.T) {
	t.Parallel()
	defs := map[string]Spec{}
	for _, sp := range BuiltinSpecs() {
		defs[sp.ID] = sp
	}

	// 1. Windows without bash or Node: Claude Code uses native Go installer with PowerShell fallback copy cmd.
	winNoBash := installEnv{
		goos:   "windows",
		goarch: "amd64",
		lookTool: func(name string) (string, bool) {
			if name == "powershell.exe" || name == "powershell" {
				return `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`, true
			}
			return "", false
		},
	}
	claudeWin := resolveFreshInstallPlan(defs["claude"], winNoBash)
	if claudeWin == nil || !claudeWin.Cap.CanInstall || claudeWin.Cap.Method != "native" {
		t.Fatalf("claude on windows = %#v, want native canInstall=true", claudeWin)
	}
	if claudeWin.Cap.TerminalLabel != "PowerShell" || !strings.Contains(claudeWin.Cap.Command, "install.ps1") {
		t.Fatalf("claude windows copy command should be PowerShell ps1, got %#v", claudeWin.Cap)
	}
	if strings.Contains(claudeWin.Cap.Command, "bash") {
		t.Fatalf("claude windows command must not require bash: %q", claudeWin.Cap.Command)
	}

	// 2. Windows without bash: Codex / Antigravity / Grok / Devin / Kimi all use PowerShell scripts cleanly.
	for _, id := range []string{"codex", "antigravity", "grok", "devin", "kimi"} {
		p := resolveFreshInstallPlan(defs[id], winNoBash)
		if p == nil || !p.Cap.CanInstall || p.Cap.Method != "powershell" || p.Cap.TerminalLabel != "PowerShell" {
			t.Fatalf("%s on windows = %#v, want powershell installer", id, p)
		}
		if strings.Contains(p.Cap.Command, "| sh") || strings.Contains(p.Cap.Command, "| bash") {
			t.Fatalf("%s on windows leaked Unix shell command: %q", id, p.Cap.Command)
		}
	}

	// 3. Windows without Node.js: OpenCode / Pi / DeepSeek / Gemini report missing Node.js prerequisite cleanly.
	for _, id := range []string{"opencode", "pi", "deepseek", "gemini"} {
		p := resolveFreshInstallPlan(defs[id], winNoBash)
		if p == nil || p.Cap.CanInstall {
			t.Fatalf("%s on windows without node should not claim canInstall=true: %#v", id, p)
		}
		if p.Cap.MissingPrereq != "Node.js" || p.Cap.PrereqURL != "https://nodejs.org" {
			t.Fatalf("%s missing prereq = %#v, want Node.js + nodejs.org", id, p.Cap)
		}
		if !strings.HasPrefix(p.Cap.Command, "npm.cmd ") {
			t.Fatalf("%s windows fallback command = %q, want npm.cmd", id, p.Cap.Command)
		}
	}

	// 4. Windows WITH npm: OpenCode / Gemini / Pi / DeepSeek become one-click installable via npm.
	winWithNPM := installEnv{
		goos:   "windows",
		goarch: "amd64",
		lookTool: func(name string) (string, bool) {
			if name == "npm" {
				return `C:\Program Files\nodejs\npm.cmd`, true
			}
			return "", false
		},
		npmAllowScr: func(context.Context, string, string) bool { return false },
	}
	ocWin := resolveFreshInstallPlan(defs["opencode"], winWithNPM)
	if ocWin == nil || !ocWin.Cap.CanInstall || ocWin.Cap.Method != "npm" {
		t.Fatalf("opencode on windows with npm = %#v, want npm", ocWin)
	}

	// 5. macOS/Linux/Windows with uv/pipx: Kimi still uses the official script
	// (execution, copy command, and UI hint), and missing shell prerequisites stay
	// on the script manual hint instead of falling back to uv/pipx.
	const (
		kimiUnixCommand    = "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash"
		kimiWindowsCommand = "irm https://code.kimi.com/kimi-code/install.ps1 | iex"
	)
	kimiEnv := func(goos, goarch string, shell bool) installEnv {
		return installEnv{
			goos:   goos,
			goarch: goarch,
			lookTool: func(name string) (string, bool) {
				unix := name == "bash" || name == "curl" || name == "brew" || name == "npm"
				win := name == "powershell.exe"
				if name == "uv" || name == "pipx" || shell && (goos == "windows" && win || goos != "windows" && unix) {
					return "/fake/" + name, true
				}
				return "", false
			},
			npmAllowScr: func(context.Context, string, string) bool { return false },
		}
	}
	for _, tc := range []struct {
		goos, goarch, method, script, shellBin string
	}{
		{"darwin", "arm64", "script", kimiUnixCommand, "/fake/bash"},
		{"linux", "amd64", "script", kimiUnixCommand, "/fake/bash"},
		{"windows", "amd64", "powershell", kimiWindowsCommand, "/fake/powershell.exe"},
	} {
		for _, shell := range []bool{true, false} {
			env := kimiEnv(tc.goos, tc.goarch, shell)
			plan := resolveFreshInstallPlan(defs["kimi"], env)
			if plan == nil {
				t.Fatalf("kimi on %s (shell=%v) returned nil plan", tc.goos, shell)
			}
			if shell {
				if !plan.Cap.CanInstall || plan.Cap.Method != tc.method || plan.Script != tc.script || len(plan.Cmd) != 1 || plan.Cmd[0] != tc.shellBin {
					t.Fatalf("kimi on %s with uv/pipx = %#v, want %s script %q", tc.goos, plan, tc.method, tc.script)
				}
			} else if plan.Cap.CanInstall || plan.Cap.Method != "manual" {
				t.Fatalf("kimi on %s without shell must stay manual, got %#v", tc.goos, plan)
			}
			if plan.Cap.Command != tc.script || plan.Cap.Source != "code.kimi.com" {
				t.Fatalf("kimi on %s (shell=%v) cap = %#v, want command %q", tc.goos, shell, plan.Cap, tc.script)
			}
			if copyCmd, _ := preferredCopyCommand(defs["kimi"], env); copyCmd != tc.script {
				t.Fatalf("kimi on %s copy = %q, want %q", tc.goos, copyCmd, tc.script)
			}
			if hint := effectiveInstallHint(defs["kimi"], &plan.Cap); hint != tc.script {
				t.Fatalf("kimi on %s UI hint = %q, want %q", tc.goos, hint, tc.script)
			}
		}
	}
	macEnv := kimiEnv("darwin", "arm64", true)
	ocMac := resolveFreshInstallPlan(defs["opencode"], macEnv)
	if ocMac == nil || !ocMac.Cap.CanInstall || ocMac.Cap.Method != "script" {
		t.Fatalf("opencode on mac = %#v, want official script", ocMac)
	}
	grokMac := resolveFreshInstallPlan(defs["grok"], macEnv)
	if grokMac == nil || !grokMac.Cap.CanInstall || grokMac.Cap.Method != "native" {
		t.Fatalf("grok on mac = %#v, want native", grokMac)
	}

	// 6. Antigravity uses official installer scripts across Windows / macOS / Linux,
	//    while prose-only plugin specs MUST NOT surface Chinese prose as copyable command.
	const (
		agyUnixCommand    = "curl -fsSL https://antigravity.google/cli/install.sh | bash"
		agyWindowsCommand = "irm https://antigravity.google/cli/install.ps1 | iex"
	)
	for _, tc := range []struct {
		goos, goarch, method, term, script string
	}{
		{"windows", "amd64", "powershell", "PowerShell", agyWindowsCommand},
		{"darwin", "arm64", "script", "终端 (bash)", agyUnixCommand},
		{"linux", "amd64", "script", "终端 (bash)", agyUnixCommand},
	} {
		env := kimiEnv(tc.goos, tc.goarch, true)
		plan := resolveFreshInstallPlan(defs["antigravity"], env)
		if plan == nil || !plan.Cap.CanInstall || plan.Cap.Method != tc.method || plan.Cap.TerminalLabel != tc.term {
			t.Fatalf("antigravity on %s = %#v, want %s (%s)", tc.goos, plan, tc.method, tc.term)
		}
		if plan.Cap.Command != tc.script || plan.Cap.Source != "antigravity.google" || plan.Cap.URL != "https://antigravity.google/download" {
			t.Fatalf("antigravity on %s cap = %#v, want command %q from antigravity.google", tc.goos, plan.Cap, tc.script)
		}
		if hint := effectiveInstallHint(defs["antigravity"], &plan.Cap); hint != tc.script {
			t.Fatalf("antigravity on %s UI hint = %q, want %q", tc.goos, hint, tc.script)
		}
	}
	agyWinNoPS := resolveFreshInstallPlan(defs["antigravity"], kimiEnv("windows", "amd64", false))
	if agyWinNoPS == nil || agyWinNoPS.Cap.CanInstall || agyWinNoPS.Cap.Command != agyWindowsCommand || agyWinNoPS.Cap.URL == "" {
		t.Fatalf("antigravity windows without PowerShell = %#v, want manual with PowerShell command and URL", agyWinNoPS)
	}
	pluginProse := Spec{
		ID:          "icode",
		Label:       "iCode",
		Binary:      "icode",
		InstallHint: "请通过 iCode 官方安装器或 chrys-mgr 安装与升级 icode CLI",
		InstallURL:  "https://example.com/icode",
	}
	pProse := resolveFreshInstallPlan(pluginProse, macEnv)
	if pProse == nil || pProse.Cap.CanInstall || pProse.Cap.Command != "" || pProse.Cap.Note == "" || pProse.Cap.URL != "https://example.com/icode" {
		t.Fatalf("prose-only plugin cap = %#v, want manual with empty Command and preserved Note + URL", pProse)
	}
}

func TestInstallClaudeNativeDownloadsVerifiesAndRunsInstaller(t *testing.T) {
	payload := []byte("#!/bin/sh\necho fake claude binary\n")
	sum := sha256.Sum256(payload)
	hexSum := hex.EncodeToString(sum[:])

	platform, err := claudeReleasePlatform(goruntime.GOOS, goruntime.GOARCH, isLinuxMusl())
	if err != nil {
		t.Skipf("unsupported test platform: %v", err)
	}
	binName := exeName("claude")

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/latest":
			_, _ = w.Write([]byte("2.2.0\n"))
		case "/2.2.0/manifest.json":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"platforms": map[string]any{
					platform: map[string]any{
						"binary":   binName,
						"checksum": hexSum,
						"size":     len(payload),
					},
				},
			})
		case "/2.2.0/" + platform + "/" + binName:
			_, _ = w.Write(payload)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	origBase := claudeReleasesBase
	origRun := claudeRunInstallFn
	t.Cleanup(func() {
		claudeReleasesBase = origBase
		claudeRunInstallFn = origRun
	})
	claudeReleasesBase = ts.URL

	var ranPath string
	claudeRunInstallFn = func(_ context.Context, binPath, _ string) ([]byte, error) {
		ranPath = binPath
		got, err := os.ReadFile(binPath)
		if err != nil {
			return nil, err
		}
		if !bytes.Equal(got, payload) {
			return nil, errors.New("payload mismatch")
		}
		return []byte("ok"), nil
	}

	var maxPct int
	var steps []string
	err = installClaudeNative(context.Background(), ts.Client(), func(step string, pct int) {
		steps = append(steps, step)
		if pct > maxPct {
			maxPct = pct
		}
	})
	if err != nil {
		t.Fatalf("installClaudeNative failed: %v", err)
	}
	if ranPath == "" {
		t.Fatal("expected claudeRunInstallFn to be invoked")
	}
	if maxPct < 85 || len(steps) < 3 {
		t.Fatalf("expected progress steps and high pct, got maxPct=%d steps=%v", maxPct, steps)
	}
}

func TestInstallClaudeNativeRejectsBadChecksum(t *testing.T) {
	payload := []byte("corrupted-binary")
	platform, err := claudeReleasePlatform(goruntime.GOOS, goruntime.GOARCH, isLinuxMusl())
	if err != nil {
		t.Skipf("unsupported test platform: %v", err)
	}
	binName := exeName("claude")

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/latest":
			_, _ = w.Write([]byte("2.2.0"))
		case "/2.2.0/manifest.json":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"platforms": map[string]any{
					platform: map[string]any{
						"binary":   binName,
						"checksum": strings.Repeat("a", 64),
						"size":     len(payload),
					},
				},
			})
		case "/2.2.0/" + platform + "/" + binName:
			_, _ = w.Write(payload)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	origBase := claudeReleasesBase
	origRun := claudeRunInstallFn
	t.Cleanup(func() {
		claudeReleasesBase = origBase
		claudeRunInstallFn = origRun
	})
	claudeReleasesBase = ts.URL
	called := false
	claudeRunInstallFn = func(_ context.Context, _, _ string) ([]byte, error) {
		called = true
		return nil, nil
	}

	err = installClaudeNative(context.Background(), ts.Client(), func(string, int) {})
	if err == nil || !strings.Contains(err.Error(), "SHA-256") {
		t.Fatalf("expected SHA-256 error, got %v", err)
	}
	if called {
		t.Fatal("must not execute downloaded binary when checksum fails")
	}
}

func TestInstallGrokNativeUnix(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("grok native downloader is Unix-only")
	}
	platform, err := grokReleasePlatform(goruntime.GOOS, goruntime.GOARCH)
	if err != nil {
		t.Skipf("unsupported platform: %v", err)
	}

	var gzBuf bytes.Buffer
	zw := gzip.NewWriter(&gzBuf)
	_, _ = zw.Write([]byte("#!/bin/sh\necho grok 1.2.3\n"))
	_ = zw.Close()

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/stable":
			_, _ = w.Write([]byte("1.2.3\n"))
		case "/grok-1.2.3-" + platform + ".gz":
			_, _ = w.Write(gzBuf.Bytes())
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	origBases := grokReleaseBases
	t.Cleanup(func() { grokReleaseBases = origBases })
	grokReleaseBases = []string{ts.URL + "/"}

	tmpHome := t.TempDir()
	t.Setenv("GROK_HOME", filepath.Join(tmpHome, ".grok"))
	t.Setenv("GROK_BIN_DIR", filepath.Join(tmpHome, ".grok", "bin"))

	if err := installGrokNative(context.Background(), ts.Client(), func(string, int) {}); err != nil {
		t.Fatalf("installGrokNative failed: %v", err)
	}
	if !fileExists(filepath.Join(tmpHome, ".grok", "bin", "grok")) {
		t.Fatal("expected ~/.grok/bin/grok to be created")
	}
}

func TestManagerInstallOneSuccessAndFailure(t *testing.T) {
	t.Parallel()
	var installed atomic.Bool
	var updatedID atomic.Value
	var sawInstalling atomic.Bool

	sp := Spec{
		ID:          "gemini",
		Label:       "Gemini CLI",
		Binary:      "gemini",
		NPM:         []string{"@google/gemini-cli"},
		InstallHint: "npm install -g @google/gemini-cli",
	}
	mgr := NewManager(Options{
		Specs: []Spec{sp},
		OnChange: func(snap Snapshot) {
			if len(snap.CLIs) > 0 && snap.CLIs[0].State == "installing" {
				sawInstalling.Store(true)
			}
		},
		OnUpdated: func(id string) {
			updatedID.Store(id)
		},
	})
	mgr.hydratePathFn = func(bool) {}
	mgr.installEnvFn = func() installEnv {
		return installEnv{
			goos:   "darwin",
			goarch: "arm64",
			lookTool: func(name string) (string, bool) {
				if name == "npm" {
					return "/fake/bin/npm", true
				}
				return "", false
			},
		}
	}
	mgr.resolveBinFn = func(Spec) (string, bool) {
		if installed.Load() {
			return "/fake/bin/gemini", true
		}
		return "", false
	}
	mgr.detectPlanFn = func(_ context.Context, _ Spec, bin, _ string) (string, *InstallPlan) {
		return bin, &InstallPlan{Via: "npm", ViaLabel: "npm", Pkg: "@google/gemini-cli", Cmd: []string{"npm", "install", "-g", "@google/gemini-cli@latest"}}
	}
	mgr.probeVersionFn = func(context.Context, string, []string) (string, int, error) {
		return "0.5.0", 0, nil
	}
	mgr.latestFn = func(context.Context, Spec, *InstallPlan) (string, error) {
		return "0.5.0", nil
	}

	// 1. Failure path surfaces error output and keeps Installed=false.
	mgr.runCmdFn = func(context.Context, []string, []string) ([]byte, error) {
		return []byte("npm ERR! EACCES permission denied\n"), errors.New("exit status 1")
	}
	st, err := mgr.InstallOne(context.Background(), "gemini")
	if err == nil {
		t.Fatal("expected install error")
	}
	if st.Installed || st.State != "error" || !strings.Contains(st.ErrorOutput, "EACCES") {
		t.Fatalf("unexpected failed install status: %#v", st)
	}

	// 2. Retry succeeds, flips Installed=true, clears error, and invokes OnUpdated.
	mgr.runCmdFn = func(context.Context, []string, []string) ([]byte, error) {
		installed.Store(true)
		return []byte("added 1 package\n"), nil
	}
	st, err = mgr.InstallOne(context.Background(), "gemini")
	if err != nil {
		t.Fatalf("retry InstallOne failed: %v", err)
	}
	if !sawInstalling.Load() {
		t.Fatal("expected OnChange to observe installing state")
	}
	if !st.Installed || st.State != "idle" || st.Version != "0.5.0" || st.Error != "" {
		t.Fatalf("unexpected succeeded install status: %#v", st)
	}
	if got, _ := updatedID.Load().(string); got != "gemini" {
		t.Fatalf("OnUpdated = %q, want gemini", got)
	}
}
