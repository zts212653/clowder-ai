package accounts

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
)

// PreparedRuntime holds the isolated environment overrides, stripped host env keys,
// and post-turn credential sync-back hook for running an agent bound to a specific account.
type PreparedRuntime struct {
	AccountID    string
	AccountAlias string
	ProfileDir   string
	ExtraEnv     map[string]string
	StripEnv     []string
	Cleanup      func()
}

// GetAccountView returns the public AccountView for a single account ID, syncing live host
// accounts first so newly discovered host accounts can be bound immediately.
func (m *Manager) GetAccountView(ctx context.Context, accountID string) (AccountView, bool) {
	accountID = strings.TrimSpace(accountID)
	if accountID == "" {
		return AccountView{}, false
	}
	if pid, kid, isProv := parseProviderBindingID(accountID); isProv {
		m.mu.Lock()
		v := m.readVaultLocked()
		m.seedProvidersFromHostLocked(&v)
		m.mu.Unlock()
		for _, p := range v.Providers {
			if p.ID != pid {
				continue
			}
			for _, k := range p.Keys {
				if k.ID == kid {
					alias := p.Name
					if strings.TrimSpace(k.Alias) != "" && k.Alias != "默认 Key" {
						alias = p.Name + " · " + k.Alias
					}
					return AccountView{
						ID:       accountID,
						Alias:    alias,
						Plan:     "API Key",
						AuthKind: AuthKindAPIKey,
						Active:   k.Active,
					}, true
				}
			}
		}
		return AccountView{}, false
	}
	results := m.probeAllDriversLive(ctx)
	m.mu.Lock()
	v := m.readVaultLocked()
	liveIDs, switchEvents, changed := m.applyLiveProbeLocked(&v, results)
	if changed {
		_ = m.writeVaultLocked(v)
	}
	idx := findAccountIndex(v.Accounts, accountID, "")
	if idx < 0 {
		m.mu.Unlock()
		m.notifySwitchEvents(switchEvents)
		return AccountView{}, false
	}
	acc := v.Accounts[idx]
	view := toAccountView(acc, liveIDs[acc.Adapter] == acc.ID, m.quotas[acc.ID])
	m.mu.Unlock()
	m.notifySwitchEvents(switchEvents)
	return view, true
}

// accountProfileDir returns the deterministic persistent directory
// `<vaultDir>/account-profiles/<adapter>/<safeID>` for an independently bound account.
// Persisting per-account profile dirs keeps CLI session resume (`--resume`) working across turns.
func (m *Manager) accountProfileDir(adapter, accountID string) string {
	base := filepath.Dir(m.vaultPath)
	adp := sanitizePathSegment(strings.ToLower(strings.TrimSpace(adapter)))
	id := sanitizePathSegment(strings.TrimSpace(accountID))
	return filepath.Join(base, "account-profiles", adp, id)
}

func sanitizePathSegment(s string) string {
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	out := strings.Trim(b.String(), "_")
	if out == "" {
		return "default"
	}
	return out
}

// PrepareAccountRuntime materializes an isolated credential runtime for a member bound
// to (adapter, accountID). Callers MUST invoke Cleanup() (when non-nil) after the turn
// completes so any rotated OAuth tokens are persisted back into the vault.
func (m *Manager) PrepareAccountRuntime(ctx context.Context, adapter, accountID string) (PreparedRuntime, error) {
	adp := strings.ToLower(strings.TrimSpace(adapter))
	accountID = strings.TrimSpace(accountID)
	if accountID == "" {
		return PreparedRuntime{}, errors.New("accountID is required")
	}
	if pid, kid, isProv := parseProviderBindingID(accountID); isProv {
		return m.prepareProviderKeyRuntime(adp, pid, kid)
	}
	drv, ok := m.Driver(adp)
	if !ok {
		return PreparedRuntime{}, fmt.Errorf("CLI %q 暂不支持独立绑定账号", adapter)
	}

	acc, profileDir, err := m.resolveRuntimeAccount(ctx, adp, accountID)
	if err != nil {
		return PreparedRuntime{}, err
	}
	return m.prepareAccountRuntimeForAccount(ctx, drv, adp, acc, profileDir)
}

var errAccountUnavailable = errors.New("account removed or lapsed")

func (m *Manager) prepareAccountRuntimeForAccount(ctx context.Context, drv AccountDriver, adp string, acc Account, profileDir string) (PreparedRuntime, error) {
	// Lock order shared with Remove: profileLock(profileDir) -> m.mu.
	// Re-verify the account still exists and is non-lapsed inside the profile lock
	// so a concurrent Remove cannot have its deleted token files resurrected.
	pmu := m.profileLock(profileDir)
	pmu.Lock()
	m.mu.Lock()
	v := m.readVaultLocked()
	idx := findAccountIndex(v.Accounts, acc.ID, adp)
	if idx < 0 || strings.TrimSpace(v.Accounts[idx].Lapsed) != "" {
		m.mu.Unlock()
		pmu.Unlock()
		return PreparedRuntime{}, fmt.Errorf("%w: %s", errAccountUnavailable, acc.DisplayAlias())
	}
	acc = v.Accounts[idx]
	m.mu.Unlock()

	m.acquireProfileTurn(profileDir)
	extraEnv, stripEnv, syncBack, err := drv.PrepareRuntime(ctx, m, acc, profileDir)
	if err != nil {
		m.releaseProfileTurn(profileDir)
		pmu.Unlock()
		return PreparedRuntime{}, fmt.Errorf("准备账号「%s」运行环境失败: %w", acc.DisplayAlias(), err)
	}
	pmu.Unlock()

	var releaseOnce sync.Once
	cleanup := func() {
		defer releaseOnce.Do(func() { m.releaseProfileTurn(profileDir) })
		m.syncBackRuntimeAccount(drv, adp, acc.ID, syncBack)
	}
	return PreparedRuntime{
		AccountID: acc.ID, AccountAlias: acc.DisplayAlias(), ProfileDir: profileDir,
		ExtraEnv: extraEnv, StripEnv: stripEnv, Cleanup: cleanup,
	}, nil
}

func (m *Manager) resolveRuntimeAccount(ctx context.Context, adp, accountID string) (Account, string, error) {
	results := m.probeAllDriversLive(ctx)
	m.mu.Lock()
	v := m.readVaultLocked()
	_, switchEvents, changed := m.applyLiveProbeLocked(&v, results)
	if changed {
		_ = m.writeVaultLocked(v)
	}
	idx := findAccountIndex(v.Accounts, accountID, adp)
	if idx < 0 {
		m.mu.Unlock()
		m.notifySwitchEvents(switchEvents)
		return Account{}, "", fmt.Errorf("成员绑定的账号 %q 不存在或已移除，请在「设置 → 团队成员」重新选择账号", accountID)
	}
	acc := v.Accounts[idx]
	if acc.Lapsed != "" {
		m.mu.Unlock()
		m.notifySwitchEvents(switchEvents)
		return Account{}, "", fmt.Errorf("成员绑定的账号「%s」已失效（%s），请先在「设置 → 账号」重新登录", acc.DisplayAlias(), acc.Lapsed)
	}
	profileDir := m.accountProfileDir(adp, acc.ID)
	m.mu.Unlock()
	m.notifySwitchEvents(switchEvents)
	return acc, profileDir, nil
}

func (m *Manager) syncBackRuntimeAccount(drv AccountDriver, adp, accID string, syncBack func(context.Context) (json.RawMessage, json.RawMessage, bool)) {
	if syncBack == nil {
		return
	}
	syncCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	newAuth, newProf, updated := syncBack(syncCtx)
	if !updated || len(bytes.TrimSpace(newAuth)) == 0 {
		return
	}
	m.mu.Lock()
	v2 := m.readVaultLocked()
	j := findAccountIndex(v2.Accounts, accID, adp)
	if j < 0 {
		m.mu.Unlock()
		return
	}
	v2.Accounts[j].Auth = cloneRaw(newAuth)
	if len(bytes.TrimSpace(newProf)) > 0 {
		v2.Accounts[j].Profile = cloneRaw(newProf)
	}
	v2.Accounts[j].UpdatedAt = time.Now().UTC()
	_ = m.writeVaultLocked(v2)
	// Re-verify whether this account is STILL the host's currently active account
	// right now (avoid reverting a manual host switch performed while this turn ran).
	latest := v2.Accounts[j]
	m.mu.Unlock()
	_, curLiveID := drv.ReadLive(syncCtx, m)
	if curLiveID == accID {
		_ = drv.WriteLive(syncCtx, m, latest)
	}
}

// PrepareDefaultCodexRuntime materializes an isolated CODEX_HOME for Codex turns
// when the member has no explicitly bound account, keeping Clowder conversations
// out of the host ~/.codex session list while preserving host config, skills,
// rules, auth (including OAuth token refresh sync-back), and cross-turn resume.
//
// When preferredAccountID identifies an active, non-lapsed vault account, it reuses
// that account's deterministic profile dir (`account-profiles/codex/<id>`) so
// toggling between default and explicit account binding keeps thread history intact.
// Otherwise (e.g. API-key auth or env-var credentials), it falls back to
// `account-profiles/codex/default` without stripping host API-key env vars.
func (m *Manager) PrepareDefaultCodexRuntime(ctx context.Context, preferredAccountID string, stripAPIKeyEnv bool) (PreparedRuntime, error) {
	if id := strings.TrimSpace(preferredAccountID); id != "" {
		if prep, err := m.PrepareAccountRuntime(ctx, AdapterCodex, id); err == nil {
			if !stripAPIKeyEnv {
				prep.StripEnv = nil
			}
			return prep, nil
		}
	}

	profileDir := m.accountProfileDir(AdapterCodex, "default")

	pmu := m.profileLock(profileDir)
	pmu.Lock()
	m.acquireProfileTurn(profileDir)
	hostHome := m.codexHomeFn()
	hostAuth, hasHostAuth := m.readCodexLiveRaw(ctx, hostHome)
	authPath, err := prepareCodexProfileDir(hostHome, profileDir, hostAuth, m.isProfileTurnConcurrent(profileDir))
	if err != nil {
		m.releaseProfileTurn(profileDir)
		pmu.Unlock()
		return PreparedRuntime{}, fmt.Errorf("准备 Codex 默认隔离环境失败: %w", err)
	}
	pmu.Unlock()

	origAuth := cloneRaw(hostAuth)
	var releaseOnce sync.Once
	cleanup := func() {
		defer releaseOnce.Do(func() {
			m.releaseProfileTurn(profileDir)
		})
		latest, ok := readFileTrimmed(authPath)
		if !ok || rawEqual(latest, origAuth) || !json.Valid(latest) {
			return
		}
		if _, _, validOAuth := parseCodexAuth(latest); !validOAuth && !hasHostAuth {
			return
		}
		syncCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = m.writeCodexLiveRaw(syncCtx, hostHome, latest)
	}

	return PreparedRuntime{
		ProfileDir: profileDir,
		ExtraEnv:   codexProfileEnv(hostHome, profileDir),
		Cleanup:    cleanup,
	}, nil
}

func (m *Manager) profileLock(profileDir string) *sync.Mutex {
	if m == nil || profileDir == "" {
		return &sync.Mutex{}
	}
	k := procutil.PathKey(profileDir)
	m.profileMu.Lock()
	defer m.profileMu.Unlock()
	if m.profileLocks == nil {
		m.profileLocks = map[string]*sync.Mutex{}
	}
	mu := m.profileLocks[k]
	if mu == nil {
		mu = &sync.Mutex{}
		m.profileLocks[k] = mu
	}
	return mu
}

func (m *Manager) acquireProfileTurn(profileDir string) {
	if m == nil || profileDir == "" {
		return
	}
	m.profileMu.Lock()
	defer m.profileMu.Unlock()
	if m.profileActiveCount == nil {
		m.profileActiveCount = map[string]int{}
	}
	m.profileActiveCount[procutil.PathKey(profileDir)]++
}

func (m *Manager) releaseProfileTurn(profileDir string) {
	if m == nil || profileDir == "" {
		return
	}
	m.profileMu.Lock()
	defer m.profileMu.Unlock()
	if m.profileActiveCount == nil {
		return
	}
	k := procutil.PathKey(profileDir)
	if n := m.profileActiveCount[k]; n <= 1 {
		delete(m.profileActiveCount, k)
	} else {
		m.profileActiveCount[k] = n - 1
	}
}

func (m *Manager) isProfileTurnConcurrent(profileDir string) bool {
	if m == nil || profileDir == "" {
		return false
	}
	m.profileMu.Lock()
	defer m.profileMu.Unlock()
	if m.profileActiveCount == nil {
		return false
	}
	return m.profileActiveCount[procutil.PathKey(profileDir)] > 1
}

// writeProfileAuth writes auth bytes to path unless another concurrent turn is
// already active inside profileDir and a non-empty credential file already exists on disk
// (protecting freshly rotated single-use OAuth refresh tokens from being clobbered).
func writeProfileAuth(m *Manager, profileDir, path string, data []byte) error {
	if m != nil && m.isProfileTurnConcurrent(profileDir) {
		if existing, ok := readFileTrimmed(path); ok && len(existing) > 0 {
			return nil
		}
	}
	return writeFileAtomic(path, data, 0o600)
}

func cloneRaw(b []byte) json.RawMessage {
	if len(b) == 0 {
		return nil
	}
	out := make([]byte, len(b))
	copy(out, b)
	return json.RawMessage(out)
}

func rawEqual(a, b []byte) bool {
	return bytes.Equal(bytes.TrimSpace(a), bytes.TrimSpace(b))
}

func readFileTrimmed(path string) ([]byte, bool) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, false
	}
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 {
		return nil, false
	}
	return raw, true
}

// --- 1. Claude Code (`claude`) ---

func (claudeDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	// Setup-token accounts inject CLAUDE_CODE_OAUTH_TOKEN directly without touching CLAUDE_CONFIG_DIR.
	if acc.AuthKind == AuthKindSetupToken {
		_, _, _, _, tok, ok := parseClaudeAuthAndProfile(acc.Auth, nil)
		if !ok || tok == "" {
			return nil, nil, nil, errors.New("无效的 Claude setup-token")
		}
		return map[string]string{"CLAUDE_CODE_OAUTH_TOKEN": tok},
			[]string{"ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"},
			nil,
			nil
	}

	rawAuth := bytes.TrimSpace(acc.Auth)
	if len(rawAuth) == 0 {
		return nil, nil, nil, errors.New("缺少 Claude OAuth 凭证")
	}
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		return nil, nil, nil, err
	}

	hostDir := m.claudeDirFn()
	symlinkHostItems(hostDir, profileDir, "CLAUDE.md", "skills", "commands", "agents", "plugins", "hooks")

	// Copy host settings.json with any overriding CLAUDE_CODE_OAUTH_TOKEN removed.
	copyClaudeSettingsWithoutToken(hostDir, profileDir)

	// Write account's .credentials.json inside profileDir (and sync macOS Keychain for custom CLAUDE_CONFIG_DIR).
	credPath := filepath.Join(profileDir, ".credentials.json")
	if err := writeProfileAuth(m, profileDir, credPath, append(rawAuth, '\n')); err != nil {
		return nil, nil, nil, err
	}
	if runtime.GOOS == "darwin" && m.allowKeychain && !m.isProfileTurnConcurrent(profileDir) {
		_ = m.writeClaudeKeychainRaw(context.Background(), profileDir, true, rawAuth)
	}

	// Build profileDir/.claude.json preserving host MCP servers & preferences with this account's oauthAccount.
	dstProfPath := filepath.Join(profileDir, ".claude.json")
	if err := mergeClaudeProfileJSON(m.claudeProfilePathFn(), dstProfPath, acc.Profile); err != nil {
		return nil, nil, nil, err
	}

	origAuth := cloneRaw(rawAuth)
	origProf := cloneRaw(acc.Profile)
	syncBack := func(syncCtx context.Context) (json.RawMessage, json.RawMessage, bool) {
		var latestAuth []byte
		if kcRaw, ok := m.readClaudeKeychainRaw(syncCtx, profileDir, true); ok && !rawEqual(kcRaw, origAuth) {
			latestAuth = kcRaw
		}
		if len(latestAuth) == 0 {
			if fileRaw, ok := readFileTrimmed(credPath); ok {
				latestAuth = fileRaw
			}
		}
		if len(latestAuth) == 0 {
			return nil, nil, false
		}
		var latestProf []byte
		if b, ok := readFileTrimmed(dstProfPath); ok {
			var wrapper struct {
				OAuthAccount json.RawMessage `json:"oauthAccount"`
			}
			if json.Unmarshal(b, &wrapper) == nil && len(bytes.TrimSpace(wrapper.OAuthAccount)) > 0 {
				latestProf = bytes.TrimSpace(wrapper.OAuthAccount)
			}
		}
		if rawEqual(latestAuth, origAuth) && rawEqual(latestProf, origProf) {
			return nil, nil, false
		}
		return latestAuth, latestProf, true
	}

	return map[string]string{"CLAUDE_CONFIG_DIR": profileDir},
		[]string{"ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"},
		syncBack,
		nil
}

func copyClaudeSettingsWithoutToken(hostDir, profileDir string) {
	if hostDir == "" {
		return
	}
	raw, err := os.ReadFile(filepath.Join(hostDir, "settings.json"))
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return
	}
	doc := map[string]any{}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&doc); err != nil {
		return
	}
	if envMap, ok := doc["env"].(map[string]any); ok {
		delete(envMap, "CLAUDE_CODE_OAUTH_TOKEN")
		if len(envMap) == 0 {
			delete(doc, "env")
		} else {
			doc["env"] = envMap
		}
	}
	if out, err := json.MarshalIndent(doc, "", "  "); err == nil {
		_ = writeFileAtomic(filepath.Join(profileDir, "settings.json"), append(out, '\n'), 0o600)
	}
}

func mergeClaudeProfileJSON(hostProfilePath, dstProfilePath string, accProfile []byte) error {
	doc := map[string]any{}
	hostDoc := map[string]any{}
	if hostProfilePath != "" {
		if raw, err := os.ReadFile(hostProfilePath); err == nil && len(bytes.TrimSpace(raw)) > 0 {
			dec := json.NewDecoder(bytes.NewReader(raw))
			dec.UseNumber()
			_ = dec.Decode(&hostDoc)
		}
	}
	// Prefer existing dstProfilePath so per-account project trust/history stays intact;
	// seed from hostProfilePath on first run, and always refresh host mcpServers so
	// Library MCP additions/updates/removals propagate to bound Claude members.
	if raw, err := os.ReadFile(dstProfilePath); err == nil && len(bytes.TrimSpace(raw)) > 0 {
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.UseNumber()
		_ = dec.Decode(&doc)
		if hostMCP, ok := hostDoc["mcpServers"]; ok {
			doc["mcpServers"] = hostMCP
		} else if len(hostDoc) > 0 {
			delete(doc, "mcpServers")
		}
	} else {
		doc = hostDoc
	}
	if len(bytes.TrimSpace(accProfile)) > 0 {
		var acctObj any
		dec := json.NewDecoder(bytes.NewReader(accProfile))
		dec.UseNumber()
		if err := dec.Decode(&acctObj); err == nil {
			doc["oauthAccount"] = acctObj
		}
	} else {
		delete(doc, "oauthAccount")
	}
	if len(doc) == 0 {
		return nil
	}
	out, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(dstProfilePath, append(out, '\n'), 0o600)
}

// --- 2. Codex (`codex`) ---

func (codexDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	rawAuth := bytes.TrimSpace(acc.Auth)
	if len(rawAuth) == 0 {
		return nil, nil, nil, errors.New("缺少 Codex 凭证")
	}
	authPath, err := prepareCodexProfileDir(m.codexHomeFn(), profileDir, rawAuth, m.isProfileTurnConcurrent(profileDir))
	if err != nil {
		return nil, nil, nil, err
	}

	origAuth := cloneRaw(rawAuth)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		latest, ok := readFileTrimmed(authPath)
		if !ok || rawEqual(latest, origAuth) {
			return nil, nil, false
		}
		if _, _, valid := parseCodexAuth(latest); !valid {
			return nil, nil, false
		}
		return latest, nil, true
	}

	return map[string]string{"CODEX_HOME": profileDir},
		[]string{"OPENAI_API_KEY", "CODEX_API_KEY"},
		syncBack,
		nil
}

// --- 3. Antigravity (`antigravity`) ---

func (antigravityDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	rawAuth := bytes.TrimSpace(acc.Auth)
	if len(rawAuth) == 0 {
		return nil, nil, nil, errors.New("缺少 Antigravity 凭证")
	}
	geminiDir := filepath.Join(profileDir, ".gemini")
	cliDir := filepath.Join(geminiDir, "antigravity-cli")
	if err := os.MkdirAll(cliDir, 0o700); err != nil {
		return nil, nil, nil, err
	}

	// Share host Antigravity config/settings/skills/rules via symlink while keeping
	// auth token, conversations, and brain isolated under profileDir/.gemini.
	// HOME is intentionally untouched because `agy acp` honors `--gemini-dir` directly.
	if realHome := procutil.HostHomeDir(); realHome != "" {
		symlinkHostItems(filepath.Join(realHome, ".gemini"), geminiDir, "config")
		symlinkHostItems(
			filepath.Join(realHome, ".gemini", "antigravity-cli"),
			cliDir,
			"settings.json", "mcp_config.json", "skills", "rules",
		)
	}

	// Under AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1, agy CLI uses
	// antigravity-oauth-token-unified-session as a selector: when present it reads
	// antigravity-oauth-token-unified, and when absent it reads antigravity-oauth-token.
	// Materialize the matching layout atomically so orphaned markers never break sign-in.
	if err := writeAgyTokenFilesInDir(cliDir, rawAuth, m.isProfileTurnConcurrent(profileDir)); err != nil {
		return nil, nil, nil, err
	}

	origAuth := cloneRaw(rawAuth)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		latest, ok := readAgyTokenFileInDir(cliDir)
		if !ok || rawEqual(latest, origAuth) {
			return nil, nil, false
		}
		return latest, nil, true
	}

	env := map[string]string{
		clowderruntime.AntigravityGeminiDirEnv: geminiDir,
		agyForceFileTokenStorageEnv:            "1",
	}
	return env,
		[]string{"GEMINI_API_KEY", "GOOGLE_API_KEY"},
		syncBack,
		nil
}

// --- 4. Grok (`grok`) ---

func (grokDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	rawAuth := bytes.TrimSpace(acc.Auth)
	if len(rawAuth) == 0 {
		return nil, nil, nil, errors.New("缺少 Grok 凭证")
	}
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		return nil, nil, nil, err
	}
	symlinkHostItems(m.grokHomeFn(), profileDir, "AGENTS.md", "GROK.md", "config.toml", "config.json", "settings.json", "mcp.json", "skills")

	authPath := filepath.Join(profileDir, "auth.json")
	if err := writeProfileAuth(m, profileDir, authPath, append(rawAuth, '\n')); err != nil {
		return nil, nil, nil, err
	}

	origAuth := cloneRaw(rawAuth)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		latest, ok := readFileTrimmed(authPath)
		if !ok || rawEqual(latest, origAuth) {
			return nil, nil, false
		}
		return latest, nil, true
	}

	return map[string]string{"GROK_HOME": profileDir},
		[]string{"XAI_API_KEY"},
		syncBack,
		nil
}

// --- 5. Devin (`devin`) ---

func (devinDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	var stored devinStoredAuth
	if err := json.Unmarshal(acc.Auth, &stored); err != nil || strings.TrimSpace(stored.CredentialsTOML) == "" {
		return nil, nil, nil, errors.New("无效的 Devin 凭证数据")
	}
	devinDir := filepath.Join(profileDir, "devin")
	if err := os.MkdirAll(devinDir, 0o700); err != nil {
		return nil, nil, nil, err
	}
	credPath := filepath.Join(devinDir, "credentials.toml")
	if err := writeProfileAuth(m, profileDir, credPath, []byte(stored.CredentialsTOML)); err != nil {
		return nil, nil, nil, err
	}

	origTOML := strings.TrimSpace(stored.CredentialsTOML)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		raw, ok := readFileTrimmed(credPath)
		if !ok || string(raw) == origTOML {
			return nil, nil, false
		}
		updated, err := json.Marshal(devinStoredAuth{CredentialsTOML: string(raw) + "\n"})
		if err != nil {
			return nil, nil, false
		}
		return updated, nil, true
	}

	env := map[string]string{"XDG_DATA_HOME": profileDir}
	if runtime.GOOS == "windows" {
		env["APPDATA"] = profileDir
	}
	return env, nil, syncBack, nil
}

// --- 6. Kimi Code (`kimi`) ---

func (kimiDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	var stored kimiStoredAuth
	if err := json.Unmarshal(acc.Auth, &stored); err != nil || strings.TrimSpace(stored.Raw) == "" {
		return nil, nil, nil, errors.New("无效的 Kimi 凭证")
	}
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		return nil, nil, nil, err
	}
	rel := kimiSafeRelPath(stored.File)
	if strings.HasPrefix(rel, "credentials/") || stored.ConfigTOML != "" {
		symlinkHostItems(m.kimiHomeFn(), profileDir, "AGENTS.md", "KIMI.md", "mcp.json", "skills")
		if err := writeKimiManagedConfigAndRegion(m.kimiHomeFn(), profileDir, stored, rel); err != nil {
			return nil, nil, nil, err
		}
	} else {
		symlinkHostItems(m.kimiHomeFn(), profileDir, "AGENTS.md", "KIMI.md", "config.toml", "mcp.json", "skills")
		if stored.Region != "" {
			if err := writeFileAtomic(filepath.Join(profileDir, "region"), []byte(stored.Region+"\n"), 0o600); err != nil {
				return nil, nil, nil, err
			}
		}
	}

	credPath := filepath.Join(profileDir, filepath.FromSlash(rel))
	if err := writeProfileAuth(m, profileDir, credPath, append([]byte(stored.Raw), '\n')); err != nil {
		return nil, nil, nil, err
	}

	origRaw := strings.TrimSpace(stored.Raw)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		raw, ok := readFileTrimmed(credPath)
		if !ok || string(raw) == origRaw {
			return nil, nil, false
		}
		tok, _, email, revoked, valid := clowderruntime.ParseKimiCredentialJSON(raw)
		if !valid && !revoked {
			return nil, nil, false
		}
		next := stored
		next.File = rel
		next.Raw = string(raw)
		if revoked {
			next.APIKey = ""
		} else {
			next.APIKey = tok
			if email != "" {
				next.Email = email
			}
		}
		updated, err := json.Marshal(next)
		if err != nil {
			return nil, nil, false
		}
		return updated, nil, true
	}

	return map[string]string{
			"KIMI_SHARE_DIR": profileDir,
			"KIMI_CODE_HOME": profileDir,
		},
		kimiStripEnvVars,
		syncBack,
		nil
}

// --- 7. Gemini CLI (`gemini`) ---

func (geminiDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	rawAuth := bytes.TrimSpace(acc.Auth)
	if len(rawAuth) == 0 {
		return nil, nil, nil, errors.New("缺少 Gemini CLI 凭证")
	}
	// Official @google/gemini-cli looks for config & auth under $GEMINI_CLI_HOME/.gemini/.
	geminiDir := filepath.Join(profileDir, ".gemini")
	if err := os.MkdirAll(geminiDir, 0o700); err != nil {
		return nil, nil, nil, err
	}
	hostDir := m.geminiHomeFn()
	symlinkHostItems(hostDir, geminiDir, "GEMINI.md", "skills", "extensions", "mcp.json")
	if err := ensureGeminiOAuthSettings(filepath.Join(hostDir, "settings.json"), filepath.Join(geminiDir, "settings.json")); err != nil {
		return nil, nil, nil, err
	}

	credPath := filepath.Join(geminiDir, "oauth_creds.json")
	if err := writeProfileAuth(m, profileDir, credPath, append(rawAuth, '\n')); err != nil {
		return nil, nil, nil, err
	}
	if acc.Email != "" {
		if out, err := json.MarshalIndent(map[string]any{"active": acc.Email, "old": []string{}}, "", "  "); err == nil {
			_ = writeFileAtomic(filepath.Join(geminiDir, "google_accounts.json"), append(out, '\n'), 0o600)
		}
	}

	origAuth := cloneRaw(rawAuth)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		latest, ok := readFileTrimmed(credPath)
		if !ok || rawEqual(latest, origAuth) {
			return nil, nil, false
		}
		return latest, nil, true
	}

	return map[string]string{"GEMINI_CLI_HOME": profileDir},
		[]string{"GEMINI_API_KEY", "GOOGLE_API_KEY", "GEMINI_FORCE_ENCRYPTED_FILE_STORAGE"},
		syncBack,
		nil
}

// --- 8. DeepSeek DSH (`deepseek`) ---

func (deepseekDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	var stored dshStoredAuth
	if err := json.Unmarshal(acc.Auth, &stored); err != nil {
		return nil, nil, nil, errors.New("无效的 DeepSeek 凭证")
	}
	// API Key accounts inject DEEPSEEK_API_KEY directly with zero filesystem overhead.
	if strings.TrimSpace(stored.APIKey) != "" && strings.TrimSpace(stored.YAML) == "" {
		return map[string]string{"DEEPSEEK_API_KEY": strings.TrimSpace(stored.APIKey)}, nil, nil, nil
	}
	if strings.TrimSpace(stored.YAML) == "" {
		return nil, nil, nil, errors.New("缺少 DeepSeek 凭证内容")
	}
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		return nil, nil, nil, err
	}
	symlinkHostItems(m.dshHomeFn(), profileDir, "profiles", "cordis.patch.yml", "settings.yaml", ".env", "config.yaml", "skills", "prompts", "AGENTS.md")

	credPath := filepath.Join(profileDir, ".credentials.yaml")
	if err := writeProfileAuth(m, profileDir, credPath, []byte(stored.YAML)); err != nil {
		return nil, nil, nil, err
	}

	origYAML := strings.TrimSpace(stored.YAML)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		raw, ok := readFileTrimmed(credPath)
		if !ok || string(raw) == origYAML {
			return nil, nil, false
		}
		updated, err := json.Marshal(dshStoredAuth{YAML: string(raw) + "\n"})
		if err != nil {
			return nil, nil, false
		}
		return updated, nil, true
	}

	return map[string]string{"DSH_HOME": profileDir},
		[]string{"DEEPSEEK_API_KEY"},
		syncBack,
		nil
}

// --- 9. OpenCode (`opencode`) ---

func (opencodeDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	rawAuth := bytes.TrimSpace(acc.Auth)
	if len(rawAuth) == 0 {
		return nil, nil, nil, errors.New("缺少 OpenCode auth.json")
	}
	ocDir := filepath.Join(profileDir, "opencode")
	if err := os.MkdirAll(ocDir, 0o700); err != nil {
		return nil, nil, nil, err
	}
	authPath := filepath.Join(ocDir, "auth.json")
	if err := writeProfileAuth(m, profileDir, authPath, append(rawAuth, '\n')); err != nil {
		return nil, nil, nil, err
	}

	origAuth := cloneRaw(rawAuth)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		latest, ok := readFileTrimmed(authPath)
		if !ok || rawEqual(latest, origAuth) {
			return nil, nil, false
		}
		return latest, nil, true
	}

	return map[string]string{"XDG_DATA_HOME": profileDir}, nil, syncBack, nil
}

// --- 10. Pi (`pi`) ---

func (piDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	rawAuth := bytes.TrimSpace(acc.Auth)
	if len(rawAuth) == 0 {
		return nil, nil, nil, errors.New("缺少 Pi auth.json")
	}
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		return nil, nil, nil, err
	}
	symlinkHostItems(m.piAgentDirFn(), profileDir, "settings.json", "models.json", "mcp.json", "extensions", "skills", "AGENTS.md", "AGENTS.override.md", "CLAUDE.md", "prompts")

	authPath := filepath.Join(profileDir, "auth.json")
	if err := writeProfileAuth(m, profileDir, authPath, append(rawAuth, '\n')); err != nil {
		return nil, nil, nil, err
	}

	origAuth := cloneRaw(rawAuth)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		latest, ok := readFileTrimmed(authPath)
		if !ok || rawEqual(latest, origAuth) {
			return nil, nil, false
		}
		return latest, nil, true
	}

	return map[string]string{"PI_CODING_AGENT_DIR": profileDir}, nil, syncBack, nil
}
