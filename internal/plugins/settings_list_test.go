package plugins

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestPluginListAndAgentSettingsSecretRetention(t *testing.T) {
	t.Parallel()
	pluginsDir := t.TempDir()
	pluginDir := filepath.Join(pluginsDir, "list-demo")
	if err := os.MkdirAll(pluginDir, 0o755); err != nil {
		t.Fatal(err)
	}
	manifest := Manifest{
		SchemaVersion: ExtensionSchemaVer,
		ID:            "list-demo",
		Version:       "1.0.0",
		Name:          "List Demo",
		Kind:          "extension",
		Settings: []SettingFieldSpec{
			{
				Key: "bots", Label: "Bots", ItemLabel: "Bot", Type: "list", Required: true,
				ItemFields: []SettingFieldSpec{
					{Key: "name", Label: "Name", Type: "text", Required: true},
					{Key: "agentId", Label: "Agent", Type: "agent"},
					{Key: "token", Label: "Token", Type: "secret", Required: true},
					{Key: "enabled", Label: "Enabled", Type: "boolean", Default: true},
				},
			},
		},
	}
	raw, _ := json.MarshalIndent(manifest, "", "  ")
	if err := os.WriteFile(filepath.Join(pluginDir, ManifestFileName), raw, 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(pluginsDir, nil)
	mgr.SetBundledDirs()
	mgr.Reload()

	snap, _, err := mgr.SaveSettings(context.Background(), "list-demo", SaveSettingsRequest{
		Values: map[string]any{
			"bots": []any{
				map[string]any{"_id": "b1", "name": "Gateway", "agentId": "codex", "token": "secret-token-9876", "enabled": true},
			},
		},
	})
	if err != nil {
		t.Fatalf("SaveSettings failed: %v", err)
	}
	if snap.Secrets["bots.b1.token"] != "••••9876" {
		t.Fatalf("expected masked item secret, got %+v", snap.Secrets)
	}

	// Re-saving with empty secret preserves stored secret.
	snap2, _, err := mgr.SaveSettings(context.Background(), "list-demo", SaveSettingsRequest{
		Values: map[string]any{
			"bots": []any{
				map[string]any{"_id": "b1", "name": "Gateway Renamed", "agentId": "claude", "token": "", "enabled": true},
			},
		},
	})
	if err != nil {
		t.Fatalf("second SaveSettings failed: %v", err)
	}
	if snap2.Secrets["bots.b1.token"] != "••••9876" {
		t.Fatalf("expected preserved item secret, got %+v", snap2.Secrets)
	}

	// Clearing required item secret must fail validation.
	if _, _, err := mgr.SaveSettings(context.Background(), "list-demo", SaveSettingsRequest{
		Values: map[string]any{
			"bots": []any{map[string]any{"_id": "b1", "name": "Gateway", "agentId": "claude", "token": ""}},
		},
		ClearSecrets: []string{"bots.b1.token"},
	}); err == nil {
		t.Fatal("expected error when clearing required list item secret")
	}
}
