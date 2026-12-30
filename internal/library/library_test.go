package library

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func setupTestEnv(t *testing.T) (*Manager, string) {
	t.Helper()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	magpieDir := filepath.Join(home, ".config", "magpie")

	// Seed installed agent directories
	dirs := []string{
		filepath.Join(home, ".claude"),
		filepath.Join(home, ".codex"),
		filepath.Join(home, ".gemini", "antigravity-cli"),
		filepath.Join(home, ".antigravity"),
		filepath.Join(home, ".gemini", "config"),
		filepath.Join(home, ".config", "devin"),
		filepath.Join(home, ".dsh", "profiles", "desktop"),
		filepath.Join(home, ".dsh", "profiles", "web"),
		filepath.Join(home, ".pi", "agent"),
		filepath.Join(home, ".grok"),
		filepath.Join(home, ".zcode", "cli"),
		filepath.Join(home, ".codebuddy"),
		filepath.Join(home, ".workbuddy", "app"),
	}
	for _, d := range dirs {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// Seed Gemini settings.json so gemini target is detected
	if err := os.WriteFile(filepath.Join(home, ".gemini", "settings.json"), []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Seed DSH profile patch files
	dshInit := "- update:\n    id: other-plugin\n    config:\n      flag: true\n- insert:\n    # magpie\n    - id: magpie-mcp-obscura\n      name: \"@deepseek-ai/dsh-mcp-client\"\n      config:\n        serverName: \"obscura\"\n        transport: \"stdio\"\n        command: \"/old/obscura\"\n        args: [ \"mcp\" ]\n"
	for _, prof := range []string{"desktop", "web"} {
		p := filepath.Join(home, ".dsh", "profiles", prof, "cordis.patch.yml")
		if err := os.WriteFile(p, []byte(dshInit), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// Seed WorkBuddy app-config.json
	if err := os.WriteFile(filepath.Join(home, ".workbuddy", "app", "app-config.json"), []byte(`{"theme":"light","personalization":{"customPrompt":"My personal note"}}`+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(libDir, Options{
		HomeDir:     home,
		MagpieDir:   magpieDir,
		DisablePATH: true,
	})
	return mgr, home
}

func TestInstructionsMultiSetSafeWriteAndMagpieTakeover(t *testing.T) {
	t.Parallel()
	mgr, home := setupTestEnv(t)

	// Pre-populate ~/.codex/AGENTS.md with user text + legacy Magpie block
	codexInstr := filepath.Join(home, ".codex", "AGENTS.md")
	initial := "# My own header\n\n<!-- magpie:begin · written by magpie from its Library -->\nOLD MAGPIE RULES\n<!-- magpie:end -->\n\n# My own footer\n"
	if err := os.WriteFile(codexInstr, []byte(initial), 0o644); err != nil {
		t.Fatal(err)
	}

	// Enable instructions for codex, agy, antigravity, workbuddy
	if _, err := mgr.SetInstructionAgents([]string{"codex", "agy", "antigravity", "workbuddy"}); err != nil {
		t.Fatal(err)
	}
	defaultText := "Rule One: Stay clean."
	if _, err := mgr.UpdateInstructionSet(DefaultSetID, UpdateInstrSetInput{Text: &defaultText}); err != nil {
		t.Fatal(err)
	}

	// Add a second set scoped only to codex
	persona, _, err := mgr.CreateInstructionSet("人物画像", "Persona: Concise.", []string{"codex"}, true)
	if err != nil {
		t.Fatal(err)
	}

	// Verify Codex has user header + footer preserved, Magpie block replaced (NOT duplicated), and both sets present
	gotCodex, err := os.ReadFile(codexInstr)
	if err != nil {
		t.Fatal(err)
	}
	s := string(gotCodex)
	if !strings.Contains(s, "# My own header") || !strings.Contains(s, "# My own footer") {
		t.Fatalf("user text lost:\n%s", s)
	}
	if strings.Contains(s, "OLD MAGPIE RULES") || strings.Contains(s, "magpie:begin") {
		t.Fatalf("legacy magpie block was not replaced:\n%s", s)
	}
	if strings.Count(s, BlockBegin) != 1 {
		t.Fatalf("expected exactly 1 clowder block, got:\n%s", s)
	}
	if !strings.Contains(s, "Rule One: Stay clean.") || !strings.Contains(s, "Persona: Concise.") {
		t.Fatalf("expected both instruction sets in codex:\n%s", s)
	}

	// Verify Agy/Antigravity twin file got default set ONLY (not persona)
	agyInstr := filepath.Join(home, ".gemini", "config", "GEMINI.md")
	gotAgy, err := os.ReadFile(agyInstr)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(gotAgy), "Rule One: Stay clean.") || strings.Contains(string(gotAgy), "Persona: Concise.") {
		t.Fatalf("unexpected agy instructions:\n%s", string(gotAgy))
	}

	// Verify WorkBuddy JSON field kept user theme & personal note
	wbBytes, err := os.ReadFile(filepath.Join(home, ".workbuddy", "app", "app-config.json"))
	if err != nil {
		t.Fatal(err)
	}
	var wb map[string]any
	if err := json.Unmarshal(wbBytes, &wb); err != nil {
		t.Fatal(err)
	}
	if wb["theme"] != "light" {
		t.Fatalf("workbuddy theme clobbered: %v", wb)
	}
	prompt := getJSONStringPath(wb, "personalization.customPrompt")
	if !strings.Contains(prompt, "My personal note") || !strings.Contains(prompt, "Rule One: Stay clean.") {
		t.Fatalf("workbuddy customPrompt unexpected: %q", prompt)
	}

	// Disable persona set -> removed from Codex
	off := false
	if _, err := mgr.UpdateInstructionSet(persona.ID, UpdateInstrSetInput{On: &off}); err != nil {
		t.Fatal(err)
	}
	gotCodex2, _ := os.ReadFile(codexInstr)
	if strings.Contains(string(gotCodex2), "Persona: Concise.") {
		t.Fatalf("disabled set still present:\n%s", string(gotCodex2))
	}

	// Withdraw all agents -> Codex retains user header & footer, block removed cleanly
	if _, err := mgr.SetInstructionAgents(nil); err != nil {
		t.Fatal(err)
	}
	gotCodex3, _ := os.ReadFile(codexInstr)
	if strings.Contains(string(gotCodex3), BlockBegin) || !strings.Contains(string(gotCodex3), "# My own header") || !strings.Contains(string(gotCodex3), "# My own footer") {
		t.Fatalf("withdrawal damaged codex file:\n%s", string(gotCodex3))
	}
	// Agy file was created by Clowder and has no user text -> should be removed
	if _, err := os.Stat(agyInstr); !os.IsNotExist(err) {
		t.Fatalf("expected clowder-created GEMINI.md to be removed after withdrawal")
	}
}

func TestMCPSyncAllFormatsAndSurgicalPreservation(t *testing.T) {
	t.Parallel()
	mgr, home := setupTestEnv(t)

	// Pre-populate Codex config.toml with comments and a user-owned MCP server
	codexTOML := filepath.Join(home, ".codex", "config.toml")
	origTOML := `# User comment at top
model = "gpt-5.3-codex"

[mcp_servers.user_own]
command = "/usr/local/bin/my-tool"
args = ["--flag"]

[ui]
theme = "quiet"
`
	if err := os.WriteFile(codexTOML, []byte(origTOML), 0o600); err != nil {
		t.Fatal(err)
	}

	// Pre-populate ~/.claude.json with user keys + user-owned server
	claudeJSON := filepath.Join(home, ".claude.json")
	if err := os.WriteFile(claudeJSON, []byte(`{"numStartups":42,"mcpServers":{"my-own":{"type":"stdio","command":"echo","args":[]}}}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Add stdio MCP server targeting all major formats
	if _, err := mgr.UpsertMCP(MCPServer{
		Name:      "obscura",
		Transport: "stdio",
		Command:   "/usr/local/bin/obscura",
		Args:      []string{"mcp"},
		Env:       map[string]string{"DO_NOT_TRACK": "1", "API_KEY": "${API_KEY}"},
		Agents:    []string{"claude", "codex", "agy", "gemini", "devin", "dsh", "zcode"},
	}); err != nil {
		t.Fatal(err)
	}

	// Add remote HTTP MCP server
	if _, err := mgr.UpsertMCP(MCPServer{
		Name:      "remote-docs",
		Transport: "http",
		URL:       "https://docs.example.com/mcp",
		Headers:   map[string]string{"Authorization": "Bearer ${DOCS_TOKEN}", "X-Custom": "yes"},
		Agents:    []string{"claude", "codex", "agy", "gemini"},
	}); err != nil {
		t.Fatal(err)
	}

	// 1. Verify Codex TOML kept comments, user_own, [ui], and properly formatted env_vars & bearer_token_env_var
	gotTOMLBytes, err := os.ReadFile(codexTOML)
	if err != nil {
		t.Fatal(err)
	}
	gotTOML := string(gotTOMLBytes)
	for _, want := range []string{
		"# User comment at top",
		`[mcp_servers.user_own]`,
		`[ui]`,
		`[mcp_servers.obscura]`,
		`env_vars = ["API_KEY"]`,
		`[mcp_servers.remote-docs]`,
		`bearer_token_env_var = "DOCS_TOKEN"`,
	} {
		if !strings.Contains(gotTOML, want) {
			t.Fatalf("codex config.toml missing %q:\n%s", want, gotTOML)
		}
	}

	// 2. Verify Claude JSON kept numStartups and my-own
	gotClaudeBytes, _ := os.ReadFile(claudeJSON)
	var claudeObj map[string]any
	if err := json.Unmarshal(gotClaudeBytes, &claudeObj); err != nil {
		t.Fatal(err)
	}
	if claudeObj["numStartups"].(float64) != 42 {
		t.Fatalf("claude numStartups clobbered")
	}
	claudeServers := claudeObj["mcpServers"].(map[string]any)
	if _, ok := claudeServers["my-own"]; !ok {
		t.Fatalf("claude user-owned server deleted")
	}
	if _, ok := claudeServers["obscura"]; !ok {
		t.Fatalf("claude obscura not written")
	}

	// 3. Verify Antigravity used serverUrl and Gemini used httpUrl
	agyBytes, _ := os.ReadFile(filepath.Join(home, ".gemini", "config", "mcp_config.json"))
	if !strings.Contains(string(agyBytes), `"serverUrl": "https://docs.example.com/mcp"`) {
		t.Fatalf("antigravity missing serverUrl:\n%s", string(agyBytes))
	}
	gemBytes, _ := os.ReadFile(filepath.Join(home, ".gemini", "settings.json"))
	if !strings.Contains(string(gemBytes), `"httpUrl": "https://docs.example.com/mcp"`) {
		t.Fatalf("gemini missing httpUrl:\n%s", string(gemBytes))
	}

	// 4. Verify DSH replaced legacy magpie-mcp-obscura with clowder-mcp-obscura in BOTH profiles & preserved other-plugin
	for _, prof := range []string{"desktop", "web"} {
		dshBytes, err := os.ReadFile(filepath.Join(home, ".dsh", "profiles", prof, "cordis.patch.yml"))
		if err != nil {
			t.Fatal(err)
		}
		ds := string(dshBytes)
		if !strings.Contains(ds, "id: other-plugin") {
			t.Fatalf("dsh %s lost user patch:\n%s", prof, ds)
		}
		if strings.Contains(ds, "magpie-mcp-obscura") {
			t.Fatalf("dsh %s did not replace legacy magpie block:\n%s", prof, ds)
		}
		if !strings.Contains(ds, "id: clowder-mcp-obscura") || !strings.Contains(ds, "API_KEY: !!js process.env.API_KEY") {
			t.Fatalf("dsh %s missing clowder block or !!js env:\n%s", prof, ds)
		}
	}

	// 5. Verify Discovery finds unmanaged user_own (codex) and my-own (claude)
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	var discNames []string
	for _, d := range view.DiscoveredMCP {
		discNames = append(discNames, d.Name+"@"+d.AgentID)
	}
	joinedDisc := strings.Join(discNames, ",")
	if !strings.Contains(joinedDisc, "user_own@codex") || !strings.Contains(joinedDisc, "my-own@claude") {
		t.Fatalf("expected discovered unmanaged MCPs, got: %v", discNames)
	}

	// 6. Delete obscura -> removed from Codex & DSH, user_own untouched
	if _, err := mgr.DeleteMCP("obscura"); err != nil {
		t.Fatal(err)
	}
	gotTOMLAfter, _ := os.ReadFile(codexTOML)
	if strings.Contains(string(gotTOMLAfter), "[mcp_servers.obscura]") || !strings.Contains(string(gotTOMLAfter), "[mcp_servers.user_own]") {
		t.Fatalf("codex after delete unexpected:\n%s", string(gotTOMLAfter))
	}
}

func TestSkillsSyncConflictProtectionAndImport(t *testing.T) {
	t.Parallel()
	mgr, home := setupTestEnv(t)

	// Create a local skill folder to import
	srcSkill := filepath.Join(t.TempDir(), "my-skill")
	if err := os.MkdirAll(srcSkill, 0o755); err != nil {
		t.Fatal(err)
	}
	skillMD := "---\nname: my-skill\ndescription: Does awesome things\n---\n# Body\n"
	if err := os.WriteFile(filepath.Join(srcSkill, "SKILL.md"), []byte(skillMD), 0o644); err != nil {
		t.Fatal(err)
	}

	// Put a user-owned unmanaged directory with the same name in ~/.codex/skills/my-skill
	codexConflict := filepath.Join(home, ".codex", "skills", "my-skill")
	if err := os.MkdirAll(codexConflict, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(codexConflict, "OWN.txt"), []byte("do not touch"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Put a legacy .clowder-v2 link in ~/.claude/skills/my-skill -> should be cleanly taken over
	legacyV2Target := filepath.Join(home, ".clowder-v2", "library", "skills", "my-skill")
	if err := os.MkdirAll(legacyV2Target, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(home, ".claude", "skills"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := procutil.LinkDir(legacyV2Target, filepath.Join(home, ".claude", "skills", "my-skill")); err != nil {
		t.Fatal(err)
	}

	// Put a legacy Magpie link in ~/.gemini/config/skills/my-skill -> should also be cleanly taken over
	legacyTarget := filepath.Join(home, ".config", "magpie", "library", "skills", "my-skill")
	if err := os.MkdirAll(legacyTarget, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(home, ".gemini", "config", "skills"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := procutil.LinkDir(legacyTarget, filepath.Join(home, ".gemini", "config", "skills", "my-skill")); err != nil {
		t.Fatal(err)
	}

	imported, syncRes, err := mgr.ImportSkills(context.Background(), srcSkill, []string{"claude", "codex", "antigravity"}, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(imported) != 1 || imported[0].Name != "my-skill" || imported[0].Description != "Does awesome things" {
		t.Fatalf("unexpected imported skills: %+v", imported)
	}

	// Claude (.clowder-v2) and Antigravity (magpie) links should now point to Clowder-L library
	claudeLinkPath := filepath.Join(home, ".claude", "skills", "my-skill")
	linkDst, isLink := procutil.ReadLink(claudeLinkPath)
	if !isLink || !procutil.SamePath(linkDst, mgr.skillPath("my-skill")) {
		t.Fatalf("expected claude link to point to clowder library, got %q isLink=%v", linkDst, isLink)
	}
	agyLinkPath := filepath.Join(home, ".gemini", "config", "skills", "my-skill")
	agyDst, agyIsLink := procutil.ReadLink(agyLinkPath)
	if !agyIsLink || !procutil.SamePath(agyDst, mgr.skillPath("my-skill")) {
		t.Fatalf("expected antigravity link to point to clowder library, got %q isLink=%v", agyDst, agyIsLink)
	}

	// Codex unmanaged skill should NOT be overwritten, and a problem must be reported
	if b, err := os.ReadFile(filepath.Join(codexConflict, "OWN.txt")); err != nil || string(b) != "do not touch" {
		t.Fatalf("user-owned codex skill was clobbered!")
	}
	if len(syncRes.Problems) == 0 {
		t.Fatalf("expected conflict problem for codex unmanaged skill")
	}

	// Switch to copy mode -> claude gets a real directory with marker
	if _, err := mgr.SetSkillMode("copy"); err != nil {
		t.Fatal(err)
	}
	fi, err := os.Lstat(claudeLinkPath)
	if err != nil || procutil.IsLink(claudeLinkPath) || !fi.IsDir() {
		t.Fatalf("expected copy mode directory for claude, got %v err=%v", fi, err)
	}
	if _, err := os.Stat(filepath.Join(home, ".claude", "skills", "my-skill", skillCopyMarker)); err != nil {
		t.Fatalf("missing copy marker file")
	}
}

func TestProjectOverridesAndGitInfoExclude(t *testing.T) {
	t.Parallel()
	mgr, _ := setupTestEnv(t)

	// Import one skill and add one MCP server to library
	srcSkill := filepath.Join(t.TempDir(), "proj-skill")
	_ = os.MkdirAll(srcSkill, 0o755)
	_ = os.WriteFile(filepath.Join(srcSkill, "SKILL.md"), []byte("---\nname: proj-skill\ndescription: test\n---\n"), 0o644)
	if _, _, err := mgr.ImportSkills(context.Background(), srcSkill, nil, false); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.UpsertMCP(MCPServer{
		Name: "proj-mcp", Transport: "stdio", Command: "echo", Args: []string{"hi"},
	}); err != nil {
		t.Fatal(err)
	}

	// Create a fake git repository with an existing AGENTS.md
	projDir := filepath.Join(t.TempDir(), "my-repo")
	if err := os.MkdirAll(filepath.Join(projDir, ".git", "info"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(projDir, "AGENTS.md"), []byte("# Repo Docs\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Apply project instructions (claude + codex), project skill (claude + agy), project MCP (claude + codex)
	if _, err := mgr.SetProjectInstructions(projDir, "Project rule alpha", []string{"claude", "codex"}); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.SetProjectSkill(projDir, "proj-skill", []string{"claude", "agy"}); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.SetProjectMCP(projDir, "proj-mcp", []string{"claude", "codex"}); err != nil {
		t.Fatal(err)
	}

	// Existing AGENTS.md keeps "# Repo Docs" + appended clowder block
	agBytes, _ := os.ReadFile(filepath.Join(projDir, "AGENTS.md"))
	if !strings.Contains(string(agBytes), "# Repo Docs") || !strings.Contains(string(agBytes), "Project rule alpha") {
		t.Fatalf("AGENTS.md unexpected:\n%s", string(agBytes))
	}
	// Newly created CLAUDE.md exists
	if _, err := os.Stat(filepath.Join(projDir, "CLAUDE.md")); err != nil {
		t.Fatalf("CLAUDE.md not created: %v", err)
	}
	// Antigravity project skill MUST be a copy (not symlink/junction)
	agySkillPath := filepath.Join(projDir, ".agents", "skills", "proj-skill")
	if fi, err := os.Lstat(agySkillPath); err != nil || procutil.IsLink(agySkillPath) || !fi.IsDir() {
		t.Fatalf("expected Antigravity project skill to be a real directory copy, got %v err=%v", fi, err)
	}
	// Claude project skill is a link (symlink on Unix / symlink or NTFS junction on Windows)
	claudeSkillPath := filepath.Join(projDir, ".claude", "skills", "proj-skill")
	if target, isLink := procutil.ReadLink(claudeSkillPath); !isLink || !procutil.SamePath(target, mgr.skillPath("proj-skill")) {
		fi, err := os.Lstat(claudeSkillPath)
		t.Fatalf("expected Claude project skill to be a link to %q, got target=%q isLink=%v fi=%v err=%v", mgr.skillPath("proj-skill"), target, isLink, fi, err)
	}

	// Verify .git/info/exclude lists created files, NOT pre-existing AGENTS.md, and .gitignore was NOT created
	if _, err := os.Stat(filepath.Join(projDir, ".gitignore")); !os.IsNotExist(err) {
		t.Fatalf(".gitignore must not be touched")
	}
	exclBytes, err := os.ReadFile(filepath.Join(projDir, ".git", "info", "exclude"))
	if err != nil {
		t.Fatal(err)
	}
	excl := string(exclBytes)
	for _, want := range []string{"/CLAUDE.md", "/.claude/skills/proj-skill", "/.agents/skills/proj-skill", "/.mcp.json", "/.codex/config.toml"} {
		if !strings.Contains(excl, want) {
			t.Fatalf("info/exclude missing %q:\n%s", want, excl)
		}
	}
	if strings.Contains(excl, "/AGENTS.md") {
		t.Fatalf("pre-existing AGENTS.md should NOT be added to info/exclude:\n%s", excl)
	}

	// Remove project -> removes clowder-created files, restores AGENTS.md, clears info/exclude block
	if _, err := mgr.RemoveProject(projDir); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(projDir, "CLAUDE.md")); !os.IsNotExist(err) {
		t.Fatalf("CLAUDE.md should be cleaned up on project removal")
	}
	agAfter, _ := os.ReadFile(filepath.Join(projDir, "AGENTS.md"))
	if strings.Contains(string(agAfter), BlockBegin) || !strings.Contains(string(agAfter), "# Repo Docs") {
		t.Fatalf("AGENTS.md after cleanup unexpected:\n%s", string(agAfter))
	}
	exclAfter, _ := os.ReadFile(filepath.Join(projDir, ".git", "info", "exclude"))
	if strings.Contains(string(exclAfter), excludeBlockEnd) {
		t.Fatalf("info/exclude block not removed:\n%s", string(exclAfter))
	}
}

func TestImportFromMagpieAndTakeover(t *testing.T) {
	t.Parallel()
	mgr, home := setupTestEnv(t)
	magpieDir := filepath.Join(home, ".config", "magpie")
	magpieLib := filepath.Join(magpieDir, "library")
	_ = os.MkdirAll(filepath.Join(magpieLib, "instruction-sets"), 0o755)
	_ = os.MkdirAll(filepath.Join(magpieLib, "skills", "lesson"), 0o755)

	_ = os.WriteFile(filepath.Join(magpieLib, "instructions.md"), []byte("Global Rule A\n"), 0o644)
	_ = os.WriteFile(filepath.Join(magpieLib, "instruction-sets", "persona.md"), []byte("Persona B\n"), 0o644)
	_ = os.WriteFile(filepath.Join(magpieLib, "skills", "lesson", "SKILL.md"), []byte("---\nname: lesson\ndescription: Reflect\n---\n"), 0o644)

	magpieJSON := `{
  "instructions": {
    "agents": ["codex", "agy"],
    "each": true,
    "sets": [
      {"id": "default", "name": "", "on": true},
      {"id": "persona", "name": "人物画像", "on": true, "agents": ["codex"], "picked": true}
    ]
  },
  "mcp": [
    {"name": "obscura", "transport": "stdio", "command": "/usr/local/bin/obscura", "args": ["mcp"], "agents": ["codex", "dsh"], "local": true}
  ],
  "skills": [
    {"name": "lesson", "agents": ["codex", "agy"]}
  ],
  "applied": {
    "codex": {"instructions": true, "mcp": ["obscura"], "skills": ["lesson"]},
    "dsh": {"instructions": false, "mcp": ["obscura"], "skills": []}
  }
}`
	if err := os.WriteFile(filepath.Join(magpieDir, "library.json"), []byte(magpieJSON), 0o644); err != nil {
		t.Fatal(err)
	}

	// Dry run first
	dry, err := mgr.ImportFromMagpie(magpieDir, true, false)
	if err != nil {
		t.Fatal(err)
	}
	if dry.SetsImported != 2 || dry.MCPImported != 1 || dry.SkillsImported != 1 {
		t.Fatalf("unexpected dry run result: %+v", dry)
	}
	viewBefore, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	if !viewBefore.MagpieDetected || viewBefore.MagpieImported {
		t.Fatalf("dry-run should keep magpieDetected=true magpieImported=false, got detected=%v imported=%v",
			viewBefore.MagpieDetected, viewBefore.MagpieImported)
	}

	// Full import with takeover
	res, err := mgr.ImportFromMagpie(magpieDir, false, true)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Sync.Problems) > 0 {
		t.Fatalf("unexpected sync problems: %+v", res.Sync.Problems)
	}
	viewAfter, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	if !viewAfter.MagpieDetected || !viewAfter.MagpieImported {
		t.Fatalf("after import want magpieDetected=true magpieImported=true, got detected=%v imported=%v",
			viewAfter.MagpieDetected, viewAfter.MagpieImported)
	}

	// Verify codex AGENTS.md has Clowder block with both sets
	codexMD, err := os.ReadFile(filepath.Join(home, ".codex", "AGENTS.md"))
	if err != nil || !strings.Contains(string(codexMD), "Global Rule A") || !strings.Contains(string(codexMD), "Persona B") {
		t.Fatalf("codex AGENTS.md after takeover unexpected: err=%v\n%s", err, string(codexMD))
	}
	// Verify skill link points to Clowder library
	dst, isLink := procutil.ReadLink(filepath.Join(home, ".codex", "skills", "lesson"))
	if !isLink || !procutil.SamePath(dst, mgr.skillPath("lesson")) {
		t.Fatalf("codex skill link not taken over: target=%q isLink=%v", dst, isLink)
	}
	// Verify DSH MCP took over magpie-mcp-obscura
	dshDesk, _ := os.ReadFile(filepath.Join(home, ".dsh", "profiles", "desktop", "cordis.patch.yml"))
	if strings.Contains(string(dshDesk), "magpie-mcp-obscura") || !strings.Contains(string(dshDesk), "clowder-mcp-obscura") {
		t.Fatalf("dsh did not take over obscura:\n%s", string(dshDesk))
	}
	// Subsequent writes (cloneLibrary/metaCache) and fresh reloads from library.json must preserve magpieImported.
	if _, err := mgr.SetSkillMode("copy"); err != nil {
		t.Fatal(err)
	}
	reloaded := NewManager(mgr.dir, Options{HomeDir: home, MagpieDir: magpieDir, DisablePATH: true})
	viewReloaded, err := reloaded.View()
	if err != nil {
		t.Fatal(err)
	}
	if !viewReloaded.MagpieImported {
		t.Fatalf("reloaded library view lost magpieImported=true")
	}
}

func TestViewJSONNeverEmitsNullSlices(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	mgr := NewManager(libDir, Options{
		HomeDir:     home,
		MagpieDir:   filepath.Join(home, ".config", "magpie"),
		DisablePATH: true,
	})

	// Seed a skill with empty agents, an MCP server with empty agents, and a project with empty slices/maps.
	srcSkill := filepath.Join(t.TempDir(), "empty-agent-skill")
	if err := os.MkdirAll(srcSkill, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(srcSkill, "SKILL.md"), []byte("# Empty\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, _, err := mgr.ImportSkills(context.Background(), srcSkill, nil, false); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.UpsertMCP(MCPServer{Name: "empty-mcp", Transport: "stdio", Command: "echo"}); err != nil {
		t.Fatal(err)
	}
	projDir := filepath.Join(t.TempDir(), "proj")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, _, err := mgr.AddProject(projDir); err != nil {
		t.Fatal(err)
	}

	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(view)
	if err != nil {
		t.Fatal(err)
	}

	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"targets", "instrAgents", "instrSets", "mcp", "skills", "projects"} {
		if _, ok := decoded[key].([]any); !ok {
			t.Fatalf("expected top-level %q to be JSON array, got %T (%v)", key, decoded[key], decoded[key])
		}
	}
	for i, item := range decoded["instrSets"].([]any) {
		m := item.(map[string]any)
		if _, ok := m["agents"].([]any); !ok {
			t.Fatalf("instrSets[%d].agents is not JSON array: %T (%v)", i, m["agents"], m["agents"])
		}
	}
	for i, item := range decoded["skills"].([]any) {
		m := item.(map[string]any)
		if _, ok := m["agents"].([]any); !ok {
			t.Fatalf("skills[%d].agents is not JSON array: %T (%v)", i, m["agents"], m["agents"])
		}
	}
	for i, item := range decoded["mcp"].([]any) {
		m := item.(map[string]any)
		if _, ok := m["agents"].([]any); !ok {
			t.Fatalf("mcp[%d].agents is not JSON array: %T (%v)", i, m["agents"], m["agents"])
		}
	}
	for i, item := range decoded["projects"].([]any) {
		m := item.(map[string]any)
		if _, ok := m["instrAgents"].([]any); !ok {
			t.Fatalf("projects[%d].instrAgents is not JSON array: %T (%v)", i, m["instrAgents"], m["instrAgents"])
		}
		if _, ok := m["skills"].(map[string]any); !ok {
			t.Fatalf("projects[%d].skills is not JSON object: %T (%v)", i, m["skills"], m["skills"])
		}
		if _, ok := m["servers"].(map[string]any); !ok {
			t.Fatalf("projects[%d].servers is not JSON object: %T (%v)", i, m["servers"], m["servers"])
		}
	}
}

func TestFollowInstalledTargets(t *testing.T) {
	home := t.TempDir()
	dir := filepath.Join(home, "library")
	mgr := NewManager(dir, Options{HomeDir: home, DisablePATH: true})
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	mkdir := func(path string) { check(os.MkdirAll(filepath.Join(home, path), 0755)) }
	write := func(path, text string) { check(os.WriteFile(filepath.Join(home, path), []byte(text), 0644)) }
	mkdir(".codex")
	for name, ids := range map[string][]string{"empty": {}, "full": {"codex"}, "partial": {"pi"}} {
		_, err := mgr.UpsertMCP(MCPServer{Name: name, Command: "demo", Agents: ids})
		check(err)
	}
	srv := MCPServer{Name: "follow", Command: "demo"}
	_, err := mgr.UpsertBuiltinMCP(srv)
	check(err)
	_, err = mgr.ToggleMCP(srv.Name, false)
	check(err)
	mkdir(".claude")
	ids, _, err := mgr.SyncIfMissingForAllAgents()
	check(err)
	if len(ids) != 0 {
		t.Fatal(ids)
	}
	_, err = mgr.ToggleMCP(srv.Name, true)
	check(err)
	v, err := mgr.View()
	check(err)
	for _, s := range v.MCP {
		if s.Name == "follow" {
			if !s.AllAgents {
				t.Fatal(s)
			}
			s.Note = "edited"
			_, err = mgr.UpsertMCP(s)
			check(err)
		}
	}
	_, err = mgr.SetSkillMode("copy")
	check(err)
	mkdir("demo")
	write("demo/SKILL.md", "---\nname: demo\ndescription: Test\n---\n")
	_, _, err = mgr.ImportSkills(context.Background(), filepath.Join(home, "demo"), nil, true)
	check(err)
	_, _, err = mgr.ImportSkills(context.Background(), filepath.Join(home, "demo"), nil, true)
	var existsErr *SkillExistsError
	if !errors.As(err, &existsErr) || !slices.Equal(existsErr.Existing, []string{"demo"}) {
		t.Fatalf("expected SkillExistsError for demo, got %v", err)
	}
	_, _, err = mgr.ImportSkillsWithReplace(context.Background(), filepath.Join(home, "demo"), nil, true, []string{"demo"})
	check(err)
	defer RegisterPluginTargets(snapshotPluginTargets())
	mkdir("plugin")
	write("plugin/config.json", "{")
	p := PluginTargetSpec{ID: "extra", ConfigDirUnix: "~/plugin", MCPPath: "config.json", SkillsDir: "skills"}
	twin := p
	twin.ID = "other"
	RegisterPluginTargets([]PluginTargetSpec{p, twin, {ID: "limited", ConfigDirUnix: "~/plugin"}})
	mkdir(".pi/agent")
	_, res, err := mgr.SyncIfMissingForAllAgents()
	check(err)
	v, err = mgr.View()
	check(err)
	if len(res.Problems) == 0 || len(v.Problems) == 0 {
		t.Fatal("missing warning", res)
	}
	write("plugin/config.json", "{\"mcpServers\":{\"user\":{\"command\":\"mine\"}}}")
	_, err = mgr.Sync()
	check(err)
	v, err = mgr.View()
	check(err)
	if len(v.Problems) > 0 || !v.Skills[0].AllAgents {
		t.Fatal(v.Problems)
	}
	for _, path := range []string{"plugin/skills/demo/SKILL.md", ".pi/agent/skills/demo/SKILL.md"} {
		_, err = os.Stat(filepath.Join(home, path))
		check(err)
	}
	b, err := os.ReadFile(filepath.Join(home, "plugin/config.json"))
	check(err)
	if !strings.Contains(string(b), "mine") || strings.Count(string(b), "\"follow\"") != 1 || strings.Contains(string(b), "full") || strings.Contains(string(b), "empty") || strings.Contains(string(b), "partial") {
		t.Fatal(string(b))
	}
	file := filepath.Join(dir, "library.json")
	stamp := time.Unix(1700000000, 0)
	check(os.Chtimes(file, stamp, stamp))
	ids, _, err = mgr.SyncIfMissingForAllAgents()
	check(err)
	fi, err := os.Stat(file)
	check(err)
	if len(ids) > 0 || !fi.ModTime().Equal(stamp) {
		t.Fatal(ids, fi.ModTime())
	}
	_, err = mgr.SetMCPAgents("follow", nil, false)
	check(err)
	_, err = mgr.UpsertBuiltinMCP(srv)
	check(err)
	v, err = mgr.View()
	check(err)
	for _, s := range v.MCP {
		if s.AllAgents || s.Name == "follow" && len(s.Agents) > 0 {
			t.Fatal(s)
		}
	}

	t.Run("SyncPluginResourcesBackfillsAllAgentsMCPToNewPluginTarget", func(t *testing.T) {
		prev := snapshotPluginTargets()
		t.Cleanup(func() { RegisterPluginTargets(prev) })
		RegisterPluginTargets(nil)

		h2 := t.TempDir()
		check(os.MkdirAll(filepath.Join(h2, ".claude"), 0o755))
		check(os.MkdirAll(filepath.Join(h2, ".extcli"), 0o755))

		m2 := NewManager(filepath.Join(h2, ".clowder-l", "library"), Options{HomeDir: h2, DisablePATH: true})
		_, err := m2.UpsertBuiltinMCP(MCPServer{
			Name:      "clowder-browser",
			Transport: "stdio",
			Command:   "clowder",
			Args:      []string{"mcp", "browser"},
			Local:     true,
		})
		check(err)

		RegisterPluginTargets([]PluginTargetSpec{{
			ID:               "extcli",
			Name:             "Ext CLI",
			ConfigDirUnix:    "~/.extcli",
			ConfigDirWindows: "~/.extcli",
			MCPPath:          "~/.extcli.json",
			MCPFormat:        "claude",
		}})

		res1, err := m2.SyncPluginResources(PluginBundledResources{})
		check(err)
		if res1.Changed == 0 {
			t.Fatalf("expected clowder-browser backfilled to newly registered plugin target, got %+v", res1)
		}
		raw, err := os.ReadFile(filepath.Join(h2, ".extcli.json"))
		check(err)
		if !strings.Contains(string(raw), `"clowder-browser"`) {
			t.Fatalf("expected clowder-browser in ~/.extcli.json, got %s", raw)
		}
		res2, err := m2.SyncPluginResources(PluginBundledResources{})
		check(err)
		if res2.Changed != 0 {
			t.Fatalf("expected second SyncPluginResources to be no-op, got %+v", res2)
		}
	})

	t.Run("SyncPluginResourcesMigratesWhenPluginMCPPathChanges", func(t *testing.T) {
		prev := snapshotPluginTargets()
		t.Cleanup(func() { RegisterPluginTargets(prev) })
		RegisterPluginTargets(nil)

		h2 := t.TempDir()
		check(os.MkdirAll(filepath.Join(h2, ".extcli"), 0o755))

		// 1. Initial sync writes to the old path (~/.extcli/.extcli.json).
		RegisterPluginTargets([]PluginTargetSpec{{
			ID:               "extcli",
			Name:             "Ext CLI",
			ConfigDirUnix:    "~/.extcli",
			ConfigDirWindows: "~/.extcli",
			MCPPath:          ".extcli.json",
			MCPFormat:        "claude",
		}})
		m2 := NewManager(filepath.Join(h2, ".clowder-l", "library"), Options{HomeDir: h2, DisablePATH: true})
		_, err := m2.UpsertBuiltinMCP(MCPServer{
			Name:      "clowder-browser",
			Transport: "stdio",
			Command:   "clowder",
			Args:      []string{"mcp", "browser"},
			Local:     true,
		})
		check(err)

		// 2. Plugin update changes MCPPath to ~/.extcli.json; SyncPluginResources must migrate.
		RegisterPluginTargets([]PluginTargetSpec{{
			ID:               "extcli",
			Name:             "Ext CLI",
			ConfigDirUnix:    "~/.extcli",
			ConfigDirWindows: "~/.extcli",
			MCPPath:          "~/.extcli.json",
			MCPFormat:        "claude",
		}})
		res1, err := m2.SyncPluginResources(PluginBundledResources{})
		check(err)
		if res1.Changed == 0 {
			t.Fatalf("expected clowder-browser migrated to new MCP path, got %+v", res1)
		}
		raw, err := os.ReadFile(filepath.Join(h2, ".extcli.json"))
		check(err)
		if !strings.Contains(string(raw), `"clowder-browser"`) {
			t.Fatalf("expected clowder-browser in ~/.extcli.json, got %s", raw)
		}
		res2, err := m2.SyncPluginResources(PluginBundledResources{})
		check(err)
		if res2.Changed != 0 {
			t.Fatalf("expected second SyncPluginResources after migration to be no-op, got %+v", res2)
		}

		// 3. Legacy library.json (applied.mcp recorded without mcpPath) also backfills when target file lacks server.
		check(os.Remove(filepath.Join(h2, ".extcli.json")))
		metaPath := filepath.Join(h2, ".clowder-l", "library", "library.json")
		metaRaw, err := os.ReadFile(metaPath)
		check(err)
		var lib Library
		check(json.Unmarshal(metaRaw, &lib))
		ap := lib.Applied["extcli"]
		ap.MCPPath = ""
		lib.Applied["extcli"] = ap
		patched, err := json.MarshalIndent(lib, "", "  ")
		check(err)
		check(os.WriteFile(metaPath, patched, 0o644))

		m3 := NewManager(filepath.Join(h2, ".clowder-l", "library"), Options{HomeDir: h2, DisablePATH: true})
		res3, err := m3.SyncPluginResources(PluginBundledResources{})
		check(err)
		if res3.Changed == 0 {
			t.Fatalf("expected legacy applied entry without mcpPath to backfill missing target file, got %+v", res3)
		}
		raw3, err := os.ReadFile(filepath.Join(h2, ".extcli.json"))
		check(err)
		if !strings.Contains(string(raw3), `"clowder-browser"`) {
			t.Fatalf("expected clowder-browser backfilled in ~/.extcli.json, got %s", raw3)
		}
	})
}

func TestFollowSkipsUnsupportedMCPAndPreservesSkillConflict(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	dir := filepath.Join(home, "library")
	mgr := NewManager(dir, Options{HomeDir: home, DisablePATH: true})
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	mkdir := func(path string) { check(os.MkdirAll(filepath.Join(home, path), 0755)) }
	for _, srv := range []MCPServer{
		{Name: "stream", Transport: "sse", URL: "https://example.org/sse"},
		{Name: "not.dsh", Command: "demo"},
		{Name: strings.Repeat("a", 33), Command: "demo"},
	} {
		srv.AllAgents = true
		_, err := mgr.UpsertMCP(srv)
		check(err)
	}
	mkdir(".dsh")
	file := filepath.Join(dir, "library.json")
	unchanged := func() {
		t.Helper()
		stamp := time.Unix(1700000000, 0)
		check(os.Chtimes(file, stamp, stamp))
		ids, res, err := mgr.SyncIfMissingForAllAgents()
		check(err)
		fi, err := os.Stat(file)
		check(err)
		if len(ids) != 0 || res.Changed != 0 || !fi.ModTime().Equal(stamp) {
			t.Fatalf("unexpected sync %v %+v %v", ids, res, fi.ModTime())
		}
	}
	unchanged()
	unchanged()

	mkdir("demo")
	check(os.WriteFile(filepath.Join(home, "demo", "SKILL.md"), []byte("---\nname: demo\ndescription: Test\n---\n"), 0644))
	_, err := mgr.SetSkillMode("copy")
	check(err)
	_, _, err = mgr.ImportSkills(context.Background(), filepath.Join(home, "demo"), nil, true)
	check(err)
	mkdir(".codex/skills/demo")
	own := filepath.Join(home, ".codex", "skills", "demo", "SKILL.md")
	check(os.WriteFile(own, []byte("mine"), 0644))
	_, res, err := mgr.SyncIfMissingForAllAgents()
	check(err)
	if len(res.Problems) == 0 {
		t.Fatal("missing user skill conflict")
	}
	unchanged()
	v, err := mgr.View()
	check(err)
	raw, err := os.ReadFile(own)
	check(err)
	if len(v.Problems) == 0 || string(raw) != "mine" {
		t.Fatal("lost conflict or overwrote user skill")
	}
}

func TestUpsertMCPValidation(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	mgr := NewManager(filepath.Join(home, ".clowder-l", "library"), Options{
		HomeDir:     home,
		DisablePATH: true,
	})

	invalidCases := []struct {
		name      string
		srv       MCPServer
		wantField string
	}{
		{
			name:      "unknown transport",
			srv:       MCPServer{Name: "bad-tr", Transport: "weird", URL: "https://example.com/mcp"},
			wantField: "transport",
		},
		{
			name:      "ws transport rejected",
			srv:       MCPServer{Name: "bad-tr-ws", Transport: "ws", URL: "https://example.com/mcp"},
			wantField: "transport",
		},
		{
			name:      "empty remote url",
			srv:       MCPServer{Name: "empty-url", Transport: "http", URL: "   "},
			wantField: "url",
		},
		{
			name:      "not a url with spaces",
			srv:       MCPServer{Name: "spaces", Transport: "http", URL: "not a url"},
			wantField: "url",
		},
		{
			name:      "bare host without scheme",
			srv:       MCPServer{Name: "no-scheme", Transport: "http", URL: "example.com/mcp"},
			wantField: "url",
		},
		{
			name:      "non http scheme",
			srv:       MCPServer{Name: "ftp-url", Transport: "http", URL: "ftp://example.com/mcp"},
			wantField: "url",
		},
		{
			name:      "sse invalid url",
			srv:       MCPServer{Name: "sse-bad", Transport: "sse", URL: "javascript:alert(1)"},
			wantField: "url",
		},
		{
			name:      "missing host",
			srv:       MCPServer{Name: "no-host", Transport: "http", URL: "https:///mcp"},
			wantField: "url",
		},
		{
			name:      "trailing colon port",
			srv:       MCPServer{Name: "empty-port", Transport: "http", URL: "https://example.com:/mcp"},
			wantField: "url",
		},
		{
			name:      "port zero",
			srv:       MCPServer{Name: "port-zero", Transport: "http", URL: "http://127.0.0.1:0/mcp"},
			wantField: "url",
		},
		{
			name:      "port out of range",
			srv:       MCPServer{Name: "port-high", Transport: "http", URL: "http://127.0.0.1:65536/mcp"},
			wantField: "url",
		},
		{
			name:      "control char in url",
			srv:       MCPServer{Name: "ctrl-char", Transport: "http", URL: "https://example.com/mcp\nfoo"},
			wantField: "url",
		},
		{
			name:      "invalid ipv4 host",
			srv:       MCPServer{Name: "bad-ip", Transport: "http", URL: "http://999.999.999.999/mcp"},
			wantField: "url",
		},
		{
			name:      "invalid hostname label",
			srv:       MCPServer{Name: "bad-host", Transport: "http", URL: "https://-bad.example.com/mcp"},
			wantField: "url",
		},
		{
			name:      "inferred remote with invalid url",
			srv:       MCPServer{Name: "inferred-bad", URL: "not a url"},
			wantField: "url",
		},
	}

	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := mgr.UpsertMCP(tc.srv); err == nil {
				t.Fatalf("expected error for %+v, got nil", tc.srv)
			} else if !strings.Contains(strings.ToLower(err.Error()), tc.wantField) {
				t.Fatalf("expected error mentioning %q, got %q", tc.wantField, err.Error())
			}
		})
	}

	view, err := mgr.View()
	if err != nil {
		t.Fatalf("view: %v", err)
	}
	if len(view.MCP) != 0 {
		t.Fatalf("invalid MCP entries must not persist, got %+v", view.MCP)
	}

	validCases := []struct {
		srv           MCPServer
		wantTransport string
	}{
		{
			srv:           MCPServer{Name: "inferred-http", URL: "https://mcp.example.com/v1?k=1"},
			wantTransport: "http",
		},
		{
			srv:           MCPServer{Name: "inferred-stdio", Command: "npx", Args: []string{"-y", "demo"}},
			wantTransport: "stdio",
		},
		{
			srv:           MCPServer{Name: "streamable", Transport: "streamable-http", URL: "http://127.0.0.1:8080/mcp"},
			wantTransport: "http",
		},
		{
			srv:           MCPServer{Name: "ipv6-sse", Transport: "SSE", URL: "http://[::1]:9000/sse"},
			wantTransport: "sse",
		},
		{
			srv:           MCPServer{Name: "docker-host", Transport: "http", URL: "http://mcp-server:3000/mcp"},
			wantTransport: "http",
		},
	}

	for _, tc := range validCases {
		if _, err := mgr.UpsertMCP(tc.srv); err != nil {
			t.Fatalf("expected valid MCP %q to succeed, got %v", tc.srv.Name, err)
		}
	}

	view, err = mgr.View()
	if err != nil {
		t.Fatalf("view after valid upserts: %v", err)
	}
	byName := map[string]MCPServer{}
	for _, s := range view.MCP {
		byName[s.Name] = s
	}
	for _, tc := range validCases {
		got, ok := byName[tc.srv.Name]
		if !ok {
			t.Fatalf("missing saved MCP %q", tc.srv.Name)
		}
		if got.Transport != tc.wantTransport {
			t.Fatalf("MCP %q transport = %q, want %q", tc.srv.Name, got.Transport, tc.wantTransport)
		}
	}
}
