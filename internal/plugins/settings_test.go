package plugins

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"
)

func TestManifestSettingsValidation(t *testing.T) {
	t.Parallel()
	valid := Manifest{
		SchemaVersion: ExtensionSchemaVer,
		ID:            "relay-ext",
		Name:          "Relay Ext",
		Version:       "1.0.0",
		Kind:          "extension",
		Settings: []SettingFieldSpec{
			{Key: "server", Label: "中继地址", Type: "text", Required: true, Monospace: true},
			{Key: "token", Label: "鉴权 Token", Type: "secret", Required: true},
			{Key: "mode", Label: "模式", Type: "select", Default: "auto", Options: []SettingOptionSpec{
				{Value: "auto", Label: "自动"},
				{Value: "codex"},
			}},
			{Key: "debug", Label: "调试", Type: "boolean", Default: false},
		},
		Hook: &HookSpec{
			Command: []string{"node", "hook.mjs"},
			Actions: []string{"configure", "test"},
		},
	}
	if err := valid.Validate(); err != nil {
		t.Fatalf("expected valid settings manifest, got error: %v", err)
	}
	if valid.Hook == nil {
		t.Fatalf("expected extension hook with configure/test actions to be preserved")
	}
	if valid.Settings[2].Options[1].Label != "codex" {
		t.Fatalf("expected empty select option label to default to value, got %q", valid.Settings[2].Options[1].Label)
	}

	cases := []struct {
		name string
		f    SettingFieldSpec
	}{
		{"invalid key", SettingFieldSpec{Key: "1bad", Label: "A", Type: "text"}},
		{"empty label", SettingFieldSpec{Key: "a", Label: "  ", Type: "text"}},
		{"unknown type", SettingFieldSpec{Key: "a", Label: "A", Type: "number"}},
		{"secret default forbidden", SettingFieldSpec{Key: "tok", Label: "Tok", Type: "secret", Default: "abc"}},
		{"bool non-bool default", SettingFieldSpec{Key: "flag", Label: "Flag", Type: "boolean", Default: "true"}},
		{"select missing options", SettingFieldSpec{Key: "mode", Label: "Mode", Type: "select"}},
		{"select bad default", SettingFieldSpec{Key: "mode", Label: "Mode", Type: "select", Default: "nope", Options: []SettingOptionSpec{{Value: "a"}}}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m := Manifest{
				SchemaVersion: ExtensionSchemaVer,
				ID:            "bad-ext",
				Name:          "Bad",
				Kind:          "extension",
				Settings:      []SettingFieldSpec{tc.f},
			}
			if err := m.Validate(); err == nil {
				t.Fatalf("expected validation error for case %q", tc.name)
			}
		})
	}
}

func TestPluginSettingsLifecycleRedactionAndHooks(t *testing.T) {
	t.Parallel()
	if _, err := exec.LookPath("node"); err != nil {
		t.Fatalf("node is required for plugin settings hook test: %v", err)
	}

	root := t.TempDir()
	pluginsDir := filepath.Join(root, "plugins")
	srcDir := filepath.Join(root, "src-relay")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		t.Fatal(err)
	}
	logFile := filepath.Join(root, "hook-log.jsonl")
	hookJS := `
import fs from "node:fs";
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", c => buf += c);
process.stdin.on("end", () => {
  const req = JSON.parse(buf || "{}");
  const logPath = ` + "`" + strings.ReplaceAll(logFile, `\`, `\\`) + "`" + `;
  fs.appendFileSync(logPath, JSON.stringify({ action: req.action, payload: req.payload }) + "\n");
  const s = (req.payload && req.payload.settings) || {};
  if (req.action === "configure" && s.relay_server === "https://reject.local") {
    console.log(JSON.stringify({ ok: false, error: "rejected by configure hook" }));
    return;
  }
  if (req.action === "test") {
    if (s.relay_auth_token === "bad-token") {
      console.log(JSON.stringify({ ok: true, result: { ok: false, message: "401 unauthorized" } }));
      return;
    }
    console.log(JSON.stringify({ ok: true, result: { ok: true, message: "relay ok (" + s.relay_server + ")" } }));
    return;
  }
  console.log(JSON.stringify({ ok: true }));
});
`
	if err := os.WriteFile(filepath.Join(srcDir, "hook.mjs"), []byte(hookJS), 0o644); err != nil {
		t.Fatal(err)
	}
	mf := `{
  "schemaVersion": 2,
  "id": "proxy-mock",
  "name": "Proxy Mock",
  "version": "0.1.0",
  "kind": "extension",
  "settings": [
    { "key": "relay_server", "label": "中继地址", "type": "text", "required": true, "monospace": true },
    { "key": "relay_auth_token", "label": "鉴权 Token", "type": "secret", "required": true, "monospace": true },
    { "key": "clients", "label": "客户端", "type": "select", "default": "auto", "options": [
      { "value": "auto", "label": "自动" },
      { "value": "codex", "label": "仅 Codex" }
    ]},
    { "key": "disable_delta", "label": "关闭增量", "type": "boolean", "default": false }
  ],
  "hook": {
    "command": ["node", "hook.mjs"],
    "timeoutSeconds": 15,
    "actions": ["install", "configure", "test", "enable", "disable", "uninstall"]
  }
}`
	if err := os.WriteFile(filepath.Join(srcDir, ManifestFileName), []byte(mf), 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(pluginsDir, nil)
	if _, err := mgr.Install(context.Background(), InstallRequest{Source: srcDir}); err != nil {
		t.Fatalf("install failed: %v", err)
	}

	// Initially missing required settings.
	list := mgr.List()
	if len(list) != 1 || list[0].ID != "proxy-mock" {
		t.Fatalf("unexpected plugin list: %+v", list)
	}
	if list[0].SettingsConfigured == nil || *list[0].SettingsConfigured || len(list[0].SettingsMissing) != 2 || !list[0].CanTestSettings {
		t.Fatalf("unexpected initial settings metadata: %+v", list[0])
	}

	// Missing required field blocks SaveSettings and TestSettings.
	if _, _, err := mgr.SaveSettings(context.Background(), "proxy-mock", SaveSettingsRequest{
		Values: map[string]any{"relay_server": "https://relay.example.com"},
	}); err == nil {
		t.Fatal("expected SaveSettings to reject missing required secret")
	}
	if _, err := mgr.TestSettings(context.Background(), "proxy-mock", SaveSettingsRequest{
		Values: map[string]any{"relay_server": "https://relay.example.com"},
	}); err == nil {
		t.Fatal("expected TestSettings to reject missing required secret")
	}

	// TestSettings against unsaved draft works without persisting.
	testRes, err := mgr.TestSettings(context.Background(), "proxy-mock", SaveSettingsRequest{
		Values: map[string]any{
			"relay_server":     "https://draft.example.com",
			"relay_auth_token": "secret-123456",
		},
	})
	if err != nil || !testRes.OK || !strings.Contains(testRes.Message, "https://draft.example.com") {
		t.Fatalf("unexpected draft TestSettings result: res=%+v err=%v", testRes, err)
	}
	if _, err := os.Stat(mgr.settingsFilePath("proxy-mock")); !os.IsNotExist(err) {
		t.Fatalf("TestSettings must not write settings file to disk")
	}

	// SaveSettings persists 0600 file and returns redacted snapshot.
	snap, info, err := mgr.SaveSettings(context.Background(), "proxy-mock", SaveSettingsRequest{
		Values: map[string]any{
			"relay_server":     "https://relay.example.com",
			"relay_auth_token": "tok-super-secret-9d4c",
			"clients":          "codex",
			"disable_delta":    true,
		},
	})
	if err != nil {
		t.Fatalf("SaveSettings failed: %v", err)
	}
	if !snap.Configured || info.SettingsConfigured == nil || !*info.SettingsConfigured {
		t.Fatalf("expected configured=true after save, snap=%+v info=%+v", snap, info)
	}
	if snap.Values["relay_auth_token"] != "" {
		t.Fatalf("secret plaintext leaked in snapshot values: %v", snap.Values["relay_auth_token"])
	}
	if snap.Secrets["relay_auth_token"] != "••••9d4c" {
		t.Fatalf("unexpected secret mask: %q", snap.Secrets["relay_auth_token"])
	}
	if goruntime.GOOS != "windows" {
		st, err := os.Stat(mgr.settingsFilePath("proxy-mock"))
		if err != nil {
			t.Fatalf("settings file missing: %v", err)
		}
		if st.Mode().Perm() != 0o600 {
			t.Fatalf("expected settings file mode 0600, got %o", st.Mode().Perm())
		}
	}

	// Hidden .settings dir must not be scanned as a plugin on Reload.
	reloaded := mgr.Reload()
	if len(reloaded) != 1 || reloaded[0].ID != "proxy-mock" || reloaded[0].SettingsConfigured == nil || !*reloaded[0].SettingsConfigured {
		t.Fatalf("unexpected reload list after saving settings: %+v", reloaded)
	}

	// Leaving secret blank preserves existing secret value.
	snap2, _, err := mgr.SaveSettings(context.Background(), "proxy-mock", SaveSettingsRequest{
		Values: map[string]any{
			"relay_server":     "https://relay2.example.com",
			"relay_auth_token": "",
		},
	})
	if err != nil {
		t.Fatalf("SaveSettings preserving secret failed: %v", err)
	}
	if snap2.Secrets["relay_auth_token"] != "••••9d4c" {
		t.Fatalf("expected existing secret preserved, got %q", snap2.Secrets["relay_auth_token"])
	}

	// Failed configure hook must NOT overwrite previously saved config.
	if _, _, err := mgr.SaveSettings(context.Background(), "proxy-mock", SaveSettingsRequest{
		Values: map[string]any{
			"relay_server": "https://reject.local",
		},
	}); err == nil {
		t.Fatal("expected configure hook rejection")
	}
	afterReject, err := mgr.GetSettings("proxy-mock")
	if err != nil || afterReject.Values["relay_server"] != "https://relay2.example.com" {
		t.Fatalf("failed configure hook corrupted saved settings: %+v err=%v", afterReject, err)
	}

	// ClearSecrets clears stored secret and triggers required check.
	if _, _, err := mgr.SaveSettings(context.Background(), "proxy-mock", SaveSettingsRequest{
		Values:       map[string]any{"relay_server": "https://relay2.example.com"},
		ClearSecrets: []string{"relay_auth_token"},
	}); err == nil {
		t.Fatal("expected clearing required secret to fail validation")
	}

	// Toggle off/on invokes disable/enable hooks with settings payload.
	if _, err := mgr.SetEnabledContext(context.Background(), "proxy-mock", false); err != nil {
		t.Fatalf("disable failed: %v", err)
	}
	if _, err := mgr.SetEnabledContext(context.Background(), "proxy-mock", true); err != nil {
		t.Fatalf("enable failed: %v", err)
	}

	// RemoveContext cleans up stored settings file.
	if err := mgr.RemoveContext(context.Background(), "proxy-mock"); err != nil {
		t.Fatalf("remove failed: %v", err)
	}
	if _, err := os.Stat(mgr.settingsFilePath("proxy-mock")); !os.IsNotExist(err) {
		t.Fatalf("expected settings file to be removed on plugin uninstall")
	}

	// Verify hook log captured configure, test, disable, enable, uninstall with real secret.
	rawLog, err := os.ReadFile(logFile)
	if err != nil {
		t.Fatalf("read hook log: %v", err)
	}
	seenActions := map[string]bool{}
	for _, line := range strings.Split(strings.TrimSpace(string(rawLog)), "\n") {
		var entry struct {
			Action  string         `json:"action"`
			Payload map[string]any `json:"payload"`
		}
		if err := json.Unmarshal([]byte(line), &entry); err == nil {
			seenActions[entry.Action] = true
		}
	}
	for _, want := range []string{"install", "configure", "test", "disable", "enable", "uninstall"} {
		if !seenActions[want] {
			t.Fatalf("expected hook action %q in log, got %v", want, seenActions)
		}
	}
}
