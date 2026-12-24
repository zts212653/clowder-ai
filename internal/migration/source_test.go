package migration

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func put(t *testing.T, path, data string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
}

func TestActiveEpoch(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	j := filepath.Join
	ptr := j(root, "storage-epoch.json")
	put(t, ptr, `{"schemaVersion":1,"activeEpoch":2,"activeRelativeRoot":"epochs/v2"}`)
	c := j(root, "epochs", "v2", "project", ".cat-cafe")
	put(t, j(c, "cat-catalog.json"), `{"breeds":[{"displayName":"布偶","nickname":"宪宪","roleDescription":"架构","variants":[{"id":"opus","clientId":"anthropic","model":"claude-opus-4-6"},{"id":"sonnet","clientId":"anthropic","model":"claude-sonnet-4-6"}]}]}`)
	put(t, j(c, "accounts.json"), `{"demo":{"authType":"api_key","clientId":"anthropic","baseUrl":"https://example.org/v1?key=private","envVars":{"TOKEN":"private"}},"other":{"authType":"oauth"}}`)
	put(t, j(c, "credentials.json"), `{"demo":{"apiKey":"private"}}`)
	s := Detect(root)
	if len(s) != 1 || s[0].Cafe != c || s[0].Counts["cats"] != 2 || s[0].Counts["providers"] != 1 {
		t.Fatal(s)
	}
	if len(s[0].Summary.Cats) != 2 || s[0].Summary.Cats[0].Nickname != "宪宪" {
		t.Fatalf("unexpected cat summary: %+v", s[0].Summary.Cats)
	}
	if len(s[0].Summary.Providers) != 1 || s[0].Summary.Providers[0].Host != "https://example.org" {
		t.Fatalf("unexpected provider preview: %+v", s[0].Summary.Providers)
	}
	b, _ := json.Marshal(s)
	if strings.Contains(string(b), "private") {
		t.Fatal("leaked secret")
	}
	p, e := Providers(c, false)
	if e != nil || len(p) != 1 || p[0].APIKey != "" {
		t.Fatal("unexpected preview", e)
	}
	p, e = Providers(c, true)
	if e != nil || len(p) != 1 || p[0].APIKey != "private" {
		t.Fatal("missing key", e)
	}
	put(t, ptr, `{"activeEpoch":2,"activeRelativeRoot":"../v2"}`)
	if len(Detect(root)) != 0 {
		t.Fatal("escaped epoch")
	}
}

func TestLegacyFamilies(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	put(t, filepath.Join(dir, "provider-profiles.json"), `{"providers":{"openai":{"profiles":[{"id":"demo","mode":"api_key","clientId":"openai","baseUrl":"http://localhost:8000"}]}}}`)
	put(t, filepath.Join(dir, "provider-profiles.secrets.local.json"), `{"providers":{"openai":{"demo":{"apiKey":"legacy"}}}}`)
	p, err := Providers(dir, true)
	if err != nil || len(p) != 1 || p[0].APIKey != "legacy" {
		t.Fatal(err)
	}
}

func TestUserStateUnpackAndMultiUserGuard(t *testing.T) {
	// Single-SID restored install should resolve automatically.
	single := t.TempDir()
	cafe := filepath.Join(single, "user-state", "S-1-5-21-999-500", "Clowder AI", "project", ".cat-cafe")
	put(t, filepath.Join(cafe, "user-preferences.json"), `{}`)
	got := Detect(single)
	if len(got) != 1 || got[0].Cafe != cafe {
		t.Fatalf("expected single SID resolution, got %+v", got)
	}

	// Multiple SID directories must not guess a user.
	multi := t.TempDir()
	put(t, filepath.Join(multi, "user-state", "S-1-5-21-1-500", "Clowder AI", "project", ".cat-cafe", "user-preferences.json"), `{}`)
	put(t, filepath.Join(multi, "user-state", "S-1-5-21-2-500", "Clowder AI", "project", ".cat-cafe", "user-preferences.json"), `{}`)
	if got := Detect(multi); len(got) != 0 {
		t.Fatalf("expected multi SID to be skipped, got %+v", got)
	}

	// Auto-detect should also unpack user-state when discovered via default env root.
	localApp := t.TempDir()
	autoCafe := filepath.Join(localApp, "Clowder AI", "user-state", "S-1-5-21-777-500", "Clowder AI", "project", ".cat-cafe")
	put(t, filepath.Join(autoCafe, "user-preferences.json"), `{}`)
	t.Setenv("LOCALAPPDATA", localApp)
	t.Setenv("ProgramFiles", t.TempDir())
	t.Setenv("HOME", t.TempDir())
	t.Setenv("USERPROFILE", t.TempDir())
	autoGot := Detect("")
	found := false
	for _, s := range autoGot {
		if s.Cafe == autoCafe {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected auto-detect to unpack user-state %s, got %+v", autoCafe, autoGot)
	}
}

func TestExternalMCPsAndEmptyCapabilities(t *testing.T) {
	t.Parallel()
	// Empty capabilities.json and {} mcp-resolved.json must not trigger false detection.
	empty := t.TempDir()
	put(t, filepath.Join(empty, ".cat-cafe", "capabilities.json"), `{"version":2,"capabilities":[]}`)
	put(t, filepath.Join(empty, ".cat-cafe", "mcp-resolved.json"), `{}`)
	if got := Detect(empty); len(got) != 0 {
		t.Fatalf("expected empty capabilities to be ignored, got %+v", got)
	}

	// External enabled MCPs are counted & listed without leaking env secrets; cat-cafe built-in and disabled MCPs are excluded.
	root := t.TempDir()
	cafe := filepath.Join(root, "project", ".cat-cafe")
	put(t, filepath.Join(cafe, "capabilities.json"), `{
		"version": 2,
		"capabilities": [
			{"id": "cat-cafe-collab", "type": "mcp", "source": "cat-cafe", "enabled": true},
			{"id": "disabled-mcp", "type": "mcp", "source": "external", "enabled": false},
			{"id": "magpie-memory", "type": "mcp", "source": "external", "enabled": true, "mcpServer": {"env": {"SECRET": "super-secret-value"}}},
			{"id": "custom-skill", "type": "skill", "source": "cat-cafe", "enabled": true}
		]
	}`)
	put(t, filepath.Join(cafe, "mcp-resolved.json"), `{"version":2,"cat-cafe-memory":{"command":"node"},"resolved-mcp":{"command":"node","env":{"TOKEN":"another-secret"}},"pencil-mcp":{"resolver":"pencil"}}`)
	got := Detect(root)
	if len(got) != 1 {
		t.Fatalf("expected 1 source, got %+v", got)
	}
	wantMCPs := []string(nil)
	if got[0].Counts["mcps"] != 0 || got[0].Counts["mcpsOptional"] != 3 || got[0].Counts["mcpsSkipped"] != 2 || !slices.Equal(got[0].Summary.MCPs, wantMCPs) {
		t.Fatalf("unexpected mcps: counts=%+v list=%+v", got[0].Counts, got[0].Summary.MCPs)
	}
	b, _ := json.Marshal(got)
	if strings.Contains(string(b), "super-secret-value") || strings.Contains(string(b), "another-secret") {
		t.Fatal("leaked MCP env secret")
	}
}

func TestInspectProvidersCompatibilityAndSkips(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	cafe := filepath.Join(root, ".cat-cafe")
	put(t, filepath.Join(cafe, "accounts.json"), `{
		"legacy-empty":{"authType":"api_key","baseUrl":"https://relay.example/v1"},
		"compat":{"authType":"api_key","clientId":"openai-compatible","baseUrl":"https://compat.example/v1"},
		"claude-alias":{"authType":"api_key","clientId":"claude-code","baseUrl":"https://anth.example"},
		"google-skip":{"authType":"api_key","clientId":"google","baseUrl":"https://g.example"},
		"oauth-skip":{"authType":"oauth","clientId":"openai","baseUrl":"https://o.example"},
		"nobase-skip":{"authType":"api_key","clientId":"openai"}
	}`)
	put(t, filepath.Join(cafe, "credentials.json"), `{
		"legacy-empty":{"apiKey":"sk-secret-empty"},
		"compat":{"apiKey":"sk-secret-compat"},
		"claude-alias":{"apiKey":"sk-secret-claude"},
		"google-skip":{"apiKey":"sk-secret-google"}
	}`)
	det := Detect(root)
	if len(det) != 1 || det[0].Counts["providers"] != 3 {
		t.Fatalf("expected 3 importable providers, got %+v", det)
	}
	if len(det[0].Summary.SkippedProviders) != 3 {
		t.Fatalf("expected 3 skipped providers, got %+v", det[0].Summary.SkippedProviders)
	}
	b, _ := json.Marshal(det)
	if strings.Contains(string(b), "sk-secret-") {
		t.Fatalf("secret leaked in Detect summary: %s", string(b))
	}
	approved, skipped, err := InspectProviders(cafe, true)
	if err != nil || len(approved) != 3 || len(skipped) != 3 {
		t.Fatalf("unexpected InspectProviders result: err=%v approved=%+v skipped=%+v", err, approved, skipped)
	}
	byName := map[string]string{}
	for _, p := range approved {
		byName[p.Name] = p.Protocol
	}
	if byName["legacy-empty"] != "openai-completions" || byName["compat"] != "openai-completions" || byName["claude-alias"] != "anthropic-messages" {
		t.Fatalf("unexpected protocol mapping: %+v", byName)
	}
	skipReasons := map[string]string{}
	for _, s := range skipped {
		skipReasons[s.Name] = s.Reason
	}
	if skipReasons["google-skip"] != "unsupported_protocol:google" || skipReasons["oauth-skip"] != "oauth_not_imported" || skipReasons["nobase-skip"] != "missing_base_url" {
		t.Fatalf("unexpected skip reasons: %+v", skipReasons)
	}
}
