package accounts

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func makeFakeJWT(email, plan, accountID string) string {
	hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"none"}`))
	claims, _ := json.Marshal(map[string]any{
		"email": email,
		"https://api.openai.com/auth": map[string]any{
			"chatgpt_plan_type":                 plan,
			"chatgpt_account_id":                accountID,
			"chatgpt_subscription_active_until": time.Now().Add(30 * 24 * time.Hour).UTC().Format(time.RFC3339),
		},
	})
	body := base64.RawURLEncoding.EncodeToString(claims)
	return hdr + "." + body + ".sig"
}

func makeCodexAuthJSON(email, plan, accountID, accessTok, refreshTok string) []byte {
	b, _ := json.Marshal(map[string]any{
		"auth_mode": "chatgpt",
		"tokens": map[string]any{
			"id_token":      makeFakeJWT(email, plan, accountID),
			"access_token":  accessTok,
			"refresh_token": refreshTok,
			"account_id":    accountID,
		},
	})
	return b
}

func newIsolatedTestManager(t *testing.T) (*Manager, string, string, string) {
	t.Helper()
	tmp := t.TempDir()
	vaultPath := filepath.Join(tmp, "accounts.json")
	codexHome := filepath.Join(tmp, "codex-home")
	claudeDir := filepath.Join(tmp, "claude-dir")
	claudeProf := filepath.Join(tmp, ".claude.json")
	magpiePath := filepath.Join(tmp, "magpie-logins.json")

	_ = os.MkdirAll(codexHome, 0o700)
	_ = os.MkdirAll(claudeDir, 0o700)

	m := NewManager(vaultPath)
	m.allowKeychain = false
	m.codexHomeFn = func() string { return codexHome }
	m.claudeDirFn = func() string { return claudeDir }
	m.claudeProfilePathFn = func() string { return claudeProf }
	m.agyTokenPathFn = func() string { return filepath.Join(tmp, "agy", "token") }
	m.grokHomeFn = func() string { return filepath.Join(tmp, "grok") }
	m.devinCredPathFn = func() string { return filepath.Join(tmp, "devin", "credentials.toml") }
	m.kimiHomeFn = func() string { return filepath.Join(tmp, "kimi") }
	m.geminiHomeFn = func() string { return filepath.Join(tmp, "gemini") }
	m.dshHomeFn = func() string { return filepath.Join(tmp, "dsh") }
	m.opencodeAuthPathFn = func() string { return filepath.Join(tmp, "opencode", "auth.json") }
	m.piAgentDirFn = func() string { return filepath.Join(tmp, "pi") }
	m.magpieLoginsPathFn = func() string { return magpiePath }
	return m, codexHome, claudeDir, magpiePath
}

func TestCodexSingleHolderSwitchPreservesRotatedRefreshToken(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	m, codexHome, _, _ := newIsolatedTestManager(t)

	// 1. Host ~/.codex starts logged into Personal account (token v1).
	personalV1 := makeCodexAuthJSON("personal@example.com", "pro", "acct-p", "acc-p-1", "ref-p-1")
	if err := os.WriteFile(filepath.Join(codexHome, "auth.json"), personalV1, 0o600); err != nil {
		t.Fatal(err)
	}

	snap := m.List(ctx)
	if len(snap.Accounts) != 1 || !snap.Accounts[0].Active || snap.Accounts[0].Email != "personal@example.com" {
		t.Fatalf("expected 1 active personal account, got %+v", snap.Accounts)
	}
	personalID := snap.Accounts[0].ID

	// Set custom alias on Personal.
	alias := "私人主号"
	if _, err := m.Update(ctx, personalID, UpdatePatch{Alias: &alias}); err != nil {
		t.Fatal(err)
	}

	// 2. Add a 2nd Codex account (Work) from an isolated login directory without touching live ~/.codex.
	isoDir := t.TempDir()
	workAuth := makeCodexAuthJSON("work@acme.io", "team", "acct-w", "acc-w-1", "ref-w-1")
	if err := os.WriteFile(filepath.Join(isoDir, "auth.json"), workAuth, 0o600); err != nil {
		t.Fatal(err)
	}
	workView, err := m.ImportFromIsolatedDir(ctx, AdapterCodex, isoDir, "公司号")
	if err != nil {
		t.Fatalf("ImportFromIsolatedDir: %v", err)
	}
	if workView.Active {
		t.Fatalf("newly imported account must not kick out active personal account")
	}

	// 3. Simulate Codex CLI rotating Personal's refresh token to v2 on disk before switch!
	personalV2 := makeCodexAuthJSON("personal@example.com", "pro", "acct-p", "acc-p-2", "ref-p-2-rotated")
	if err := os.WriteFile(filepath.Join(codexHome, "auth.json"), personalV2, 0o600); err != nil {
		t.Fatal(err)
	}

	// 4. Switch to Work account: live auth.json becomes Work, and Personal's rotated v2 token MUST be preserved in vault.
	switched, err := m.Switch(ctx, workView.ID)
	if err != nil {
		t.Fatalf("Switch to work: %v", err)
	}
	if !switched.Active || switched.Alias != "公司号" {
		t.Fatalf("expected active 公司号, got %+v", switched)
	}

	liveBytes, _ := os.ReadFile(filepath.Join(codexHome, "auth.json"))
	if !strings.Contains(string(liveBytes), "acc-w-1") {
		t.Fatalf("expected live auth.json to hold work token, got %s", string(liveBytes))
	}

	// 5. Switch BACK to Personal and verify rotated refresh token v2 was restored (not stale v1!).
	back, err := m.Switch(ctx, personalID)
	if err != nil {
		t.Fatalf("Switch back to personal: %v", err)
	}
	if !back.Active || back.Alias != "私人主号" {
		t.Fatalf("expected alias 私人主号 preserved, got %+v", back)
	}
	liveBytes, _ = os.ReadFile(filepath.Join(codexHome, "auth.json"))
	if !strings.Contains(string(liveBytes), "ref-p-2-rotated") {
		t.Fatalf("expected rotated refresh token v2 restored, got %s", string(liveBytes))
	}

	// 6. Verify public JSON NEVER leaks any secrets.
	pubJSON, _ := json.Marshal(m.List(ctx))
	for _, secret := range []string{"acc-p-2", "ref-p-2-rotated", "acc-w-1", "ref-w-1"} {
		if strings.Contains(string(pubJSON), secret) {
			t.Fatalf("public AccountView leaked secret %q", secret)
		}
	}
}

func TestClaudeOAuthAndSetupTokenSwitch(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	m, _, claudeDir, _ := newIsolatedTestManager(t)

	// Host ~/.claude has OAuth credentials + .claude.json with unrelated keys we must preserve.
	oauthCred := `{"claudeAiOauth":{"accessToken":"cl-access-1","refreshToken":"cl-ref-1","expiresAt":4102444800000,"subscriptionType":"max","rateLimitTier":"default_claude_max_20x"}}`
	_ = os.WriteFile(filepath.Join(claudeDir, ".credentials.json"), []byte(oauthCred), 0o600)
	_ = os.WriteFile(m.claudeProfilePathFn(), []byte(`{"theme":"light","numStartups":42,"oauthAccount":{"emailAddress":"me@example.com","organizationName":"Personal"}}`), 0o600)

	snap := m.List(ctx)
	if len(snap.Accounts) != 1 || snap.Accounts[0].Plan != "Max 20x" || !snap.Accounts[0].Active {
		t.Fatalf("expected 1 active Claude Max 20x account, got %+v", snap.Accounts)
	}
	oauthID := snap.Accounts[0].ID

	// Add a setup-token account.
	tok := "sk-ant-oat01-AbCdEfGh1234567890"
	tokView, err := m.AddClaudeSetupToken(ctx, tok, "公司 Token")
	if err != nil {
		t.Fatalf("AddClaudeSetupToken: %v", err)
	}
	if tokView.AuthKind != AuthKindSetupToken || tokView.Active {
		t.Fatalf("unexpected token account view: %+v", tokView)
	}

	// Switch to setup-token -> writes settings.json env.CLAUDE_CODE_OAUTH_TOKEN while leaving .credentials.json intact.
	if _, err := m.Switch(ctx, tokView.ID); err != nil {
		t.Fatalf("Switch to setup-token: %v", err)
	}
	if got := m.readClaudeSettingsToken(claudeDir); got != tok {
		t.Fatalf("expected settings.json token %q, got %q", tok, got)
	}

	// Switch back to OAuth -> clears settings.json token and preserves .claude.json unrelated keys.
	if _, err := m.Switch(ctx, oauthID); err != nil {
		t.Fatalf("Switch back to OAuth: %v", err)
	}
	if got := m.readClaudeSettingsToken(claudeDir); got != "" {
		t.Fatalf("expected settings.json token cleared, got %q", got)
	}
	profRaw, _ := os.ReadFile(m.claudeProfilePathFn())
	if !strings.Contains(string(profRaw), `"numStartups": 42`) {
		t.Fatalf("expected .claude.json existing fields preserved, got %s", string(profRaw))
	}
}

func TestImportFromMagpieAndQuotaAutoSwitch(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	m, codexHome, _, magpiePath := newIsolatedTestManager(t)

	// Host live is Account A.
	authA := makeCodexAuthJSON("a@example.com", "pro", "acct-a", "tok-a", "ref-a")
	authB := makeCodexAuthJSON("b@example.com", "team", "acct-b", "tok-b", "ref-b")
	_ = os.WriteFile(filepath.Join(codexHome, "auth.json"), authA, 0o600)

	// Magpie logins.json contains Account A (duplicate), Account B (new), and a plugin entry (skipped).
	magpieRaw, _ := json.Marshal([]map[string]any{
		{"id": "1", "agent": "codex", "user": "a@example.com", "plan": "pro", "auth": json.RawMessage(authA)},
		{"id": "2", "agent": "codex", "user": "b@example.com", "plan": "team", "auth": json.RawMessage(authB)},
		{"id": "3", "agent": "plugin:devin", "user": "devin@example.com", "auth": nil},
	})
	_ = os.WriteFile(magpiePath, magpieRaw, 0o600)

	res, err := m.ImportFromMagpie(ctx)
	if err != nil {
		t.Fatalf("ImportFromMagpie: %v", err)
	}
	if res.Imported != 1 || res.Skipped != 1 {
		t.Fatalf("expected 1 imported & 1 skipped, got %+v", res)
	}

	// Mock Codex /wham/usage: tok-a is 100% exhausted, tok-b has 15% used.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		if auth == "Bearer tok-a" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"plan_type": "pro",
				"rate_limit": map[string]any{
					"primary_window": map[string]any{
						"used_percent":         100,
						"limit_window_seconds": 18000,
						"reset_after_seconds":  3600,
					},
				},
			})
			return
		}
		if auth == "Bearer tok-b" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"plan_type": "team",
				"rate_limit": map[string]any{
					"primary_window": map[string]any{
						"used_percent":         15,
						"limit_window_seconds": 18000,
						"reset_after_seconds":  14400,
					},
				},
			})
			return
		}
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer srv.Close()
	m.codexBaseURL = srv.URL

	// Auto-switch is OFF by default -> must NOT switch.
	if _, sw := m.MaybeAutoSwitchForModel(ctx, AdapterCodex, "", false); sw {
		t.Fatalf("expected no auto-switch while toggle is off")
	}

	// Enable auto-switch -> should detect tok-a is 100% exhausted and switch to b@example.com!
	if _, err := m.SetAutoSwitch(AdapterCodex, true); err != nil {
		t.Fatal(err)
	}
	switched, ok := m.MaybeAutoSwitchForModel(ctx, AdapterCodex, "", false)
	if !ok || switched == nil || switched.Email != "b@example.com" {
		t.Fatalf("expected auto-switch to b@example.com, got ok=%v switched=%+v", ok, switched)
	}

	old, err := m.Switch(ctx, "a@example.com")
	if err != nil {
		t.Fatal(err)
	}
	results := make(chan bool, 8)
	fail := func() {
		active, changed, already := m.MaybeAutoSwitchFromAccount(ctx, AdapterCodex, "", old.ID, true)
		if active == nil || active.ID != switched.ID || changed == already {
			t.Errorf("unexpected switch: active=%v changed=%v already=%v", active, changed, already)
		}
		results <- changed
	}
	for range cap(results) {
		go fail()
	}
	n := 0
	for range cap(results) {
		if <-results {
			n++
		}
	}
	fail()
	if n != 1 || <-results {
		t.Fatalf("expected exactly one switch, got %d concurrent switches", n)
	}

	// Verify BestCodexAuth returns the newly active account B.
	tok, _, email, has := m.BestCodexAuth(ctx)
	if !has || tok != "tok-b" || email != "b@example.com" {
		t.Fatalf("BestCodexAuth mismatch: has=%v tok=%q email=%q", has, tok, email)
	}
}

func TestDevinAccountProbeQuota(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	m, _, _, _ := newIsolatedTestManager(t)

	revoked := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/exa.seat_management_pb.SeatManagementService/GetUserStatus" {
			http.NotFound(w, r)
			return
		}
		if revoked {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"code":"unauthenticated","message":"Invalid token"}`))
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"userStatus": map[string]any{
				"email":     "devin-acc@example.com",
				"teamsTier": "TEAMS_TIER_DEVIN_PRO",
				"planStatus": map[string]any{
					"planInfo":                    map[string]any{"billingStrategy": "BILLING_STRATEGY_QUOTA"},
					"dailyQuotaRemainingPercent":  90,
					"weeklyQuotaRemainingPercent": 50,
					"dailyQuotaResetAtUnix":       time.Now().Add(2 * time.Hour).Unix(),
					"weeklyQuotaResetAtUnix":      time.Now().Add(72 * time.Hour).Unix(),
				},
			},
		})
	}))
	defer srv.Close()
	m.devinServerURL = srv.URL

	credPath := m.devinCredPathFn()
	_ = writeFileAtomic(credPath, []byte("windsurf_api_key = \"devin-session-token$live\"\n"), 0o600)
	snap := m.List(ctx)
	var devinID string
	for _, a := range snap.Accounts {
		if a.Adapter == AdapterDevin {
			devinID = a.ID
			break
		}
	}
	if devinID == "" {
		t.Fatalf("expected live devin account to be discovered")
	}

	view, err := m.ProbeQuota(ctx, devinID)
	if err != nil || view.Quota == nil || view.Quota.Error != "" {
		t.Fatalf("ProbeQuota failed: err=%v view=%+v", err, view)
	}
	if view.Quota.Plan != "Devin Pro" || len(view.Quota.Windows) != 2 || view.Quota.Windows[0].UsedPercent != 10 || view.Quota.Windows[1].UsedPercent != 50 {
		t.Fatalf("unexpected devin account quota: %+v", view.Quota)
	}

	// Revoked token on server marks account lapsed.
	revoked = true
	lapsedView, err := m.ProbeQuota(ctx, devinID)
	if err != nil || lapsedView.Lapsed == "" {
		t.Fatalf("expected revoked devin token to mark account lapsed, got err=%v view=%+v", err, lapsedView)
	}
}

func TestGrokAndKimiAccountProbeQuota(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	m, _, _, _ := newIsolatedTestManager(t)

	futureISO := time.Now().UTC().Add(48 * time.Hour).Format(time.RFC3339)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/billing":
			if r.Header.Get("Authorization") != "Bearer grok-live-key" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"config": map[string]any{
					"currentPeriod": map[string]any{
						"type": "USAGE_PERIOD_TYPE_WEEKLY",
						"end":  futureISO,
					},
					"creditUsagePercent": 16.0,
				},
			})
		case "/usages":
			if r.Header.Get("Authorization") != "Bearer kimi-key" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"usages": map[string]any{
					"limit_5h": map[string]any{"used_ratio": 0.25, "reset_at": futureISO},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	m.grokBaseURL = srv.URL
	m.kimiBaseURL = srv.URL

	_ = writeFileAtomic(
		filepath.Join(m.grokHomeFn(), "auth.json"),
		[]byte(`{"https://auth.x.ai::cid":{"key":"grok-live-key","email":"grok@example.com"}}`),
		0o600,
	)
	_ = writeFileAtomic(
		filepath.Join(m.kimiHomeFn(), "credentials.json"),
		[]byte(`{"api_key":"kimi-key","email":"kimi@example.com"}`),
		0o600,
	)

	snap := m.List(ctx)
	var grokID, kimiID string
	for _, a := range snap.Accounts {
		if a.Adapter == AdapterGrok {
			grokID = a.ID
		}
		if a.Adapter == AdapterKimi {
			kimiID = a.ID
		}
	}
	if grokID == "" || kimiID == "" {
		t.Fatalf("expected grok and kimi accounts discovered, got grok=%q kimi=%q", grokID, kimiID)
	}

	gv, err := m.ProbeQuota(ctx, grokID)
	if err != nil || gv.Quota == nil || gv.Quota.Error != "" {
		t.Fatalf("grok ProbeQuota failed: err=%v view=%+v", err, gv)
	}
	if len(gv.Quota.Windows) != 1 || gv.Quota.Windows[0].Name != "7 天" || gv.Quota.Windows[0].UsedPercent != 16 || gv.Quota.Windows[0].SpanSeconds != 7*86400 || gv.Quota.Windows[0].ResetsAt == nil {
		t.Fatalf("unexpected grok account quota: %+v", gv.Quota)
	}

	kv, err := m.ProbeQuota(ctx, kimiID)
	if err != nil || kv.Quota == nil || kv.Quota.Error != "" {
		t.Fatalf("kimi ProbeQuota failed: err=%v view=%+v", err, kv)
	}
	if len(kv.Quota.Windows) != 1 || kv.Quota.Windows[0].SpanSeconds != 5*3600 || kv.Quota.Windows[0].ResetsAt == nil {
		t.Fatalf("expected kimi account quota with SpanSeconds and ResetsAt, got %+v", kv.Quota)
	}
}

// serial: relies on real wall-clock live-sync TTL between consecutive List calls
func TestListCachesLiveSyncSkipsUnchangedVaultWritesAndBestCodexAuthIsTargeted(t *testing.T) {
	ctx := context.Background()
	m, codexHome, _, _ := newIsolatedTestManager(t)

	// Count any external command invocations (e.g. macOS security keychain probes).
	var cmdCalls atomic.Int32
	m.allowKeychain = true
	m.runCmdFn = func(ctx context.Context, dir string, env []string, name string, args ...string) ([]byte, []byte, error) {
		cmdCalls.Add(1)
		return nil, nil, os.ErrNotExist
	}
	m.keyringReadFn = func(_ context.Context, _, _ string) ([]byte, bool) {
		cmdCalls.Add(1)
		return nil, false
	}

	authA := makeCodexAuthJSON("cache-a@example.com", "pro", "acct-ca", "tok-ca", "ref-ca")
	if err := os.WriteFile(filepath.Join(codexHome, "auth.json"), authA, 0o600); err != nil {
		t.Fatal(err)
	}

	// 1. Cold List discovers account A and writes vault once.
	snap1 := m.List(ctx)
	if len(snap1.Accounts) != 1 || snap1.Accounts[0].Email != "cache-a@example.com" {
		t.Fatalf("expected 1 codex account, got %+v", snap1.Accounts)
	}
	if _, err := os.Stat(m.vaultPath); err != nil {
		t.Fatalf("expected vault file written: %v", err)
	}
	// Backdate vault mtime so any subsequent unnecessary rewrite is immediately detectable.
	past := time.Now().Add(-10 * time.Second).Truncate(time.Second)
	if err := os.Chtimes(m.vaultPath, past, past); err != nil {
		t.Fatal(err)
	}
	callsAfterCold := cmdCalls.Load()

	// 2. Warm List within TTL reuses cached live sync without invoking commands or rewriting vault.
	snap2 := m.List(ctx)
	if len(snap2.Accounts) != 1 || !snap2.Accounts[0].Active {
		t.Fatalf("expected cached active account, got %+v", snap2.Accounts)
	}
	if got := cmdCalls.Load(); got != callsAfterCold {
		t.Fatalf("expected warm List to skip live probes, got %d extra cmd calls", got-callsAfterCold)
	}
	fi2, _ := os.Stat(m.vaultPath)
	if !fi2.ModTime().Equal(past) {
		t.Fatalf("warm List unexpectedly rewrote vault file (mtime %v != %v)", fi2.ModTime(), past)
	}

	// 3. Even after TTL expiry, rescanning unchanged host credentials must NOT rewrite accounts.json.
	m.mu.Lock()
	m.live.syncedAt = time.Now().Add(-time.Minute)
	m.mu.Unlock()
	snap3 := m.List(ctx)
	if len(snap3.Accounts) != 1 || snap3.Accounts[0].Email != "cache-a@example.com" {
		t.Fatalf("unexpected accounts after TTL rescan: %+v", snap3.Accounts)
	}
	fi3, _ := os.Stat(m.vaultPath)
	if !fi3.ModTime().Equal(past) {
		t.Fatalf("unchanged rescan unexpectedly rewrote vault file (mtime %v != %v)", fi3.ModTime(), past)
	}

	// 4. BestCodexAuth on cold live cache must ONLY inspect Codex (zero Claude/Antigravity keychain calls).
	m.mu.Lock()
	m.live.syncedAt = time.Time{}
	m.live.active = nil
	m.mu.Unlock()
	callsBeforeBest := cmdCalls.Load()
	tok, aid, email, ok := m.BestCodexAuth(ctx)
	if !ok || tok != "tok-ca" || aid != "acct-ca" || email != "cache-a@example.com" {
		t.Fatalf("BestCodexAuth mismatch: ok=%v tok=%q aid=%q email=%q", ok, tok, aid, email)
	}
	if got := cmdCalls.Load(); got != callsBeforeBest {
		t.Fatalf("BestCodexAuth triggered %d unexpected non-Codex command probes", got-callsBeforeBest)
	}

	// 5. ListFresh bypasses TTL and immediately picks up a new host credential written directly to disk.
	_ = m.List(ctx) // warm cache again
	authB := makeCodexAuthJSON("cache-b@example.com", "team", "acct-cb", "tok-cb", "ref-cb")
	if err := os.WriteFile(filepath.Join(codexHome, "auth.json"), authB, 0o600); err != nil {
		t.Fatal(err)
	}
	fresh := m.ListFresh(ctx)
	foundB := false
	for _, a := range fresh.Accounts {
		if a.Email == "cache-b@example.com" && a.Active {
			foundB = true
		}
	}
	if !foundB {
		t.Fatalf("expected ListFresh to immediately discover active cache-b@example.com, got %+v", fresh.Accounts)
	}
}

func TestDevinWindowsLiveSwapIsolatedLogin(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	tmp := t.TempDir()
	credPath := filepath.Join(tmp, "devin", "credentials.toml")
	m := NewManager(filepath.Join(tmp, "accounts.json"))
	m.devinCredPathFn = func() string { return credPath }
	m.devinLiveSwapForTest = true

	// 1. Existing Account A -> login writes Account B -> Import preserves A on disk and imports B.
	origA := "email = \"alice@devin.ai\"\ntoken = \"tok-a\"\n"
	if err := writeFileAtomic(credPath, []byte(origA), 0o600); err != nil {
		t.Fatal(err)
	}
	dir, _, _, err := m.PrepareIsolatedLoginDir(AdapterDevin)
	if err != nil {
		t.Fatalf("PrepareIsolatedLoginDir failed: %v", err)
	}
	defer os.RemoveAll(dir)

	newB := "email = \"bob@devin.ai\"\ntoken = \"tok-b\"\n"
	if err := writeFileAtomic(credPath, []byte(newB), 0o600); err != nil {
		t.Fatal(err)
	}
	backup := filepath.Join(dir, devinLiveBackupFile)
	if err := os.Rename(backup, backup+".held"); err != nil {
		t.Fatal(err)
	}
	if _, err := m.ImportFromIsolatedDir(ctx, AdapterDevin, dir, "Bob"); err == nil {
		t.Fatal("import succeeded without backup")
	}
	if err := m.CleanupIsolatedLoginDir(AdapterDevin, dir); err == nil {
		t.Fatal("cleanup lost recovery marker")
	}
	if err := os.Rename(backup+".held", backup); err != nil {
		t.Fatal(err)
	}
	imported, err := m.ImportFromIsolatedDir(ctx, AdapterDevin, dir, "Bob")
	if err != nil {
		t.Fatalf("ImportFromIsolatedDir failed: %v", err)
	}
	if imported.Email != "bob@devin.ai" {
		t.Fatalf("expected imported bob@devin.ai, got %+v", imported)
	}
	m.CleanupIsolatedLoginDir(AdapterDevin, dir)
	gotAfterImport, err := os.ReadFile(credPath)
	if err != nil || string(gotAfterImport) != origA {
		t.Fatalf("expected live credentials restored to A, got err=%v content=%q", err, string(gotAfterImport))
	}

	// 2. Existing Account A -> login cancelled/failed -> Cleanup restores A.
	dir2, _, _, err := m.PrepareIsolatedLoginDir(AdapterDevin)
	if err != nil {
		t.Fatalf("PrepareIsolatedLoginDir #2 failed: %v", err)
	}
	defer os.RemoveAll(dir2)
	if err := writeFileAtomic(credPath, []byte("email = \"partial@devin.ai\"\ntoken = \"partial\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	m.CleanupIsolatedLoginDir(AdapterDevin, dir2)
	gotAfterCancel, err := os.ReadFile(credPath)
	if err != nil || string(gotAfterCancel) != origA {
		t.Fatalf("expected cancelled flow to restore A, got err=%v content=%q", err, string(gotAfterCancel))
	}

	// 3. No original file -> cancelled flow deletes leftover file; succeeded flow keeps it.
	if err := os.Remove(credPath); err != nil {
		t.Fatal(err)
	}
	dir3, _, _, err := m.PrepareIsolatedLoginDir(AdapterDevin)
	if err != nil {
		t.Fatalf("PrepareIsolatedLoginDir #3 failed: %v", err)
	}
	defer os.RemoveAll(dir3)
	if err := writeFileAtomic(credPath, []byte("email = \"temp@devin.ai\"\ntoken = \"tmp\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	m.CleanupIsolatedLoginDir(AdapterDevin, dir3)
	if _, err := os.Stat(credPath); !os.IsNotExist(err) {
		t.Fatalf("expected cancelled flow on absent live file to remove leftover file, stat err=%v", err)
	}

	dir4, _, _, err := m.PrepareIsolatedLoginDir(AdapterDevin)
	if err != nil {
		t.Fatalf("PrepareIsolatedLoginDir #4 failed: %v", err)
	}
	defer os.RemoveAll(dir4)
	firstCred := "email = \"first@devin.ai\"\ntoken = \"first\"\n"
	if err := writeFileAtomic(credPath, []byte(firstCred), 0o600); err != nil {
		t.Fatal(err)
	}
	importedFirst, err := m.ImportFromIsolatedDir(ctx, AdapterDevin, dir4, "First")
	if err != nil || importedFirst.Email != "first@devin.ai" {
		t.Fatalf("expected first import to succeed, got err=%v view=%+v", err, importedFirst)
	}
	m.CleanupIsolatedLoginDir(AdapterDevin, dir4)
	gotFirst, err := os.ReadFile(credPath)
	if err != nil || string(gotFirst) != firstCred {
		t.Fatalf("expected first login file kept on disk, got err=%v content=%q", err, string(gotFirst))
	}
}
