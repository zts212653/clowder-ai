package runtime

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"
	"time"
)

func isolateDetectHomeEnv(t *testing.T, home string) {
	t.Helper()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("APPDATA", filepath.Join(home, "AppData", "Roaming"))
	t.Setenv("LOCALAPPDATA", filepath.Join(home, "AppData", "Local"))
	t.Setenv("npm_config_cache", "")
	t.Setenv("DSH_DESKTOP_ROOT", "")
	t.Setenv("GROK_BIN_DIR", "")
	t.Setenv("GROK_HOME", "")
	t.Setenv("NVM_DIR", "")
	t.Setenv("KIMI_INSTALL_DIR", "")
}

func TestResolveCLIBinaryKimiNativePriority(t *testing.T) {
	home := t.TempDir()
	isolateDetectHomeEnv(t, home)
	t.Setenv("PATH", t.TempDir())

	ext, stub := "", "#!/bin/sh\n"
	if goruntime.GOOS == "windows" {
		ext, stub = ".exe", "MZ"
	}
	custom := t.TempDir()
	for _, step := range []struct {
		name, dir, env string
	}{
		{"legacy", filepath.Join(home, ".kimi", "bin"), ""},
		{"default", filepath.Join(home, ".kimi-code", "bin"), ""},
		{"custom", filepath.Join(custom, "bin"), custom},
	} {
		t.Setenv("KIMI_INSTALL_DIR", step.env)
		want := filepath.Join(step.dir, "kimi"+ext)
		if err := os.MkdirAll(step.dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(want, []byte(stub), 0o755); err != nil {
			t.Fatal(err)
		}
		got, ok := ResolveCLIBinary("kimi")
		if !ok || got != want {
			t.Fatalf("%s: ResolveCLIBinary(kimi) = %q (ok=%v), want %q", step.name, got, ok, want)
		}
	}
}

func TestParseVersionToken(t *testing.T) {
	t.Parallel()
	cases := []struct {
		in   string
		want string
	}{
		{"2.1.341 (Claude Code)\n", "v2.1.341"},
		{"codex-cli 0.177.1\n", "v0.177.1"},
		{"v0.5.0-beta.1", "v0.5.0-beta.1"},
		{"", ""},
	}
	for _, tc := range cases {
		if got := parseVersionToken(tc.in); got != tc.want {
			t.Errorf("parseVersionToken(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestDetectLocalHarnessesSyntheticPath(t *testing.T) {
	binDir := t.TempDir()
	ext := ""
	claudeScript := "#!/bin/sh\necho \"2.9.1 (Claude Code)\"\n"
	agyScript := "#!/bin/sh\necho \"1.2.3\"\n"
	if goruntime.GOOS == "windows" {
		ext = ".cmd"
		claudeScript = "@echo off\r\necho 2.9.1 (Claude Code)\r\n"
		agyScript = "@echo off\r\necho 1.2.3\r\n"
	}
	fakeClaude := filepath.Join(binDir, "claude"+ext)
	if err := os.WriteFile(fakeClaude, []byte(claudeScript), 0o755); err != nil {
		t.Fatal(err)
	}
	fakeAgy := filepath.Join(binDir, "agy"+ext)
	if err := os.WriteFile(fakeAgy, []byte(agyScript), 0o755); err != nil {
		t.Fatal(err)
	}

	t.Setenv("PATH", binDir)
	isolateDetectHomeEnv(t, t.TempDir())
	got := DetectLocalHarnesses(context.Background())
	if len(got) != len(BuiltinSpecs()) {
		t.Fatalf("expected %d known harnesses, got %d", len(BuiltinSpecs()), len(got))
	}
	byID := map[string]DetectedHarness{}
	for _, h := range got {
		byID[h.ID] = h
	}
	claude := byID["claude"]
	if !claude.Installed || claude.Version != "v2.9.1" || !claude.SupportsSteer {
		t.Fatalf("expected claude detected with v2.9.1 and steer, got %+v", claude)
	}
	agy := byID["antigravity"]
	if !agy.Installed || agy.Label != "Antigravity" || agy.Binary != "agy" || agy.Version != "v1.2.3" || !agy.SupportsSteer {
		t.Fatalf("expected antigravity detected via agy binary with v1.2.3 and SupportsSteer=true, got %+v", agy)
	}
	for _, h := range got {
		if h.ID == "claude" || h.ID == "antigravity" {
			continue
		}
		if h.Installed {
			t.Fatalf("expected %s not installed in synthetic PATH, got %+v", h.ID, h)
		}
	}
	// Synthetic binaries don't speak real probe protocol, so models must fall back cleanly.
	if claude.ModelsSource != "fallback" || len(claude.ModelOptions) == 0 {
		t.Fatalf("expected fallback model options for synthetic claude, got %+v", claude)
	}
}

func TestParseClaudeInitResponse(t *testing.T) {
	t.Parallel()
	raw := []byte(`{"type":"control_response","response":{"subtype":"success","request_id":"clowder-probe-init","response":{"models":[` +
		`{"value":"default","resolvedModel":"devin/swe-2-1[1m]","displayName":"Default","supportsEffort":true,"supportedEffortLevels":["low","medium","high","xhigh","max"]},` +
		`{"value":"fable","resolvedModel":"claude-fable-5-2","displayName":"Fable","description":"Fable 5.2","supportsEffort":true,"supportedEffortLevels":["low","medium","high","max"]},` +
		`{"value":"fast-no-effort","resolvedModel":"fast-no-effort","displayName":"Fast","supportsEffort":false,"supportedEffortLevels":[]}` +
		`]}}}`)
	res, ok := parseClaudeInitResponse(raw)
	if !ok {
		t.Fatalf("expected claude init response to parse")
	}
	if res.DefaultModel != "devin/swe-2-1[1m]" || len(res.DefaultEffortLevels) != 5 {
		t.Fatalf("unexpected default model/efforts: %+v", res)
	}
	if len(res.Options) != 2 || res.Options[0].ID != "fable" || res.Options[0].Label != "Fable 5.2" || len(res.Options[0].EffortLevels) != 4 {
		t.Fatalf("unexpected parsed options: %+v", res.Options)
	}
	if len(res.Options[1].EffortLevels) != 0 {
		t.Fatalf("expected supportsEffort=false model to have no effort levels, got %+v", res.Options[1])
	}
	if _, ok := parseClaudeInitResponse([]byte(`not json`)); ok {
		t.Fatalf("expected invalid json to fail")
	}
}

func TestParseCodexModelsPayload(t *testing.T) {
	t.Parallel()
	raw := []codexModelPayload{
		{
			ID:                     "gpt-6.3-astra",
			Model:                  "gpt-6.3-astra",
			DisplayName:            "GPT-6.3-Astra",
			IsDefault:              true,
			DefaultReasoningEffort: "medium",
			SupportedReasoningEfforts: []struct {
				ReasoningEffort string `json:"reasoningEffort"`
			}{{ReasoningEffort: "low"}, {ReasoningEffort: "medium"}, {ReasoningEffort: "high"}, {ReasoningEffort: "ultra"}},
		},
		{ID: "secret-hidden", Hidden: true, DisplayName: "Hidden"},
	}
	res, ok := parseCodexModelsPayload(raw)
	if !ok {
		t.Fatalf("expected codex payload to parse")
	}
	if len(res.Options) != 1 || res.Options[0].ID != "gpt-6.3-astra" {
		t.Fatalf("expected hidden model filtered, got %+v", res.Options)
	}
	if res.DefaultModel != "gpt-6.3-astra" || res.DefaultEffort != "medium" || len(res.DefaultEffortLevels) != 4 {
		t.Fatalf("unexpected default codex info: %+v", res)
	}
}

func TestCodexConfiguredDefault(t *testing.T) {
	t.Parallel()
	res, _ := parseCodexModelsPayload([]codexModelPayload{
		{ID: "astra", IsDefault: true, DefaultReasoningEffort: "high"},
		{ID: "sol", DisplayName: "Sol", DefaultReasoningEffort: "low",
			SupportedReasoningEfforts: []struct {
				ReasoningEffort string `json:"reasoningEffort"`
			}{{ReasoningEffort: "low"}}},
	})
	for _, raw := range []string{`{}`, `{"config":{"model":null}}`, `invalid`} {
		applyCodexConfiguredDefault(&res, []byte(raw))
		if res.DefaultModel != "astra" || !res.Options[0].IsDefault {
			t.Fatalf("missing config changed catalog default: %+v", res)
		}
	}
	applyCodexConfiguredDefault(&res, []byte(`{"config":{"model":"sol"}}`))
	if res.DefaultModel != "sol" || res.DefaultModelLabel != "Sol" || res.DefaultEffort != "low" ||
		len(res.DefaultEffortLevels) != 1 || res.Options[0].IsDefault || !res.Options[1].IsDefault {
		t.Fatalf("configured model did not replace catalog default: %+v", res)
	}
	applyCodexConfiguredDefault(&res, []byte(`{"config":{"model":"custom"}}`))
	if res.DefaultModel != "custom" || res.DefaultModelLabel != "custom" || res.DefaultEffort != "" ||
		len(res.DefaultEffortLevels) != 0 || res.Options[1].IsDefault {
		t.Fatalf("unlisted model inherited catalog metadata: %+v", res)
	}
}

func TestParseAntigravityModelsOutput(t *testing.T) {
	t.Parallel()
	raw := "\r\x1b[32mFetching available models...\x1b[0m\r\n" +
		"gemini-4-neon-high\tGemini 4 Neon (High)\r\n" +
		"claude-opus-5-5-medium   Claude Opus 5.5 (Medium)\r\n" +
		"1.2.3\r\n"
	res, ok := parseAntigravityModelsOutput(raw)
	if !ok {
		t.Fatalf("expected antigravity models output to parse")
	}
	if len(res.Options) != 2 || res.Options[0].ID != "gemini-4-neon-high" || res.Options[1].Label != "Claude Opus 5.5 (Medium)" {
		t.Fatalf("unexpected antigravity options: %+v", res.Options)
	}
	if len(res.DefaultEffortLevels) != 6 || len(res.Options[0].EffortLevels) != 6 {
		t.Fatalf("expected 6 agy effort levels, got %+v", res)
	}
}

func TestParseDevinModelsOutput(t *testing.T) {
	t.Parallel()
	raw := `Available models (2 families)

SWE-2.1 (swe-2.1)
  aliases: swe
  swe-2-1-high    SWE-2.1 High    [262K context, Free]
  swe-2-1-max     SWE-2.1 Max     [262K context, Free]

Claude Opus 5.5 (claude-opus-5.5)
  claude-opus-5-5-high  Claude Opus 5.5 High  [1M context, $4 / 1M Input]
`
	res, ok := parseDevinModelsOutput(raw)
	if !ok {
		t.Fatalf("expected devin models output to parse")
	}
	if len(res.Options) != 3 {
		t.Fatalf("expected 3 devin options, got %+v", res.Options)
	}
	if res.Options[0].Group != "SWE-2.1" || res.Options[0].ID != "swe-2-1-high" || res.Options[0].Description != "262K context, Free" {
		t.Fatalf("unexpected first devin option: %+v", res.Options[0])
	}
	if res.Options[2].Group != "Claude Opus 5.5" || len(res.DefaultEffortLevels) != 0 {
		t.Fatalf("unexpected third devin option or efforts: %+v", res)
	}
}

func TestDetectLocalHarnessesLiveProbeEndToEnd(t *testing.T) {
	binDir := t.TempDir()
	ext := ""
	// Fake agy supporting both `--version` and `models`
	agyScript := `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "2.0.0"
  exit 0
fi
if [ "$1" = "models" ]; then
  printf "gemini-4-neon-high\tGemini 4 Neon (High)\n"
  exit 0
fi
`
	// Fake devin supporting both `--version` and `models`
	devinScript := `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "0.9.1"
  exit 0
fi
if [ "$1" = "models" ]; then
  printf 'Available models (1 families)\n\nSWE-2.1 (swe-2.1)\n  swe-2-1-high  SWE-2.1 High  [262K context, Free]\n'
  exit 0
fi
`
	if goruntime.GOOS == "windows" {
		ext = ".cmd"
		agyScript = "@echo off\r\nif \"%~1\"==\"--version\" goto ver\r\nif \"%~1\"==\"models\" goto mod\r\nexit /b 0\r\n:ver\r\necho 2.0.0\r\nexit /b 0\r\n:mod\r\necho gemini-4-neon-high   Gemini 4 Neon (High)\r\nexit /b 0\r\n"
		devinScript = "@echo off\r\nif \"%~1\"==\"--version\" goto ver\r\nif \"%~1\"==\"models\" goto mod\r\nexit /b 0\r\n:ver\r\necho 0.9.1\r\nexit /b 0\r\n:mod\r\necho Available models (1 families)\r\necho.\r\necho SWE-2.1 (swe-2.1)\r\necho   swe-2-1-high  SWE-2.1 High  [262K context, Free]\r\nexit /b 0\r\n"
	}
	if err := os.WriteFile(filepath.Join(binDir, "agy"+ext), []byte(agyScript), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(binDir, "devin"+ext), []byte(devinScript), 0o755); err != nil {
		t.Fatal(err)
	}

	t.Setenv("PATH", binDir)
	isolateDetectHomeEnv(t, t.TempDir())
	got := DetectLocalHarnesses(context.Background())

	var devinH, agyH DetectedHarness
	for _, h := range got {
		if h.ID == "devin" {
			devinH = h
		}
		if h.ID == "antigravity" {
			agyH = h
		}
	}
	if devinH.ModelsSource != "live" || len(devinH.ModelOptions) != 1 || devinH.ModelOptions[0].ID != "swe-2-1-high" {
		t.Fatalf("expected live devin models, got %+v", devinH)
	}
	if agyH.ModelsSource != "live" || len(agyH.ModelOptions) != 1 || agyH.ModelOptions[0].ID != "gemini-4-neon-high" {
		t.Fatalf("expected live agy models, got %+v", agyH)
	}
}

func TestDetectInstalledAdaptersAndVersionManagerFallbacks(t *testing.T) {
	home := t.TempDir()
	emptyPath := t.TempDir()
	ext := ""
	stub := "#!/bin/sh\n"
	if goruntime.GOOS == "windows" {
		ext = ".cmd"
		stub = "@echo off\r\n"
	}

	// Claude in ~/.local/bin
	localBin := filepath.Join(home, ".local", "bin")
	if err := os.MkdirAll(localBin, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(localBin, "claude"+ext), []byte(stub), 0o755); err != nil {
		t.Fatal(err)
	}

	// Codex in ~/.nvm/versions/node (two versions: v8.17.0 and v22.12.0; v22 must win)
	nvmOld := filepath.Join(home, ".nvm", "versions", "node", "v8.17.0", "bin")
	nvmNew := filepath.Join(home, ".nvm", "versions", "node", "v22.12.0", "bin")
	for _, d := range []string{nvmOld, nvmNew} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(d, "codex"+ext), []byte(stub), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	// DeepSeek DSH in ~/.npm/_npx cache + node in ~/.local/share/mise/shims (minimal PATH has neither)
	miseShims := filepath.Join(home, ".local", "share", "mise", "shims")
	if err := os.MkdirAll(miseShims, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(miseShims, "node"+ext), []byte(stub), 0o755); err != nil {
		t.Fatal(err)
	}
	dshPkgDir := filepath.Join(home, ".npm", "_npx", "abc123", "node_modules", "@deepseek-ai", "dsh")
	if err := os.MkdirAll(filepath.Join(dshPkgDir, "dist"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dshPkgDir, "package.json"), []byte(`{"name":"@deepseek-ai/dsh","bin":{"dsh":"dist/cli.js"}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dshPkgDir, "dist", "cli.js"), []byte("// dsh\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	t.Setenv("PATH", emptyPath)
	isolateDetectHomeEnv(t, home)

	// Verify newest nvm version wins.
	wantCodex := filepath.Join(nvmNew, "codex"+ext)
	if gotCodex, ok := ResolveCLIBinary("codex"); !ok || gotCodex != wantCodex {
		t.Fatalf("expected newest nvm codex %q, got %q (ok=%v)", wantCodex, gotCodex, ok)
	}

	installed := DetectInstalledAdapters()
	want := []string{"claude", "codex", "deepseek"}
	if len(installed) != len(want) {
		t.Fatalf("DetectInstalledAdapters() = %v, want %v", installed, want)
	}
	for i := range want {
		if installed[i] != want[i] {
			t.Fatalf("DetectInstalledAdapters()[%d] = %q, want %q (all=%v)", i, installed[i], want[i], installed)
		}
	}

	// Empty machine must return empty slice (no host leaks).
	isolateDetectHomeEnv(t, t.TempDir())
	if none := DetectInstalledAdapters(); len(none) != 0 {
		t.Fatalf("expected no adapters on blank machine, got %v", none)
	}
}

func TestRunProbeOutputCancelRaceFree(t *testing.T) {
	t.Parallel()
	if goruntime.GOOS == "windows" {
		t.Skip("requires POSIX sh sleep script")
	}
	binDir := t.TempDir()
	slowScript := filepath.Join(binDir, "slow-probe")
	if err := os.WriteFile(slowScript, []byte("#!/bin/sh\necho starting >&2\nsleep 5\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	for i := 0; i < 5; i++ {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
		_, ok := runProbeCombinedOutput(ctx, slowScript)
		cancel()
		if ok {
			t.Fatalf("expected cancelled probe to return ok=false")
		}
	}
}

func TestProbeBinaryVersionNodeScript(t *testing.T) {
	t.Parallel()
	if _, ok := ResolveCLIBinary("node"); !ok {
		return
	}
	script := filepath.Join(t.TempDir(), "zcode.cjs")
	src := "#!/usr/bin/env node\nconsole.log('0.16.9');\n"
	if err := os.WriteFile(script, []byte(src), 0o755); err != nil {
		t.Fatal(err)
	}
	if got := probeBinaryVersion(context.Background(), script); got != "v0.16.9" {
		t.Fatalf("probeBinaryVersion(%q) = %q, want v0.16.9", script, got)
	}
}

func TestDetectReadyAdaptersExcludesLoggedOut(t *testing.T) {
	home := t.TempDir()
	binDir := t.TempDir()
	isolateDetectHomeEnv(t, home)
	t.Setenv("PATH", binDir)
	for _, k := range []string{"DEEPSEEK_API_KEY", "XAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"} {
		t.Setenv(k, "")
	}
	t.Setenv("DSH_HOME", filepath.Join(home, ".dsh"))
	t.Setenv("GROK_HOME", filepath.Join(home, ".grok"))
	t.Setenv("GEMINI_CLI_HOME", filepath.Join(home, ".gemini"))

	ext := ""
	stub := "#!/bin/sh\n"
	if goruntime.GOOS == "windows" {
		ext = ".cmd"
		stub = "@echo off\r\n"
	}
	for _, bin := range []string{"claude", "dsh", "grok", "gemini"} {
		if err := os.WriteFile(filepath.Join(binDir, bin+ext), []byte(stub), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	// Only dsh gets a valid DEEPSEEK_API_KEY; claude returns unknown (conservatively kept);
	// grok and gemini have no credentials (explicitly logged_out -> excluded).
	dshDir := filepath.Join(home, ".dsh")
	if err := os.MkdirAll(dshDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dshDir, ".credentials.yaml"), []byte("version: 1\nrefs:\n  DEEPSEEK_API_KEY: sk-ready\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	ready, installed, unauth := DetectReadyAdapters(context.Background())
	if strings.Join(installed, ",") != "claude,deepseek,grok,gemini" {
		t.Fatalf("installed = %v, want [claude deepseek grok gemini]", installed)
	}
	if strings.Join(ready, ",") != "deepseek,claude" {
		t.Fatalf("ready = %v, want [deepseek claude] (logged_in before unknown)", ready)
	}
	if strings.Join(unauth, ",") != "grok,gemini" {
		t.Fatalf("unauth = %v, want [grok gemini]", unauth)
	}
}

func TestFilterACPErrorStderrStripsMCPStartupNoise(t *testing.T) {
	t.Parallel()
	noisy := strings.Join([]string{
		"[llm-deepseek-account] model listing from https://api.deepseek.com/models loaded 2 model(s), skipped 0 row(s)",
		"chrome-devtools-mcp exposes content of the browser instance to the MCP clients allowing them to inspect,",
		"debug, and modify any data in the browser or DevTools.",
		"Avoid sharing sensitive or personal information that you do not want to share with MCP clients.",
		"Performance tools may send trace URLs to the Google CrUX API to fetch real-user experience data. To disable, run with --no-performance-crux.",
		"[chrome-devtools-mcp] The connecting client did not negotiate the MCP roots capability. Tools that read or write local files will be restricted to the OS temp directory.",
	}, "\n")
	if got := filterACPErrorStderr(noisy); got != "" {
		t.Fatalf("expected all MCP startup noise to be stripped, got %q", got)
	}
	mixed := noisy + "\nfatal: actual crash line"
	if got := filterACPErrorStderr(mixed); got != "fatal: actual crash line" {
		t.Fatalf("expected real error line to be preserved, got %q", got)
	}

	nodeNoise := strings.Join([]string{
		"[ACP] Server started: http://127.0.0.1:59683",
		"(node:50676) Warning: Setting the NODE_TLS_REJECT_UNAUTHORIZED environment variable to '0' makes TLS connections and HTTPS requests insecure by disabling certificate verification.",
		"(Use `node --trace-warnings ...` to show where the warning was created)",
		"error: EPIPE: broken pipe, write",
	}, "\n")
	if got := filterACPErrorStderr(nodeNoise); got != "error: EPIPE: broken pipe, write" {
		t.Fatalf("expected Node TLS warning and ACP startup line to be stripped, got %q", got)
	}
}

func TestACPIsAuthErrorWordBoundary(t *testing.T) {
	t.Parallel()
	if acpIsAuthError(errors.New("Warning: Setting the NODE_TLS_REJECT_UNAUTHORIZED environment variable to '0'")) {
		t.Fatalf("NODE_TLS_REJECT_UNAUTHORIZED must not be classified as auth error")
	}
	if acpIsAuthError(errors.New("tls rejectUnauthorized=false: EPIPE")) {
		t.Fatalf("camelCase rejectUnauthorized must not be classified as auth error")
	}
	for _, msg := range []string{
		"HTTP 401 Unauthorized",
		`{"error":"unauthorized"}`,
		"rpc error: code = Unauthenticated",
		"Authentication required",
		"Not signed in",
	} {
		if !acpIsAuthError(errors.New(msg)) {
			t.Fatalf("expected %q to be classified as auth error", msg)
		}
	}
}

func TestFormatACPTurnErrorReplacesClosedSentinel(t *testing.T) {
	t.Parallel()
	const wantBase = "ACP 子进程未返回回合结束信号即提前退出 (stream closed)"
	stderr := strings.Join([]string{
		"[ACP] Server started: http://127.0.0.1:59683",
		"(node:50676) Warning: Setting the NODE_TLS_REJECT_UNAUTHORIZED environment variable to '0' makes TLS connections and HTTPS requests insecure by disabling certificate verification.",
		"error: EPIPE: broken pipe, write",
	}, "\n")
	got := formatACPTurnError(ErrSteerClosed, stderr)
	want := wantBase + ": error: EPIPE: broken pipe, write"
	if got != want {
		t.Fatalf("formatACPTurnError(ErrSteerClosed, stderr) = %q, want %q", got, want)
	}

	infoStderr := strings.Join([]string{
		"[ACP] Server started: http://127.0.0.1:59683",
		"[info] sessionId=sess-1, parts=1, blocks=0",
	}, "\n")
	infoGot := formatACPTurnError(ErrSteerClosed, infoStderr)
	wantInfo := wantBase + ": [info] sessionId=sess-1, parts=1, blocks=0"
	if infoGot != wantInfo {
		t.Fatalf("formatACPTurnError(ErrSteerClosed, infoStderr) = %q, want %q", infoGot, wantInfo)
	}

	emptyGot := formatACPTurnError(ErrSteerClosed, "[ACP] Server started: http://127.0.0.1:59683")
	if strings.Contains(emptyGot, ErrSteerClosed.Error()) || emptyGot != wantBase {
		t.Fatalf("formatACPTurnError(ErrSteerClosed, noisyOnly) = %q, want %q without steer sentinel", emptyGot, wantBase)
	}
}

func TestResolveCLIBinaryDiscoversNpmrcFnmAndMiseInstalls(t *testing.T) {
	home := t.TempDir()
	isolateDetectHomeEnv(t, home)
	t.Setenv("PATH", t.TempDir())
	t.Setenv("NPM_CONFIG_PREFIX", "")
	t.Setenv("FNM_DIR", "")
	t.Setenv("NVM_HOME", "")
	t.Setenv("NVM_SYMLINK", "")
	t.Setenv("PNPM_HOME", "")

	ext := ""
	stub := "#!/bin/sh\n"
	if goruntime.GOOS == "windows" {
		ext = ".cmd"
		stub = "@echo off\r\n"
	}

	// 1. Custom ~/.npmrc prefix (e.g. D:\nodejs\node_global on Windows or ~/custom-npm on Unix)
	customPrefix := filepath.Join(t.TempDir(), "node_global")
	npmBinDir := filepath.Join(customPrefix, "bin")
	if goruntime.GOOS == "windows" {
		npmBinDir = customPrefix
	}
	if err := os.MkdirAll(npmBinDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(npmBinDir, "codex"+ext), []byte(stub), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".npmrc"), []byte("# comment\nprefix="+customPrefix+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	gotCodex, ok := ResolveCLIBinary("codex")
	wantCodex := filepath.Join(npmBinDir, "codex"+ext)
	if !ok || gotCodex != wantCodex {
		t.Fatalf("expected codex from ~/.npmrc prefix %q, got %q (ok=%v)", wantCodex, gotCodex, ok)
	}

	// 2. fnm node-versions without a default alias
	var fnmBinDir string
	if goruntime.GOOS == "windows" {
		fnmBinDir = filepath.Join(os.Getenv("APPDATA"), "fnm", "node-versions", "v22.14.0", "installation")
	} else {
		fnmBinDir = filepath.Join(home, ".local", "share", "fnm", "node-versions", "v22.14.0", "installation", "bin")
	}
	if err := os.MkdirAll(fnmBinDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fnmBinDir, "gemini"+ext), []byte(stub), 0o755); err != nil {
		t.Fatal(err)
	}
	gotGemini, ok := ResolveCLIBinary("gemini")
	wantGemini := filepath.Join(fnmBinDir, "gemini"+ext)
	if !ok || gotGemini != wantGemini {
		t.Fatalf("expected gemini from fnm node-versions %q, got %q (ok=%v)", wantGemini, gotGemini, ok)
	}

	// 3. mise installs/node without shims
	var miseBinDir string
	if goruntime.GOOS == "windows" {
		miseBinDir = filepath.Join(os.Getenv("LOCALAPPDATA"), "mise", "installs", "node", "24.1.0")
	} else {
		miseBinDir = filepath.Join(home, ".local", "share", "mise", "installs", "node", "24.1.0", "bin")
	}
	if err := os.MkdirAll(miseBinDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(miseBinDir, "pi"+ext), []byte(stub), 0o755); err != nil {
		t.Fatal(err)
	}
	gotPi, ok := ResolveCLIBinary("pi")
	wantPi := filepath.Join(miseBinDir, "pi"+ext)
	if !ok || gotPi != wantPi {
		t.Fatalf("expected pi from mise installs/node %q, got %q (ok=%v)", wantPi, gotPi, ok)
	}
}

func TestOfficialCLIInstallDirs(t *testing.T) {
	home := t.TempDir()
	isolateDetectHomeEnv(t, home)
	stray := t.TempDir()
	t.Setenv("PATH", stray)
	agy := filepath.Join(home, ".local", "bin", "agy")
	if goruntime.GOOS == "windows" {
		agy = filepath.Join(os.Getenv("LOCALAPPDATA"), "agy", "bin", "agy.exe")
		codex := filepath.Join(os.Getenv("LOCALAPPDATA"), "Programs", "OpenAI", "Codex", "bin", "codex.exe")
		if err := os.MkdirAll(filepath.Dir(codex), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(codex, []byte("MZ"), 0755); err != nil {
			t.Fatal(err)
		}
		if got, ok := findBinaryInDirs("codex", collectFallbackBinDirs(home)); !ok || got != codex {
			t.Fatalf("codex resolved to %q", got)
		}
	}
	if err := os.MkdirAll(filepath.Dir(agy), 0755); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{agy, filepath.Join(stray, filepath.Base(agy))} {
		if err := os.WriteFile(path, []byte("stub"), 0755); err != nil {
			t.Fatal(err)
		}
	}
	if got, ok := ResolveCLIBinary("agy"); !ok || got != agy {
		t.Fatalf("agy resolved to %q", got)
	}
}

func TestClaudeVersionedLabel(t *testing.T) {
	t.Parallel()
	for _, c := range []struct{ label, resolved, want string }{
		{"Opus", "claude-opus-5-6", "Opus 5.6"},
		{"Opus", "gateway/claude-opus-5-6[1m]", "Opus 5.6"},
		{"Haiku", "claude-haiku-4-5-20251001", "Haiku 4.5"},
		{"Opus", "claude-opus-4-20250514", "Opus 4"},
		{"Opus (1M context)", "claude-opus-4-6", "Opus 4.6 (1M context)"},
		{"Haiku", "claude-3-5-haiku-20241022", "Haiku 3.5"},
		{"Opus", "claude-3-opus-20240229", "Opus 3"},
		{"Opus 5.5", "claude-opus-5-5", "Opus 5.5"},
		{"Opus 4.5 (custom)", "claude-opus-5-6", "Opus 4.5 (custom)"},
		{"Opus", "devin/swe-2-1[1m]", "Opus"},
		{"Opus", "claude-sonnet-5-6", "Opus"},
		{"Opus", "", "Opus"},
	} {
		if got := claudeVersionedLabel(c.label, c.resolved); got != c.want {
			t.Errorf("claudeVersionedLabel(%q, %q) = %q, want %q", c.label, c.resolved, got, c.want)
		}
	}
}

func TestParseClaudeInitResolvedAlias(t *testing.T) {
	t.Parallel()
	res, ok := parseClaudeInitResponse([]byte(`{"type":"control_response","response":{"subtype":"success","request_id":"clowder-probe-init","response":{"models":[
 {"value":"default","displayName":"Default (recommended)","resolvedModel":"kitcoding-claude/claude-opus-5-5"},
 {"value":"opus","displayName":"Opus 5.5","resolvedModel":"kitcoding-claude/claude-opus-5-5"},
 {"value":"auto/claude-opus-5-5[1m]","displayName":"Claude Opus 5.5 · routing group","resolvedModel":"auto/claude-opus-5-5"}
 ]}}}`))
	if !ok || len(res.Options) != 2 || res.DefaultModelLabel != "Opus 5.5" || res.Options[0].ResolvedModel != "kitcoding-claude/claude-opus-5-5" || res.Options[1].ResolvedModel != "auto/claude-opus-5-5" {
		t.Fatalf("unexpected alias mapping: %+v", res)
	}
}
