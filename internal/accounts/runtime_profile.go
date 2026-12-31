package accounts

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

type profileBatch struct {
	count    int
	auth     json.RawMessage
	preserve bool
}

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
		_, p, k, ok := m.lookupProviderKey(pid, kid)
		if !ok {
			return AccountView{}, false
		}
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
	results := m.probeAllDriversLive(ctx)
	m.vaultMu.Lock()
	v := m.readVaultLocked()
	liveIDs, switchEvents, changed := m.applyLiveProbeLocked(&v, results)
	if changed {
		_ = m.writeVaultLocked(v)
	}
	idx := findAccountIndex(v.Accounts, accountID, "")
	if idx < 0 {
		m.vaultMu.Unlock()
		m.notifySwitchEvents(switchEvents)
		return AccountView{}, false
	}
	acc := v.Accounts[idx]
	view := toAccountView(acc, liveIDs[acc.Adapter] == acc.ID, m.quotas[acc.ID])
	m.vaultMu.Unlock()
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
	// Lock order shared with Remove: profileLock(profileDir) before vault access.
	// Re-verify the account still exists and is non-lapsed inside the profile lock
	// so a concurrent Remove cannot have its deleted token files resurrected.
	pmu := m.profileLock(profileDir)
	pmu.Lock()
	v := m.readVault()
	idx := findAccountIndex(v.Accounts, acc.ID, adp)
	if idx < 0 || strings.TrimSpace(v.Accounts[idx].Lapsed) != "" {
		pmu.Unlock()
		return PreparedRuntime{}, fmt.Errorf("%w: %s", errAccountUnavailable, acc.DisplayAlias())
	}
	acc = v.Accounts[idx]

	var (
		extraEnv map[string]string
		stripEnv []string
		syncBack func(context.Context) (json.RawMessage, json.RawMessage, bool)
	)
	batch, err := m.runProfilePrepare(profileDir, acc.Auth, true, func(bool) error {
		var perr error
		extraEnv, stripEnv, syncBack, perr = drv.PrepareRuntime(ctx, m, acc, profileDir)
		return perr
	})
	pmu.Unlock()
	if err != nil {
		return PreparedRuntime{}, fmt.Errorf("准备账号「%s」运行环境失败: %w", acc.DisplayAlias(), err)
	}

	var cleanupOnce sync.Once
	cleanup := func() {
		cleanupOnce.Do(func() {
			pmu.Lock()
			defer pmu.Unlock()
			defer m.releaseProfileBatch(profileDir, batch)
			m.syncBackRuntimeAccount(drv, adp, acc.ID, profileDir, batch, syncBack)
		})
	}
	return PreparedRuntime{
		AccountID: acc.ID, AccountAlias: acc.DisplayAlias(), ProfileDir: profileDir,
		ExtraEnv: extraEnv, StripEnv: stripEnv, Cleanup: cleanup,
	}, nil
}

func (m *Manager) resolveRuntimeAccount(ctx context.Context, adp, accountID string) (Account, string, error) {
	results := m.probeAllDriversLive(ctx)
	m.vaultMu.Lock()
	v := m.readVaultLocked()
	_, switchEvents, changed := m.applyLiveProbeLocked(&v, results)
	if changed {
		_ = m.writeVaultLocked(v)
	}
	idx := findAccountIndex(v.Accounts, accountID, adp)
	if idx < 0 {
		m.vaultMu.Unlock()
		m.notifySwitchEvents(switchEvents)
		return Account{}, "", fmt.Errorf("成员绑定的账号 %q 不存在或已移除，请在「设置 → 团队成员」重新选择账号", accountID)
	}
	acc := v.Accounts[idx]
	if acc.Lapsed != "" {
		m.vaultMu.Unlock()
		m.notifySwitchEvents(switchEvents)
		return Account{}, "", fmt.Errorf("成员绑定的账号「%s」已失效（%s），请先在「设置 → 账号」重新登录", acc.DisplayAlias(), acc.Lapsed)
	}
	profileDir := m.accountProfileDir(adp, acc.ID)
	m.vaultMu.Unlock()
	m.notifySwitchEvents(switchEvents)
	return acc, profileDir, nil
}

func (m *Manager) syncBackRuntimeAccount(drv AccountDriver, adp, accID, profileDir string, batch *profileBatch, syncBack func(context.Context) (json.RawMessage, json.RawMessage, bool)) {
	if syncBack == nil {
		return
	}
	syncCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	newAuth, newProf, updated := syncBack(syncCtx)
	if !updated || len(bytes.TrimSpace(newAuth)) == 0 {
		return
	}
	m.vaultMu.Lock()
	v2 := m.readVaultLocked()
	j := findAccountIndex(v2.Accounts, accID, adp)
	batchAuth, active := m.activeProfileBatchAuth(profileDir, batch)
	if j < 0 || !active || !jsonRawEqual(v2.Accounts[j].Auth, batchAuth) {
		m.vaultMu.Unlock()
		return
	}
	if jsonRawEqual(newAuth, v2.Accounts[j].Auth) && (len(bytes.TrimSpace(newProf)) == 0 || jsonRawEqual(newProf, v2.Accounts[j].Profile)) {
		m.vaultMu.Unlock()
		return
	}
	v2.Accounts[j].Auth = cloneRaw(newAuth)
	if len(bytes.TrimSpace(newProf)) > 0 {
		v2.Accounts[j].Profile = cloneRaw(newProf)
	}
	v2.Accounts[j].UpdatedAt = time.Now().UTC()
	if m.writeVaultLocked(v2) == nil {
		m.updateProfileBatchAuth(profileDir, batch, newAuth)
	}
	latest := v2.Accounts[j]
	m.vaultMu.Unlock()
	_, _ = m.syncHostCredentialIfActive(syncCtx, drv, latest, batchAuth, false)
}

// PrepareDefaultIsolatedRuntime returns an isolated config-home runtime for an unbound
// turn when the adapter opts into default home isolation (built-in Codex or external
// plugins declaring accounts.isolateDefaultHome=true). Returns ok=false for adapters
// that run directly against the host home when unbound.
func (m *Manager) PrepareDefaultIsolatedRuntime(
	ctx context.Context,
	adapter, preferredAccountID string,
	stripAPIKeyEnv bool,
) (PreparedRuntime, bool, error) {
	adp := strings.ToLower(strings.TrimSpace(adapter))
	drv, ok := m.Driver(adp)
	if !ok {
		return PreparedRuntime{}, false, nil
	}
	iso, ok := drv.(DefaultHomeIsolator)
	if !ok || !iso.IsolateDefaultHome() {
		return PreparedRuntime{}, false, nil
	}
	if adp == AdapterCodex {
		prep, err := m.PrepareDefaultCodexRuntime(ctx, preferredAccountID, stripAPIKeyEnv)
		return prep, true, err
	}
	if id := strings.TrimSpace(preferredAccountID); id != "" {
		if prep, err := m.PrepareAccountRuntime(ctx, adp, id); err == nil {
			if !stripAPIKeyEnv {
				prep.StripEnv = nil
			}
			return prep, true, nil
		}
	}
	defPrep, ok := drv.(defaultHomeRuntimePreparer)
	if !ok {
		return PreparedRuntime{}, false, nil
	}
	profileDir := m.accountProfileDir(adp, "default")
	pmu := m.profileLock(profileDir)
	pmu.Lock()
	var (
		extraEnv map[string]string
		stripEnv []string
	)
	batch, err := m.runProfilePrepare(profileDir, nil, true, func(bool) error {
		var perr error
		extraEnv, stripEnv, perr = defPrep.PrepareDefaultRuntime(ctx, m, profileDir)
		return perr
	})
	pmu.Unlock()
	if err != nil {
		return PreparedRuntime{}, true, fmt.Errorf("准备 %s 默认隔离环境失败: %w", adp, err)
	}
	if !stripAPIKeyEnv {
		stripEnv = nil
	}
	var cleanupOnce sync.Once
	cleanup := func() {
		cleanupOnce.Do(func() {
			pmu.Lock()
			defer pmu.Unlock()
			m.releaseProfileBatch(profileDir, batch)
		})
	}
	return PreparedRuntime{
		ProfileDir: profileDir,
		ExtraEnv:   extraEnv,
		StripEnv:   stripEnv,
		Cleanup:    cleanup,
	}, true, nil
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
	hostHome := m.codexHomeFn()
	hostAuth, _ := m.readCodexLiveRaw(ctx, hostHome)
	_, _, origOAuth := parseCodexAuth(hostAuth)
	var authPath string
	batch, err := m.runProfilePrepare(profileDir, hostAuth, origOAuth, func(preserve bool) error {
		var perr error
		authPath, perr = prepareCodexProfileDir(hostHome, profileDir, hostAuth, preserve)
		return perr
	})
	pmu.Unlock()
	if err != nil {
		return PreparedRuntime{}, fmt.Errorf("准备 Codex 默认隔离环境失败: %w", err)
	}

	var cleanupOnce sync.Once
	cleanup := func() {
		cleanupOnce.Do(func() {
			pmu.Lock()
			defer pmu.Unlock()
			defer m.releaseProfileBatch(profileDir, batch)
			if !origOAuth {
				return
			}
			batchAuth, active := m.activeProfileBatchAuth(profileDir, batch)
			latest, ok := readFileTrimmed(authPath)
			if !active || !ok || jsonRawEqual(latest, batchAuth) || !json.Valid(latest) {
				return
			}
			if _, _, validOAuth := parseCodexAuth(latest); !validOAuth {
				return
			}
			syncCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			m.switchMu.Lock()
			defer m.switchMu.Unlock()
			if curHost, hasCur := m.readCodexLiveRaw(syncCtx, hostHome); !hasCur || !jsonRawEqual(curHost, batchAuth) {
				return
			}
			if m.writeCodexLiveRaw(syncCtx, hostHome, latest) == nil {
				m.updateProfileBatchAuth(profileDir, batch, latest)
			}
		})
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

// runProfilePrepare runs fn under the caller's profileLock, preserving on-disk
// rotated credentials only when joining an active same-auth batch. Pointer
// identity on *profileBatch tracks batch lineage without a separate generation counter.
func (m *Manager) runProfilePrepare(profileDir string, auth json.RawMessage, allowPreserve bool, fn func(preserve bool) error) (*profileBatch, error) {
	if m == nil || profileDir == "" {
		return nil, fn(false)
	}
	k := procutil.PathKey(profileDir)
	m.profileMu.Lock()
	cur := m.profileBatches[k]
	preserve := allowPreserve && cur != nil && cur.count > 0 && (len(auth) == 0 || jsonRawEqual(auth, cur.auth))
	if cur != nil {
		cur.preserve = preserve
	}
	m.profileMu.Unlock()

	err := fn(preserve)

	m.profileMu.Lock()
	defer m.profileMu.Unlock()
	if cur != nil {
		cur.preserve = false
	}
	if err != nil {
		return nil, err
	}
	if preserve && cur != nil && m.profileBatches[k] == cur && cur.count > 0 {
		cur.count++
		return cur, nil
	}
	if m.profileBatches == nil {
		m.profileBatches = map[string]*profileBatch{}
	}
	next := &profileBatch{count: 1, auth: cloneRaw(auth)}
	m.profileBatches[k] = next
	return next, nil
}

func (m *Manager) activeProfileBatchAuth(profileDir string, batch *profileBatch) (json.RawMessage, bool) {
	m.profileMu.Lock()
	defer m.profileMu.Unlock()
	if batch == nil || m.profileBatches[procutil.PathKey(profileDir)] != batch {
		return nil, false
	}
	return cloneRaw(batch.auth), true
}

func (m *Manager) updateProfileBatchAuth(profileDir string, batch *profileBatch, auth json.RawMessage) {
	m.profileMu.Lock()
	defer m.profileMu.Unlock()
	if batch != nil && m.profileBatches[procutil.PathKey(profileDir)] == batch {
		batch.auth = cloneRaw(auth)
	}
}

func (m *Manager) releaseProfileBatch(profileDir string, batch *profileBatch) {
	if m == nil || profileDir == "" || batch == nil {
		return
	}
	k := procutil.PathKey(profileDir)
	m.profileMu.Lock()
	defer m.profileMu.Unlock()
	if m.profileBatches[k] != batch {
		return
	}
	if batch.count <= 1 {
		delete(m.profileBatches, k)
	} else {
		batch.count--
	}
}

func (m *Manager) isProfileTurnConcurrent(profileDir string) bool {
	if m == nil || profileDir == "" {
		return false
	}
	m.profileMu.Lock()
	defer m.profileMu.Unlock()
	b := m.profileBatches[procutil.PathKey(profileDir)]
	return b != nil && b.preserve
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

// Called under the same per-directory lock as runtime preparation. The vault
// commit already succeeded, so a busy file must not prevent agent unbinding.
func (m *Manager) removeProfile(dir string) {
	if err := m.removeProfileFn(dir); err != nil {
		applog.Warn("accounts", "profile.cleanup_failed", "err", err)
	}
}
