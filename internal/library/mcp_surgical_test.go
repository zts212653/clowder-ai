package library

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestMCPRedactionWordBoundariesAndHeaders(t *testing.T) {
	t.Parallel()
	// Non-sensitive keys/flags must NOT be redacted.
	env := redactKVMap(map[string]string{
		"NODE_ENV":     "production",
		"Content-Type": "application/json",
		"Accept":       "application/json",
		"API_KEY":      "sk-real",
		"DB_PASS":      "db-secret-pass",
		"X-Custom":     "Bearer my-secret",
		"SAFE_REF":     "Bearer ${API_TOKEN}",
		"PUBLIC_URL":   "https://example.com/api?author=felix&mode=fast",
		"CRED_URL":     "https://user:pass@h/mcp?api_key=sk-789&sig=abc123&mode=fast",
	})
	if env["NODE_ENV"] != "production" {
		t.Fatalf("NODE_ENV wrongly redacted: %q", env["NODE_ENV"])
	}
	if env["Content-Type"] != "application/json" || env["Accept"] != "application/json" {
		t.Fatalf("non-sensitive headers wrongly redacted: %+v", env)
	}
	if env["API_KEY"] != redactedPlaceholder {
		t.Fatalf("API_KEY must be redacted: %q", env["API_KEY"])
	}
	if env["DB_PASS"] != redactedPlaceholder {
		t.Fatalf("DB_PASS must be redacted: %q", env["DB_PASS"])
	}
	if env["X-Custom"] != redactedPlaceholder {
		t.Fatalf("Bearer scheme under custom key must be redacted: %q", env["X-Custom"])
	}
	if env["SAFE_REF"] != "Bearer ${API_TOKEN}" {
		t.Fatalf("pure env Bearer ref must be preserved: %q", env["SAFE_REF"])
	}
	if env["PUBLIC_URL"] != "https://example.com/api?author=felix&mode=fast" {
		t.Fatalf("non-sensitive URL wrongly modified: %q", env["PUBLIC_URL"])
	}
	if strings.Contains(strings.ToLower(env["CRED_URL"]), "%e2%80%a2") {
		t.Fatalf("CRED_URL must not contain %%E2%%80%%A2: %q", env["CRED_URL"])
	}
	if env["CRED_URL"] != "https://"+redactedPlaceholder+"@h/mcp?api_key="+redactedPlaceholder+"&sig="+redactedPlaceholder+"&mode=fast" {
		t.Fatalf("unexpected CRED_URL redaction: %q", env["CRED_URL"])
	}

	args := redactArgs([]string{
		"--bypass", "true",
		"--author", "felix",
		"--authority", "org",
		"--signal", "SIGTERM",
		"--tokenizer", "cl100k",
		"--pass", "arg-secret",
		"--header", "Authorization: Bearer sk-123",
		"-H", "X-Api-Key: ak-456",
		"--header=Content-Type: application/json",
		"--header=X-Auth-Token: tok-999",
		"https://u:p@example.com/mcp?token=abc&sig=xyz&mode=fast",
	})
	want := []string{
		"--bypass", "true",
		"--author", "felix",
		"--authority", "org",
		"--signal", "SIGTERM",
		"--tokenizer", "cl100k",
		"--pass", redactedPlaceholder,
		"--header", "Authorization: " + redactedPlaceholder,
		"-H", "X-Api-Key: " + redactedPlaceholder,
		"--header=Content-Type: application/json",
		"--header=X-Auth-Token: " + redactedPlaceholder,
		"https://" + redactedPlaceholder + "@example.com/mcp?token=" + redactedPlaceholder + "&sig=" + redactedPlaceholder + "&mode=fast",
	}
	if !slices.Equal(args, want) {
		t.Fatalf("redactArgs mismatch:\ngot:  %#v\nwant: %#v", args, want)
	}
}

func TestDSHYAMLRoundTripSymmetry(t *testing.T) {
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	dshDir := filepath.Join(home, ".dsh", "profiles", "desktop")
	if err := os.MkdirAll(dshDir, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DSH_HOME", filepath.Join(home, ".dsh"))

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	srv := MCPServer{
		Name:      "dsh-sym",
		Transport: "http",
		URL:       "https://api.example.com/mcp",
		Headers: map[string]string{
			"Authorization": "Bearer ${API_TOKEN}",
			"X-Endpoint":    "https://${HOST}:${PORT}/mcp",
			"X-Win-Path":    `C:\Users\dev\tool.exe`,
			"X-Quoted":      `a "b" 'c': d`,
		},
		Agents: []string{"dsh"},
	}
	if _, err := mgr.UpsertMCP(srv); err != nil {
		t.Fatalf("UpsertMCP failed: %v", err)
	}
	view, err := mgr.View()
	if err != nil {
		t.Fatalf("View failed: %v", err)
	}
	for _, g := range view.DiscoveredMCPGroups {
		if g.Name == "dsh-sym" {
			t.Fatalf("round-tripped DSH server reported unexpected diff/incomplete: %+v", g)
		}
	}

	// Non-standard JS expression MUST still be marked ParseIncomplete=true.
	badPatch := `- insert:
    - id: custom-js
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: "bad-js"
        transport: "stdio"
        command: "npx"
        args: []
        env:
          BAD: !!js process.env.A.trim()
`
	if err := os.WriteFile(filepath.Join(dshDir, "cordis.patch.yml"), []byte(badPatch), 0o600); err != nil {
		t.Fatal(err)
	}
	view2, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	foundBad := false
	for _, g := range view2.DiscoveredMCPGroups {
		if g.Name == "bad-js" {
			foundBad = true
			if !g.ParseIncomplete {
				t.Fatalf("unknown JS expression must set ParseIncomplete=true: %+v", g)
			}
		}
	}
	if !foundBad {
		t.Fatalf("expected bad-js group to be discovered")
	}
}

func TestTakeoverMCPRouterAndNoDuplicateBackupsAndProblemsPreserved(t *testing.T) {
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	dshRoot := filepath.Join(home, ".dsh")
	dshDir := filepath.Join(dshRoot, "profiles", "desktop")
	if err := os.MkdirAll(dshDir, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DSH_HOME", dshRoot)

	// Claude JSON + Codex TOML + DSH YAML (unmarked + sibling unmanaged entry)
	claudePath := filepath.Join(home, ".claude.json")
	if err := os.WriteFile(claudePath, []byte(`{"mcpServers":{"ext-tool":{"type":"stdio","command":"npx","args":["-y","ext-tool"]}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	codexDir := filepath.Join(home, ".codex")
	if err := os.MkdirAll(codexDir, 0o755); err != nil {
		t.Fatal(err)
	}
	codexPath := filepath.Join(codexDir, "config.toml")
	if err := os.WriteFile(codexPath, []byte("[mcp_servers.ext-tool]\ncommand = \"npx\"\nargs = [\"-y\", \"ext-tool\"]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	dshPath := filepath.Join(dshDir, "cordis.patch.yml")
	dshOrig := `- insert:
    - id: unmarked-ext
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: "ext-tool"
        transport: "stdio"
        command: "npx"
        args: [ "-y", "ext-tool" ]
    - id: sibling-ext
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: "sibling-tool"
        transport: "stdio"
        command: "npx"
        args: [ "-y", "sibling-tool" ]
`
	if err := os.WriteFile(dshPath, []byte(dshOrig), 0o600); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	mgr.SetClowderBin(filepath.Join(home, "bin", "clowder.exe"))
	if _, err := mgr.SetMCPRouter(true); err != nil {
		t.Fatalf("SetMCPRouter(true) failed: %v", err)
	}

	// Seed unrelated global problems before takeover.
	mgr.mu.Lock()
	mgr.problems = []Problem{
		{Scope: "claude", Kind: "instructions", Item: "global-rule", Error: "instr warning"},
		{Scope: "codex", Kind: "skills", Item: "my-skill", Error: "skill warning"},
		{Scope: "claude", Kind: "mcp", Item: "other-mcp", Error: "other mcp warning"},
	}
	mgr.mu.Unlock()

	res, err := mgr.TakeoverDiscoveredMCP("ext-tool", "claude", "", []string{"claude", "codex", "dsh"})
	if err != nil {
		t.Fatalf("TakeoverDiscoveredMCP failed: %v", err)
	}
	if len(res.BackupPaths) != 3 {
		t.Fatalf("expected exactly 1 backup per config file (3 total), got %d: %+v", len(res.BackupPaths), res.BackupPaths)
	}

	// Verify old direct entries removed and clowder-router present across all 3 agents.
	claudeAfter, _ := os.ReadFile(claudePath)
	if strings.Contains(string(claudeAfter), `"ext-tool"`) || !strings.Contains(string(claudeAfter), RouterEntryName) {
		t.Fatalf("claude config should route ext-tool via clowder-router:\n%s", string(claudeAfter))
	}
	codexAfter, _ := os.ReadFile(codexPath)
	if strings.Contains(string(codexAfter), "mcp_servers.ext-tool") || !strings.Contains(string(codexAfter), RouterEntryName) {
		t.Fatalf("codex config should route ext-tool via clowder-router:\n%s", string(codexAfter))
	}
	dshAfter, _ := os.ReadFile(dshPath)
	if strings.Contains(string(dshAfter), `"ext-tool"`) || strings.Contains(string(dshAfter), `serverName: ext-tool`) {
		t.Fatalf("unmarked DSH ext-tool should be removed in router mode:\n%s", string(dshAfter))
	}
	if !strings.Contains(string(dshAfter), RouterEntryName) || !strings.Contains(string(dshAfter), "sibling-tool") {
		t.Fatalf("DSH config should contain clowder-router and preserve sibling-tool:\n%s", string(dshAfter))
	}

	// Verify global unrelated problems survived and lib.Applied tracks clowder-router.
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Problems) != 3 {
		t.Fatalf("expected all 3 unrelated global problems preserved, got %+v", view.Problems)
	}
	for _, g := range view.DiscoveredMCPGroups {
		if g.Name == "ext-tool" {
			t.Fatalf("ext-tool should not report diff after router takeover: %+v", g)
		}
	}
	for _, tgt := range view.Targets {
		if tgt.ID == "claude" || tgt.ID == "codex" || tgt.ID == "dsh" {
			if slices.Contains(tgt.AppliedMCP, "ext-tool") || !slices.Contains(tgt.AppliedMCP, RouterEntryName) {
				t.Fatalf("target %s AppliedMCP wrong after router takeover: %v", tgt.ID, tgt.AppliedMCP)
			}
		}
	}

	// Check backup directory contains ONLY the single takeover backup directory
	// (no duplicate backup directory from m.backupFile) and exactly 3 files.
	backupsParent := filepath.Join(libDir, "backups")
	backupDirs, err := os.ReadDir(backupsParent)
	if err != nil {
		t.Fatal(err)
	}
	if len(backupDirs) != 1 {
		t.Fatalf("expected exactly 1 backup run directory (no duplicates), got %d: %+v", len(backupDirs), backupDirs)
	}
	backupEntries, err := os.ReadDir(filepath.Join(backupsParent, backupDirs[0].Name()))
	if err != nil {
		t.Fatal(err)
	}
	if len(backupEntries) != 3 {
		t.Fatalf("expected exactly 3 backup files (no duplicates), got %d", len(backupEntries))
	}
}

func TestTakeoverMCPNarrowedWriteSetPreservesSiblingConflict(t *testing.T) {
	for _, tc := range []struct {
		name      string
		useRouter bool
		directAgt string
	}{
		{name: "router_off", useRouter: false},
		{name: "router_on_routed", useRouter: true},
		{name: "router_on_agent_direct", useRouter: true, directAgt: "claude"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			home := t.TempDir()
			libDir := filepath.Join(home, ".clowder-l", "library")
			dshRoot := filepath.Join(home, ".dsh")
			dshDir := filepath.Join(dshRoot, "profiles", "desktop")
			codexDir := filepath.Join(home, ".codex")
			if err := os.MkdirAll(dshDir, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(codexDir, 0o755); err != nil {
				t.Fatal(err)
			}
			t.Setenv("DSH_HOME", dshRoot)

			claudePath := filepath.Join(home, ".claude.json")
			if err := os.WriteFile(claudePath, []byte(`{"mcpServers":{"tool-a":{"type":"stdio","command":"npx","args":["a"]},"tool-b":{"type":"stdio","command":"local-b","args":["--keep"]}}}`), 0o600); err != nil {
				t.Fatal(err)
			}
			codexPath := filepath.Join(codexDir, "config.toml")
			if err := os.WriteFile(codexPath, []byte("[mcp_servers.tool-a]\ncommand = \"npx\"\nargs = [\"a\"]\n\n[mcp_servers.tool-b]\ncommand = \"local-b\"\nargs = [\"--keep\"]\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			dshPath := filepath.Join(dshDir, "cordis.patch.yml")
			dshOrig := `- insert:
    - id: ext-a
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: "tool-a"
        transport: "stdio"
        command: "npx"
        args: [ "a" ]
    - id: ext-b
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: "tool-b"
        transport: "stdio"
        command: "local-b"
        args: [ "--keep" ]
`
			if err := os.WriteFile(dshPath, []byte(dshOrig), 0o600); err != nil {
				t.Fatal(err)
			}

			mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
			mgr.SetClowderBin(filepath.Join(home, "bin", "clowder.exe"))
			// Register tool-b in library with different command and explicit direct mode
			// so it stays an unmanaged conflict on disk even when Router is enabled.
			if _, err := mgr.UpsertMCP(MCPServer{
				Name:      "tool-b",
				Transport: "stdio",
				Command:   "library-b",
				Args:      []string{"--lib"},
				Agents:    []string{"claude", "codex", "dsh"},
				RouteMode: RouteModeDirect,
			}); err != nil {
				t.Fatalf("UpsertMCP tool-b failed: %v", err)
			}
			if tc.useRouter {
				if _, err := mgr.SetMCPRouter(true); err != nil {
					t.Fatalf("SetMCPRouter(true) failed: %v", err)
				}
			}
			if tc.directAgt != "" {
				if _, err := mgr.SetMCPRouterAgentMode(tc.directAgt, AgentRouterModeDirect); err != nil {
					t.Fatalf("SetMCPRouterAgentMode failed: %v", err)
				}
			}

			// Seed explicit conflict problems for tool-b and capture Applied before takeover.
			mgr.mu.Lock()
			libBefore, _, _ := mgr.loadLocked()
			appliedBefore := map[string][]string{}
			for _, id := range []string{"claude", "codex", "dsh"} {
				appliedBefore[id] = slices.Clone(libBefore.Applied[id].MCP)
			}
			mgr.problems = append(mgr.problems,
				Problem{Scope: "claude", Kind: "mcp", Item: "tool-b", Path: claudePath, Error: "unmanaged conflict b"},
				Problem{Scope: "codex", Kind: "mcp", Item: "tool-b", Path: codexPath, Error: "unmanaged conflict b"},
				Problem{Scope: "dsh", Kind: "mcp", Item: "tool-b", Path: dshPath, Error: "unmanaged conflict b"},
			)
			mgr.mu.Unlock()

			if _, err := mgr.TakeoverDiscoveredMCP("tool-a", "claude", "", []string{"claude", "codex", "dsh"}); err != nil {
				t.Fatalf("TakeoverDiscoveredMCP(tool-a) failed: %v", err)
			}

			// Sibling unmanaged conflict tool-b MUST remain untouched in all 3 config files.
			for label, p := range map[string]string{"claude": claudePath, "codex": codexPath, "dsh": dshPath} {
				raw, _ := os.ReadFile(p)
				s := string(raw)
				if !strings.Contains(s, "local-b") || strings.Contains(s, "library-b") {
					t.Fatalf("%s config wrongly modified sibling tool-b:\n%s", label, s)
				}
			}

			// Sibling tool-b conflict problems MUST survive unchanged.
			mgr.mu.Lock()
			libAfter, _, _ := mgr.loadLocked()
			probs := slices.Clone(mgr.problems)
			mgr.mu.Unlock()
			for _, scope := range []string{"claude", "codex", "dsh"} {
				foundProb := false
				for _, p := range probs {
					if p.Scope == scope && p.Kind == "mcp" && p.Item == "tool-b" && p.Error == "unmanaged conflict b" {
						foundProb = true
						break
					}
				}
				if !foundProb {
					t.Fatalf("expected tool-b conflict problem for %s to be preserved, got %+v", scope, probs)
				}
				// Applied status for tool-b must not change either.
				if slices.Contains(appliedBefore[scope], "tool-b") != slices.Contains(libAfter.Applied[scope].MCP, "tool-b") {
					t.Fatalf("AppliedMCP for %s changed tool-b membership: before=%v after=%v", scope, appliedBefore[scope], libAfter.Applied[scope].MCP)
				}
				expectRouter := tc.useRouter && scope != tc.directAgt
				if expectRouter {
					if !slices.Contains(libAfter.Applied[scope].MCP, RouterEntryName) || slices.Contains(libAfter.Applied[scope].MCP, "tool-a") {
						t.Fatalf("expected router entry for %s tool-a takeover, got %v", scope, libAfter.Applied[scope].MCP)
					}
				} else {
					if !slices.Contains(libAfter.Applied[scope].MCP, "tool-a") {
						t.Fatalf("expected direct tool-a in AppliedMCP for %s, got %v", scope, libAfter.Applied[scope].MCP)
					}
				}
			}
		})
	}
}

func TestUpsertMCPRejectsRedactedPlaceholder(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	mgr := NewManager(filepath.Join(home, ".clowder-l", "library"), Options{HomeDir: home, DisablePATH: true})

	// Reject on create.
	_, err := mgr.UpsertMCP(MCPServer{
		Name:      "bad-create",
		Transport: "stdio",
		Command:   "npx",
		Env:       map[string]string{"API_KEY": redactedPlaceholder},
		Agents:    []string{"claude"},
	})
	if err == nil {
		t.Fatalf("expected create with redacted placeholder to be rejected")
	}

	// Reject on update.
	if _, err := mgr.UpsertMCP(MCPServer{
		Name:      "ok-srv",
		Transport: "stdio",
		Command:   "npx",
		Env:       map[string]string{"API_KEY": "real-secret"},
		Agents:    []string{"claude"},
	}); err != nil {
		t.Fatalf("valid create failed: %v", err)
	}
	if _, err := mgr.UpsertMCP(MCPServer{
		Name:      "ok-srv",
		Transport: "stdio",
		Command:   "npx",
		Env:       map[string]string{"API_KEY": redactedPlaceholder},
		Agents:    []string{"claude"},
	}); err == nil {
		t.Fatalf("expected update with redacted placeholder to be rejected")
	}
}

func TestCleanupBuiltinMCPResidualPreservesUntouchedScopeProblem(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	codexDir := filepath.Join(home, ".codex")
	if err := os.MkdirAll(codexDir, 0o755); err != nil {
		t.Fatal(err)
	}
	// Only claude has a genuine built-in residual; codex has no clowder-browser entry.
	claudePath := filepath.Join(home, ".claude.json")
	if err := os.WriteFile(claudePath, []byte(`{"mcpServers":{"clowder-browser":{"type":"stdio","command":"clowder","args":["mcp","browser"]}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	codexPath := filepath.Join(codexDir, "config.toml")
	if err := os.WriteFile(codexPath, []byte(""), 0o600); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	mgr.mu.Lock()
	mgr.problems = []Problem{
		{Scope: "claude", Kind: "mcp", Item: "clowder-browser", Path: claudePath, Error: "stale claude residual"},
		{Scope: "codex", Kind: "mcp", Item: "clowder-browser", Path: codexPath, Error: "untouched codex problem"},
	}
	mgr.mu.Unlock()

	res, err := mgr.CleanupBuiltinMCPResidual("clowder-browser")
	if err != nil {
		t.Fatalf("CleanupBuiltinMCPResidual failed: %v", err)
	}
	if !slices.Contains(res.Removed, "claude") {
		t.Fatalf("expected claude residual removed, got %+v", res)
	}

	mgr.mu.Lock()
	probs := slices.Clone(mgr.problems)
	mgr.mu.Unlock()
	if len(probs) != 1 || probs[0].Scope != "codex" || probs[0].Error != "untouched codex problem" {
		t.Fatalf("expected untouched codex problem preserved and stale claude problem cleared, got %+v", probs)
	}
}
