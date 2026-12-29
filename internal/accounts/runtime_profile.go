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
	count           int
	gen             uint64
	auth            json.RawMessage
	preserveOnWrite bool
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

	preserve := m.beginProfilePrepare(profileDir, acc.Auth, true)
	extraEnv, stripEnv, syncBack, err := drv.PrepareRuntime(ctx, m, acc, profileDir)
	if err != nil {
		m.abortProfilePrepare(profileDir)
		pmu.Unlock()
		return PreparedRuntime{}, fmt.Errorf("准备账号「%s」运行环境失败: %w", acc.DisplayAlias(), err)
	}
	turnGen := m.commitProfileTurn(profileDir, acc.Auth, preserve)
	pmu.Unlock()

	var cleanupOnce sync.Once
	cleanup := func() {
		cleanupOnce.Do(func() {
			pmu.Lock()
			defer pmu.Unlock()
			defer m.releaseProfileBatchTurn(profileDir, turnGen)
			m.syncBackRuntimeAccount(drv, adp, acc.ID, profileDir, turnGen, syncBack)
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

func (m *Manager) syncBackRuntimeAccount(drv AccountDriver, adp, accID, profileDir string, turnGen uint64, syncBack func(context.Context) (json.RawMessage, json.RawMessage, bool)) {
	if syncBack == nil {
		return
	}
	syncCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	newAuth, newProf, updated := syncBack(syncCtx)
	if !updated || len(bytes.TrimSpace(newAuth)) == 0 {
		return
	}
	k := procutil.PathKey(profileDir)
	m.vaultMu.Lock()
	v2 := m.readVaultLocked()
	j := findAccountIndex(v2.Accounts, accID, adp)
	if j < 0 {
		m.vaultMu.Unlock()
		return
	}
	m.profileMu.Lock()
	b := m.profileBatches[k]
	var batchAuth json.RawMessage
	genMatch := b != nil && b.gen == turnGen
	if genMatch {
		batchAuth = cloneRaw(b.auth)
	}
	m.profileMu.Unlock()
	if !genMatch || !jsonRawEqual(v2.Accounts[j].Auth, batchAuth) {
		m.vaultMu.Unlock()
		return
	}
	if jsonRawEqual(newAuth, v2.Accounts[j].Auth) && (len(bytes.TrimSpace(newProf)) == 0 || jsonRawEqual(newProf, v2.Accounts[j].Profile)) {
		m.vaultMu.Unlock()
		return
	}
	expectedAuth := batchAuth
	v2.Accounts[j].Auth = cloneRaw(newAuth)
	if len(bytes.TrimSpace(newProf)) > 0 {
		v2.Accounts[j].Profile = cloneRaw(newProf)
	}
	v2.Accounts[j].UpdatedAt = time.Now().UTC()
	if err := m.writeVaultLocked(v2); err == nil {
		m.profileMu.Lock()
		if cur := m.profileBatches[k]; cur != nil && cur.gen == turnGen {
			cur.auth = cloneRaw(newAuth)
		}
		m.profileMu.Unlock()
	}
	latest := v2.Accounts[j]
	m.vaultMu.Unlock()
	_, _ = m.syncHostCredentialIfActive(syncCtx, drv, latest, expectedAuth, false)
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
	origID, _, origOAuth := parseCodexAuth(hostAuth)
	preserve := m.beginProfilePrepare(profileDir, hostAuth, origOAuth)
	authPath, err := prepareCodexProfileDir(hostHome, profileDir, hostAuth, preserve)
	if err != nil {
		m.abortProfilePrepare(profileDir)
		pmu.Unlock()
		return PreparedRuntime{}, fmt.Errorf("准备 Codex 默认隔离环境失败: %w", err)
	}
	turnGen := m.commitProfileTurn(profileDir, hostAuth, preserve)
	pmu.Unlock()

	k := procutil.PathKey(profileDir)
	var cleanupOnce sync.Once
	cleanup := func() {
		cleanupOnce.Do(func() {
			pmu.Lock()
			defer pmu.Unlock()
			defer m.releaseProfileBatchTurn(profileDir, turnGen)
			// Only OAuth sessions rotate refresh tokens; API-key / env-var modes never write back to host.
			if !origOAuth {
				return
			}
			m.profileMu.Lock()
			b := m.profileBatches[k]
			var batchAuth json.RawMessage
			genMatch := b != nil && b.gen == turnGen
			if genMatch {
				batchAuth = cloneRaw(b.auth)
			}
			m.profileMu.Unlock()
			if !genMatch {
				return
			}
			latest, ok := readFileTrimmed(authPath)
			if !ok || jsonRawEqual(latest, batchAuth) || !json.Valid(latest) {
				return
			}
			if _, _, validOAuth := parseCodexAuth(latest); !validOAuth {
				return
			}
			syncCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			m.switchMu.Lock()
			defer m.switchMu.Unlock()
			curHost, hasCur := m.readCodexLiveRaw(syncCtx, hostHome)
			if !hasCur {
				return
			}
			if !jsonRawEqual(curHost, batchAuth) {
				// Host auth changed while this turn ran (e.g. manual switch to another account
				// or API key). Only write back when the host still belongs to the same OAuth user
				// and our rotated credential is strictly fresher.
				curID, _, curOAuth := parseCodexAuth(curHost)
				if !curOAuth || !strings.EqualFold(origID.User, curID.User) {
					return
				}
				if jsonRawEqual(latest, curHost) || !jsonRawEqual(selectPreferredCodexAuth(latest, curHost), latest) {
					return
				}
			}
			if m.writeCodexLiveRaw(syncCtx, hostHome, latest) == nil {
				m.profileMu.Lock()
				if cur := m.profileBatches[k]; cur != nil && cur.gen == turnGen {
					cur.auth = cloneRaw(latest)
				}
				m.profileMu.Unlock()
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

// beginProfilePrepare decides whether an in-progress PrepareRuntime under pmu should
// preserve existing on-disk rotated credentials (only when joining an active same-auth
// generation). It never mutates committed generation state until commitProfileTurn.
func (m *Manager) beginProfilePrepare(profileDir string, auth json.RawMessage, allowPreserve bool) bool {
	if m == nil || profileDir == "" {
		return false
	}
	k := procutil.PathKey(profileDir)
	m.profileMu.Lock()
	defer m.profileMu.Unlock()
	b := m.profileBatches[k]
	if b == nil {
		return false
	}
	preserve := allowPreserve && b.count > 0 && (len(auth) == 0 || jsonRawEqual(auth, b.auth))
	b.preserveOnWrite = preserve
	return preserve
}

func (m *Manager) abortProfilePrepare(profileDir string) {
	if m == nil || profileDir == "" {
		return
	}
	m.profileMu.Lock()
	defer m.profileMu.Unlock()
	if b := m.profileBatches[procutil.PathKey(profileDir)]; b != nil {
		b.preserveOnWrite = false
	}
}

func (m *Manager) commitProfileTurn(profileDir string, auth json.RawMessage, preserve bool) uint64 {
	if m == nil || profileDir == "" {
		return 0
	}
	k := procutil.PathKey(profileDir)
	m.profileMu.Lock()
	defer m.profileMu.Unlock()
	if m.profileBatches == nil {
		m.profileBatches = map[string]*profileBatch{}
	}
	if preserve {
		if b := m.profileBatches[k]; b != nil && b.count > 0 {
			b.count++
			b.preserveOnWrite = false
			return b.gen
		}
	}
	m.nextProfileGen++
	m.profileBatches[k] = &profileBatch{
		count: 1,
		gen:   m.nextProfileGen,
		auth:  cloneRaw(auth),
	}
	return m.nextProfileGen
}

func (m *Manager) releaseProfileBatchTurn(profileDir string, turnGen uint64) {
	if m == nil || profileDir == "" {
		return
	}
	k := procutil.PathKey(profileDir)
	m.profileMu.Lock()
	defer m.profileMu.Unlock()
	b := m.profileBatches[k]
	if b == nil || b.gen != turnGen {
		return
	}
	if b.count <= 1 {
		delete(m.profileBatches, k)
	} else {
		b.count--
	}
}

func (m *Manager) isProfileTurnConcurrent(profileDir string) bool {
	if m == nil || profileDir == "" {
		return false
	}
	m.profileMu.Lock()
	defer m.profileMu.Unlock()
	b := m.profileBatches[procutil.PathKey(profileDir)]
	return b != nil && b.preserveOnWrite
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
