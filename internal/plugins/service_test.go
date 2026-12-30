package plugins

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestHelperPluginServiceProcess runs as a cross-platform managed child process for service tests.
func TestHelperPluginServiceProcess(t *testing.T) {
	if os.Getenv("CLOWDER_TEST_PLUGIN_SERVICE") != "1" {
		return
	}
	marker := os.Getenv("CLOWDER_TEST_MARKER_FILE")
	apiURL := os.Getenv("CLOWDER_API_URL")
	settingsFile := os.Getenv("CLOWDER_PLUGIN_SETTINGS_FILE")
	stateDir := os.Getenv("CLOWDER_PLUGIN_STATE_DIR")
	payload := fmt.Sprintf("pid=%d\napi=%s\nsettings=%s\nstate=%s\n", os.Getpid(), apiURL, settingsFile, stateDir)
	if marker != "" {
		_ = os.WriteFile(marker, []byte(payload), 0o600)
	}
	fmt.Println(`{"clowderServiceStatus":{"state":"running","message":"connected 1/1"}}`)
	_, _ = io.Copy(io.Discard, os.Stdin)
	if marker != "" {
		_ = os.WriteFile(marker+".stopped", []byte("graceful"), 0o600)
	}
	os.Exit(0)
}

func waitForCondition(t *testing.T, timeout time.Duration, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("condition not met within %s", timeout)
}

func TestPluginServiceLifecycleAndListAgentSettings(t *testing.T) {
	t.Parallel()
	pluginsDir := t.TempDir()
	pluginDir := filepath.Join(pluginsDir, "channel-bridge")
	if err := os.MkdirAll(pluginDir, 0o755); err != nil {
		t.Fatal(err)
	}
	markerFile := filepath.Join(t.TempDir(), "svc.marker")

	manifest := Manifest{
		SchemaVersion: ExtensionSchemaVer,
		ID:            "channel-bridge",
		Version:       "1.0.0",
		Name:          "Channel Bridge",
		Kind:          "extension",
		Service: &ServiceSpec{
			Command: []string{os.Args[0], "-test.run=^TestHelperPluginServiceProcess$"},
			Env: map[string]string{
				"CLOWDER_TEST_PLUGIN_SERVICE": "1",
				"CLOWDER_TEST_MARKER_FILE":    markerFile,
			},
			StopTimeoutSeconds: 5,
		},
		Settings: []SettingFieldSpec{
			{Key: "owner", Label: "Owner", Type: "text", Required: true},
			{
				Key:       "bots",
				Label:     "Bots",
				ItemLabel: "Bot",
				Type:      "list",
				Required:  true,
				ItemFields: []SettingFieldSpec{
					{Key: "name", Label: "Name", Type: "text", Required: true},
					{Key: "agentId", Label: "Agent", Type: "agent"},
					{Key: "token", Label: "Token", Type: "secret", Required: true},
					{Key: "enabled", Label: "Enabled", Type: "boolean", Default: true},
				},
			},
		},
	}
	raw, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pluginDir, ManifestFileName), raw, 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(pluginsDir, nil)
	mgr.SetBundledDirs()
	mgr.Reload()
	t.Cleanup(mgr.StopServices)

	mgr.StartServices(ServiceRuntimeEnv{APIURL: "http://127.0.0.1:3030", DataPath: filepath.Join(pluginsDir, "clowder.db")})

	// Missing required settings: service stays stopped with pending message.
	list, _ := mgr.ListSnapshot()
	if len(list) != 1 || !list[0].HasService || list[0].Service == nil || list[0].Service.State != "stopped" {
		t.Fatalf("expected stopped pending service, got %+v", list)
	}

	// Save valid settings with list + agent + secret.
	snap, _, err := mgr.SaveSettings(context.Background(), "channel-bridge", SaveSettingsRequest{
		Values: map[string]any{
			"owner": "alice",
			"bots": []any{
				map[string]any{
					"_id":     "bot1",
					"name":    "Gateway",
					"agentId": "codex",
					"token":   "super-secret-1234",
					"enabled": true,
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("SaveSettings failed: %v", err)
	}
	if snap.Secrets["bots.bot1.token"] != "••••1234" {
		t.Fatalf("expected redacted list item secret, got %+v", snap.Secrets)
	}

	// Service starts, receives host env, and reports stdout JSON status.
	waitForCondition(t, 5*time.Second, func() bool {
		cur, _ := mgr.ListSnapshot()
		return len(cur) == 1 && cur[0].Service != nil && cur[0].Service.State == "running" && cur[0].Service.Message == "connected 1/1"
	})
	markerData, err := os.ReadFile(markerFile)
	if err != nil {
		t.Fatalf("marker file missing: %v", err)
	}
	if !strings.Contains(string(markerData), "api=http://127.0.0.1:3030") {
		t.Fatalf("expected CLOWDER_API_URL in marker, got %q", string(markerData))
	}
	firstPID := 0
	if cur, _ := mgr.ListSnapshot(); len(cur) == 1 && cur[0].Service != nil {
		firstPID = cur[0].Service.PID
	}

	// Re-saving without re-entering secret preserves the stored list item secret and restarts the service.
	snap2, _, err := mgr.SaveSettings(context.Background(), "channel-bridge", SaveSettingsRequest{
		Values: map[string]any{
			"owner": "alice-updated",
			"bots": []any{
				map[string]any{
					"_id":     "bot1",
					"name":    "Gateway",
					"agentId": "codex",
					"token":   "",
					"enabled": true,
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("second SaveSettings failed: %v", err)
	}
	if snap2.Secrets["bots.bot1.token"] != "••••1234" {
		t.Fatalf("expected preserved list item secret, got %+v", snap2.Secrets)
	}
	waitForCondition(t, 5*time.Second, func() bool {
		cur, _ := mgr.ListSnapshot()
		return len(cur) == 1 && cur[0].Service != nil && cur[0].Service.State == "running" && cur[0].Service.PID != 0 && cur[0].Service.PID != firstPID
	})

	// Clearing a required list item secret is rejected.
	if _, _, err := mgr.SaveSettings(context.Background(), "channel-bridge", SaveSettingsRequest{
		Values: map[string]any{
			"owner": "alice-updated",
			"bots": []any{
				map[string]any{"_id": "bot1", "name": "Gateway", "agentId": "codex", "token": ""},
			},
		},
		ClearSecrets: []string{"bots.bot1.token"},
	}); err == nil {
		t.Fatal("expected error when clearing required list secret")
	}

	// StopServices gracefully shuts down via stdin EOF well before stopTimeout.
	stopStart := time.Now()
	mgr.StopServices()
	if elapsed := time.Since(stopStart); elapsed > 2*time.Second {
		t.Fatalf("expected fast graceful stop via stdin EOF, took %s", elapsed)
	}
	stoppedBytes, err := os.ReadFile(markerFile + ".stopped")
	if err != nil || string(stoppedBytes) != "graceful" {
		t.Fatalf("expected graceful stop marker, err=%v data=%q", err, string(stoppedBytes))
	}
}
