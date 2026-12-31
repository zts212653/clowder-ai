package plugins

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

const viewRequestTestHook = `
import { spawn } from "node:child_process";
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (buf += c));
process.stdin.on("end", () => {
  const { action, payload } = JSON.parse(buf);
  const data = payload.data || {};
  if (data.hang) return void setTimeout(() => {}, 60000);
  if (data.stray) {
    console.error("x".repeat(20000));
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { detached: true, stdio: "inherit" });
    child.unref();
    return void console.log(JSON.stringify({ ok: true, result: child.pid }));
  }
  if (data.fail) return void console.log(JSON.stringify({ ok: false, error: data.fail }));
  const env = ["CLOWDER_API_URL", "CLOWDER_DATA_PATH", "CLOWDER_BIN"].map((k) => process.env[k]);
  if (action === "test") return void console.log(JSON.stringify({ ok: true, result: { message: env.join(" ") } }));
  const result = data.fill ? "x".repeat(data.fill) : { action, data, settings: payload.settings, env };
  console.log(JSON.stringify({ ok: true, result }));
});
`

func newViewRequestManager(t *testing.T, actions string) *Manager {
	t.Helper()
	pluginsDir := filepath.Join(t.TempDir(), "plugins")
	dir := filepath.Join(pluginsDir, "reader")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	manifest := `{"schemaVersion": 2, "id": "reader", "name": "Reader", "version": "1.0.0", "kind": "extension",
  "settings": [{"key": "folder", "label": "Folder", "type": "text", "default": "notes"}],
  "hook": {"command": ["node", "hook.mjs"], "actions": [` + actions + `]}}`
	for name, body := range map[string]string{ManifestFileName: manifest, "hook.mjs": viewRequestTestHook} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	mgr := NewManager(pluginsDir, nil)
	mgr.SetBundledDirs()
	mgr.Reload()
	return mgr
}

func TestViewRequestRunsOnlyTheDeclaredHookWithHostContext(t *testing.T) {
	t.Parallel()
	mgr := newViewRequestManager(t, `"view_request", "test", "uninstall"`)
	t.Cleanup(mgr.StopServices)
	mgr.StartServices(ServiceRuntimeEnv{APIURL: "http://127.0.0.1:3999", DataPath: "/data/clowder.db", CLIBin: "/bin/clowder"})
	ctx := context.Background()

	raw, err := mgr.ViewRequest(ctx, "reader", json.RawMessage(`{"action":"uninstall","n":1}`))
	if err != nil {
		t.Fatal(err)
	}
	var got struct {
		Action   string         `json:"action"`
		Data     map[string]any `json:"data"`
		Settings map[string]any `json:"settings"`
		Env      []string       `json:"env"`
	}
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatal(err)
	}
	if got.Action != "view_request" || got.Data["action"] != "uninstall" || got.Settings["folder"] != "notes" {
		t.Fatalf("page data must stay data: %s", raw)
	}
	const wantEnv = "http://127.0.0.1:3999 /data/clowder.db /bin/clowder"
	if strings.Join(got.Env, " ") != wantEnv {
		t.Fatalf("hook env = %v", got.Env)
	}
	if res, err := mgr.TestSettings(ctx, "reader", SaveSettingsRequest{}); err != nil || res.Message != wantEnv {
		t.Fatalf("settings hooks share the same env: %+v %v", res, err)
	}

	if _, err := mgr.ViewRequest(ctx, "reader", json.RawMessage(`{"fail":"磁盘满了"}`)); err == nil || err.Error() != "磁盘满了" {
		t.Fatalf("hook error should reach the page unchanged, got %v", err)
	}
	if raw, err := mgr.ViewRequest(ctx, "reader", json.RawMessage(`{"fill":1000000}`)); err != nil || len(raw) != 1000002 {
		t.Fatalf("large reply within the cap: len=%d err=%v", len(raw), err)
	}
	if _, err := mgr.ViewRequest(ctx, "reader", json.RawMessage(`{"fill":1100000}`)); err == nil || !strings.Contains(err.Error(), "1048576") {
		t.Fatalf("oversized reply must be refused, got %v", err)
	}

	if _, err := mgr.SetEnabledContext(ctx, "reader", false); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.ViewRequest(ctx, "reader", nil); err == nil {
		t.Fatal("a disabled plugin must not run")
	}
	if _, err := newViewRequestManager(t, `"install"`).ViewRequest(ctx, "reader", nil); err == nil {
		t.Fatal("a manifest without view_request must not run")
	}
}

func TestViewRequestCapsConcurrencyAndTime(t *testing.T) {
	t.Parallel()
	mgr := newViewRequestManager(t, `"view_request"`)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, maxViewRequests)
	for range maxViewRequests {
		go func() {
			_, err := mgr.ViewRequest(ctx, "reader", json.RawMessage(`{"hang":true}`))
			done <- err
		}()
	}
	waitForCondition(t, 5*time.Second, func() bool {
		mgr.viewMu.Lock()
		defer mgr.viewMu.Unlock()
		return mgr.viewRequests["reader"] == maxViewRequests
	})
	if _, err := mgr.ViewRequest(ctx, "reader", nil); !errors.Is(err, ErrViewRequestBusy) {
		t.Fatalf("request beyond the cap: %v", err)
	}
	cancel()
	for range maxViewRequests {
		if err := <-done; err == nil {
			t.Fatal("cancelled request reported success")
		}
	}
	if _, err := mgr.ViewRequest(context.Background(), "reader", nil); err != nil {
		t.Fatalf("slots must be released, got %v", err)
	}

	// A background child that keeps the pipes open must not hold the request, or its slot, until it exits.
	start := time.Now()
	raw, err := mgr.ViewRequest(context.Background(), "reader", json.RawMessage(`{"stray":true}`))
	if pid, convErr := strconv.Atoi(string(raw)); convErr == nil {
		if child, findErr := os.FindProcess(pid); findErr == nil {
			t.Cleanup(func() { _ = child.Kill() })
		}
	}
	if err != nil || time.Since(start) > 10*time.Second {
		t.Fatalf("stray child held the request for %s: %v", time.Since(start), err)
	}

	for seconds, want := range map[int]time.Duration{0: defaultHookTimeout, 30: 30 * time.Second, 600: maxViewRequestTimeout} {
		if got := viewRequestTimeout(&HookSpec{TimeoutSeconds: seconds}); got != want {
			t.Fatalf("timeoutSeconds=%d: got %s want %s", seconds, got, want)
		}
	}
}
