package library

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestMCPRouterSyncModesAndRestore(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(t.TempDir(), "library")

	// Create Claude and Codex config dirs so DetectTargets marks both installed.
	claudeCfg := filepath.Join(home, ".claude.json")
	codexDir := filepath.Join(home, ".codex")
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(codexDir, 0o755); err != nil {
		t.Fatal(err)
	}
	// Seed a user-owned foreign entry in Claude to verify router sync never touches it.
	if err := os.WriteFile(claudeCfg, []byte(`{"mcpServers":{"user-own":{"command":"my-tool"}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(codexDir, "config.toml"), []byte(""), 0o600); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	mgr.SetClowderBin("/usr/local/bin/clowder")

	// Reject reserved name clowder-router
	if _, err := mgr.UpsertMCP(MCPServer{Name: RouterEntryName, Transport: "stdio", Command: "echo"}); err == nil {
		t.Fatalf("expected error for reserved name %q", RouterEntryName)
	}

	// Add 3 servers: browser (defaults to direct), web-search (router), ipaduse (router)
	for _, srv := range []MCPServer{
		{Name: "clowder-browser", Transport: "stdio", Command: "clowder", Args: []string{"mcp", "browser"}, AllAgents: true},
		{Name: "clowder-web-search", Transport: "stdio", Command: "clowder", Args: []string{"mcp", "web-search"}, AllAgents: true},
		{Name: "ipaduse", Transport: "stdio", Command: "/Applications/ipaduse", Args: []string{"mcp"}, AllAgents: true},
	} {
		if _, err := mgr.UpsertMCP(srv); err != nil {
			t.Fatalf("upsert %s: %v", srv.Name, err)
		}
	}

	readClaudeKeys := func() map[string]map[string]any {
		raw, err := os.ReadFile(claudeCfg)
		if err != nil {
			t.Fatalf("read claude.json: %v", err)
		}
		var doc struct {
			MCPServers map[string]map[string]any `json:"mcpServers"`
		}
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatalf("unmarshal claude.json: %v", err)
		}
		return doc.MCPServers
	}

	// 1. Router OFF: all 3 + user-own exist directly in Claude.
	keys := readClaudeKeys()
	for _, want := range []string{"user-own", "clowder-browser", "clowder-web-search", "ipaduse"} {
		if _, ok := keys[want]; !ok {
			t.Fatalf("router off: missing %s in claude.json: %v", want, keys)
		}
	}
	if _, ok := keys[RouterEntryName]; ok {
		t.Fatalf("router off: unexpected %s", RouterEntryName)
	}

	// 2. Turn Router ON: web-search & ipaduse collapse into clowder-router; browser stays direct; user-own untouched.
	if _, err := mgr.SetMCPRouter(true); err != nil {
		t.Fatalf("SetMCPRouter(true): %v", err)
	}
	keys = readClaudeKeys()
	if _, ok := keys[RouterEntryName]; !ok {
		t.Fatalf("router on: expected %s in claude.json: %v", RouterEntryName, keys)
	}
	if _, ok := keys["clowder-browser"]; !ok {
		t.Fatalf("router on: expected clowder-browser to default to direct: %v", keys)
	}
	if _, ok := keys["user-own"]; !ok {
		t.Fatalf("router on: foreign entry user-own must be preserved")
	}
	for _, removed := range []string{"clowder-web-search", "ipaduse"} {
		if _, ok := keys[removed]; ok {
			t.Fatalf("router on: %s should have been folded into router: %v", removed, keys)
		}
	}
	// Verify Codex TOML also received clowder-router and browser, not ipaduse.
	codexRaw, err := os.ReadFile(filepath.Join(codexDir, "config.toml"))
	if err != nil {
		t.Fatalf("read codex config.toml: %v", err)
	}
	codexText := string(codexRaw)
	if !strings.Contains(codexText, "[mcp_servers.clowder-router]") || !strings.Contains(codexText, "[mcp_servers.clowder-browser]") {
		t.Fatalf("codex missing expected router/browser sections:\n%s", codexText)
	}
	if strings.Contains(codexText, "[mcp_servers.ipaduse]") {
		t.Fatalf("codex should not have direct ipaduse when router is on:\n%s", codexText)
	}

	// 3. Switch ipaduse to direct -> appears alongside clowder-router.
	if _, err := mgr.SetMCPRouterServerMode("ipaduse", RouteModeDirect); err != nil {
		t.Fatalf("SetMCPRouterServerMode: %v", err)
	}
	keys = readClaudeKeys()
	if _, ok := keys["ipaduse"]; !ok {
		t.Fatalf("expected ipaduse to be direct now: %v", keys)
	}
	if _, ok := keys[RouterEntryName]; !ok {
		t.Fatalf("expected clowder-router still present for clowder-web-search: %v", keys)
	}

	// 4. Switch Claude agent mode to direct -> removes clowder-router from Claude and restores clowder-web-search, while Codex stays routed.
	if _, err := mgr.SetMCPRouterAgentMode("claude", AgentRouterModeDirect); err != nil {
		t.Fatalf("SetMCPRouterAgentMode: %v", err)
	}
	keys = readClaudeKeys()
	if _, ok := keys[RouterEntryName]; ok {
		t.Fatalf("claude direct: clowder-router should be removed: %v", keys)
	}
	if _, ok := keys["clowder-web-search"]; !ok {
		t.Fatalf("claude direct: clowder-web-search should be restored: %v", keys)
	}
	snap, err := mgr.RouterSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	if got := snap.RoutedServersForAgent("claude"); len(got) != 0 {
		t.Fatalf("claude direct: expected 0 routed servers, got %+v", got)
	}
	codexRouted := snap.RoutedServersForAgent("codex")
	if len(codexRouted) != 1 || codexRouted[0].Name != "clowder-web-search" {
		t.Fatalf("codex routed servers unexpected: %+v", codexRouted)
	}

	// 5. Reset agent modes & turn Router OFF -> restores clean direct state everywhere.
	if _, err := mgr.ResetMCPRouterAgentModes(); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.SetMCPRouter(false); err != nil {
		t.Fatal(err)
	}
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	if view.MCPRouter.Enabled {
		t.Fatalf("expected router disabled in view")
	}
	if view.MCPRouter.Agents["claude"] != AgentRouterModePassthrough || view.MCPRouter.Agents["codex"] != AgentRouterModeOnDemand {
		t.Fatalf("unexpected default modes in view: %+v", view.MCPRouter.Agents)
	}
	for _, d := range view.DiscoveredMCP {
		if d.Name == RouterEntryName {
			t.Fatalf("clowder-router must never appear in DiscoveredMCP")
		}
	}
	keys = readClaudeKeys()
	for _, want := range []string{"user-own", "clowder-browser", "clowder-web-search", "ipaduse"} {
		if _, ok := keys[want]; !ok {
			t.Fatalf("after router off: missing %s", want)
		}
	}
	if _, ok := keys[RouterEntryName]; ok {
		t.Fatalf("after router off: clowder-router should be removed")
	}
	// Ensure applied list no longer contains clowder-router
	for _, ti := range view.Targets {
		if slices.Contains(ti.AppliedMCP, RouterEntryName) {
			t.Fatalf("target %s still has %s in AppliedMCP", ti.ID, RouterEntryName)
		}
	}
}
