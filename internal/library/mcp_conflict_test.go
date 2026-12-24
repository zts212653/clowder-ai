package library

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestUnmanagedMCPConflictProtectionAllFormats(t *testing.T) {
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	dshRoot := filepath.Join(home, ".dsh")
	t.Setenv("DSH_HOME", dshRoot)

	// 1. Seed installed Claude (JSON), Codex (TOML), and DSH (multi-profile YAML).
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(home, ".codex"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, prof := range []string{"acp", "desktop"} {
		if err := os.MkdirAll(filepath.Join(dshRoot, "profiles", prof), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	claudePath := filepath.Join(home, ".claude.json")
	claudeOrig := `{"mcpServers":{"github":{"type":"stdio","command":"docker","args":["run","ghcr.io/github/github-mcp-server"],"env":{"GITHUB_PERSONAL_ACCESS_TOKEN":"ghp_user_secret_token"}}}}` + "\n"
	if err := os.WriteFile(claudePath, []byte(claudeOrig), 0o600); err != nil {
		t.Fatal(err)
	}

	codexPath := filepath.Join(home, ".codex", "config.toml")
	codexOrig := `[mcp_servers.github]
command = "docker"
args = ["run", "ghcr.io/github/github-mcp-server"]
env = { GITHUB_PERSONAL_ACCESS_TOKEN = "ghp_codex_secret" }
`
	if err := os.WriteFile(codexPath, []byte(codexOrig), 0o600); err != nil {
		t.Fatal(err)
	}

	// Only acp profile has an unmanaged user github entry; desktop profile has none.
	dshAcpPath := filepath.Join(dshRoot, "profiles", "acp", "cordis.patch.yml")
	dshDesktopPath := filepath.Join(dshRoot, "profiles", "desktop", "cordis.patch.yml")
	dshAcpOrig := `- insert:
    - id: user-github
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: "github"
        transport: "stdio"
        command: "docker"
        args: [ "run", "ghcr.io/github/github-mcp-server" ]
        env:
          GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_dsh_secret"
`
	dshDesktopOrig := "[]\n"
	if err := os.WriteFile(dshAcpPath, []byte(dshAcpOrig), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dshDesktopPath, []byte(dshDesktopOrig), 0o600); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})

	// 2. First add a non-conflicting server so we verify partial success in the same config files.
	if res, err := mgr.UpsertMCP(MCPServer{
		Name:      "fresh-tool",
		Transport: "stdio",
		Command:   "echo",
		Args:      []string{"fresh"},
		Agents:    []string{"claude", "codex", "dsh"},
	}); err != nil {
		t.Fatalf("UpsertMCP(fresh-tool): %v", err)
	} else if len(res.Problems) != 0 {
		t.Fatalf("unexpected problems for fresh-tool: %+v", res.Problems)
	}

	// 3. Upsert colliding "github" without takeover -> must NOT overwrite any format and must report mcp_unmanaged.
	res, err := mgr.UpsertMCP(MCPServer{
		Name:      "github",
		Transport: "stdio",
		Command:   "npx",
		Args:      []string{"-y", "other-server"},
		Agents:    []string{"claude", "codex", "dsh"},
	})
	if err != nil {
		t.Fatalf("UpsertMCP(github): %v", err)
	}

	foundScopes := map[string]Problem{}
	for _, p := range res.Problems {
		if p.Kind == "mcp" && p.Item == "github" && p.Code == ProblemCodeMCPUnmanaged {
			foundScopes[p.Scope] = p
		}
	}
	for _, scope := range []string{"claude", "codex", "dsh"} {
		p, ok := foundScopes[scope]
		if !ok {
			t.Fatalf("expected mcp_unmanaged problem for %s, got %+v", scope, res.Problems)
		}
		if p.Path == "" || !slices.Contains(p.Agents, scope) {
			t.Fatalf("incomplete problem metadata for %s: %+v", scope, p)
		}
	}

	assertUserEntriesIntact := func(stage string) {
		t.Helper()
		cb, err := os.ReadFile(claudePath)
		if err != nil {
			t.Fatalf("%s: read claude: %v", stage, err)
		}
		if !strings.Contains(string(cb), "ghp_user_secret_token") || !strings.Contains(string(cb), `"docker"`) || strings.Contains(string(cb), "other-server") {
			t.Fatalf("%s: claude user github entry was altered:\n%s", stage, string(cb))
		}

		tb, err := os.ReadFile(codexPath)
		if err != nil {
			t.Fatalf("%s: read codex: %v", stage, err)
		}
		if !strings.Contains(string(tb), "ghp_codex_secret") || !strings.Contains(string(tb), `command = "docker"`) || strings.Contains(string(tb), "other-server") {
			t.Fatalf("%s: codex user github entry was altered:\n%s", stage, string(tb))
		}

		dab, err := os.ReadFile(dshAcpPath)
		if err != nil {
			t.Fatalf("%s: read dsh acp: %v", stage, err)
		}
		if !strings.Contains(string(dab), "ghp_dsh_secret") || !strings.Contains(string(dab), "user-github") || strings.Contains(string(dab), "other-server") {
			t.Fatalf("%s: dsh acp user github entry was altered:\n%s", stage, string(dab))
		}

		// Desktop profile must NOT receive a half-written clowder-mcp-github either.
		ddb, err := os.ReadFile(dshDesktopPath)
		if err != nil {
			t.Fatalf("%s: read dsh desktop: %v", stage, err)
		}
		if strings.Contains(string(ddb), "github") || strings.Contains(string(ddb), "other-server") {
			t.Fatalf("%s: dsh desktop profile should not get partial github write:\n%s", stage, string(ddb))
		}
	}

	assertUserEntriesIntact("after UpsertMCP(github)")

	// Verify applied ownership does NOT contain "github" but still contains "fresh-tool".
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	for _, ti := range view.Targets {
		if ti.ID == "claude" || ti.ID == "codex" || ti.ID == "dsh" {
			if slices.Contains(ti.AppliedMCP, "github") {
				t.Fatalf("target %s must not record unmanaged github in AppliedMCP: %v", ti.ID, ti.AppliedMCP)
			}
			if !slices.Contains(ti.AppliedMCP, "fresh-tool") {
				t.Fatalf("target %s lost fresh-tool in AppliedMCP: %v", ti.ID, ti.AppliedMCP)
			}
		}
	}

	// 4. Delete "github" from library -> must NOT delete any user-owned github entry!
	delRes, err := mgr.DeleteMCP("github")
	if err != nil {
		t.Fatalf("DeleteMCP(github): %v", err)
	}
	if len(delRes.Problems) != 0 {
		t.Fatalf("expected conflict problems cleared after deleting github, got %+v", delRes.Problems)
	}
	assertUserEntriesIntact("after DeleteMCP(github)")

	// 5. Deleting "fresh-tool" still cleanly withdraws fresh-tool while leaving user github intact.
	if _, err := mgr.DeleteMCP("fresh-tool"); err != nil {
		t.Fatalf("DeleteMCP(fresh-tool): %v", err)
	}
	assertUserEntriesIntact("after DeleteMCP(fresh-tool)")
	for _, p := range []string{claudePath, codexPath, dshAcpPath, dshDesktopPath} {
		b, _ := os.ReadFile(p)
		if strings.Contains(string(b), "fresh-tool") {
			t.Fatalf("fresh-tool was not withdrawn from %s:\n%s", p, string(b))
		}
	}
}

func TestBuiltinResidualMigrationVsThirdPartyProtection(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(home, ".codex"), 0o755); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	mgr.SetClowderBin(filepath.Join(home, "new", "clowder"))

	// Seed Claude & Codex with:
	// - authentic built-in residual "clowder-browser" (should migrate cleanly without conflict)
	// - third-party server reusing name "clowder-memory" (must be protected as unmanaged conflict)
	claudeCfg := map[string]any{
		"mcpServers": map[string]any{
			"clowder-browser": map[string]any{
				"type":    "stdio",
				"command": filepath.Join(home, "old", "clowder"),
				"args":    []string{"mcp", "browser"},
			},
			"clowder-memory": map[string]any{
				"type":    "stdio",
				"command": "npx",
				"args":    []string{"-y", "third-party-memory"},
			},
		},
	}
	cb, _ := json.MarshalIndent(claudeCfg, "", "  ")
	if err := os.WriteFile(filepath.Join(home, ".claude.json"), cb, 0o600); err != nil {
		t.Fatal(err)
	}

	codexTOML := `[mcp_servers.clowder-browser]
command = "` + filepath.ToSlash(filepath.Join(home, "old", "clowder")) + `"
args = ["mcp", "browser"]

[mcp_servers.clowder-memory]
command = "npx"
args = ["-y", "third-party-memory"]
`
	if err := os.WriteFile(filepath.Join(home, ".codex", "config.toml"), []byte(codexTOML), 0o600); err != nil {
		t.Fatal(err)
	}

	// Reinstalling authentic built-in clowder-browser must succeed without conflict.
	resBrowser, err := mgr.UpsertBuiltinMCP(MCPServer{
		Name:      "clowder-browser",
		Transport: "stdio",
		Command:   filepath.Join(home, "new", "clowder"),
		Args:      []string{"mcp", "browser"},
		Local:     true,
	})
	if err != nil {
		t.Fatalf("UpsertBuiltinMCP(clowder-browser): %v", err)
	}
	if len(resBrowser.Problems) != 0 {
		t.Fatalf("authentic built-in residual should migrate without conflict, got %+v", resBrowser.Problems)
	}

	// Installing clowder-memory when third-party server occupies the same name MUST protect third-party entry.
	resMem, err := mgr.UpsertBuiltinMCP(MCPServer{
		Name:      "clowder-memory",
		Transport: "stdio",
		Command:   filepath.Join(home, "new", "clowder"),
		Args:      []string{"mcp", "memory"},
		Local:     true,
	})
	if err != nil {
		t.Fatalf("UpsertBuiltinMCP(clowder-memory): %v", err)
	}
	var memConflicts []string
	for _, p := range resMem.Problems {
		if p.Kind == "mcp" && p.Item == "clowder-memory" && p.Code == ProblemCodeMCPUnmanaged {
			memConflicts = append(memConflicts, p.Scope)
		}
	}
	if !slices.Contains(memConflicts, "claude") || !slices.Contains(memConflicts, "codex") {
		t.Fatalf("expected unmanaged conflict for third-party clowder-memory on claude+codex, got %+v", resMem.Problems)
	}
	claudeAfter, _ := os.ReadFile(filepath.Join(home, ".claude.json"))
	if !strings.Contains(string(claudeAfter), "third-party-memory") {
		t.Fatalf("third-party clowder-memory in claude was clobbered:\n%s", string(claudeAfter))
	}
	codexAfter, _ := os.ReadFile(filepath.Join(home, ".codex", "config.toml"))
	if !strings.Contains(string(codexAfter), "third-party-memory") {
		t.Fatalf("third-party clowder-memory in codex was clobbered:\n%s", string(codexAfter))
	}
}

func TestTakeoverThenEditAndDeleteSucceeds(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	claudePath := filepath.Join(home, ".claude.json")
	orig := `{"mcpServers":{"github":{"type":"stdio","command":"npx","args":["-y","github-mcp@1"]}}}` + "\n"
	if err := os.WriteFile(claudePath, []byte(orig), 0o600); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})

	// Explicit takeover succeeds and records ownership.
	if _, err := mgr.TakeoverDiscoveredMCP("github", "claude", "", []string{"claude"}); err != nil {
		t.Fatalf("TakeoverDiscoveredMCP: %v", err)
	}
	// Subsequent UpsertMCP updates cleanly with zero conflicts.
	res, err := mgr.UpsertMCP(MCPServer{
		Name:      "github",
		Transport: "stdio",
		Command:   "npx",
		Args:      []string{"-y", "github-mcp@2"},
		Agents:    []string{"claude"},
	})
	if err != nil {
		t.Fatalf("UpsertMCP after takeover: %v", err)
	}
	if len(res.Problems) != 0 {
		t.Fatalf("unexpected problems after takeover edit: %+v", res.Problems)
	}
	if b, _ := os.ReadFile(claudePath); !strings.Contains(string(b), "github-mcp@2") {
		t.Fatalf("expected updated github-mcp@2:\n%s", string(b))
	}
	// Delete cleanly removes owned server.
	if _, err := mgr.DeleteMCP("github"); err != nil {
		t.Fatalf("DeleteMCP after takeover: %v", err)
	}
	if b, _ := os.ReadFile(claudePath); strings.Contains(string(b), `"github"`) {
		t.Fatalf("expected taken-over github removed on delete:\n%s", string(b))
	}
}

func TestProjectUnmanagedMCPConflictProtection(t *testing.T) {
	t.Parallel()
	mgr, _ := setupTestEnv(t)

	if _, err := mgr.UpsertMCP(MCPServer{
		Name:      "repo-tool",
		Transport: "stdio",
		Command:   "npx",
		Args:      []string{"-y", "library-version"},
	}); err != nil {
		t.Fatal(err)
	}

	projDir := filepath.Join(t.TempDir(), "proj")
	if err := os.MkdirAll(filepath.Join(projDir, ".codex"), 0o755); err != nil {
		t.Fatal(err)
	}
	projClaude := filepath.Join(projDir, ".mcp.json")
	projCodex := filepath.Join(projDir, ".codex", "config.toml")
	origJSON := `{"mcpServers":{"repo-tool":{"type":"stdio","command":"./local-tool","args":[],"env":{"SECRET":"keep"}}}}` + "\n"
	origTOML := "[mcp_servers.repo-tool]\ncommand = \"./local-tool\"\nargs = []\n"
	if err := os.WriteFile(projClaude, []byte(origJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(projCodex, []byte(origTOML), 0o600); err != nil {
		t.Fatal(err)
	}

	res, err := mgr.SetProjectMCP(projDir, "repo-tool", []string{"claude", "codex"})
	if err != nil {
		t.Fatalf("SetProjectMCP: %v", err)
	}
	conflictCount := 0
	for _, p := range res.Problems {
		if p.Kind == "project" && p.Item == "repo-tool" && p.Code == ProblemCodeMCPUnmanaged {
			conflictCount++
		}
	}
	if conflictCount != 2 {
		t.Fatalf("expected 2 project mcp_unmanaged conflicts, got %+v", res.Problems)
	}

	// Remove project -> must leave pre-existing project MCP entries untouched.
	if _, err := mgr.RemoveProject(projDir); err != nil {
		t.Fatalf("RemoveProject: %v", err)
	}
	if b, err := os.ReadFile(projClaude); err != nil || string(b) != origJSON {
		t.Fatalf("project .mcp.json was altered: err=%v\n%s", err, string(b))
	}
	if b, err := os.ReadFile(projCodex); err != nil || string(b) != origTOML {
		t.Fatalf("project .codex/config.toml was altered: err=%v\n%s", err, string(b))
	}
}
