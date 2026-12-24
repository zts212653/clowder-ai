package library

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func setupDisabledLibraryMCP(t *testing.T, srv MCPServer) (home string, m *Manager) {
	t.Helper()
	home = t.TempDir()
	m = NewManager(filepath.Join(home, ".clowder-l", "library"), Options{HomeDir: home, DisablePATH: true})
	m.mu.Lock()
	lib := &Library{MCP: []MCPServer{srv}}
	if err := m.saveLocked(lib); err != nil {
		m.mu.Unlock()
		t.Fatal(err)
	}
	m.mu.Unlock()
	return home, m
}

func findObsSource(t *testing.T, view View, name, agentID string) MCPObservationSource {
	t.Helper()
	for _, o := range view.McpObservations {
		if o.Name != name {
			continue
		}
		for _, s := range o.Sources {
			if s.AgentID == agentID || slices.Contains(s.Agents, agentID) {
				return s
			}
		}
	}
	t.Fatalf("observation source (%s, %s) not found in %+v", name, agentID, view.McpObservations)
	return MCPObservationSource{}
}

func TestDisableExternalMCPBackupAndVerify(t *testing.T) {
	home, m := setupDisabledLibraryMCP(t, MCPServer{
		Name:      "foo-memory",
		Disabled:  true,
		Transport: "stdio",
		Command:   "node",
		Args:      []string{"old-server.js"},
	})
	claudePath := filepath.Join(home, ".claude.json")
	orig := map[string]any{
		"mcpServers": map[string]any{
			"foo-memory": map[string]any{
				"type":    "stdio",
				"command": "npx",
				"args":    []string{"-y", "different-foo-memory"},
			},
			"github": map[string]any{
				"type":    "stdio",
				"command": "npx",
				"args":    []string{"-y", "@modelcontextprotocol/server-github"},
				"env": map[string]string{
					"GITHUB_TOKEN": "ghp_keep_me_verbatim",
					"API_KEY":      "${API_KEY}",
				},
			},
		},
	}
	origBytes, err := json.MarshalIndent(orig, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(claudePath, origBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	view, err := m.View()
	if err != nil {
		t.Fatal(err)
	}
	src := findObsSource(t, view, "foo-memory", "claude")
	if !src.Different {
		t.Fatalf("expected external_differs_from_library flag on source, got %+v", src)
	}
	if src.Fingerprint == "" {
		t.Fatalf("expected non-empty aggregate fingerprint, got %+v", src)
	}

	res, err := m.DisableExternalMCP("foo-memory", "claude", src.Fingerprint)
	if err != nil {
		t.Fatalf("DisableExternalMCP failed: %v", err)
	}
	if len(res.BackupPaths) != 1 {
		t.Fatalf("expected 1 backup path, got %+v", res.BackupPaths)
	}
	bkpBytes, err := os.ReadFile(res.BackupPaths[0])
	if err != nil {
		t.Fatalf("backup unreadable: %v", err)
	}
	if !bytes.Equal(bkpBytes, origBytes) {
		t.Fatalf("backup bytes differ from original")
	}
	if len(res.Verifications) != 1 || res.Verifications[0].ObservedAfter {
		t.Fatalf("expected ObservedAfter=false verification, got %+v", res.Verifications)
	}

	afterBytes, err := os.ReadFile(claudePath)
	if err != nil {
		t.Fatal(err)
	}
	var after map[string]any
	if err := json.Unmarshal(afterBytes, &after); err != nil {
		t.Fatal(err)
	}
	servers := after["mcpServers"].(map[string]any)
	if _, exists := servers["foo-memory"]; exists {
		t.Fatalf("foo-memory should be removed from %s", claudePath)
	}
	gh := servers["github"].(map[string]any)
	env := gh["env"].(map[string]any)
	if env["GITHUB_TOKEN"] != "ghp_keep_me_verbatim" || env["API_KEY"] != "${API_KEY}" {
		t.Fatalf("unrelated server env was altered: %+v", env)
	}

	// Library record must remain disabled:true.
	viewAfter, err := m.View()
	if err != nil {
		t.Fatal(err)
	}
	foundLib := false
	for _, s := range viewAfter.MCP {
		if s.Name == "foo-memory" {
			foundLib = true
			if !s.Disabled {
				t.Fatalf("expected library foo-memory to stay disabled:true")
			}
		}
	}
	if !foundLib {
		t.Fatalf("library foo-memory record disappeared")
	}
}

func TestDisableExternalMCPParseIncompleteZeroWrite(t *testing.T) {
	home, m := setupDisabledLibraryMCP(t, MCPServer{
		Name:      "foo-memory",
		Disabled:  true,
		Transport: "stdio",
		Command:   "node",
	})
	codexPath := filepath.Join(home, ".codex", "config.toml")
	if err := os.MkdirAll(filepath.Dir(codexPath), 0o755); err != nil {
		t.Fatal(err)
	}
	orig := []byte("[mcp_servers.foo-memory]\ncommand = \"node\"\nargs = [1]\n")
	if err := os.WriteFile(codexPath, orig, 0o600); err != nil {
		t.Fatal(err)
	}

	_, err := m.DisableExternalMCP("foo-memory", "codex", "s_0000000000000000")
	if !errors.Is(err, ErrExternalParseIncomplete) {
		t.Fatalf("expected ErrExternalParseIncomplete, got %v", err)
	}
	after, err := os.ReadFile(codexPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(orig, after) {
		t.Fatalf("file was modified on parse incomplete error")
	}
}

func TestDisableExternalMCPPhase1BackupFailureZeroWrite(t *testing.T) {
	home, m := setupDisabledLibraryMCP(t, MCPServer{
		Name:      "foo-memory",
		Disabled:  true,
		Transport: "stdio",
		Command:   "node",
	})
	profiles := []string{"acp", "desktop"}
	dshYAML := `- insert:
    - id: external-foo-memory
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: "foo-memory"
        transport: "stdio"
        command: "node"
        args: ["foo.js"]
`
	var paths []string
	for _, prof := range profiles {
		p := filepath.Join(home, ".dsh", "profiles", prof, "cordis.patch.yml")
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(dshYAML), 0o600); err != nil {
			t.Fatal(err)
		}
		paths = append(paths, p)
	}
	view, err := m.View()
	if err != nil {
		t.Fatal(err)
	}
	src := findObsSource(t, view, "foo-memory", "dsh")

	// Force Phase 1 backup failure on the 2nd DSH profile.
	calls := 0
	res, err := m.disableExternalMCP("foo-memory", "dsh", src.Fingerprint, func(root, agentID, p string) (string, error) {
		calls++
		if calls == 2 {
			return "", errors.New("simulated disk full")
		}
		return backupConfigFileInto(root, agentID, p)
	})
	if !errors.Is(err, ErrExternalBackupFailed) {
		t.Fatalf("expected ErrExternalBackupFailed, got %v", err)
	}
	if len(res.BackupPaths) != 1 || len(res.Verifications) != 0 {
		t.Fatalf("expected 1 backup and 0 removals on Phase 1 failure, got %+v", res)
	}
	for _, p := range paths {
		after, rerr := os.ReadFile(p)
		if rerr != nil {
			t.Fatal(rerr)
		}
		if string(after) != dshYAML {
			t.Fatalf("Phase 1 backup failure must leave %s untouched", p)
		}
	}
}

func TestMCPObservationMarksBuiltinFlag(t *testing.T) {
	home, m := setupDisabledLibraryMCP(t, MCPServer{
		Name:      "clowder-memory",
		Disabled:  true,
		Transport: "stdio",
		Command:   filepath.Join(t.TempDir(), "clowder.exe"),
		Args:      []string{"mcp", "memory"},
	})
	_ = home
	view, err := m.View()
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, o := range view.McpObservations {
		if o.Name == "clowder-memory" {
			found = true
			if !o.Builtin {
				t.Fatalf("expected clowder-memory observation to have Builtin=true, got %+v", o)
			}
		}
	}
	if !found {
		t.Fatalf("clowder-memory observation missing from %+v", view.McpObservations)
	}
}

func TestDisableExternalMCPHashConflict409(t *testing.T) {
	home, m := setupDisabledLibraryMCP(t, MCPServer{
		Name:      "bar-artifacts",
		Disabled:  true,
		Transport: "stdio",
		Command:   "node",
	})
	claudePath := filepath.Join(home, ".claude.json")
	orig := []byte(`{"mcpServers":{"bar-artifacts":{"type":"stdio","command":"node","args":["a.js"]}}}`)
	if err := os.WriteFile(claudePath, orig, 0o600); err != nil {
		t.Fatal(err)
	}

	_, err := m.DisableExternalMCP("bar-artifacts", "claude", "s_0000000000000000")
	if !errors.Is(err, ErrExternalConflict) {
		t.Fatalf("expected ErrExternalConflict, got %v", err)
	}
	after, err := os.ReadFile(claudePath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(orig, after) {
		t.Fatalf("file was modified on 409 conflict")
	}
}

func TestDisableExternalMCPRejectsBuiltinUnregisteredAndEnabled(t *testing.T) {
	home, m := setupDisabledLibraryMCP(t, MCPServer{
		Name:      "enabled-srv",
		Disabled:  false,
		Transport: "stdio",
		Command:   "node",
	})
	claudePath := filepath.Join(home, ".claude.json")
	if err := os.WriteFile(claudePath, []byte(`{"mcpServers":{"enabled-srv":{"command":"node"},"unreg":{"command":"node"}}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := m.DisableExternalMCP("clowder-memory", "claude", "s_0"); err == nil || !strings.Contains(err.Error(), "built-in") {
		t.Fatalf("expected built-in rejection, got %v", err)
	}
	if _, err := m.DisableExternalMCP("unreg", "claude", "s_0"); err == nil || !strings.Contains(err.Error(), "not registered") {
		t.Fatalf("expected unregistered rejection, got %v", err)
	}
	if _, err := m.DisableExternalMCP("enabled-srv", "claude", "s_0"); err == nil || !strings.Contains(err.Error(), "must be disabled") {
		t.Fatalf("expected enabled rejection, got %v", err)
	}
}

func TestDisableExternalMCPDshProfiles(t *testing.T) {
	home, m := setupDisabledLibraryMCP(t, MCPServer{
		Name:      "foo-memory",
		Disabled:  true,
		Transport: "stdio",
		Command:   "node",
	})
	profiles := []string{"acp", "desktop", "headless", "web"}
	dshYAML := `- insert:
    - id: external-foo-memory
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: "foo-memory"
        transport: "stdio"
        command: "node"
        args: ["foo.js"]
    - id: keep-github
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: "github"
        transport: "stdio"
        command: "npx"
        args: ["-y", "github"]
`
	var paths []string
	for _, prof := range profiles {
		p := filepath.Join(home, ".dsh", "profiles", prof, "cordis.patch.yml")
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(dshYAML), 0o600); err != nil {
			t.Fatal(err)
		}
		paths = append(paths, p)
	}

	// Verify observation aggregates all 4 DSH profile paths into one source.
	view, err := m.View()
	if err != nil {
		t.Fatal(err)
	}
	src := findObsSource(t, view, "foo-memory", "dsh")
	if len(src.ConfigPaths) < 4 {
		t.Fatalf("expected all 4 DSH profile paths in source, got %+v", src.ConfigPaths)
	}

	// Verify cache deep-clone isolates Sources slice mutations.
	view.McpObservations[0].Sources[0].ConfigPaths[0] = "mutated"
	view2, err := m.View()
	if err != nil {
		t.Fatal(err)
	}
	src2 := findObsSource(t, view2, "foo-memory", "dsh")
	if src2.ConfigPaths[0] == "mutated" {
		t.Fatalf("cache clone leaked Sources mutation across View calls")
	}

	res, err := m.DisableExternalMCP("foo-memory", "dsh", src2.Fingerprint)
	if err != nil {
		t.Fatalf("DisableExternalMCP(dsh) failed: %v", err)
	}
	if len(res.BackupPaths) != 4 {
		t.Fatalf("expected 4 unique backups for DSH profiles, got %+v", res.BackupPaths)
	}
	if len(res.Verifications) != 4 {
		t.Fatalf("expected 4 readback verifications, got %+v", res.Verifications)
	}
	for _, v := range res.Verifications {
		if v.ObservedAfter {
			t.Fatalf("expected foo-memory removed from %s, got %+v", v.Path, v)
		}
	}
	for _, p := range paths {
		raw, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		text := string(raw)
		if strings.Contains(text, "foo-memory") {
			t.Fatalf("foo-memory still present in %s:\n%s", p, text)
		}
		if !strings.Contains(text, "keep-github") {
			t.Fatalf("unrelated keep-github removed from %s:\n%s", p, text)
		}
	}
}
