package accounts

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestAllIsolatedRuntimesPreserveLibraryAndProviderOverrides(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	tmp := t.TempDir()

	m := NewManager(filepath.Join(tmp, "vault", "accounts.json"))
	m.allowKeychain = false

	// 1. Gemini CLI: PrepareRuntime must place config/auth under $GEMINI_CLI_HOME/.gemini/
	hostGemini := filepath.Join(tmp, "host-gemini")
	if err := os.MkdirAll(filepath.Join(hostGemini, "skills", "s1"), 0o700); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(hostGemini, "GEMINI.md"), []byte("# gemini rules\n"), 0o600)
	_ = os.WriteFile(filepath.Join(hostGemini, "settings.json"), []byte(`{"mcpServers":{"demo":{}}}`), 0o600)
	m.geminiHomeFn = func() string { return hostGemini }

	gemAcc, err := m.AddTokenAccount(ctx, AdapterGemini, `{"access_token":"tok-gem","refresh_token":"ref-gem"}`, "GemWork")
	if err != nil {
		t.Fatalf("AddToken gemini: %v", err)
	}
	gemPrep, err := m.PrepareAccountRuntime(ctx, AdapterGemini, gemAcc.ID)
	if err != nil {
		t.Fatalf("PrepareAccountRuntime gemini: %v", err)
	}
	defer gemPrep.Cleanup()
	gemRoot := gemPrep.ExtraEnv["GEMINI_CLI_HOME"]
	if gemRoot == "" {
		t.Fatalf("expected GEMINI_CLI_HOME env")
	}
	if _, err := os.Stat(filepath.Join(gemRoot, ".gemini", "oauth_creds.json")); err != nil {
		t.Fatalf("expected oauth_creds.json under $GEMINI_CLI_HOME/.gemini/: %v", err)
	}
	if _, err := os.Stat(filepath.Join(gemRoot, ".gemini", "GEMINI.md")); err != nil {
		t.Fatalf("expected GEMINI.md under $GEMINI_CLI_HOME/.gemini/: %v", err)
	}
	gemSettingsRaw, err := os.ReadFile(filepath.Join(gemRoot, ".gemini", "settings.json"))
	if err != nil {
		t.Fatalf("expected settings.json under $GEMINI_CLI_HOME/.gemini/: %v", err)
	}
	if !strings.Contains(string(gemSettingsRaw), `"mcpServers"`) || !strings.Contains(string(gemSettingsRaw), `"oauth-personal"`) {
		t.Fatalf("expected isolated gemini settings.json to preserve mcpServers and set oauth-personal, got %s", string(gemSettingsRaw))
	}
	// Verify isolated OAuth login prepare + import round-trip for Gemini CLI.
	gemIsoDir, gemIsoEnv, gemIsoStrip, err := (geminiDriver{}).PrepareIsolatedLogin(m)
	if err != nil {
		t.Fatalf("PrepareIsolatedLogin gemini: %v", err)
	}
	defer os.RemoveAll(gemIsoDir)
	if gemIsoEnv["GEMINI_CLI_HOME"] != gemIsoDir || !strings.Contains(strings.Join(gemIsoStrip, ","), "GEMINI_FORCE_ENCRYPTED_FILE_STORAGE") {
		t.Fatalf("unexpected gemini isolated login env=%v strip=%v", gemIsoEnv, gemIsoStrip)
	}
	_ = writeFileAtomic(filepath.Join(gemIsoDir, ".gemini", "oauth_creds.json"), []byte(`{"access_token":"iso-gem-a","refresh_token":"iso-gem-r"}`), 0o600)
	_ = writeFileAtomic(filepath.Join(gemIsoDir, ".gemini", "google_accounts.json"), []byte(`{"active":"iso@example.com"}`), 0o600)
	gemImported, err := m.ImportFromIsolatedDir(ctx, AdapterGemini, gemIsoDir, "GemOAuth")
	if err != nil || gemImported.Email != "iso@example.com" || gemImported.Alias != "GemOAuth" {
		t.Fatalf("ImportFromIsolatedDir gemini failed: acc=%+v err=%v", gemImported, err)
	}

	// 2. Grok: AGENTS.md and config.toml (MCP) must be preserved
	hostGrok := filepath.Join(tmp, "host-grok")
	_ = os.MkdirAll(hostGrok, 0o700)
	_ = os.WriteFile(filepath.Join(hostGrok, "AGENTS.md"), []byte("# grok rules\n"), 0o600)
	_ = os.WriteFile(filepath.Join(hostGrok, "config.toml"), []byte("[mcp_servers.demo]\n"), 0o600)
	m.grokHomeFn = func() string { return hostGrok }
	grokAcc, err := m.AddTokenAccount(ctx, AdapterGrok, "xai-test-key-123456", "GrokKey")
	if err != nil {
		t.Fatalf("AddToken grok: %v", err)
	}
	grokPrep, err := m.PrepareAccountRuntime(ctx, AdapterGrok, grokAcc.ID)
	if err != nil {
		t.Fatalf("PrepareAccountRuntime grok: %v", err)
	}
	defer grokPrep.Cleanup()
	for _, want := range []string{"AGENTS.md", "config.toml"} {
		if _, err := os.Stat(filepath.Join(grokPrep.ExtraEnv["GROK_HOME"], want)); err != nil {
			t.Fatalf("grok isolated profile missing %s: %v", want, err)
		}
	}

	// 3. Kimi: 2.x nested credentials/, cross-region switch preserving custom providers, same-email isolation & syncBack
	hostKimi := filepath.Join(tmp, "host-kimi")
	_ = os.MkdirAll(filepath.Join(hostKimi, "credentials"), 0o700)
	_ = os.WriteFile(filepath.Join(hostKimi, "AGENTS.md"), []byte("# kimi rules\n"), 0o600)
	cnCfg := "default_model = \"shared-alias\"\n[providers.\"managed:kimi-code\"]\nbase_url = \"https://api.kimi.com/coding/v1\"\n[providers.\"managed:kimi-code\".oauth]\nstorage = \"file\"\nkey = \"oauth/kimi-code\"\n[providers.private]\nbase_url = \"https://private.invalid\"\n[models.shared-alias]\nprovider = \"private\"\nmodel = \"private-deployment\"\n[services.moonshot_search]\nbase_url = \"https://api.kimi.com/coding/v1/search\"\n[services.moonshot_search.oauth]\nstorage = \"file\"\nkey = \"oauth/kimi-code\"\n"
	_ = os.WriteFile(filepath.Join(hostKimi, "config.toml"), []byte(cnCfg), 0o600)
	_ = os.WriteFile(filepath.Join(hostKimi, "credentials", "kimi-code.json"), []byte(`{"access_token":"hdr.eyJ1c2VyX2lkIjoidS1jbi0xIn0.sig","email":"same@example.com"}`), 0o600)
	m.kimiHomeFn = func() string { return hostKimi }
	cnLive, ok := m.ActiveAccount(ctx, AdapterKimi)
	if !ok {
		t.Fatalf("expected live CN kimi account")
	}

	// Import a global account sharing the same email: must receive a distinct ID and merged config.toml.
	isoGlobal := filepath.Join(tmp, "iso-kimi-global")
	_ = os.MkdirAll(filepath.Join(isoGlobal, "credentials"), 0o700)
	glCfg := "[providers.\"managed:kimi-code\"]\nbase_url = \"https://api.kimi.ai/coding/v1\"\n[providers.\"managed:kimi-code\".oauth]\nstorage = \"file\"\nkey = \"oauth/kimi-code-env-1234abcd\"\noauth_host = \"https://auth.kimi.ai\"\n[models.shared-alias]\nprovider = \"managed:kimi-code\"\nmodel = \"official-deployment\"\n"
	_ = os.WriteFile(filepath.Join(isoGlobal, "config.toml"), []byte(glCfg), 0o600)
	_ = os.WriteFile(filepath.Join(isoGlobal, "credentials", "kimi-code-env-1234abcd.json"), []byte(`{"access_token":"hdr.eyJ1c2VyX2lkIjoidS1jbi0xIn0.sig-gl","email":"same@example.com"}`), 0o600)
	glAcc, err := m.ImportFromIsolatedDir(ctx, AdapterKimi, isoGlobal, "Kimi Global")
	if err != nil {
		t.Fatalf("ImportFromIsolatedDir kimi global: %v", err)
	}
	if glAcc.ID == cnLive.ID {
		t.Fatalf("same-email cross-region kimi accounts collided on ID %q", glAcc.ID)
	}
	kimiPrep, err := m.PrepareAccountRuntime(ctx, AdapterKimi, glAcc.ID)
	if err != nil {
		t.Fatalf("PrepareAccountRuntime kimi global: %v", err)
	}
	if kimiPrep.ExtraEnv["KIMI_CODE_HOME"] == "" || kimiPrep.ExtraEnv["KIMI_CODE_HOME"] != kimiPrep.ExtraEnv["KIMI_SHARE_DIR"] {
		t.Fatalf("expected KIMI_CODE_HOME == KIMI_SHARE_DIR, got %+v", kimiPrep.ExtraEnv)
	}
	if _, err := os.Stat(filepath.Join(kimiPrep.ProfileDir, "AGENTS.md")); err != nil {
		t.Fatalf("kimi isolated profile missing AGENTS.md: %v", err)
	}
	if rawCfg, err := os.ReadFile(filepath.Join(kimiPrep.ProfileDir, "config.toml")); err != nil || !strings.Contains(string(rawCfg), "api.kimi.ai") || !strings.Contains(string(rawCfg), "[providers.private]") || !strings.Contains(string(rawCfg), "private-deployment") || strings.Contains(string(rawCfg), "api.kimi.com/coding/v1/search") {
		t.Fatalf("expected merged isolated global config.toml preserving private model & dropping stale CN search service, got %q (err=%v)", string(rawCfg), err)
	}
	glCredPath := filepath.Join(kimiPrep.ProfileDir, "credentials", "kimi-code-env-1234abcd.json")
	_ = os.WriteFile(glCredPath, []byte(`{"access_token":"hdr.eyJ1c2VyX2lkIjoidS1jbi0xIn0.sig-gl-v2","email":"same@example.com"}`), 0o600)
	kimiPrep.Cleanup()
	if _, err := m.Switch(ctx, glAcc.ID); err != nil {
		t.Fatalf("switch to global kimi: %v", err)
	}
	if activeAfter, ok := m.ActiveAccount(ctx, AdapterKimi); !ok || activeAfter.ID != glAcc.ID {
		t.Fatalf("expected active kimi after switch=%q, got ok=%v id=%q", glAcc.ID, ok, activeAfter.ID)
	}
	if hostCfg, err := os.ReadFile(filepath.Join(hostKimi, "config.toml")); err != nil || !strings.Contains(string(hostCfg), "api.kimi.ai") || !strings.Contains(string(hostCfg), "[providers.private]") || !strings.Contains(string(hostCfg), "private-deployment") || strings.Contains(string(hostCfg), "api.kimi.com/coding/v1/search") {
		t.Fatalf("expected host config.toml switched to global preserving private provider/model & dropping stale CN search service, got %q (err=%v)", string(hostCfg), err)
	}
	if hostCred, err := os.ReadFile(filepath.Join(hostKimi, "credentials", "kimi-code-env-1234abcd.json")); err != nil || !strings.Contains(string(hostCred), "sig-gl-v2") {
		t.Fatalf("expected rotated token synced to host on switch, got %q (err=%v)", string(hostCred), err)
	}
	// Global OAuth quota probe routes strictly to api.kimi.ai (never foreign base_url or CN Moonshot fallback).
	var probeHosts []string
	origTransport := m.httpClient.Transport
	m.httpClient.Transport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
		probeHosts = append(probeHosts, r.URL.Host)
		return &http.Response{StatusCode: http.StatusUnauthorized, Body: io.NopCloser(strings.NewReader("{}"))}, nil
	})
	if q, lapsed := (kimiDriver{}).ProbeQuota(ctx, m, Account{Adapter: AdapterKimi, AuthKind: AuthKindOAuth, Auth: json.RawMessage(`{"file":"credentials/kimi-code-env-1234abcd.json","raw":"{\"access_token\":\"tok\"}","apiKey":"tok","region":"global"}`)}, false, time.Now()); !lapsed || strings.Join(probeHosts, ",") != "api.kimi.ai" {
		t.Fatalf("unexpected global OAuth probe: hosts=%v lapsed=%v q=%+v", probeHosts, lapsed, q)
	}
	m.httpClient.Transport = origTransport
	// Revoked record with non-empty token synced back must clear stored apiKey so ProbeQuota rejects it.
	kimiPrep2, err := m.PrepareAccountRuntime(ctx, AdapterKimi, glAcc.ID)
	if err != nil {
		t.Fatalf("PrepareAccountRuntime kimi 2: %v", err)
	}
	_ = os.WriteFile(filepath.Join(kimiPrep2.ProfileDir, "credentials", "kimi-code-env-1234abcd.json"), []byte(`{"access_token":"still-set","revoked_reason_code":"logout"}`), 0o600)
	kimiPrep2.Cleanup()
	if view, err := m.ProbeQuota(ctx, glAcc.ID); err != nil || view.Lapsed == "" || view.Quota == nil || view.Quota.Error != "凭据缺失" {
		t.Fatalf("revoked kimi syncBack must disable old token: err=%v lapsed=%q q=%+v", err, view.Lapsed, view.Quota)
	}

	// 4. DeepSeek DSH: profiles/ and settings.yaml preserved for YAML credentials
	hostDSH := filepath.Join(tmp, "host-dsh")
	_ = os.MkdirAll(filepath.Join(hostDSH, "profiles", "acp"), 0o700)
	_ = os.WriteFile(filepath.Join(hostDSH, "profiles", "acp", "cordis.patch.yml"), []byte("mcp: {}\n"), 0o600)
	_ = os.WriteFile(filepath.Join(hostDSH, "settings.yaml"), []byte("llm-pi-ai: {}\n"), 0o600)
	m.dshHomeFn = func() string { return hostDSH }
	dshAuth, _ := json.Marshal(dshStoredAuth{YAML: "api_key: sk-dsh-yaml\n"})
	m.vaultMu.Lock()
	v := m.readVaultLocked()
	v.Accounts = append(v.Accounts, Account{
		ID:       "deepseek-yaml-test",
		Adapter:  AdapterDeepSeek,
		User:     "dsh-yaml",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		Auth:     dshAuth,
	})
	_ = m.writeVaultLocked(v)
	m.vaultMu.Unlock()
	dshPrep, err := m.PrepareAccountRuntime(ctx, AdapterDeepSeek, "deepseek-yaml-test")
	if err != nil {
		t.Fatalf("PrepareAccountRuntime dsh: %v", err)
	}
	defer dshPrep.Cleanup()
	for _, rel := range []string{filepath.Join("profiles", "acp", "cordis.patch.yml"), "settings.yaml"} {
		if _, err := os.Stat(filepath.Join(dshPrep.ExtraEnv["DSH_HOME"], rel)); err != nil {
			t.Fatalf("dsh isolated profile missing %s: %v", rel, err)
		}
	}

	// 5. Claude: host mcpServers updates propagate on subsequent turns even when profile .claude.json already exists
	hostClaudeDir := filepath.Join(tmp, "host-claude")
	hostClaudeProf := filepath.Join(tmp, "host-claude.json")
	_ = os.MkdirAll(hostClaudeDir, 0o700)
	_ = os.WriteFile(hostClaudeProf, []byte(`{"mcpServers":{"initial":{"command":"echo"}}}`), 0o600)
	m.claudeDirFn = func() string { return hostClaudeDir }
	m.claudeProfilePathFn = func() string { return hostClaudeProf }
	m.vaultMu.Lock()
	v = m.readVaultLocked()
	v.Accounts = append(v.Accounts, Account{
		ID:       "claude-mcp-test",
		Adapter:  AdapterClaude,
		User:     "claude@example.com",
		Email:    "claude@example.com",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		Auth:     json.RawMessage(`{"claudeAiOauth":{"accessToken":"sk-ant-oat01-a","refreshToken":"ref-a"}}`),
		Profile:  json.RawMessage(`{"emailAddress":"claude@example.com"}`),
	})
	_ = m.writeVaultLocked(v)
	m.vaultMu.Unlock()

	clPrep1, err := m.PrepareAccountRuntime(ctx, AdapterClaude, "claude-mcp-test")
	if err != nil {
		t.Fatalf("PrepareAccountRuntime claude 1: %v", err)
	}
	clPrep1.Cleanup()
	// Host adds a second MCP server later
	_ = os.WriteFile(hostClaudeProf, []byte(`{"mcpServers":{"initial":{"command":"echo"},"clowder-browser":{"command":"clowder"}}}`), 0o600)
	clPrep2, err := m.PrepareAccountRuntime(ctx, AdapterClaude, "claude-mcp-test")
	if err != nil {
		t.Fatalf("PrepareAccountRuntime claude 2: %v", err)
	}
	defer clPrep2.Cleanup()
	gotProf, err := os.ReadFile(filepath.Join(clPrep2.ExtraEnv["CLAUDE_CONFIG_DIR"], ".claude.json"))
	if err != nil || !strings.Contains(string(gotProf), "clowder-browser") {
		t.Fatalf("expected updated host mcpServers propagated to claude profile, got %q (err=%v)", string(gotProf), err)
	}

	// 6. Pi provkey: dedicated models.json overrides host active apiKey, and DeleteProviderKey removes disk profile dir
	hostPi := filepath.Join(tmp, "host-pi")
	_ = os.MkdirAll(hostPi, 0o700)
	_ = os.WriteFile(filepath.Join(hostPi, "mcp.json"), []byte(`{}`), 0o600)
	m.piAgentDirFn = func() string { return hostPi }
	hostOC := filepath.Join(tmp, "host-oc", "auth.json")
	m.opencodeAuthPathFn = func() string { return hostOC }

	provView, err := m.CreateProvider(ctx, CreateAPIProviderRequest{
		Preset:   "custom",
		Name:     "MyGateway",
		Protocol: "openai-completions",
		BaseURL:  "https://gw.example.com/v1",
		Models:   []string{"gw-1"},
		APIKey:   "sk-primary-key-111111",
		Targets:  map[string]bool{AdapterPi: true, AdapterOpenCode: true},
	})
	if err != nil {
		t.Fatalf("CreateProvider: %v", err)
	}
	provView, err = m.AddProviderKey(ctx, provView.ID, AddAPIProviderKeyRequest{
		Alias:  "Key 2",
		APIKey: "sk-secondary-key-222222",
	})
	if err != nil {
		t.Fatalf("AddProviderKey: %v", err)
	}
	key2ID := provView.Keys[1].ID
	bindID := providerBindingID(provView.ID, key2ID)

	piPrep, err := m.PrepareAccountRuntime(ctx, AdapterPi, bindID)
	if err != nil {
		t.Fatalf("PrepareAccountRuntime pi provkey: %v", err)
	}
	piModelsRaw, err := os.ReadFile(filepath.Join(piPrep.ProfileDir, "models.json"))
	if err != nil {
		t.Fatalf("read pi isolated models.json: %v", err)
	}
	if !strings.Contains(string(piModelsRaw), "sk-secondary-key-222222") || strings.Contains(string(piModelsRaw), "sk-primary-key-111111") {
		t.Fatalf("expected pi isolated models.json to use bound secondary key, got %s", string(piModelsRaw))
	}
	if _, err := os.Stat(filepath.Join(piPrep.ProfileDir, "mcp.json")); err != nil {
		t.Fatalf("pi isolated profile missing mcp.json: %v", err)
	}

	ocPrep, err := m.PrepareAccountRuntime(ctx, AdapterOpenCode, bindID)
	if err != nil {
		t.Fatalf("PrepareAccountRuntime opencode provkey: %v", err)
	}
	ocAuthRaw, err := os.ReadFile(filepath.Join(ocPrep.ProfileDir, "opencode", "auth.json"))
	if err != nil || !strings.Contains(string(ocAuthRaw), "https://gw.example.com/v1") {
		t.Fatalf("expected opencode custom provkey auth.json to preserve baseURL, got %q (err=%v)", string(ocAuthRaw), err)
	}

	dsh, err := m.PrepareAccountRuntime(ctx, AdapterDeepSeek, bindID)
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range []PreparedRuntime{piPrep, ocPrep, dsh} {
		for _, k := range []string{"OPENAI_API_KEY", "ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY"} {
			if !slices.Contains(p.StripEnv, k) {
				t.Errorf("profile %s inherits %s", p.ProfileDir, k)
			}
		}
	}
	if _, _, err := m.DeleteProviderKey(ctx, provView.ID, key2ID); err != nil {
		t.Fatalf("DeleteProviderKey: %v", err)
	}
	if _, err := os.Stat(piPrep.ProfileDir); !os.IsNotExist(err) {
		t.Fatalf("expected deleted provkey pi profile dir removed, stat err=%v", err)
	}
	if _, err := os.Stat(ocPrep.ProfileDir); !os.IsNotExist(err) {
		t.Fatalf("expected deleted provkey opencode profile dir removed, stat err=%v", err)
	}
}

func TestConcurrentProfileTurnsPreserveRotatedTokenAndRespectManualSwitch(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	tmp := t.TempDir()
	hostCodex := filepath.Join(tmp, "host-codex")
	_ = os.MkdirAll(hostCodex, 0o700)

	tokenA1 := `{"tokens":{"access_token":"at-a1","refresh_token":"rt-a1","id_token":""},"email":"a@example.com"}`
	tokenA2 := `{"tokens":{"access_token":"at-a2","refresh_token":"rt-a2","id_token":""},"email":"a@example.com"}`
	tokenB1 := `{"tokens":{"access_token":"at-b1","refresh_token":"rt-b1","id_token":""},"email":"b@example.com"}`

	m := NewManager(filepath.Join(tmp, "vault", "accounts.json"))
	m.allowKeychain = false
	m.codexHomeFn = func() string { return hostCodex }
	m.vaultMu.Lock()
	v := m.readVaultLocked()
	v.Accounts = []Account{
		{ID: "codex-a", Adapter: AdapterCodex, User: "a@example.com", Email: "a@example.com", AuthKind: AuthKindOAuth, InPool: true, Auth: json.RawMessage(tokenA1)},
		{ID: "codex-b", Adapter: AdapterCodex, User: "b@example.com", Email: "b@example.com", AuthKind: AuthKindOAuth, InPool: true, Auth: json.RawMessage(tokenB1)},
	}
	_ = m.writeVaultLocked(v)
	m.vaultMu.Unlock()
	_ = os.WriteFile(filepath.Join(hostCodex, "auth.json"), []byte(tokenA1), 0o600)

	// Turn 1 starts on account A (currently host active).
	prep1, err := m.PrepareAccountRuntime(ctx, AdapterCodex, "codex-a")
	if err != nil {
		t.Fatalf("prep1: %v", err)
	}
	// Mid-turn, Codex rotates refresh token on disk: rt-a1 -> rt-a2.
	if err := os.WriteFile(filepath.Join(prep1.ProfileDir, "auth.json"), []byte(tokenA2), 0o600); err != nil {
		t.Fatal(err)
	}

	// Turn 2 starts concurrently on the SAME account A before Turn 1 finishes.
	prep2, err := m.PrepareAccountRuntime(ctx, AdapterCodex, "codex-a")
	if err != nil {
		t.Fatalf("prep2: %v", err)
	}
	// Disk auth.json MUST still hold rt-a2 (not overwritten back to stale rt-a1).
	diskNow, _ := os.ReadFile(filepath.Join(prep1.ProfileDir, "auth.json"))
	if !strings.Contains(string(diskNow), "rt-a2") {
		t.Fatalf("concurrent Turn 2 clobbered rotated refresh token: %s", string(diskNow))
	}

	// User manually switches host Codex to account B while Turn 1 is still running.
	if err := os.WriteFile(filepath.Join(hostCodex, "auth.json"), []byte(tokenB1), 0o600); err != nil {
		t.Fatal(err)
	}

	// Turn 1 finishes and cleans up: vault must receive rt-a2, but host must remain on B!
	prep1.Cleanup()
	prep2.Cleanup()

	hostAfter, _ := os.ReadFile(filepath.Join(hostCodex, "auth.json"))
	if !strings.Contains(string(hostAfter), "rt-b1") {
		t.Fatalf("Turn 1 cleanup reverted manual host switch back from B: %s", string(hostAfter))
	}
	m.vaultMu.Lock()
	vAfter := m.readVaultLocked()
	m.vaultMu.Unlock()
	idx := findAccountIndex(vAfter.Accounts, "codex-a", AdapterCodex)
	if idx < 0 || !strings.Contains(string(vAfter.Accounts[idx].Auth), "rt-a2") {
		t.Fatalf("expected vault to persist rotated rt-a2, got %s", string(vAfter.Accounts[idx].Auth))
	}
}

func TestClaudeIsolatedImportReadsAndDeletesHashedMacOSKeychain(t *testing.T) {
	t.Parallel()
	if runtime.GOOS != "darwin" {
		t.Skip("macOS Keychain test")
	}
	ctx := context.Background()
	tmp := t.TempDir()
	isoDir := filepath.Join(tmp, "clowder-claude-login-xyz")
	_ = os.MkdirAll(isoDir, 0o700)
	_ = os.WriteFile(filepath.Join(isoDir, ".claude.json"), []byte(`{"oauthAccount":{"emailAddress":"kc@example.com"}}`), 0o600)

	wantSvc := claudeKeychainServices(isoDir, true)[0]
	deletedSvcs := map[string]bool{}

	m := NewManager(filepath.Join(tmp, "vault", "accounts.json"))
	m.allowKeychain = true
	m.runCmdFn = func(_ context.Context, _ string, _ []string, name string, args ...string) ([]byte, []byte, error) {
		if name == "security" && len(args) >= 3 && args[0] == "find-generic-password" && args[1] == "-s" && args[2] == wantSvc {
			return []byte(`{"claudeAiOauth":{"accessToken":"sk-ant-oat01-kc","refreshToken":"rt-kc","subscriptionType":"max"}}`), nil, nil
		}
		if name == "security" && len(args) >= 3 && args[0] == "delete-generic-password" && args[1] == "-s" {
			deletedSvcs[args[2]] = true
			return nil, nil, nil
		}
		return nil, nil, errors.New("not found")
	}

	acc, err := (claudeDriver{}).ImportFromIsolatedDir(ctx, m, isoDir, "Work")
	if err != nil {
		t.Fatalf("ImportFromIsolatedDir macOS keychain: %v", err)
	}
	if acc.Email != "kc@example.com" {
		t.Fatalf("expected email kc@example.com, got %q", acc.Email)
	}
	if !deletedSvcs[wantSvc] {
		t.Fatalf("expected orphan keychain entry %q deleted after import, got %v", wantSvc, deletedSvcs)
	}
}

func TestLinkOrCopyFallbackRefreshesUpdatedFile(t *testing.T) {
	t.Parallel()
	srcDir := t.TempDir()
	dstDir := t.TempDir()
	srcFile := filepath.Join(srcDir, "AGENTS.md")
	dstFile := filepath.Join(dstDir, "AGENTS.md")
	failSymlink := func(_, _ string) error { return errors.New("no symlink") }

	_ = os.WriteFile(srcFile, []byte("v1"), 0o600)
	if err := linkOrCopyIfMissing(srcFile, dstFile, failSymlink); err != nil {
		t.Fatal(err)
	}
	// Update src file with a newer timestamp and different size
	future := time.Now().Add(2 * time.Second)
	_ = os.WriteFile(srcFile, []byte("v2-updated-rules"), 0o600)
	_ = os.Chtimes(srcFile, future, future)

	if err := linkOrCopyIfMissing(srcFile, dstFile, failSymlink); err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadFile(dstFile)
	if string(got) != "v2-updated-rules" {
		t.Fatalf("expected copy-fallback file refreshed to v2-updated-rules, got %q", string(got))
	}
}

func TestLinkOrCopyPreventsSelfRecursiveDirectoryCopy(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	srcDir := filepath.Join(root, ".clowder-l")
	if err := os.MkdirAll(srcDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(srcDir, "marker.txt"), []byte("host-data"), 0o600); err != nil {
		t.Fatal(err)
	}

	failSymlink := func(_, _ string) error { return errors.New("no symlink") }

	// Case A: dst is nested inside src and does not exist yet while symlink fails.
	dstMissing := filepath.Join(srcDir, "account-profiles", "antigravity", "acc-1", ".clowder-l")
	if err := linkOrCopyIfMissing(srcDir, dstMissing, failSymlink); err != nil {
		t.Fatalf("linkOrCopyIfMissing(missing nested): %v", err)
	}
	if _, err := os.Stat(filepath.Join(dstMissing, "marker.txt")); !os.IsNotExist(err) {
		t.Fatalf("expected no recursive copy into missing nested dst, err=%v", err)
	}

	// Case B: dst is nested inside src and ALREADY exists as a real directory.
	if err := os.MkdirAll(dstMissing, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := linkOrCopyIfMissing(srcDir, dstMissing, failSymlink); err != nil {
		t.Fatalf("linkOrCopyIfMissing(existing nested dir): %v", err)
	}
	if err := copyDirFallback(srcDir, dstMissing); err != nil {
		t.Fatalf("copyDirFallback(existing nested dir): %v", err)
	}
	if _, err := os.Stat(filepath.Join(dstMissing, "marker.txt")); !os.IsNotExist(err) {
		t.Fatalf("expected copyDirFallback to refuse self-overlapping src/dst, err=%v", err)
	}
}

func TestAntigravityPrepareRuntimeMaterializesUnifiedAndLegacyLayouts(t *testing.T) {
	ctx := context.Background()
	fakeHome := t.TempDir()
	t.Setenv("HOME", fakeHome)
	if runtime.GOOS == "windows" {
		t.Setenv("USERPROFILE", fakeHome)
	}

	clowderDir := filepath.Join(fakeHome, ".clowder-l")
	profileDir := filepath.Join(clowderDir, "account-profiles", "antigravity", "antigravity-test")
	preexistingNested := filepath.Join(profileDir, ".clowder-l")
	cliDir := filepath.Join(profileDir, ".gemini", "antigravity-cli")
	if err := os.MkdirAll(preexistingNested, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(cliDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(clowderDir, "host-secret.txt"), []byte("do-not-copy"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Simulate broken state left behind by prior bug: legacy file + orphaned unified-session marker,
	// with no unified token file.
	if err := os.WriteFile(filepath.Join(cliDir, agyLegacyTokenFileName), []byte(`{"stale":"legacy"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cliDir, agyUnifiedSessionFlagFileName), nil, 0o600); err != nil {
		t.Fatal(err)
	}

	m := NewManager(filepath.Join(clowderDir, "accounts.json"))
	m.allowKeychain = false
	unifiedRaw := []byte(`{"token":{"access_token":"uni-a","refresh_token":"uni-r"},"auth_method":"consumer","unified":true,"id_token_email":"uni@example.com"}`)
	acc := Account{
		ID:      "antigravity-test",
		Adapter: AdapterAntigravity,
		Email:   "uni@example.com",
		Auth:    unifiedRaw,
	}

	// 1. Unified account: writes antigravity-oauth-token-unified, ensures unified-session marker,
	// and removes stale legacy token file.
	if _, _, _, err := (antigravityDriver{}).PrepareRuntime(ctx, m, acc, profileDir); err != nil {
		t.Fatalf("PrepareRuntime(unified): %v", err)
	}

	if _, err := os.Stat(filepath.Join(preexistingNested, "host-secret.txt")); !os.IsNotExist(err) {
		t.Fatalf("expected preexisting profile .clowder-l directory not to copy host .clowder-l, err=%v", err)
	}
	gotUnified, err := os.ReadFile(filepath.Join(cliDir, agyUnifiedTokenFileName))
	if err != nil {
		t.Fatalf("expected unified token file %s written: %v", agyUnifiedTokenFileName, err)
	}
	if !strings.Contains(string(gotUnified), "uni-a") {
		t.Fatalf("expected unified payload written to %s, got %q", agyUnifiedTokenFileName, string(gotUnified))
	}
	if _, err := os.Stat(filepath.Join(cliDir, agyUnifiedSessionFlagFileName)); err != nil {
		t.Fatalf("expected unified session flag %s present: %v", agyUnifiedSessionFlagFileName, err)
	}
	if _, err := os.Stat(filepath.Join(cliDir, agyLegacyTokenFileName)); !os.IsNotExist(err) {
		t.Fatalf("expected stale %s removed, err=%v", agyLegacyTokenFileName, err)
	}

	// 2. Concurrent turn: preserves existing rotated token file and does not remove sibling files.
	rotatedUnified := []byte(`{"token":{"access_token":"uni-rotated","refresh_token":"uni-r2"},"auth_method":"consumer","unified":true,"id_token_email":"uni@example.com"}`)
	if err := os.WriteFile(filepath.Join(cliDir, agyUnifiedTokenFileName), rotatedUnified, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cliDir, agyLegacyTokenFileName), []byte(`{"keep":"sibling"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	b1, err := m.runProfilePrepare(profileDir, acc.Auth, true, func(bool) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	b2, err := m.runProfilePrepare(profileDir, acc.Auth, true, func(bool) error {
		_, _, _, perr := (antigravityDriver{}).PrepareRuntime(ctx, m, acc, profileDir)
		return perr
	})
	if err != nil {
		t.Fatalf("PrepareRuntime(concurrent): %v", err)
	}
	m.releaseProfileBatch(profileDir, b2)
	m.releaseProfileBatch(profileDir, b1)
	gotConcurrent, err := os.ReadFile(filepath.Join(cliDir, agyUnifiedTokenFileName))
	if err != nil || !strings.Contains(string(gotConcurrent), "uni-rotated") {
		t.Fatalf("expected concurrent turn to preserve rotated token, got %q (err=%v)", string(gotConcurrent), err)
	}
	if _, err := os.Stat(filepath.Join(cliDir, agyLegacyTokenFileName)); err != nil {
		t.Fatalf("expected concurrent turn not to remove sibling files: %v", err)
	}

	// 3. Legacy account: writes antigravity-oauth-token and removes BOTH unified-session marker
	// and unified token file.
	legacyRaw := []byte(`{"token":{"access_token":"leg-a","refresh_token":"leg-r"},"auth_method":"consumer","id_token_email":"leg@example.com"}`)
	legacyAcc := Account{
		ID:      "antigravity-test",
		Adapter: AdapterAntigravity,
		Email:   "leg@example.com",
		Auth:    legacyRaw,
	}
	if _, _, _, err := (antigravityDriver{}).PrepareRuntime(ctx, m, legacyAcc, profileDir); err != nil {
		t.Fatalf("PrepareRuntime(legacy): %v", err)
	}
	gotLegacy, err := os.ReadFile(filepath.Join(cliDir, agyLegacyTokenFileName))
	if err != nil || !strings.Contains(string(gotLegacy), "leg-a") {
		t.Fatalf("expected legacy token file written, got %q (err=%v)", string(gotLegacy), err)
	}
	if _, err := os.Stat(filepath.Join(cliDir, agyUnifiedSessionFlagFileName)); !os.IsNotExist(err) {
		t.Fatalf("expected %s removed for legacy account, err=%v", agyUnifiedSessionFlagFileName, err)
	}
	if _, err := os.Stat(filepath.Join(cliDir, agyUnifiedTokenFileName)); !os.IsNotExist(err) {
		t.Fatalf("expected %s removed for legacy account, err=%v", agyUnifiedTokenFileName, err)
	}
}

type slowTestDriver struct {
	started chan struct{}
	release chan struct{}
}

func (slowTestDriver) ID() string { return "slowtest" }
func (slowTestDriver) Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability {
	return AdapterCapability{ID: "slowtest", Label: spec.Label, Installed: installed, Supported: true}
}
func (slowTestDriver) ReadLive(context.Context, *Manager) ([]Account, string) { return nil, "" }
func (slowTestDriver) WriteLive(context.Context, *Manager, Account) error     { return nil }
func (slowTestDriver) PrepareIsolatedLogin(*Manager) (string, map[string]string, []string, error) {
	return "", nil, nil, errors.New("unused")
}
func (slowTestDriver) ImportFromIsolatedDir(context.Context, *Manager, string, string) (Account, error) {
	return Account{}, errors.New("unused")
}
func (slowTestDriver) AddToken(context.Context, *Manager, string, string) (Account, error) {
	return Account{}, errors.New("unused")
}
func (slowTestDriver) ImportMagpieEntry(magpieSavedLogin) (Account, bool) { return Account{}, false }
func (slowTestDriver) ProbeQuota(context.Context, *Manager, Account, bool, time.Time) (AccountQuota, bool) {
	return AccountQuota{}, false
}
func (d slowTestDriver) PrepareRuntime(_ context.Context, _ *Manager, _ Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	close(d.started)
	<-d.release
	return map[string]string{"SLOW_HOME": profileDir}, nil, nil, nil
}

// serial: asserts tight 1s wall-clock m.List latency while probing drivers on disk
func TestPrepareAccountRuntimeDoesNotBlockGlobalManagerLock(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	hostGrok := filepath.Join(tmp, "host-grok")
	if err := os.MkdirAll(hostGrok, 0o700); err != nil {
		t.Fatal(err)
	}

	m := NewManager(filepath.Join(tmp, "vault", "accounts.json"))
	m.allowKeychain = false
	m.grokHomeFn = func() string { return hostGrok }
	drv := slowTestDriver{
		started: make(chan struct{}),
		release: make(chan struct{}),
	}
	m.drivers["slowtest"] = drv

	grokAcc, err := m.AddTokenAccount(ctx, AdapterGrok, "xai-fast-key-123456", "FastGrok")
	if err != nil {
		t.Fatalf("AddTokenAccount grok: %v", err)
	}
	m.vaultMu.Lock()
	v := m.readVaultLocked()
	v.Accounts = append(v.Accounts, Account{
		ID:       "slowtest-acc-1",
		Adapter:  "slowtest",
		User:     "slow@example.com",
		Email:    "slow@example.com",
		AuthKind: AuthKindOAuth,
		InPool:   true,
	})
	if err := m.writeVaultLocked(v); err != nil {
		m.vaultMu.Unlock()
		t.Fatal(err)
	}
	m.vaultMu.Unlock()

	slowDone := make(chan struct{})
	var slowPrep PreparedRuntime
	var slowErr error
	go func() {
		defer close(slowDone)
		slowPrep, slowErr = m.PrepareAccountRuntime(ctx, "slowtest", "slowtest-acc-1")
	}()

	select {
	case <-drv.started:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for slow PrepareRuntime to start")
	}

	// While slowtest is blocked in PrepareRuntime, m.List and preparing another account MUST NOT block.
	listDone := make(chan ListSnapshot, 1)
	go func() {
		listDone <- m.List(ctx)
	}()
	select {
	case snap := <-listDone:
		if len(snap.Accounts) == 0 {
			t.Fatalf("expected non-empty account list while slowtest is preparing")
		}
	case <-time.After(1 * time.Second):
		close(drv.release)
		t.Fatal("m.List blocked by slow PrepareRuntime (global m.mu still held!)")
	}

	fastDone := make(chan error, 1)
	var fastPrep PreparedRuntime
	go func() {
		var perr error
		fastPrep, perr = m.PrepareAccountRuntime(ctx, AdapterGrok, grokAcc.ID)
		fastDone <- perr
	}()
	select {
	case perr := <-fastDone:
		if perr != nil {
			close(drv.release)
			t.Fatalf("fast PrepareAccountRuntime failed: %v", perr)
		}
		if fastPrep.Cleanup != nil {
			fastPrep.Cleanup()
		}
	case <-time.After(1 * time.Second):
		close(drv.release)
		t.Fatal("fast PrepareAccountRuntime blocked by slow PrepareRuntime")
	}

	close(drv.release)
	<-slowDone
	if slowErr != nil {
		t.Fatalf("slow PrepareAccountRuntime failed: %v", slowErr)
	}
	if slowPrep.Cleanup != nil {
		slowPrep.Cleanup()
	}
}

func TestAntigravityPrepareRuntimeUsesGeminiDirWithoutOverridingHome(t *testing.T) {
	ctx := context.Background()
	fakeHome := t.TempDir()
	t.Setenv("HOME", fakeHome)
	if runtime.GOOS == "windows" {
		t.Setenv("USERPROFILE", fakeHome)
	}

	// Seed host Antigravity shared config/skills and unrelated host dotfiles.
	hostCLI := filepath.Join(fakeHome, ".gemini", "antigravity-cli")
	if err := os.MkdirAll(filepath.Join(hostCLI, "skills", "demo"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostCLI, "settings.json"), []byte(`{"theme":"light"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fakeHome, ".gitconfig"), []byte("[user]\nname = host\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	profileDir := filepath.Join(fakeHome, ".clowder-l", "account-profiles", "antigravity", "antigravity-gemini-dir-test")
	m := NewManager(filepath.Join(fakeHome, ".clowder-l", "accounts.json"))
	m.allowKeychain = false
	acc := Account{
		ID:      "antigravity-gemini-dir-test",
		Adapter: AdapterAntigravity,
		Email:   "isolated@example.com",
		Auth:    []byte(`{"access_token":"tok","refresh_token":"ref"}`),
	}

	env, strip, _, err := (antigravityDriver{}).PrepareRuntime(ctx, m, acc, profileDir)
	if err != nil {
		t.Fatalf("PrepareRuntime: %v", err)
	}

	wantGeminiDir := filepath.Join(profileDir, ".gemini")
	if !procutil.SamePath(env[clowderruntime.AntigravityGeminiDirEnv], wantGeminiDir) {
		t.Fatalf("expected %s=%q, got %q", clowderruntime.AntigravityGeminiDirEnv, wantGeminiDir, env[clowderruntime.AntigravityGeminiDirEnv])
	}
	if env[agyForceFileTokenStorageEnv] != "1" {
		t.Fatalf("expected %s=1, got %+v", agyForceFileTokenStorageEnv, env)
	}
	for _, forbidden := range []string{"HOME", "USERPROFILE", "GOPATH", "GOCACHE", "PNPM_HOME"} {
		if _, ok := env[forbidden]; ok {
			t.Fatalf("PrepareRuntime must not override %s when using --gemini-dir, got %+v", forbidden, env)
		}
	}
	if len(strip) == 0 {
		t.Fatalf("expected GEMINI_API_KEY / GOOGLE_API_KEY in strip env")
	}

	// Host dotfiles and ~/Library must NOT be symlinked into profileDir anymore.
	if _, err := os.Lstat(filepath.Join(profileDir, ".gitconfig")); !os.IsNotExist(err) {
		t.Fatalf("expected no .gitconfig symlink in profileDir, err=%v", err)
	}
	if _, err := os.Lstat(filepath.Join(profileDir, "Library")); !os.IsNotExist(err) {
		t.Fatalf("expected no Library directory in profileDir, err=%v", err)
	}

	// Shared Antigravity settings/skills inside .gemini/antigravity-cli must still be linked.
	gotSettings, err := os.ReadFile(filepath.Join(wantGeminiDir, "antigravity-cli", "settings.json"))
	if err != nil || !strings.Contains(string(gotSettings), `"light"`) {
		t.Fatalf("expected host settings.json linked into isolated .gemini, got %q (err=%v)", string(gotSettings), err)
	}
}

type slowReadLiveDriver struct {
	slowTestDriver
	started chan struct{}
	release chan struct{}
}

func (d slowReadLiveDriver) ReadLive(context.Context, *Manager) ([]Account, string) {
	select {
	case <-d.started:
	default:
		close(d.started)
	}
	<-d.release
	return nil, ""
}

func TestLiveProbeDoesNotBlockGlobalManagerLock(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	tmp := t.TempDir()

	m := NewManager(filepath.Join(tmp, "vault", "accounts.json"))
	m.allowKeychain = false
	drv := slowReadLiveDriver{
		started: make(chan struct{}),
		release: make(chan struct{}),
	}
	// Replace an existing built-in driver on this isolated Manager so probeAllDriversLive invokes it.
	m.drivers[AdapterGrok] = drv

	checkWhileBlocked(t, drv.started, drv.release, func() error {
		m.ListFresh(ctx)
		return nil
	}, func() error {
		m.CheckAgentAccountReadiness(AdapterAntigravity, "")
		return nil
	})
}

// Timeouts only bound a deadlock. The competing operation must finish while
// the slow one is still parked at the actual I/O boundary.
func checkWhileBlocked(t *testing.T, entered, release chan struct{}, slow, concurrent func() error) {
	t.Helper()
	done := make(chan error, 1)
	go func() { done <- slow() }()
	defer func() {
		close(release)
		select {
		case err := <-done:
			if err != nil {
				t.Error(err)
			}
		case <-time.After(3 * time.Second):
			t.Error("slow operation did not return after release")
		}
	}()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("did not reach I/O boundary")
	}
	result := make(chan error, 1)
	go func() { result <- concurrent() }()
	select {
	case err := <-result:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("manager blocked behind slow I/O")
	}
}

func TestRemovalDoesNotBlockReadiness(t *testing.T) {
	t.Parallel()
	for _, op := range []string{"account", "keychain", "provider", "key", "sync", "vault"} {
		t.Run(op, func(t *testing.T) {
			if op == "keychain" && runtime.GOOS != "darwin" {
				t.Skip("macOS keychain")
			}
			ctx := t.Context()
			m, _ := newIsolatedProviderManager(t)
			adapter := AdapterPi
			var binding string
			var remove func() error
			if op == "account" || op == "keychain" || op == "vault" {
				adapter = AdapterClaude
				_, a, err := m.saveImportedAccount(ctx, Account{Adapter: adapter, User: "test", Auth: json.RawMessage(`{"claudeAiOauth":{"accessToken":"test"}}`)}, "")
				if err != nil {
					t.Fatal(err)
				}
				binding = a.ID
				remove = func() error { return m.Remove(ctx, binding) }
			} else {
				p, err := m.CreateProvider(ctx, CreateAPIProviderRequest{Preset: "openai", APIKey: "test-key", Targets: map[string]bool{AdapterPi: true}})
				if err != nil {
					t.Fatal(err)
				}
				binding = p.Keys[0].BindingID
				remove = func() error {
					if op == "key" {
						_, _, err := m.DeleteProviderKey(ctx, p.ID, p.Keys[0].ID)
						return err
					}
					_, err := m.DeleteProvider(ctx, p.ID)
					return err
				}
			}
			prep, err := m.PrepareAccountRuntime(ctx, adapter, binding)
			if err != nil {
				t.Fatal(err)
			}
			if prep.Cleanup != nil {
				prep.Cleanup()
			}
			dir := prep.ProfileDir
			m.writeVaultFn = func(string, []byte, os.FileMode) error { return os.ErrPermission }
			if err := remove(); !errors.Is(err, os.ErrPermission) {
				t.Fatalf("vault failure: %v", err)
			}
			if _, err := os.Stat(dir); err != nil || !m.CheckAgentAccountReadiness(adapter, binding).ExplicitlyValid {
				t.Fatalf("failed commit lost profile or binding: %v", err)
			}
			m.writeVaultFn = writeFileAtomic

			entered, release := make(chan struct{}), make(chan struct{})
			pause := sync.OnceFunc(func() { close(entered); <-release })
			switch op {
			case "vault":
				m.writeVaultFn = func(path string, data []byte, mode os.FileMode) error {
					pause()
					return writeFileAtomic(path, data, mode)
				}
			case "keychain":
				m.allowKeychain = true
				m.runCmdFn = func(_ context.Context, _ string, _ []string, _ string, args ...string) ([]byte, []byte, error) {
					if len(args) > 0 && args[0] == "delete-generic-password" {
						pause()
					}
					return nil, nil, nil
				}
			case "sync":
				home := m.piAgentDirFn()
				m.piAgentDirFn = func() string { pause(); return home }
			default:
				m.removeProfileFn = func(path string) error {
					if procutil.SamePath(path, dir) {
						pause()
					}
					return procutil.RemoveAll(path)
				}
			}
			checkWhileBlocked(t, entered, release, remove, func() error {
				ready := m.CheckAgentAccountReadiness(adapter, binding)
				if op == "sync" || op == "vault" {
					if !ready.ExplicitlyValid {
						return errors.New("binding disappeared before commit")
					}
				} else {
					if !ready.ExplicitlyInvalid {
						return errors.New("binding still visible during purge")
					}
					if lock := m.profileLock(dir); lock.TryLock() {
						lock.Unlock()
						return errors.New("profile can be recreated during purge")
					}
				}
				if op != "vault" {
					_, err := m.SetAutoSwitch(AdapterCodex, true)
					return err
				}
				return nil
			})
			if _, err := os.Stat(dir); !os.IsNotExist(err) {
				t.Fatalf("profile survived: %v", err)
			}
			if op != "vault" && !m.readVault().AutoSwitch[AdapterCodex] {
				t.Fatal("concurrent vault edit lost")
			}
			if _, err := m.PrepareAccountRuntime(ctx, adapter, binding); err == nil {
				t.Fatal("deleted binding prepared")
			}
		})
	}
	// A transient vault read error must fail open (unknown) rather than falsely marking bound accounts removed.
	badVaultDir := filepath.Join(t.TempDir(), "vault-as-dir")
	if err := os.MkdirAll(badVaultDir, 0o700); err != nil {
		t.Fatal(err)
	}
	mErr := NewManager(badVaultDir)
	if st := mErr.CheckAgentAccountReadiness(AdapterAntigravity, "acc-1"); st.ExplicitlyInvalid {
		t.Fatalf("unreadable vault must not report ExplicitlyInvalid, got %+v", st)
	}
}
