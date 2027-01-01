package accounts

import (
	"context"
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
)

// TestAllBuiltinHarnessesAccountParity is a structural enforcement guard:
// whenever a new built-in CLI is added to runtime.BuiltinSpecs() (or a CLI gains login methods),
// this test FAILS unless internal/accounts registers an explicit AccountDriver for it.
// This prevents multi-account / CLI capabilities from ever silently covering only Claude & Codex.
func TestAllBuiltinHarnessesAccountParity(t *testing.T) {
	t.Parallel()
	m := NewManager(filepath.Join(t.TempDir(), "accounts.json"))
	specs := clowderruntime.BuiltinSpecs()
	if len(specs) == 0 {
		t.Fatal("runtime.BuiltinSpecs() returned empty list")
	}

	specIDs := map[string]clowderruntime.AdapterSpec{}
	for _, sp := range specs {
		specIDs[sp.ID] = sp
		drv, ok := m.Driver(sp.ID)
		if !ok {
			t.Errorf("CLI %q (%s) 已注册在 runtime.BuiltinSpecs()，但缺少 internal/accounts AccountDriver；禁止只补齐部分 CLI", sp.ID, sp.Label)
			continue
		}
		cap := drv.Capability(sp, true)
		if cap.ID != sp.ID || cap.Label == "" {
			t.Errorf("driver %q capability metadata mismatch: %+v", sp.ID, cap)
		}
		if cap.AccountKind != AccountKindAccount && cap.AccountKind != AccountKindBYOK {
			t.Errorf("driver %q must declare AccountKind (%q or %q), got %q", sp.ID, AccountKindAccount, AccountKindBYOK, cap.AccountKind)
		}
		if cap.AcceptsAPIProviders {
			if _, hasSyncer := builtinProviderTargetSyncers()[sp.ID]; !hasSyncer {
				t.Errorf("driver %q declares AcceptsAPIProviders=true but has no syncer in builtinProviderTargetSyncers()", sp.ID)
			}
		}
		if !cap.Supported && strings.TrimSpace(cap.UnsupportedReason) == "" {
			t.Errorf("driver %q marks Supported=false without a concrete UnsupportedReason", sp.ID)
		}
		// Any CLI that already declares interactive CLI login methods in runtime.BuiltinSpecs()
		// MUST also support OAuth isolated add-account in internal/accounts!
		if sp.Auth != nil && len(sp.Auth.Methods) > 0 {
			if !cap.Supported || !cap.CanOAuthAdd {
				t.Errorf("CLI %q 已具备内置登录方法 %v，但其多账号驱动必须启用 Supported=true & CanOAuthAdd=true", sp.ID, sp.Auth.Methods)
			}
			if len(cap.LoginMethods) != len(sp.Auth.Methods) {
				t.Errorf("CLI %q LoginMethods (%d) 与 runtime.BuiltinSpecs (%d) 不一致", sp.ID, len(cap.LoginMethods), len(sp.Auth.Methods))
			}
		}
		// Supported drivers must provide at least one way to add a 2nd account (OAuth or Token/Profile).
		if cap.Supported && !cap.CanOAuthAdd && !cap.CanTokenAdd {
			t.Errorf("CLI %q 声明 Supported=true，但 CanOAuthAdd 与 CanTokenAdd 均为 false", sp.ID)
		}
	}

	// Ensure no orphan driver exists outside runtime.BuiltinSpecs().
	for _, drv := range BuiltinDrivers() {
		if _, ok := specIDs[drv.ID()]; !ok {
			t.Errorf("orphan AccountDriver %q is not present in runtime.BuiltinSpecs()", drv.ID())
		}
	}

	// Capabilities() order must exactly mirror runtime.BuiltinSpecs().
	caps := m.Capabilities()
	if len(caps) != len(specs) {
		t.Fatalf("Capabilities() len=%d != BuiltinSpecs() len=%d", len(caps), len(specs))
	}
	for i, sp := range specs {
		if caps[i].ID != sp.ID {
			t.Errorf("Capabilities()[%d].ID = %q, want %q", i, caps[i].ID, sp.ID)
		}
	}
}

// TestAllExtraDriversRoundTripSwitch verifies live discovery, 2nd account import,
// single-holder atomic switch, and secret redaction across ALL 8 non-Codex/Claude CLIs.
func TestAllExtraDriversRoundTripSwitch(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	tmp := t.TempDir()
	m := NewManager(filepath.Join(tmp, "accounts.json"))
	m.allowKeychain = false

	// Isolate EVERY single CLI path into tmp so real host files are never touched.
	m.codexHomeFn = func() string { return filepath.Join(tmp, "codex") }
	m.claudeDirFn = func() string { return filepath.Join(tmp, "claude") }
	m.claudeProfilePathFn = func() string { return filepath.Join(tmp, "claude.json") }
	m.agyTokenPathFn = func() string { return filepath.Join(tmp, "agy", "antigravity-oauth-token") }
	m.grokHomeFn = func() string { return filepath.Join(tmp, "grok") }
	m.devinCredPathFn = func() string { return filepath.Join(tmp, "devin", "credentials.toml") }
	m.kimiHomeFn = func() string { return filepath.Join(tmp, "kimi") }
	m.geminiHomeFn = func() string { return filepath.Join(tmp, "gemini") }
	m.dshHomeFn = func() string { return filepath.Join(tmp, "dsh") }
	m.opencodeAuthPathFn = func() string { return filepath.Join(tmp, "opencode", "auth.json") }
	m.piAgentDirFn = func() string { return filepath.Join(tmp, "pi") }
	m.copilotHomeFn = func() string { return filepath.Join(tmp, "copilot") }
	m.cursorConfigDirFn = func() string { return filepath.Join(tmp, "cursor") }
	m.qwenHomeFn = func() string { return filepath.Join(tmp, "qwen") }
	m.codebuddyConfigDirFn = func() string { return filepath.Join(tmp, "codebuddy") }
	m.codebuddyAuthPathFn = func() string {
		return filepath.Join(tmp, "codebuddy", clowderruntime.CodeBuddyAuthFileName)
	}
	m.traeHomeFn = func() string { return filepath.Join(tmp, "trae") }
	m.traeCLIHomeFn = func() string { return filepath.Join(tmp, "trae", "cli") }
	m.codeartsConfigDirFn = func() string { return filepath.Join(tmp, "codearts") }
	m.magpieLoginsPathFn = func() string { return filepath.Join(tmp, "magpie-logins.json") }

	// 1. Antigravity: live token + isolated import + switch
	_ = writeFileAtomic(m.agyTokenPathFn(), []byte(`{"id_token_email":"agy1@example.com","token":{"access_token":"agy-a1","refresh_token":"agy-r1"}}`), 0o600)
	agyIso := t.TempDir()
	_ = writeFileAtomic(filepath.Join(agyIso, ".gemini", "antigravity-cli", "antigravity-oauth-token"), []byte(`{"id_token_email":"agy2@example.com","token":{"access_token":"agy-a2","refresh_token":"agy-r2"}}`), 0o600)
	agy2, err := m.ImportFromIsolatedDir(ctx, AdapterAntigravity, agyIso, "AGY 工作号")
	if err != nil {
		t.Fatalf("antigravity import: %v", err)
	}
	if _, err := m.Switch(ctx, agy2.ID); err != nil {
		t.Fatalf("antigravity switch: %v", err)
	}
	if raw, _ := os.ReadFile(m.agyTokenPathFn()); !strings.Contains(string(raw), "agy-a2") {
		t.Fatalf("antigravity live file did not switch: %s", string(raw))
	}

	// 2. Grok: live auth.json + AddToken + switch
	_ = writeFileAtomic(filepath.Join(m.grokHomeFn(), "auth.json"), []byte(`{"email":"grok1@example.com","access_token":"grok-tok-1"}`), 0o600)
	grok2, err := m.AddTokenAccount(ctx, AdapterGrok, "xai-second-key-9999", "Grok 备用 Key")
	if err != nil {
		t.Fatalf("grok add token: %v", err)
	}
	if _, err := m.Switch(ctx, grok2.ID); err != nil {
		t.Fatalf("grok switch: %v", err)
	}
	if raw, _ := os.ReadFile(filepath.Join(m.grokHomeFn(), "auth.json")); !strings.Contains(string(raw), "xai-second-key-9999") {
		t.Fatalf("grok live auth.json did not switch: %s", string(raw))
	}

	// 3. Devin: live credentials.toml + isolated import + switch
	_ = writeFileAtomic(m.devinCredPathFn(), []byte("email = \"devin1@example.com\"\ntoken = \"dev-tok-1\"\n"), 0o600)
	devIso := t.TempDir()
	_ = writeFileAtomic(filepath.Join(devIso, "devin", "credentials.toml"), []byte("email = \"devin2@example.com\"\ntoken = \"dev-tok-2\"\n"), 0o600)
	dev2, err := m.ImportFromIsolatedDir(ctx, AdapterDevin, devIso, "Devin 公司号")
	if err != nil {
		t.Fatalf("devin import: %v", err)
	}
	if _, err := m.Switch(ctx, dev2.ID); err != nil {
		t.Fatalf("devin switch: %v", err)
	}
	if raw, _ := os.ReadFile(m.devinCredPathFn()); !strings.Contains(string(raw), "dev-tok-2") {
		t.Fatalf("devin live credentials.toml did not switch: %s", string(raw))
	}

	// 4. Kimi: live credentials.json + AddToken + switch
	_ = writeFileAtomic(filepath.Join(m.kimiHomeFn(), "credentials.json"), []byte(`{"email":"kimi1@example.com","access_token":"kimi-tok-1"}`), 0o600)
	kimi2, err := m.AddTokenAccount(ctx, AdapterKimi, "sk-kimi-second-8888", "Kimi Key 2")
	if err != nil {
		t.Fatalf("kimi add token: %v", err)
	}
	if _, err := m.Switch(ctx, kimi2.ID); err != nil {
		t.Fatalf("kimi switch: %v", err)
	}
	if raw, _ := os.ReadFile(filepath.Join(m.kimiHomeFn(), "credentials.json")); !strings.Contains(string(raw), "sk-kimi-second-8888") {
		t.Fatalf("kimi live credentials.json did not switch: %s", string(raw))
	}

	// 5. Gemini CLI: live oauth_creds.json + AddToken + switch
	_ = writeFileAtomic(filepath.Join(m.geminiHomeFn(), "oauth_creds.json"), []byte(`{"access_token":"gem-a1","refresh_token":"gem-r1"}`), 0o600)
	_ = writeFileAtomic(filepath.Join(m.geminiHomeFn(), "google_accounts.json"), []byte(`{"active":"gem1@example.com"}`), 0o600)
	gem2, err := m.AddTokenAccount(ctx, AdapterGemini, `{"access_token":"gem-a2","refresh_token":"gem-r2"}`, "Gemini 备用")
	if err != nil {
		t.Fatalf("gemini add token: %v", err)
	}
	if _, err := m.Switch(ctx, gem2.ID); err != nil {
		t.Fatalf("gemini switch: %v", err)
	}
	if raw, _ := os.ReadFile(filepath.Join(m.geminiHomeFn(), "oauth_creds.json")); !strings.Contains(string(raw), "gem-a2") {
		t.Fatalf("gemini oauth_creds.json did not switch: %s", string(raw))
	}

	// 6. DeepSeek DSH: live .env + AddToken + switch (preserving unrelated .env lines)
	_ = writeFileAtomic(filepath.Join(m.dshHomeFn(), ".env"), []byte("FOO=bar\nDEEPSEEK_API_KEY=sk-dsh-first-1111\n"), 0o600)
	dsh2, err := m.AddTokenAccount(ctx, AdapterDeepSeek, "sk-dsh-second-2222", "DSH 账户 2")
	if err != nil {
		t.Fatalf("deepseek add token: %v", err)
	}
	if _, err := m.Switch(ctx, dsh2.ID); err != nil {
		t.Fatalf("deepseek switch: %v", err)
	}
	if raw, _ := os.ReadFile(filepath.Join(m.dshHomeFn(), ".env")); !strings.Contains(string(raw), "sk-dsh-second-2222") || !strings.Contains(string(raw), "FOO=bar") {
		t.Fatalf("deepseek .env switch failed or lost unrelated vars: %s", string(raw))
	}

	// 7. OpenCode: live auth.json + AddToken + switch
	_ = writeFileAtomic(m.opencodeAuthPathFn(), []byte(`{"anthropic":{"type":"api","key":"oc-ant-1"}}`), 0o600)
	oc2, err := m.AddTokenAccount(ctx, AdapterOpenCode, `{"openai":{"type":"api","key":"oc-oai-2"}}`, "OpenCode OpenAI")
	if err != nil {
		t.Fatalf("opencode add token: %v", err)
	}
	if _, err := m.Switch(ctx, oc2.ID); err != nil {
		t.Fatalf("opencode switch: %v", err)
	}
	if raw, _ := os.ReadFile(m.opencodeAuthPathFn()); !strings.Contains(string(raw), "oc-oai-2") {
		t.Fatalf("opencode auth.json did not switch: %s", string(raw))
	}

	// 8. Pi: live auth.json + AddToken + switch
	_ = writeFileAtomic(filepath.Join(m.piAgentDirFn(), "auth.json"), []byte(`{"zhipu":{"key":"pi-z1"}}`), 0o600)
	pi2, err := m.AddTokenAccount(ctx, AdapterPi, `{"openai":{"apiKey":"pi-o2"}}`, "Pi 配置 2")
	if err != nil {
		t.Fatalf("pi add token: %v", err)
	}
	if _, err := m.Switch(ctx, pi2.ID); err != nil {
		t.Fatalf("pi switch: %v", err)
	}
	if raw, _ := os.ReadFile(filepath.Join(m.piAgentDirFn(), "auth.json")); !strings.Contains(string(raw), "pi-o2") {
		t.Fatalf("pi auth.json did not switch: %s", string(raw))
	}

	// Verify ZERO secret leakage across all adapters in public JSON!
	pubJSON, _ := json.Marshal(m.List(ctx))
	for _, secret := range []string{"agy-a2", "agy-r2", "xai-second-key-9999", "dev-tok-2", "sk-kimi-second-8888", "gem-a2", "sk-dsh-second-2222", "oc-oai-2", "pi-o2"} {
		if strings.Contains(string(pubJSON), secret) {
			t.Fatalf("public ListSnapshot leaked secret %q", secret)
		}
	}
}

// TestAllBuiltinHarnessesPrepareAccountRuntime verifies independent per-member account
// runtime isolation, host config preservation, rotated token sync-back, and error guards
// across ALL 10 built-in CLIs in runtime.BuiltinSpecs().
func TestAllBuiltinHarnessesPrepareAccountRuntime(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	tmp := t.TempDir()
	m := NewManager(filepath.Join(tmp, "accounts.json"))
	m.allowKeychain = false

	m.codexHomeFn = func() string { return filepath.Join(tmp, "codex") }
	m.claudeDirFn = func() string { return filepath.Join(tmp, "claude") }
	m.claudeProfilePathFn = func() string { return filepath.Join(tmp, "claude.json") }
	m.agyTokenPathFn = func() string { return filepath.Join(tmp, "agy", "antigravity-oauth-token") }
	m.grokHomeFn = func() string { return filepath.Join(tmp, "grok") }
	m.devinCredPathFn = func() string { return filepath.Join(tmp, "devin", "credentials.toml") }
	m.kimiHomeFn = func() string { return filepath.Join(tmp, "kimi") }
	m.geminiHomeFn = func() string { return filepath.Join(tmp, "gemini") }
	m.dshHomeFn = func() string { return filepath.Join(tmp, "dsh") }
	m.opencodeAuthPathFn = func() string { return filepath.Join(tmp, "opencode", "auth.json") }
	m.piAgentDirFn = func() string { return filepath.Join(tmp, "pi") }
	m.copilotHomeFn = func() string { return filepath.Join(tmp, "copilot") }
	m.cursorConfigDirFn = func() string { return filepath.Join(tmp, "cursor") }
	m.qwenHomeFn = func() string { return filepath.Join(tmp, "qwen") }
	m.codebuddyConfigDirFn = func() string { return filepath.Join(tmp, "codebuddy") }
	m.codebuddyAuthPathFn = func() string {
		return filepath.Join(tmp, "codebuddy", clowderruntime.CodeBuddyAuthFileName)
	}
	m.traeHomeFn = func() string { return filepath.Join(tmp, "trae") }
	m.traeCLIHomeFn = func() string { return filepath.Join(tmp, "trae", "cli") }
	m.codeartsConfigDirFn = func() string { return filepath.Join(tmp, "codearts") }
	m.magpieLoginsPathFn = func() string { return filepath.Join(tmp, "magpie-logins.json") }

	// Seed host configs to verify they are preserved in isolated profiles.
	_ = writeFileAtomic(filepath.Join(m.codexHomeFn(), "config.toml"), []byte("cli_auth_credentials_store = \"keyring\"\nmodel = \"gpt-5.3-codex\"\n"), 0o600)
	_ = os.MkdirAll(filepath.Join(m.codexHomeFn(), "skills"), 0o755)
	_ = writeFileAtomic(filepath.Join(m.traeHomeFn(), "traecli.toml"), []byte("cli_auth_credentials_store = \"keyring\"\nmodel = \"glm-5.4\"\n"), 0o600)
	_ = writeFileAtomic(m.claudeProfilePathFn(), []byte(`{"mcpServers":{"demo":{"command":"echo"}},"oauthAccount":{"emailAddress":"host@example.com"}}`), 0o600)

	// Seed 10 vault accounts (one per built-in CLI) + a 2nd Codex account to verify concurrent isolation.
	codexA := Account{
		ID: "codex-a", Adapter: AdapterCodex, User: "a@codex.test", Alias: "Codex A", InPool: true,
		Auth: json.RawMessage(`{"tokens":{"access_token":"codex-tok-a","refresh_token":"codex-ref-a"}}`),
	}
	codexB := Account{
		ID: "codex-b", Adapter: AdapterCodex, User: "b@codex.test", Alias: "Codex B", InPool: true,
		Auth: json.RawMessage(`{"tokens":{"access_token":"codex-tok-b","refresh_token":"codex-ref-b"}}`),
	}
	claudeOAuth := Account{
		ID: "claude-a", Adapter: AdapterClaude, User: "a@claude.test", Alias: "Claude OAuth", AuthKind: AuthKindOAuth, InPool: true,
		Auth:    json.RawMessage(`{"claudeAiOauth":{"accessToken":"cl-tok-a","refreshToken":"cl-ref-a","expiresAt":9999999999999}}`),
		Profile: json.RawMessage(`{"emailAddress":"a@claude.test"}`),
	}
	claudeSetup := Account{
		ID: "claude-tok", Adapter: AdapterClaude, User: "setup-tok", Alias: "Claude Token", AuthKind: AuthKindSetupToken, InPool: true,
		Auth: json.RawMessage(`{"setupToken":"sk-ant-oat01-abcdefghijkl"}`),
	}
	dshKey := Account{
		ID: "dsh-a", Adapter: AdapterDeepSeek, User: "dsh-a", Alias: "DSH Key", AuthKind: AuthKindAPIKey, InPool: true,
		Auth: json.RawMessage(`{"apiKey":"sk-dsh-bound-12345"}`),
	}
	agyAcc := Account{
		ID: "agy-a", Adapter: AdapterAntigravity, User: "agy@test", Alias: "AGY A", InPool: true,
		Auth: json.RawMessage(`{"id_token_email":"agy@test","token":{"access_token":"agy-tok-a"}}`),
	}
	grokAcc := Account{
		ID: "grok-a", Adapter: AdapterGrok, User: "grok@test", Alias: "Grok A", InPool: true,
		Auth: json.RawMessage(`{"email":"grok@test","access_token":"grok-tok-a"}`),
	}
	devinAcc := Account{
		ID: "devin-a", Adapter: AdapterDevin, User: "devin@test", Alias: "Devin A", InPool: true,
		Auth: json.RawMessage(`{"credentialsToml":"email = \"devin@test\"\ntoken = \"devin-tok-a\"\n"}`),
	}
	kimiAcc := Account{
		ID: "kimi-a", Adapter: AdapterKimi, User: "kimi@test", Alias: "Kimi A", InPool: true,
		Auth: json.RawMessage(`{"file":"credentials.json","raw":"{\"access_token\":\"kimi-tok-a\"}"}`),
	}
	geminiAcc := Account{
		ID: "gemini-a", Adapter: AdapterGemini, User: "gem@test", Email: "gem@test", Alias: "Gemini A", InPool: true,
		Auth: json.RawMessage(`{"access_token":"gem-tok-a","refresh_token":"gem-ref-a"}`),
	}
	opencodeAcc := Account{
		ID: "oc-a", Adapter: AdapterOpenCode, User: "oc@test", Alias: "OpenCode A", InPool: true,
		Auth: json.RawMessage(`{"openai":{"type":"api","key":"oc-tok-a"}}`),
	}
	piAcc := Account{
		ID: "pi-a", Adapter: AdapterPi, User: "pi@test", Alias: "Pi A", InPool: true,
		Auth: json.RawMessage(`{"openai":{"apiKey":"pi-tok-a"}}`),
	}
	copilotAcc := Account{
		ID: "copilot-a", Adapter: AdapterCopilot, User: "octocat", Alias: "Copilot A", InPool: true,
		Auth: json.RawMessage(`{"logged_in_user":"octocat","oauth_token":"gho_test_a"}`),
	}
	cursorAcc := Account{
		ID: "cursor-a", Adapter: AdapterCursor, User: "cur@test", Alias: "Cursor A", InPool: true,
		Auth: json.RawMessage(`{"apiKey":"key_cursor_test_a"}`),
	}
	qwenAcc := Account{
		ID: "qwen-a", Adapter: AdapterQwen, User: "qwen@test", Alias: "Qwen A", InPool: true,
		Auth: json.RawMessage(`{"access_token":"qwen-tok-a","refresh_token":"qwen-ref-a"}`),
	}
	codebuddyAcc := Account{
		ID: "codebuddy-a", Adapter: AdapterCodeBuddy, User: "cb@test", Alias: "CodeBuddy A", InPool: true,
		Auth: json.RawMessage(`{"apiKey":"cb_test_a","internetEnvironment":"internal"}`),
	}
	traeAcc := Account{
		ID: "trae-a", Adapter: AdapterTrae, User: "trae@test", Email: "trae@test", Alias: "TRAE A", InPool: true,
		Auth: json.RawMessage(`{"auth_mode":"trae","trae":{"access_token":"trae-tok-a","user_email":"trae@test","user_id":"u1"}}`),
	}
	codeartsAcc := Account{
		ID: "codearts-a", Adapter: AdapterCodeArts, User: "ca-user", Alias: "CodeArts A", InPool: true,
		Auth: json.RawMessage(`{"inferhub-provider":{"type":"oauth","access":"{\"access_key_id\":\"AK\",\"secret_access_key\":\"SK\"}","refresh":"REF","accountId":"{\"user_name\":\"ca-user\"}"}}`),
	}
	lapsedAcc := Account{
		ID: "codex-lapsed", Adapter: AdapterCodex, User: "old@codex.test", Alias: "Expired", Lapsed: "401 expired",
		Auth: json.RawMessage(`{"tokens":{"access_token":"dead"}}`),
	}

	m.vaultMu.Lock()
	_ = m.writeVaultLocked(VaultFile{
		Version: 1,
		Accounts: []Account{
			codexA, codexB, claudeOAuth, claudeSetup, dshKey, agyAcc, grokAcc,
			devinAcc, kimiAcc, geminiAcc, opencodeAcc, piAcc,
			copilotAcc, cursorAcc, qwenAcc, codebuddyAcc, traeAcc, codeartsAcc, lapsedAcc,
		},
	})
	m.vaultMu.Unlock()

	// Verify EVERY built-in CLI in runtime.BuiltinSpecs() can materialize an isolated runtime.
	byAdapter := map[string]Account{
		AdapterCodex:       codexA,
		AdapterClaude:      claudeOAuth,
		AdapterAntigravity: agyAcc,
		AdapterPi:          piAcc,
		AdapterKimi:        kimiAcc,
		AdapterOpenCode:    opencodeAcc,
		AdapterDeepSeek:    dshKey,
		AdapterGrok:        grokAcc,
		AdapterDevin:       devinAcc,
		AdapterGemini:      geminiAcc,
		AdapterCopilot:     copilotAcc,
		AdapterCursor:      cursorAcc,
		AdapterQwen:        qwenAcc,
		AdapterCodeBuddy:   codebuddyAcc,
		AdapterTrae:        traeAcc,
		AdapterCodeArts:    codeartsAcc,
	}
	for _, sp := range clowderruntime.BuiltinSpecs() {
		acc, ok := byAdapter[sp.ID]
		if !ok {
			t.Fatalf("missing test fixture for built-in CLI %q", sp.ID)
		}
		prep, err := m.PrepareAccountRuntime(ctx, sp.ID, acc.ID)
		if err != nil {
			t.Fatalf("PrepareAccountRuntime(%s) failed: %v", sp.ID, err)
		}
		if len(prep.ExtraEnv) == 0 {
			t.Errorf("PrepareAccountRuntime(%s) returned empty ExtraEnv", sp.ID)
		}
		if prep.Cleanup != nil {
			prep.Cleanup()
		}
		probePrep, probeOK, err := m.PrepareProbeRuntime(ctx, sp.ID)
		if err != nil || !probeOK {
			t.Fatalf("PrepareProbeRuntime(%s) = (ok=%v, err=%v)", sp.ID, probeOK, err)
		}
		if probePrep.AccountID != prep.AccountID || !maps.Equal(probePrep.ExtraEnv, prep.ExtraEnv) || !slices.Equal(probePrep.StripEnv, prep.StripEnv) {
			t.Errorf("PrepareProbeRuntime(%s) mismatch: got account=%q envKeys=%d strip=%v, want account=%q envKeys=%d strip=%v",
				sp.ID, probePrep.AccountID, len(probePrep.ExtraEnv), probePrep.StripEnv, prep.AccountID, len(prep.ExtraEnv), prep.StripEnv)
		}
		if probePrep.Cleanup != nil {
			probePrep.Cleanup()
		}
	}

	// Verify Codex A & B get distinct CODEX_HOME dirs, file-store config, skills symlink, and token sync-back.
	prepA, err := m.PrepareAccountRuntime(ctx, AdapterCodex, codexA.ID)
	if err != nil {
		t.Fatalf("codex A prepare: %v", err)
	}
	prepB, err := m.PrepareAccountRuntime(ctx, AdapterCodex, codexB.ID)
	if err != nil {
		t.Fatalf("codex B prepare: %v", err)
	}
	if prepA.ExtraEnv["CODEX_HOME"] == prepB.ExtraEnv["CODEX_HOME"] {
		t.Fatalf("expected distinct CODEX_HOME for Codex A and B, both got %q", prepA.ExtraEnv["CODEX_HOME"])
	}
	cfgA, _ := os.ReadFile(filepath.Join(prepA.ExtraEnv["CODEX_HOME"], "config.toml"))
	if !strings.Contains(string(cfgA), `cli_auth_credentials_store = "file"`) || !strings.Contains(string(cfgA), `model = "gpt-5.3-codex"`) {
		t.Fatalf("codex profile config.toml did not preserve settings or force file store: %s", string(cfgA))
	}
	// Simulate Codex rotating its token inside profile A during a turn, then call Cleanup().
	_ = writeFileAtomic(filepath.Join(prepA.ExtraEnv["CODEX_HOME"], "auth.json"),
		[]byte(`{"tokens":{"access_token":"codex-tok-a-ROTATED","refresh_token":"codex-ref-a-ROTATED"}}`), 0o600)
	prepA.Cleanup()
	prepB.Cleanup()

	m.vaultMu.Lock()
	vAfter := m.readVaultLocked()
	m.vaultMu.Unlock()
	idxA := findAccountIndex(vAfter.Accounts, codexA.ID, AdapterCodex)
	if !strings.Contains(string(vAfter.Accounts[idxA].Auth), "codex-tok-a-ROTATED") {
		t.Fatalf("Cleanup() did not sync rotated token back to vault: %s", string(vAfter.Accounts[idxA].Auth))
	}

	// Verify Claude OAuth preserves host MCP servers while injecting account oauthAccount.
	prepCl, err := m.PrepareAccountRuntime(ctx, AdapterClaude, claudeOAuth.ID)
	if err != nil {
		t.Fatalf("claude oauth prepare: %v", err)
	}
	clProf, _ := os.ReadFile(filepath.Join(prepCl.ExtraEnv["CLAUDE_CONFIG_DIR"], ".claude.json"))
	if !strings.Contains(string(clProf), `"mcpServers"`) || !strings.Contains(string(clProf), `"a@claude.test"`) {
		t.Fatalf("claude profile .claude.json missing mcpServers or oauthAccount: %s", string(clProf))
	}
	prepCl.Cleanup()

	// Verify Claude setup-token uses env directly without CLAUDE_CONFIG_DIR.
	prepTok, err := m.PrepareAccountRuntime(ctx, AdapterClaude, claudeSetup.ID)
	if err != nil {
		t.Fatalf("claude setup-token prepare: %v", err)
	}
	if prepTok.ExtraEnv["CLAUDE_CODE_OAUTH_TOKEN"] != "sk-ant-oat01-abcdefghijkl" {
		t.Fatalf("unexpected CLAUDE_CODE_OAUTH_TOKEN: %+v", prepTok.ExtraEnv)
	}

	// Verify TRAE profile forces file-backed credentials and overrides both TRAE_HOME and TRAECLI_HOME.
	prepTrae, err := m.PrepareAccountRuntime(ctx, AdapterTrae, traeAcc.ID)
	if err != nil {
		t.Fatalf("trae prepare: %v", err)
	}
	if prepTrae.ExtraEnv["TRAE_HOME"] == "" || prepTrae.ExtraEnv["TRAECLI_HOME"] != filepath.Join(prepTrae.ExtraEnv["TRAE_HOME"], "cli") {
		t.Fatalf("unexpected TRAE env isolation: %+v", prepTrae.ExtraEnv)
	}
	traeCfg, _ := os.ReadFile(filepath.Join(prepTrae.ExtraEnv["TRAE_HOME"], "traecli.toml"))
	if !strings.Contains(string(traeCfg), `cli_auth_credentials_store = "file"`) || !strings.Contains(string(traeCfg), `model = "glm-5.4"`) {
		t.Fatalf("trae profile traecli.toml did not preserve settings or force file store: %s", string(traeCfg))
	}
	if traeAuth, _ := os.ReadFile(filepath.Join(prepTrae.ExtraEnv["TRAECLI_HOME"], "auth.json")); !strings.Contains(string(traeAuth), "trae-tok-a") {
		t.Fatalf("trae profile cli/auth.json missing token: %s", string(traeAuth))
	}
	prepTrae.Cleanup()

	// Verify lapsed or missing account fails loudly instead of silently falling back to host.
	if _, err := m.PrepareAccountRuntime(ctx, AdapterCodex, lapsedAcc.ID); err == nil {
		t.Fatal("expected error for lapsed bound account")
	}
	if _, err := m.PrepareAccountRuntime(ctx, AdapterCodex, "nonexistent"); err == nil {
		t.Fatal("expected error for nonexistent bound account")
	}
}

func TestCopilotJSONCConfigLifecycle(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	tmp := t.TempDir()
	vaultPath := filepath.Join(tmp, "accounts.json")
	copilotHome := filepath.Join(tmp, "copilot")
	m := NewManager(vaultPath)
	m.allowKeychain = false
	m.copilotHomeFn = func() string { return copilotHome }

	liveJSONC := "// GitHub Copilot CLI config\n{\n  \"loggedInUsers\": [{\"host\": \"https://github.com\", \"login\": \"old\"}, {\"host\": \"https://github.com\", \"login\": \"wayno9386\"}],\n  \"lastLoggedInUser\": {\"host\": \"https://github.com\", \"login\": \"wayno9386\",},\n}\n"
	if err := writeFileAtomic(filepath.Join(copilotHome, "config.json"), []byte(liveJSONC), 0o600); err != nil {
		t.Fatal(err)
	}

	// 1. Live discovery parses JSONC camelCase config and persists valid JSON to vault.
	liveAcc, ok := m.ActiveAccount(ctx, AdapterCopilot)
	if !ok || liveAcc.User != "wayno9386" {
		t.Fatalf("expected active live copilot account wayno9386, got ok=%v acc=%+v", ok, liveAcc)
	}
	if vaultRaw, err := os.ReadFile(vaultPath); err != nil || !json.Valid(vaultRaw) || strings.Contains(string(vaultRaw), "// GitHub") {
		t.Fatalf("expected valid comment-free accounts.json vault, err=%v raw=%s", err, string(vaultRaw))
	}

	// 2. PrepareAccountRuntime + Cleanup normalizes CLI-rewritten JSONC comments on sync-back.
	prep, err := m.PrepareAccountRuntime(ctx, AdapterCopilot, liveAcc.ID)
	if err != nil {
		t.Fatalf("PrepareAccountRuntime: %v", err)
	}
	updatedJSONC := "// Copilot rewrote header on startup\n{\n  \"loggedInUsers\": [{\"host\": \"https://github.com\", \"login\": \"wayno9386\"}],\n  \"lastLoggedInUser\": {\"host\": \"https://github.com\", \"login\": \"wayno9386\"},\n  \"trustedFolders\": [\"C:\\\\work\"]\n}\n"
	if err := writeFileAtomic(filepath.Join(prep.ExtraEnv["COPILOT_HOME"], "config.json"), []byte(updatedJSONC), 0o600); err != nil {
		t.Fatal(err)
	}
	prep.Cleanup()
	if vaultRaw, err := os.ReadFile(vaultPath); err != nil || !json.Valid(vaultRaw) || !strings.Contains(string(vaultRaw), "trustedFolders") || strings.Contains(string(vaultRaw), "// Copilot") {
		t.Fatalf("expected sync-back to persist comment-free updated JSON, err=%v raw=%s", err, string(vaultRaw))
	}

	// 3. ImportFromIsolatedDir rejects empty seed config and accepts JSONC login output.
	isoDir := t.TempDir()
	_ = writeFileAtomic(filepath.Join(isoDir, "config.json"), []byte("// empty\n{\"storeTokenPlaintext\":true,\"loggedInUsers\":[]}\n"), 0o600)
	if _, err := m.ImportFromIsolatedDir(ctx, AdapterCopilot, isoDir, "Empty"); err == nil {
		t.Fatal("expected unauthenticated config.json import to fail")
	}
	_ = writeFileAtomic(filepath.Join(isoDir, "config.json"), []byte("// iso\n{\"lastLoggedInUser\":{\"host\":\"https://github.com\",\"login\":\"iso-user\"}}\n"), 0o600)
	if imp, err := m.ImportFromIsolatedDir(ctx, AdapterCopilot, isoDir, "Work"); err != nil || imp.User != "iso-user" || imp.Alias != "Work" {
		t.Fatalf("ImportFromIsolatedDir jsonc failed: acc=%+v err=%v", imp, err)
	}

	// 4. AddTokenAccount parses pasted JSONC config directly and keeps raw PATs as api_key.
	pasted, err := m.AddTokenAccount(ctx, AdapterCopilot, "// pasted\n{\"loggedInUsers\":[{\"login\":\"pasted-user\"}]}\n", "Pasted")
	if err != nil || pasted.User != "pasted-user" || pasted.AuthKind != AuthKindOAuth {
		t.Fatalf("AddTokenAccount jsonc = (%+v, %v), want user=pasted-user oauth", pasted, err)
	}
	pat, err := m.AddTokenAccount(ctx, AdapterCopilot, "github_pat_1234567890", "PAT")
	if err != nil || pat.AuthKind != AuthKindAPIKey {
		t.Fatalf("AddTokenAccount PAT = (%+v, %v), want api_key", pat, err)
	}
}
