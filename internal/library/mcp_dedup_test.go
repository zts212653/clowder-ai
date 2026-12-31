package library

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestMCPDiscoverBuiltinResidualsAndThirdParty(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	mgr.SetClowderBin(filepath.Join(home, "new-install", "clowder.exe"))

	// Write realistic Claude JSON containing:
	// 1. Old-path built-in clowder-browser (stale executable path)
	// 2. Third-party command reusing name clowder-memory (must stay external!)
	// 3. Normal external MCP with literal secret (must be redacted in View)
	claudeCfg := map[string]any{
		"mcpServers": map[string]any{
			"clowder-browser": map[string]any{
				"type":    "stdio",
				"command": filepath.Join(home, "old-install", "clowder.exe"),
				"args":    []string{"mcp", "browser"},
			},
			"clowder-memory": map[string]any{
				"type":    "stdio",
				"command": "npx",
				"args":    []string{"-y", "third-party-memory-mcp"},
			},
			"github": map[string]any{
				"type":    "stdio",
				"command": "npx",
				"args":    []string{"-y", "@modelcontextprotocol/server-github"},
				"env": map[string]string{
					"GITHUB_TOKEN": "ghp_super_secret_12345",
					"API_KEY":      "${API_KEY}",
				},
			},
		},
	}
	b, _ := json.MarshalIndent(claudeCfg, "", "  ")
	if err := os.WriteFile(filepath.Join(home, ".claude.json"), b, 0o600); err != nil {
		t.Fatal(err)
	}

	view, err := mgr.View()
	if err != nil {
		t.Fatalf("View failed: %v", err)
	}

	// Built-in residual must be routed to BuiltinMCPResiduals with stalePath=true
	if len(view.BuiltinMCPResiduals) != 1 || view.BuiltinMCPResiduals[0].Name != "clowder-browser" {
		t.Fatalf("expected only clowder-browser residual, got %+v", view.BuiltinMCPResiduals)
	}
	if !view.BuiltinMCPResiduals[0].StalePath {
		t.Fatalf("expected stalePath=true for missing old-install exe, got %+v", view.BuiltinMCPResiduals[0])
	}

	// DiscoveredMCP must NOT contain authentic built-in clowder-browser
	for _, d := range view.DiscoveredMCP {
		if d.Name == "clowder-browser" {
			t.Fatalf("authentic built-in residual leaked into DiscoveredMCP: %+v", d)
		}
		if d.Name == "github" && d.Env["GITHUB_TOKEN"] == "ghp_super_secret_12345" {
			t.Fatalf("plaintext secret leaked in DiscoveredMCP.Env: %+v", d.Env)
		}
		if d.Name == "github" && d.Env["API_KEY"] != "${API_KEY}" {
			t.Fatalf("pure env ref should be preserved in redacted summary, got %+v", d.Env)
		}
	}

	// Third-party server reusing built-in name MUST stay in external DiscoveredMCPGroups
	foundThirdParty := false
	for _, g := range view.DiscoveredMCPGroups {
		if g.Name == "clowder-memory" {
			foundThirdParty = true
		}
		if g.Name == "github" {
			v := g.Variants[0]
			if v.EnvSummary["GITHUB_TOKEN"] == "ghp_super_secret_12345" {
				t.Fatalf("plaintext secret leaked in DiscoveredMCPGroup variant: %+v", v.EnvSummary)
			}
		}
	}
	if !foundThirdParty {
		t.Fatalf("third-party clowder-memory should remain external, got groups=%+v", view.DiscoveredMCPGroups)
	}

	// Cleanup built-in residual must create backup and leave third-party & github untouched
	cleanRes, err := mgr.CleanupBuiltinMCPResidual("clowder-browser")
	if err != nil {
		t.Fatalf("CleanupBuiltinMCPResidual failed: %v", err)
	}
	if !slices.Contains(cleanRes.Removed, "claude") {
		t.Fatalf("expected claude in Removed, got %+v", cleanRes)
	}
	if len(cleanRes.BackupPaths) == 0 {
		t.Fatalf("expected backup path to be returned")
	}
	if _, err := os.Stat(cleanRes.BackupPaths[0]); err != nil {
		t.Fatalf("backup file missing at %s: %v", cleanRes.BackupPaths[0], err)
	}
	viewAfter, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	if len(viewAfter.BuiltinMCPResiduals) != 0 {
		t.Fatalf("expected residuals cleared, got %+v", viewAfter.BuiltinMCPResiduals)
	}
}

func TestTOMLAndDshDiscoverAggregationAndIncomplete(t *testing.T) {
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})

	// 1. Claude JSON (stdio + env ref + plain env)
	claudeCfg := `{
  "mcpServers": {
    "github": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "github-mcp"],
      "env": {
        "LOG_LEVEL": "info",
        "GITHUB_TOKEN": "${GITHUB_TOKEN}"
      }
    },
    "remote-api": {
      "type": "http",
      "url": "https://api.example.com/mcp",
      "headers": {
        "Authorization": "Bearer ${API_TOKEN}",
        "X-Tenant": "acme"
      }
    }
  }
}`
	_ = os.WriteFile(filepath.Join(home, ".claude.json"), []byte(claudeCfg), 0o600)

	// 2. Codex TOML (equivalent using env_vars, http_headers, bearer_token_env_var)
	codexDir := filepath.Join(home, ".codex")
	_ = os.MkdirAll(codexDir, 0o755)
	codexCfg := `[mcp_servers.github]
command = "npx"
args = ["-y", "github-mcp"]
env = { LOG_LEVEL = "info" }
env_vars = ["GITHUB_TOKEN"]

[mcp_servers.remote-api]
url = "https://api.example.com/mcp"
http_headers = { X-Tenant = "acme" }
bearer_token_env_var = "API_TOKEN"

[mcp_servers.broken-cfg]
command = "npx"
args = [123, "bad"]
`
	_ = os.WriteFile(filepath.Join(codexDir, "config.toml"), []byte(codexCfg), 0o600)

	// 3. DSH profiles/desktop/cordis.patch.yml
	dshDir := filepath.Join(home, ".dsh", "profiles", "desktop")
	_ = os.MkdirAll(dshDir, 0o755)
	t.Setenv("DSH_HOME", filepath.Join(home, ".dsh"))
	dshCfg := `- insert:
    # clowder
    - id: clowder-mcp-github
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: "github"
        transport: "stdio"
        command: "npx"
        args: [ "-y", "github-mcp" ]
        env:
          LOG_LEVEL: "info"
          GITHUB_TOKEN: !!js process.env.GITHUB_TOKEN
`
	_ = os.WriteFile(filepath.Join(dshDir, "cordis.patch.yml"), []byte(dshCfg), 0o600)

	view, err := mgr.View()
	if err != nil {
		t.Fatalf("View failed: %v", err)
	}

	byName := map[string]DiscoveredMCPGroup{}
	for _, g := range view.DiscoveredMCPGroups {
		byName[g.Name] = g
	}

	gh, ok := byName["github"]
	if !ok {
		t.Fatalf("expected github group, got %+v", view.DiscoveredMCPGroups)
	}
	if gh.HasDiff {
		t.Fatalf("github across Claude JSON, Codex TOML, and DSH YAML should be equivalent, got %+v", gh)
	}
	if len(gh.Agents) != 3 {
		t.Fatalf("expected github across 3 agents, got %+v", gh.Agents)
	}

	remote, ok := byName["remote-api"]
	if !ok || remote.HasDiff {
		t.Fatalf("remote-api with bearer_token_env_var/http_headers should match Claude headers, got %+v", remote)
	}

	broken, ok := byName["broken-cfg"]
	if !ok || !broken.ParseIncomplete {
		t.Fatalf("expected broken-cfg to be flagged ParseIncomplete, got %+v", broken)
	}

	// Zero-agent takeover must be rejected server-side
	if _, err := mgr.TakeoverDiscoveredMCP("github", "claude", "", nil); err == nil {
		t.Fatalf("expected error on zero target agents")
	}

	// Incomplete config takeover must be rejected server-side
	if _, err := mgr.TakeoverDiscoveredMCP("broken-cfg", "codex", "", []string{"codex"}); err == nil {
		t.Fatalf("expected error when taking over incomplete config")
	}
}

func TestPartialTakeoverPreservesUncheckedAndSurfacesLibraryDiff(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})

	// Claude has variant A, Codex has variant B
	claudePath := filepath.Join(home, ".claude.json")
	claudeOrig := `{"mcpServers":{"demo":{"type":"stdio","command":"npx","args":["-y","demo@1"],"env":{"SECRET":"top-secret"}}}}`
	_ = os.WriteFile(claudePath, []byte(claudeOrig), 0o600)

	codexDir := filepath.Join(home, ".codex")
	_ = os.MkdirAll(codexDir, 0o755)
	codexPath := filepath.Join(codexDir, "config.toml")
	codexOrig := "[mcp_servers.demo]\ncommand = 'npx'\nargs = ['-y', 'demo@2']\nenv = { SECRET = 'v2-secret' }\n"
	_ = os.WriteFile(codexPath, []byte(codexOrig), 0o600)

	// Take over using Codex as baseline, ONLY targeting Codex (leave Claude untouched!)
	res, err := mgr.TakeoverDiscoveredMCP("demo", "codex", "", []string{"codex"})
	if err != nil {
		t.Fatalf("TakeoverDiscoveredMCP failed: %v", err)
	}
	if !slices.Contains(res.Agents, "codex") || len(res.BackupPaths) == 0 {
		t.Fatalf("unexpected takeover result: %+v", res)
	}

	// Claude config must remain untouched
	afterClaude, _ := os.ReadFile(claudePath)
	if !strings.Contains(string(afterClaude), "demo@1") {
		t.Fatalf("unchecked agent claude was unexpectedly modified: %s", string(afterClaude))
	}

	// Next View must surface library diff for demo (Claude still differs from library's demo@2)
	// AND the library baseline variant's Agents MUST serialize as [] (never null).
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	foundLibDiff := false
	for _, g := range view.DiscoveredMCPGroups {
		if g.Name == "demo" && g.InLibrary && g.HasDiff {
			foundLibDiff = true
			for _, v := range g.Variants {
				if v.Agents == nil {
					t.Fatalf("variant Agents must be non-nil slice to avoid JSON null, got %+v", v)
				}
				rawV, _ := json.Marshal(v)
				if strings.Contains(string(rawV), `"agents":null`) {
					t.Fatalf("variant serialized agents as null: %s", string(rawV))
				}
			}
		}
	}
	if !foundLibDiff {
		t.Fatalf("expected InLibrary diff group for demo after partial takeover, got %+v", view.DiscoveredMCPGroups)
	}

	// P2-1: already-registered library entry must reject takeover (diff view is read-only)
	if _, err := mgr.TakeoverDiscoveredMCP("demo", "claude", "", []string{"claude"}); err == nil {
		t.Fatalf("expected error when attempting takeover on already-registered library MCP")
	}
}

func TestDSHMultiProfileBackupAndUnmarkedTakeoverAndCleanupSafety(t *testing.T) {
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	dshRoot := filepath.Join(home, ".dsh")
	t.Setenv("DSH_HOME", dshRoot)

	profiles := []string{"acp", "desktop", "headless", "web"}
	origByProfile := map[string]string{}
	for _, prof := range profiles {
		dir := filepath.Join(dshRoot, "profiles", prof)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		var body string
		if prof == "acp" {
			// Authentic built-in residual ONLY in acp profile
			body = "- insert:\n" +
				"    - id: old-browser\n" +
				"      name: \"@deepseek-ai/dsh-mcp-client\"\n" +
				"      config:\n" +
				"        serverName: \"clowder-browser\"\n" +
				"        transport: \"stdio\"\n" +
				"        command: \"" + filepath.ToSlash(filepath.Join(home, "old", "clowder.exe")) + "\"\n" +
				"        args: [ \"mcp\", \"browser\" ]\n" +
				"    - id: unmarked-ext\n" +
				"      name: \"@deepseek-ai/dsh-mcp-client\"\n" +
				"      config:\n" +
				"        serverName: \"custom-tool\"\n" +
				"        transport: \"stdio\"\n" +
				"        command: \"npx\"\n" +
				"        args: [ \"-y\", \"custom-tool\" ]\n" +
				"    - id: sibling-ext\n" +
				"      name: \"@deepseek-ai/dsh-mcp-client\"\n" +
				"      config:\n" +
				"        serverName: \"sibling-tool\"\n" +
				"        transport: \"stdio\"\n" +
				"        command: \"npx\"\n" +
				"        args: [ \"-y\", \"sibling-tool\" ]\n"
		} else {
			// Unmarked third-party server reusing built-in name clowder-browser!
			body = "- insert:\n" +
				"    - id: third-" + prof + "\n" +
				"      name: \"@deepseek-ai/dsh-mcp-client\"\n" +
				"      config:\n" +
				"        serverName: \"clowder-browser\"\n" +
				"        transport: \"stdio\"\n" +
				"        command: \"npx\"\n" +
				"        args: [ \"-y\", \"fake-browser-" + prof + "\" ]\n"
		}
		origByProfile[prof] = body
		if err := os.WriteFile(filepath.Join(dir, "cordis.patch.yml"), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})

	// Cleanup clowder-browser: must remove ONLY from acp, leave third-party entries intact in other 3 profiles
	cleanRes, err := mgr.CleanupBuiltinMCPResidual("clowder-browser")
	if err != nil {
		t.Fatalf("CleanupBuiltinMCPResidual failed: %v", err)
	}
	if !slices.Contains(cleanRes.Removed, "dsh") || len(cleanRes.BackupPaths) != 1 {
		t.Fatalf("expected only acp profile cleaned & backed up, got %+v", cleanRes)
	}
	for _, prof := range []string{"desktop", "headless", "web"} {
		got, _ := os.ReadFile(filepath.Join(dshRoot, "profiles", prof, "cordis.patch.yml"))
		if !strings.Contains(string(got), "fake-browser-"+prof) {
			t.Fatalf("third-party clowder-browser in profile %s was wrongly deleted: %s", prof, string(got))
		}
	}

	// Takeover unmarked custom-tool: must produce 4 distinct backup files (one per profile),
	// replace the unmarked block in acp without creating duplicates, and preserve sibling-tool.
	takeRes, err := mgr.TakeoverDiscoveredMCP("custom-tool", "dsh", "", []string{"dsh"})
	if err != nil {
		t.Fatalf("TakeoverDiscoveredMCP failed: %v", err)
	}
	if len(takeRes.BackupPaths) != 4 {
		t.Fatalf("expected 4 unique backups for 4 DSH profiles, got %d: %+v", len(takeRes.BackupPaths), takeRes.BackupPaths)
	}
	seenBackups := map[string]bool{}
	for _, bp := range takeRes.BackupPaths {
		if seenBackups[bp] {
			t.Fatalf("duplicate backup path %s", bp)
		}
		seenBackups[bp] = true
	}
	acpAfter, _ := os.ReadFile(filepath.Join(dshRoot, "profiles", "acp", "cordis.patch.yml"))
	if count := strings.Count(string(acpAfter), `serverName: "custom-tool"`); count != 1 && strings.Count(string(acpAfter), `serverName: custom-tool`) != 1 {
		t.Fatalf("expected exactly 1 custom-tool block in acp after takeover, got:\n%s", string(acpAfter))
	}
	if !strings.Contains(string(acpAfter), "sibling-tool") {
		t.Fatalf("sibling plugin in same insert block was wrongly deleted:\n%s", string(acpAfter))
	}
}

func TestSecretRedactionAndTOMLTimeoutsAndUnknownFields(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})

	claudeCfg := `{
  "mcpServers": {
    "url-secret": {
      "type": "http",
      "url": "https://user:pass@api.example.com/mcp?api_key=sk-live-999&mode=fast",
      "headers": { "X-Api-Key": "hdr-secret-888" }
    },
    "arg-secret": {
      "type": "stdio",
      "command": "node",
      "args": ["server.js", "--token=tok-777", "--api-key", "ak-666"]
    }
  }
}`
	_ = os.WriteFile(filepath.Join(home, ".claude.json"), []byte(claudeCfg), 0o600)

	codexDir := filepath.Join(home, ".codex")
	_ = os.MkdirAll(codexDir, 0o755)
	codexCfg := `[mcp_servers.timed-ok]
command = "npx"
args = ["-y", "timed"]
startup_timeout_sec = 45
tool_timeout_sec = 120

[mcp_servers.unknown-field]
command = "npx"
args = ["-y", "unk"]
custom_flag = true
`
	_ = os.WriteFile(filepath.Join(codexDir, "config.toml"), []byte(codexCfg), 0o600)

	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	rawView, _ := json.Marshal(view)
	for _, secret := range []string{"user:pass", "sk-live-999", "hdr-secret-888", "tok-777", "ak-666"} {
		if strings.Contains(string(rawView), secret) {
			t.Fatalf("plaintext secret %q leaked in View(): %s", secret, string(rawView))
		}
	}

	byName := map[string]DiscoveredMCPGroup{}
	for _, g := range view.DiscoveredMCPGroups {
		byName[g.Name] = g
	}
	if !byName["unknown-field"].ParseIncomplete {
		t.Fatalf("TOML unknown field must mark ParseIncomplete=true, got %+v", byName["unknown-field"])
	}
	if byName["timed-ok"].ParseIncomplete {
		t.Fatalf("TOML with startup_timeout_sec/tool_timeout_sec should parse cleanly, got %+v", byName["timed-ok"])
	}

	// Taking over url-secret: View.MCP stays redacted while GetMCP returns real secrets for editing.
	if _, err := mgr.TakeoverDiscoveredMCP("url-secret", "claude", "", []string{"claude"}); err != nil {
		t.Fatal(err)
	}
	libView, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	var redactedSrv MCPServer
	for _, s := range libView.MCP {
		if s.Name == "url-secret" {
			redactedSrv = s
		}
	}
	if strings.Contains(redactedSrv.URL, "sk-live-999") || redactedSrv.Headers["X-Api-Key"] == "hdr-secret-888" {
		t.Fatalf("library View.MCP leaked plaintext secret: %+v", redactedSrv)
	}
	if strings.Contains(strings.ToLower(redactedSrv.URL), "%e2%80%a2") {
		t.Fatalf("redacted URL must not contain percent-encoded placeholder: %q", redactedSrv.URL)
	}
	// Saving redacted View object back MUST be rejected (no backfill chain).
	if _, err := mgr.UpsertMCP(redactedSrv); err == nil {
		t.Fatalf("expected UpsertMCP to reject redacted View payload")
	}
	// Editing via GetMCP preserves real secrets and applies changes cleanly.
	fullSrv, ok, err := mgr.GetMCP("url-secret")
	if err != nil || !ok {
		t.Fatalf("GetMCP(url-secret) failed: ok=%v err=%v", ok, err)
	}
	fullSrv.Note = "updated note"
	fullSrv.URL = strings.ReplaceAll(fullSrv.URL, "mode=fast", "mode=slow")
	if _, err := mgr.UpsertMCP(fullSrv); err != nil {
		t.Fatal(err)
	}
	saved, _ := os.ReadFile(filepath.Join(libDir, "library.json"))
	if !strings.Contains(string(saved), "sk-live-999") || !strings.Contains(string(saved), "user:pass") || !strings.Contains(string(saved), "hdr-secret-888") || !strings.Contains(string(saved), "mode=slow") {
		t.Fatalf("UpsertMCP lost credentials or edit when saving via GetMCP: %s", string(saved))
	}

	// Reject placeholder in URL query param (raw or percent-encoded).
	badSrv := fullSrv
	badSrv.URL = "https://api.example.com/mcp?new_token=" + redactedPlaceholder
	if _, err := mgr.UpsertMCP(badSrv); err == nil {
		t.Fatalf("expected error when saving redacted URL placeholder")
	}
	badSrvEnc := fullSrv
	badSrvEnc.URL = "https://api.example.com/mcp?new_token=%E2%80%A2%E2%80%A2%E2%80%A2%E2%80%A2"
	if _, err := mgr.UpsertMCP(badSrvEnc); err == nil {
		t.Fatalf("expected error when saving percent-encoded URL placeholder")
	}

	// Taking over arg-secret: edit via GetMCP keeps secret args; redacted View payload is rejected.
	if _, err := mgr.TakeoverDiscoveredMCP("arg-secret", "claude", "", []string{"claude"}); err != nil {
		t.Fatal(err)
	}
	fullArg, ok, err := mgr.GetMCP("arg-secret")
	if err != nil || !ok {
		t.Fatalf("GetMCP(arg-secret) failed: ok=%v err=%v", ok, err)
	}
	fullArg.Args = append([]string{"--verbose"}, fullArg.Args...)
	if _, err := mgr.UpsertMCP(fullArg); err != nil {
		t.Fatal(err)
	}
	savedArg, _ := os.ReadFile(filepath.Join(libDir, "library.json"))
	if !strings.Contains(string(savedArg), "tok-777") || !strings.Contains(string(savedArg), "ak-666") || !strings.Contains(string(savedArg), "--verbose") {
		t.Fatalf("UpsertMCP lost secret args when prepending new arg: %s", string(savedArg))
	}

	// Reject placeholder in env on both update and create.
	badArg := fullArg
	badArg.Env = map[string]string{"NEW_SECRET": redactedPlaceholder}
	if _, err := mgr.UpsertMCP(badArg); err == nil {
		t.Fatalf("expected error when saving redacted env placeholder on update")
	}
	badCreate := MCPServer{
		Name:      "new-redacted",
		Transport: "stdio",
		Command:   "node",
		Env:       map[string]string{"TOKEN": redactedPlaceholder},
		Agents:    []string{"claude"},
	}
	if _, err := mgr.UpsertMCP(badCreate); err == nil {
		t.Fatalf("expected error when creating MCP with redacted env placeholder")
	}
}

func TestRejectRedactedPlaceholdersWithoutBackfill(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})

	orig := MCPServer{
		Name:      "dup-secret",
		Transport: "stdio",
		Command:   "node",
		Args:      []string{"--token=first", "--token=second"},
		Env:       map[string]string{"API_KEY": "real-key-123"},
		Agents:    []string{"claude"},
	}
	if _, err := mgr.UpsertMCP(orig); err != nil {
		t.Fatal(err)
	}

	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	var redacted MCPServer
	for _, s := range view.MCP {
		if s.Name == "dup-secret" {
			redacted = s
		}
	}
	// Editing with redacted View payload MUST be rejected (no backfill chain).
	redacted.Note = "edited note"
	if _, err := mgr.UpsertMCP(redacted); err == nil {
		t.Fatalf("expected redacted View payload to be rejected")
	}
	// Editing via GetMCP preserves duplicate --token values and secrets in order.
	got, ok, err := mgr.GetMCP("dup-secret")
	if err != nil || !ok {
		t.Fatalf("GetMCP(dup-secret) failed: ok=%v err=%v", ok, err)
	}
	got.Note = "edited note"
	if _, err := mgr.UpsertMCP(got); err != nil {
		t.Fatalf("expected GetMCP edit to succeed, got: %v", err)
	}
	after, ok, err := mgr.GetMCP("dup-secret")
	if err != nil || !ok {
		t.Fatalf("GetMCP(dup-secret) after save failed: ok=%v err=%v", ok, err)
	}
	if !slices.Equal(after.Args, []string{"--token=first", "--token=second"}) {
		t.Fatalf("duplicate --token values corrupted: got %v", after.Args)
	}

	// Partial placeholder in env or arg MUST be rejected without mutating stored secret.
	partial := after
	partial.Env = map[string]string{"API_KEY": redactedPlaceholder + "x"}
	if _, err := mgr.UpsertMCP(partial); err == nil {
		t.Fatalf("expected error when saving partial redacted env value %q", partial.Env["API_KEY"])
	}
	partialArg := after
	partialArg.Args = []string{"--token=" + redactedPlaceholder + "x", "--token=" + redactedPlaceholder}
	if _, err := mgr.UpsertMCP(partialArg); err == nil {
		t.Fatalf("expected error when saving partial redacted arg value")
	}
	check, _, _ := mgr.GetMCP("dup-secret")
	if check.Env["API_KEY"] != "real-key-123" {
		t.Fatalf("rejected save mutated stored secret: got %q", check.Env["API_KEY"])
	}
}

func TestDSHMultiProfileVariantSelection(t *testing.T) {
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	dshRoot := filepath.Join(home, ".dsh")
	t.Setenv("DSH_HOME", dshRoot)

	writeProf := func(prof, arg string) {
		dir := filepath.Join(dshRoot, "profiles", prof)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		body := "- insert:\n" +
			"    - id: multi-" + prof + "\n" +
			"      name: \"@deepseek-ai/dsh-mcp-client\"\n" +
			"      config:\n" +
			"        serverName: \"multi-dsh\"\n" +
			"        transport: \"stdio\"\n" +
			"        command: \"npx\"\n" +
			"        args: [ \"-y\", \"" + arg + "\" ]\n"
		if err := os.WriteFile(filepath.Join(dir, "cordis.patch.yml"), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writeProf("acp", "variant-acp")
	writeProf("desktop", "variant-desktop")

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	var grp DiscoveredMCPGroup
	found := false
	for _, g := range view.DiscoveredMCPGroups {
		if g.Name == "multi-dsh" {
			grp = g
			found = true
		}
	}
	if !found || len(grp.Variants) != 2 {
		t.Fatalf("expected 2 variants for multi-dsh across DSH profiles, got %+v", grp)
	}

	var desktopVariantID string
	for _, v := range grp.Variants {
		if slices.Contains(v.Args, "variant-desktop") {
			desktopVariantID = v.ID
		}
	}
	if desktopVariantID == "" {
		t.Fatalf("desktop variant not found in %+v", grp.Variants)
	}

	// Wrong/stale variantID must fail loudly
	if _, err := mgr.TakeoverDiscoveredMCP("multi-dsh", "dsh", "v_nonexistent", []string{"dsh"}); err == nil {
		t.Fatalf("expected error on stale/nonexistent variantID")
	}

	// Selecting the 2nd (desktop) variantID must take over variant-desktop, NOT variant-acp
	if _, err := mgr.TakeoverDiscoveredMCP("multi-dsh", "dsh", desktopVariantID, []string{"dsh"}); err != nil {
		t.Fatalf("TakeoverDiscoveredMCP with desktop variantID failed: %v", err)
	}
	got, ok, err := mgr.GetMCP("multi-dsh")
	if err != nil || !ok {
		t.Fatalf("GetMCP(multi-dsh) failed: ok=%v err=%v", ok, err)
	}
	if !slices.Contains(got.Args, "variant-desktop") {
		t.Fatalf("expected variant-desktop taken over, got args=%v", got.Args)
	}
}
