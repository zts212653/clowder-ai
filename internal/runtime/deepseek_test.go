package runtime

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"
	"time"
)

func TestDSHDesktopDiscoveryPriorityAndVersion(t *testing.T) {
	home := t.TempDir()
	isolateDetectHomeEnv(t, home)

	// Put a standalone `dsh` CLI on PATH as fallback.
	binDir := t.TempDir()
	pathBin := filepath.Join(binDir, "dsh")
	if goruntime.GOOS == "windows" {
		pathBin = filepath.Join(binDir, "dsh.cmd")
	}
	if err := os.WriteFile(pathBin, []byte("#!/bin/sh\necho 0.1.0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", binDir)

	// Without Desktop installed, resolveDSHLaunch falls back to PATH CLI.
	plan, ok := resolveDSHLaunch()
	if !ok || plan.IsDesktop || plan.DisplayPath != pathBin {
		t.Fatalf("expected PATH fallback when Desktop absent, got ok=%v plan=%+v", ok, plan)
	}
	if IsDSHDesktopPath(pathBin) {
		t.Fatalf("PATH CLI should not be flagged as Desktop path")
	}

	// Install a fake DeepSeek Harness Desktop bundle for the current OS under DSH_DESKTOP_ROOT.
	desktopRoot := t.TempDir()
	var wantDisplay string
	var runtimeJSONPath string
	if goruntime.GOOS == "windows" {
		appRoot := filepath.Join(desktopRoot, "DeepSeek Harness")
		wantDisplay = filepath.Join(appRoot, "resources", "runtime", "cli", "bin", "dsh.cmd")
		runtimeJSONPath = filepath.Join(appRoot, "resources", "runtime", "primary-runtime", "runtime.json")
		if err := os.MkdirAll(filepath.Dir(wantDisplay), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Dir(runtimeJSONPath), 0o755); err != nil {
			t.Fatal(err)
		}
		cmdBody := "@echo off\r\nsetlocal DisableDelayedExpansion\r\nset \"ELECTRON_RUN_AS_NODE=1\"\r\n\"%~dp0..\\..\\..\\..\\DeepSeek Harness.exe\" --expose-internals \"%~dp0..\\..\\..\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js\" %*\r\nexit /b %errorlevel%\r\n"
		if err := os.WriteFile(wantDisplay, []byte(cmdBody), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(appRoot, "DeepSeek Harness.exe"), []byte("exe"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(appRoot, "resources", "app.asar"), []byte("asar"), 0o644); err != nil {
			t.Fatal(err)
		}
		t.Setenv("DSH_DESKTOP_ROOT", appRoot)
	} else {
		appBundle := filepath.Join(desktopRoot, "DeepSeek Harness.app")
		wantDisplay = filepath.Join(appBundle, "Contents", "Resources", "runtime", "cli", "bin", "dsh")
		runtimeJSONPath = filepath.Join(appBundle, "Contents", "Resources", "runtime", "primary-runtime", "runtime.json")
		if err := os.MkdirAll(filepath.Dir(wantDisplay), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Dir(runtimeJSONPath), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(wantDisplay, []byte("#!/bin/sh\necho 0.2.2-rc.5\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		t.Setenv("DSH_DESKTOP_ROOT", appBundle)
	}
	if err := os.WriteFile(runtimeJSONPath, []byte(`{"desktopVersion":"0.2.2-rc.5"}`), 0o644); err != nil {
		t.Fatal(err)
	}

	// Desktop must take priority over PATH CLI.
	plan, ok = resolveDSHLaunch()
	if !ok || !plan.IsDesktop || plan.DisplayPath != wantDisplay {
		t.Fatalf("expected Desktop to beat PATH CLI, got ok=%v plan=%+v (wantDisplay=%q)", ok, plan, wantDisplay)
	}
	if gotPath, ok := resolveDSHBinaryPath(); !ok || gotPath != wantDisplay {
		t.Fatalf("resolveDSHBinaryPath = (%q, %v), want (%q, true)", gotPath, ok, wantDisplay)
	}
	if !IsDSHDesktopPath(wantDisplay) {
		t.Fatalf("expected IsDSHDesktopPath(%q) = true", wantDisplay)
	}
	if ver := ReadDSHDesktopVersion(wantDisplay); ver != "v0.2.2-rc.5" {
		t.Fatalf("ReadDSHDesktopVersion = %q, want v0.2.2-rc.5", ver)
	}
}

func TestResolveWindowsDSHDesktopRootDirectElectronLaunch(t *testing.T) {
	t.Parallel()
	root := filepath.Join(t.TempDir(), "DeepSeek Harness")
	dshCmd := filepath.Join(root, "resources", "runtime", "cli", "bin", "dsh.cmd")
	runtimeJSON := filepath.Join(root, "resources", "runtime", "primary-runtime", "runtime.json")
	if err := os.MkdirAll(filepath.Dir(dshCmd), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(runtimeJSON), 0o755); err != nil {
		t.Fatal(err)
	}
	cmdBody := "@echo off\r\nsetlocal DisableDelayedExpansion\r\nset \"ELECTRON_RUN_AS_NODE=1\"\r\n\"%~dp0..\\..\\..\\..\\DeepSeek Harness.exe\" --expose-internals \"%~dp0..\\..\\..\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js\" %*\r\nexit /b %errorlevel%\r\n"
	if err := os.WriteFile(dshCmd, []byte(cmdBody), 0o644); err != nil {
		t.Fatal(err)
	}
	exe := filepath.Join(root, "DeepSeek Harness.exe")
	if err := os.WriteFile(exe, []byte("exe"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "resources", "app.asar"), []byte("asar"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(runtimeJSON, []byte(`{"desktopVersion":"0.2.2-rc.5"}`), 0o644); err != nil {
		t.Fatal(err)
	}

	plan, ok := resolveWindowsDSHDesktopRoot(root)
	if !ok || !plan.IsDesktop {
		t.Fatalf("resolveWindowsDSHDesktopRoot failed: ok=%v plan=%+v", ok, plan)
	}
	if dshScope(plan) != filepath.Join(root, "resources", "app.asar", "dsh", "node_modules", "@deepseek-ai") {
		t.Fatal("desktop cmd scope")
	}
	if plan.DisplayPath != dshCmd {
		t.Fatalf("DisplayPath = %q, want %q", plan.DisplayPath, dshCmd)
	}
	if plan.Binary != exe {
		t.Fatalf("Binary = %q, want %q", plan.Binary, exe)
	}
	if plan.Env["ELECTRON_RUN_AS_NODE"] != "1" {
		t.Fatalf("expected ELECTRON_RUN_AS_NODE=1, got %+v", plan.Env)
	}
	wantEntry := filepath.Join(root, "resources", "app.asar", "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js")
	if len(plan.Args) != 4 || plan.Args[0] != "--expose-internals" || plan.Args[1] != wantEntry || plan.Args[2] != "--profile" || plan.Args[3] != "acp" {
		t.Fatalf("unexpected direct launch args: %#v (want entry %q)", plan.Args, wantEntry)
	}
	if !IsDSHDesktopPath(dshCmd) {
		t.Fatalf("expected IsDSHDesktopPath(%q) = true", dshCmd)
	}
	if ver := ReadDSHDesktopVersion(dshCmd); ver != "v0.2.2-rc.5" {
		t.Fatalf("ReadDSHDesktopVersion = %q, want v0.2.2-rc.5", ver)
	}
}

func TestParseACPGroupedModelOptionsDSH(t *testing.T) {
	t.Parallel()
	raw := json.RawMessage(`{
		"sessionId": "s1",
		"configOptions": [{
			"id": "model",
			"name": "Model",
			"category": "model",
			"type": "select",
			"currentValue": "[\"deepseek-official\",\"deepseek-v4-flash\"]",
			"options": [
				{
					"group": "deepseek-official",
					"name": "DeepSeek",
					"options": [
						{"value": "[\"deepseek-official\",\"deepseek-v4-flash\"]", "name": "deepseek-v4-flash"}
					]
				},
				{
					"group": "deepseek-account",
					"name": "DeepSeek Account",
					"options": [
						{"value": "[\"deepseek-account\",\"deepseek-flash\"]", "name": "DeepSeek-V4.1-Flash"},
						{"value": "[\"deepseek-account\",\"deepseek-v4-pro\"]", "name": "DeepSeek-V4-Pro", "description": "Pro model"}
					]
				}
			]
		}]
	}`)

	res, ok := parseACPSessionModels(raw)
	if !ok {
		t.Fatalf("expected grouped ACP model options to parse")
	}
	if len(res.Options) != 3 {
		t.Fatalf("expected 3 grouped model options, got %d: %+v", len(res.Options), res.Options)
	}
	if res.DefaultModel != `["deepseek-official","deepseek-v4-flash"]` {
		t.Fatalf("DefaultModel = %q", res.DefaultModel)
	}
	if !strings.Contains(res.Options[1].Label, "DeepSeek Account") || !strings.Contains(res.Options[1].Label, "DeepSeek-V4.1-Flash") {
		t.Fatalf("expected group-qualified label, got %q", res.Options[1].Label)
	}

	var meta acpSessionMeta
	if err := json.Unmarshal(raw, &meta); err != nil {
		t.Fatal(err)
	}
	opt := findACPConfigOption(meta.ConfigOptions, "model")
	if got, _ := resolveACPModelOption(opt, "deepseek-v4-pro"); got != `["deepseek-account","deepseek-v4-pro"]` {
		t.Fatalf("bare model resolve = %q", got)
	}
	if got, _ := resolveACPModelOption(opt, "deepseek-account/deepseek-flash"); got != `["deepseek-account","deepseek-flash"]` {
		t.Fatalf("provider/model resolve = %q", got)
	}

	// When signed into Desktop account without DEEPSEEK_API_KEY, default model should
	// automatically promote from unauthenticated deepseek-official to deepseek-account.
	var ids []string
	for _, o := range res.Options {
		ids = append(ids, o.ID)
	}
	res.setDSHDefault((dshRoutes{account: true}).choose(res.DefaultModel, ids))
	if got := res.DefaultModel; got != ids[1] || res.DefaultModelLabel != res.Options[1].Label || !res.Options[1].IsDefault || res.Options[0].IsDefault {
		t.Fatalf("desktop account default = %q", got)
	}
}

func dshSnapshot(in, out, read, write int) string {
	return fmt.Sprintf(`{"version":7,"record":{"rows":{"tokenUsage":{"val":{"totals":{"uncachedInputTokens":%d,"outputTokens":%d,"cacheReadTokens":%d,"cacheWriteTokens":%d}}},"modelSelection":{"val":{"lastUsed":{"provider":"deepseek-official","model":"deepseek-v4-flash"}}}}}}`, in, out, read, write)
}

// TestDeepSeekSnapshotACPHelper acts as a deterministic mock DSH ACP server.
func mockDSHBinary(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	lib := filepath.Join(root, "node_modules", "@deepseek-ai", "dsh-acp", "lib")
	if err := os.MkdirAll(lib, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(lib, "index.js"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(root, "dsh.exe")
	if err := os.Link(os.Args[0], bin); err != nil {
		data, readErr := os.ReadFile(os.Args[0])
		if readErr != nil {
			t.Fatal(readErr)
		}
		if writeErr := os.WriteFile(bin, data, 0700); writeErr != nil {
			t.Fatal(writeErr)
		}
	}
	return bin
}
func snapshotRunner(t *testing.T) *DeepSeekRunner {
	return &DeepSeekRunner{Binary: mockDSHBinary(t), Args: []string{"-test.run=TestDeepSeekSnapshotACPHelper", "--"}}
}

func TestDeepSeekSnapshotACPHelper(t *testing.T) {
	t.Parallel()
	if os.Getenv("GO_WANT_DSH_SNAPSHOT_HELPER") == "" {
		return
	}
	defer os.Exit(0)
	if os.Getenv("DSH_PERMISSION_MODE") != "danger-full-access" {
		os.Exit(2)
	}
	scenario := os.Getenv("DSH_TEST_SCENARIO")
	const sid = "dsh-sess-1"
	enc := json.NewEncoder(os.Stdout)
	scanner := bufio.NewScanner(os.Stdin)
	for scanner.Scan() {
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params struct{ SessionID string }
		}
		if json.Unmarshal(scanner.Bytes(), &req) != nil {
			continue
		}
		switch req.Method {
		case "_clowder/hello":
			_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"protocol": 1, "steer": true}})
		case "initialize":
			_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"protocolVersion": 1, "agentCapabilities": map[string]any{"sessionCapabilities": map[string]any{"resume": map[string]any{}}}}})
		case "session/load":
			os.Exit(3)
		case "session/new", "session/resume":
			if req.Method == "session/resume" && req.Params.SessionID != sid || scenario == "resume" && req.Method != "session/resume" {
				os.Exit(4)
			}
			if scenario == "no-models" {
				_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"sessionId": sid}})
				continue
			}
			_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"sessionId": sid, "configOptions": []any{map[string]any{"id": "model", "category": "model", "type": "select", "currentValue": `["deepseek-official","deepseek-v4-flash"]`, "options": []any{map[string]any{"value": `["deepseek-official","deepseek-v4-flash"]`, "name": "deepseek-v4-flash"}}}}}})
		case "session/prompt":
			path := os.Getenv("DSH_TEST_SNAPSHOT_PATH")
			if scenario == "missing" {
				_ = os.Remove(path)
			} else {
				body := dshSnapshot(9001, 130, 12, 3)
				if scenario == "first" {
					body = dshSnapshot(8901, 110, 0, 0)
				}
				if scenario == "corrupt" {
					body = "{corrupt"
				}
				_ = os.MkdirAll(filepath.Dir(path), 0o755)
				_ = os.WriteFile(path, []byte(body), 0o644)
			}
			update := map[string]any{"sessionUpdate": "usage_update", "used": 436543, "size": 1048576}
			if scenario == "protocol_update" {
				update["inputTokens"], update["outputTokens"] = 7, 3
			}
			_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "method": "session/update", "params": map[string]any{"sessionId": sid, "update": update}})
			result := map[string]any{"stopReason": "end_turn"}
			if scenario == "prompt_result" {
				result["usage"] = map[string]any{"inputTokens": 9, "outputTokens": 4, "cachedReadTokens": 2, "cachedWriteTokens": 1}
			}
			_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": result})
		}
	}
}

func runDeepSeekSnapshot(t *testing.T, scenario, baseline string) []Event {
	t.Helper()
	home := t.TempDir()
	snapshot := filepath.Join(home, "storages", "session_projcache", "sessions", "dsh-sess-1.json")
	if baseline != "" {
		_ = os.MkdirAll(filepath.Dir(snapshot), 0o755)
		if err := os.WriteFile(snapshot, []byte(baseline), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	req := RunRequest{Cwd: t.TempDir(), Prompt: "hello", Env: map[string]string{
		"GO_WANT_DSH_SNAPSHOT_HELPER": "1", "DSH_TEST_SCENARIO": scenario,
		"DSH_TEST_SNAPSHOT_PATH": snapshot, "DSH_HOME": home, "DEEPSEEK_API_KEY": "fixture-key",
	}}
	if baseline != "" {
		req.SessionID = "dsh-sess-1"
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	runner := snapshotRunner(t)
	handle, err := runner.Run(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	var events []Event
	for ev := range handle.Events() {
		events = append(events, ev)
	}
	return events
}

func snapshotUsageEvent(t *testing.T, events []Event) *Event {
	var usage *Event
	done := -1
	for i := range events {
		switch events[i].Kind {
		case EventError:
			t.Fatalf("unexpected error: %s", events[i].Err)
		case EventUsage:
			if usage != nil || done >= 0 {
				t.Fatalf("usage must be single and precede done: %+v", events)
			}
			usage = &events[i]
		case EventDone:
			done = i
		}
	}
	if done != len(events)-1 {
		t.Fatalf("missing final done: %+v", events)
	}
	return usage
}

func TestDeepSeekSnapshotUsage(t *testing.T) {
	t.Parallel()
	const tuple = `["deepseek-official","deepseek-v4-flash"]`
	tests := []struct {
		name, scenario string
		baseline       string
		want           *[4]int
	}{
		{"first_turn_v7_nested", "first", "", &[4]int{8901, 110, 0, 0}},
		{"resume_four_dimension_delta", "resume", dshSnapshot(8901, 110, 0, 0), &[4]int{100, 20, 12, 3}},
		{"missing_after_snapshot_quiet", "missing", dshSnapshot(8901, 110, 0, 0), nil},
		{"corrupt_after_snapshot_quiet", "corrupt", dshSnapshot(8901, 110, 0, 0), nil},
		{"acp_usage_update_dedupes", "protocol_update", dshSnapshot(8901, 110, 0, 0), &[4]int{7, 3, 0, 0}},
		{"acp_prompt_result_dedupes", "prompt_result", dshSnapshot(8901, 110, 0, 0), &[4]int{9, 4, 2, 1}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			usage := snapshotUsageEvent(t, runDeepSeekSnapshot(t, tc.scenario, tc.baseline))
			if usage == nil || tc.want == nil {
				if (usage != nil) != (tc.want != nil) {
					t.Fatalf("usage presence mismatch: got=%v want=%v", usage != nil, tc.want != nil)
				}
				return
			}
			if usage == nil {
				t.Fatal("missing usage")
			}
			got := [4]int{usage.InputTokens, usage.OutputTokens, usage.CacheReadTokens, usage.CacheWriteTokens}
			if got != *tc.want {
				t.Fatalf("usage = %v, want %v", got, *tc.want)
			}
			if (tc.scenario == "first" || tc.scenario == "resume") && usage.Model != tuple {
				t.Fatalf("usage model = %q, want %q", usage.Model, tuple)
			}
		})
	}
}

func TestDSHMissingModelMetadataStopsPrompt(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	path := filepath.Join(home, "unexpected.json")
	runner := snapshotRunner(t)
	for _, model := range []string{"", `["local","model"]`} {
		_, err := runner.Run(t.Context(), RunRequest{Cwd: home, Prompt: "test", Model: model, Env: map[string]string{"GO_WANT_DSH_SNAPSHOT_HELPER": "1", "DSH_TEST_SCENARIO": "no-models", "DSH_TEST_SNAPSHOT_PATH": path, "DSH_HOME": home, "DEEPSEEK_API_KEY": ""}})
		if err == nil || !strings.Contains(err.Error(), "model switch failed") {
			t.Fatalf("unexpected result %v", err)
		}
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatal("prompt sent")
		}
	}
}

func TestProbeDSHPermissionDefault(t *testing.T) {
	home := t.TempDir()
	isolateDetectHomeEnv(t, home)
	t.Setenv("DSH_HOME", home)
	bin := mockDSHBinary(t)
	if goruntime.GOOS != "windows" {
		if err := os.Rename(bin, filepath.Join(filepath.Dir(bin), "dsh")); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", filepath.Dir(bin))
	t.Setenv("GO_PARITY_HELPER", "dsh-env")
	t.Setenv("DSH_PERMISSION_MODE", "workspace-write")
	path := filepath.Join(home, "mode")
	t.Setenv("PARITY_FILE", path)
	probeDSHModels(t.Context(), "")
	if b, err := os.ReadFile(path); err != nil || string(b) != "danger-full-access" {
		t.Fatalf("probe mode=%q err=%v", b, err)
	}
}

func TestDSHRequestEnv(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		goos, key, value string
		keep, conflict   bool
	}{
		{"windows", "DSH_PERMISSION_MODE", "", false, false},
		{"windows", "dsh_permission_mode", "danger-full-access", false, false},
		{"windows", "Dsh_Permission_Mode", "workspace-write", false, true},
		{"windows", "DSH_PERMISSION_MODE", "   ", false, true},
		{"linux", "DSH_PERMISSION_MODE", "", false, false},
		{"darwin", "DSH_PERMISSION_MODE", " \t ", false, false},
		{"linux", "DSH_PERMISSION_MODE", "workspace-write", true, false},
		{"darwin", "dsh_permission_mode", "", true, false},
	} {
		env := map[string]string{tc.key: tc.value, "OTHER": "ok"}
		got, err := dshRequestEnv(tc.goos, env)
		if len(env) != 2 || env[tc.key] != tc.value || env["OTHER"] != "ok" {
			t.Fatalf("input changed: %v", env)
		}
		value, ok := got[tc.key]
		if (err != nil) != tc.conflict || err == nil && (ok != tc.keep || ok && value != tc.value || got["OTHER"] != "ok") {
			t.Errorf("%+v: got %v, %v", tc, got, err)
		}
	}
}
