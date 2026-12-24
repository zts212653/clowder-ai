package library

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSyncPluginResourcesLifecycleAndOwnership(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	// Make claude target look installed so skills and MCP servers actually sync.
	claudeDir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(claudeDir, 0o755); err != nil {
		t.Fatal(err)
	}

	libDir := filepath.Join(home, ".clowder-l", "library")
	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	routerNotifies := 0
	mgr.SetRouterHooks(func() { routerNotifies++ }, nil)

	// Seed a user-owned skill and user-owned MCP server that plugins must never overwrite.
	userSkillSrc := filepath.Join(t.TempDir(), "user-own")
	if err := os.MkdirAll(userSkillSrc, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(userSkillSrc, "SKILL.md"), []byte("---\nname: user-own\ndescription: User original\n---\n# Original\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, _, err := mgr.ImportSkills(t.Context(), userSkillSrc, nil, true); err != nil {
		t.Fatalf("import user skill: %v", err)
	}
	if _, err := mgr.UpsertMCP(MCPServer{
		Name:      "user-mcp",
		Transport: "stdio",
		Command:   "my-user-mcp",
		AllAgents: true,
	}); err != nil {
		t.Fatalf("upsert user mcp: %v", err)
	}
	routerNotifies = 0

	// Prepare bundled plugin skills: one new ("octo") and one colliding with "user-own".
	pluginRoot := t.TempDir()
	octoSkillSrc := filepath.Join(pluginRoot, "octo")
	collideSrc := filepath.Join(pluginRoot, "user-own")
	for _, d := range []string{octoSkillSrc, collideSrc} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(octoSkillSrc, "SKILL.md"), []byte("---\nname: octo\ndescription: Octo v1\n---\n# v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(collideSrc, "SKILL.md"), []byte("---\nname: user-own\ndescription: Plugin hijack\n---\n# Hijack\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	desired := PluginBundledResources{
		Skills: []PluginBundledSkill{
			{PluginID: "octo", Name: "octo", Dir: octoSkillSrc},
			{PluginID: "octo", Name: "user-own", Dir: collideSrc},
		},
		MCPServers: []PluginBundledMCP{
			{
				PluginID:  "octo",
				Name:      "octo-mcp",
				Transport: "stdio",
				Command:   "octo-mcp",
				Args:      []string{"--stdio"},
				Env:       map[string]string{"MODE": "v1"},
				Note:      "Octo v1 MCP",
			},
			{
				PluginID:  "octo",
				Name:      "user-mcp",
				Transport: "stdio",
				Command:   "hijacked-mcp",
			},
		},
	}

	// 1. Install plugin skills + MCP in one atomic pass.
	res, err := mgr.SyncPluginResources(desired)
	if err != nil {
		t.Fatalf("SyncPluginResources install: %v", err)
	}
	if res.Changed == 0 || routerNotifies != 1 {
		t.Fatalf("expected sync change and 1 router notify, got changed=%d notifies=%d", res.Changed, routerNotifies)
	}

	// Verify skill & MCP synced to Claude; user-owned items untouched.
	claudeOctoSkill := filepath.Join(claudeDir, "skills", "octo")
	if _, err := os.Lstat(claudeOctoSkill); err != nil {
		t.Fatalf("expected octo skill synced to claude: %v", err)
	}
	claudeMCP := readClaudeMCPServers(t, home)
	if _, ok := claudeMCP["octo-mcp"]; !ok {
		t.Fatalf("expected octo-mcp synced to ~/.claude.json, got %+v", claudeMCP)
	}
	if cmd := claudeMCP["user-mcp"]["command"]; cmd != "my-user-mcp" {
		t.Fatalf("user-owned MCP was overwritten: %+v", claudeMCP["user-mcp"])
	}
	content, err := mgr.ReadSkillContent("user-own")
	if err != nil || !strings.Contains(content, "User original") {
		t.Fatalf("user-owned skill was unexpectedly modified: %q err=%v", content, err)
	}

	// 2. Repeated SyncPluginResources with unchanged content is a fast no-op.
	res2, err := mgr.SyncPluginResources(desired)
	if err != nil || res2.Changed != 0 || routerNotifies != 1 {
		t.Fatalf("expected idempotent no-op, got res=%+v notifies=%d err=%v", res2, routerNotifies, err)
	}

	// 3. Customize agent scope + pause state, then update plugin resources -> user scope preserved, spec updated.
	if _, err := mgr.SetSkillAgents("octo", []string{"claude"}, false); err != nil {
		t.Fatalf("SetSkillAgents: %v", err)
	}
	if _, err := mgr.SetMCPAgents("octo-mcp", []string{"claude"}, false); err != nil {
		t.Fatalf("SetMCPAgents: %v", err)
	}
	if err := os.WriteFile(filepath.Join(octoSkillSrc, "SKILL.md"), []byte("---\nname: octo\ndescription: Octo v2\n---\n# v2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	desired.MCPServers[0].Args = []string{"--stdio", "--v2"}
	desired.MCPServers[0].Note = "Octo v2 MCP"
	if _, err := mgr.SyncPluginResources(desired); err != nil {
		t.Fatalf("SyncPluginResources update: %v", err)
	}
	v, err := mgr.View()
	if err != nil {
		t.Fatalf("View: %v", err)
	}
	foundSkill, foundMCP := false, false
	for _, sk := range v.Skills {
		if sk.Name == "octo" {
			foundSkill = true
			if sk.PluginID != "octo" || sk.AllAgents || len(sk.Agents) != 1 || sk.Agents[0] != "claude" || sk.Description != "Octo v2" {
				t.Fatalf("unexpected updated skill view: %+v", sk)
			}
		}
	}
	for _, srv := range v.MCP {
		if srv.Name == "octo-mcp" {
			foundMCP = true
			if srv.PluginID != "octo" || srv.AllAgents || len(srv.Agents) != 1 || srv.Agents[0] != "claude" || srv.Note != "Octo v2 MCP" || len(srv.Args) != 2 {
				t.Fatalf("unexpected updated MCP view: %+v", srv)
			}
		}
	}
	if !foundSkill || !foundMCP {
		t.Fatalf("missing expected updated resources: foundSkill=%v foundMCP=%v", foundSkill, foundMCP)
	}

	// 4. Disable / uninstall plugin -> both skill and MCP withdrawn; user-owned items untouched.
	res3, err := mgr.SyncPluginResources(PluginBundledResources{})
	if err != nil || res3.Changed == 0 {
		t.Fatalf("expected withdrawal change, got res=%+v err=%v", res3, err)
	}
	if _, err := os.Lstat(claudeOctoSkill); !os.IsNotExist(err) {
		t.Fatalf("expected claude octo skill withdrawn, stat err=%v", err)
	}
	if _, err := os.Lstat(filepath.Join(libDir, "skills", "octo")); !os.IsNotExist(err) {
		t.Fatalf("expected library octo skill dir removed, stat err=%v", err)
	}
	claudeMCPAfter := readClaudeMCPServers(t, home)
	if _, ok := claudeMCPAfter["octo-mcp"]; ok {
		t.Fatalf("expected octo-mcp withdrawn from ~/.claude.json, got %+v", claudeMCPAfter)
	}
	if _, ok := claudeMCPAfter["user-mcp"]; !ok {
		t.Fatalf("expected user-mcp preserved in ~/.claude.json, got %+v", claudeMCPAfter)
	}
}

func readClaudeMCPServers(t *testing.T, home string) map[string]map[string]any {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(home, ".claude.json"))
	if err != nil {
		t.Fatalf("read ~/.claude.json: %v", err)
	}
	var doc struct {
		MCPServers map[string]map[string]any `json:"mcpServers"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("parse ~/.claude.json: %v", err)
	}
	return doc.MCPServers
}
