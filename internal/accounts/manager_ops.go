package accounts

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type magpieSavedLogin struct {
	ID      string          `json:"id"`
	Agent   string          `json:"agent"`
	User    string          `json:"user"`
	Plan    string          `json:"plan"`
	Seen    time.Time       `json:"seen"`
	On      bool            `json:"on"`
	Auth    json.RawMessage `json:"auth"`
	Profile json.RawMessage `json:"profile"`
	Lapsed  string          `json:"lapsed"`
	Hidden  string          `json:"hidden"`
}

// Switch atomically swaps the host CLI's credential to the target account (single-holder handoff):
// outgoing refreshed credentials are first saved back to the vault before writing target credentials.
func (m *Manager) Switch(ctx context.Context, idOrQuery string) (AccountView, error) {
	view, _, err := m.switchAccount(ctx, idOrQuery, "")
	return view, err
}

func (m *Manager) switchAccount(ctx context.Context, idOrQuery, expectedActiveID string) (AccountView, bool, error) {
	q := strings.TrimSpace(idOrQuery)
	if q == "" {
		return AccountView{}, false, errors.New("account id is required")
	}

	m.switchMu.Lock()
	defer m.switchMu.Unlock()

	results := m.probeAllDriversLive(ctx)

	m.vaultMu.Lock()
	v := m.readVaultLocked()
	liveIDs, switchEvents, _ := m.applyLiveProbeLocked(&v, results)

	idx := findAccountIndex(v.Accounts, q, "")
	if idx < 0 {
		m.vaultMu.Unlock()
		m.notifySwitchEvents(switchEvents)
		return AccountView{}, false, fmt.Errorf("未找到账号 %q", idOrQuery)
	}
	target := v.Accounts[idx]
	if live := liveIDs[target.Adapter]; expectedActiveID != "" && live != expectedActiveID {
		current := m.liveViewLocked(v, target.Adapter, live)
		_ = m.writeVaultLocked(v)
		m.vaultMu.Unlock()
		m.notifySwitchEvents(switchEvents)
		return current, true, nil
	}
	drv, ok := m.Driver(target.Adapter)
	if !ok {
		m.vaultMu.Unlock()
		m.notifySwitchEvents(switchEvents)
		return AccountView{}, false, fmt.Errorf("暂不支持切换 %s 账号", target.Adapter)
	}
	if target.Lapsed != "" {
		m.vaultMu.Unlock()
		m.notifySwitchEvents(switchEvents)
		return AccountView{}, false, fmt.Errorf("账号「%s」登录已失效，请重新登录后再切换", target.DisplayAlias())
	}
	if len(bytes.TrimSpace(target.Auth)) == 0 {
		m.vaultMu.Unlock()
		m.notifySwitchEvents(switchEvents)
		return AccountView{}, false, fmt.Errorf("账号「%s」缺少保存的凭证", target.DisplayAlias())
	}

	if liveIDs[target.Adapter] == target.ID {
		_ = m.writeVaultLocked(v)
		qSnap := m.quotas[target.ID]
		m.vaultMu.Unlock()
		m.notifySwitchEvents(switchEvents)
		return toAccountView(target, true, qSnap), false, nil
	}

	// Save outgoing live credentials to disk first so nothing is lost on switch.
	if err := m.writeVaultLocked(v); err != nil {
		m.vaultMu.Unlock()
		m.notifySwitchEvents(switchEvents)
		return AccountView{}, false, fmt.Errorf("保存当前凭证快照失败: %w", err)
	}
	m.vaultMu.Unlock()

	if err := drv.WriteLive(ctx, m, target); err != nil {
		m.notifySwitchEvents(switchEvents)
		applog.Error("accounts", "switch.fail", "adapter", target.Adapter, "account", target.DisplayAlias(), "err", err)
		return AccountView{}, false, err
	}

	m.vaultMu.Lock()
	v = m.readVaultLocked()
	idx = findAccountIndex(v.Accounts, target.ID, target.Adapter)
	updatedTarget := target
	if idx >= 0 {
		v.Accounts[idx].InPool = true
		v.Accounts[idx].SeenAt = time.Now().UTC()
		v.Accounts[idx].UpdatedAt = time.Now().UTC()
		updatedTarget = v.Accounts[idx]
	}
	delete(v.DismissedLive, target.ID)
	_ = m.writeVaultLocked(v)
	m.mu.Lock()
	m.cachedLiveIDs[target.Adapter] = updatedTarget.ID
	if m.lastConfirmedActiveIDs == nil {
		m.lastConfirmedActiveIDs = map[string]string{}
	}
	m.lastConfirmedActiveIDs[target.Adapter] = updatedTarget.ID
	m.mu.Unlock()
	qSnap := m.quotas[target.ID]
	adapter := target.Adapter
	out := toAccountView(updatedTarget, true, qSnap)
	m.vaultMu.Unlock()

	switchEvents = mergeSwitchEvent(switchEvents, adapter, SwitchReasonActiveSwitch)
	m.notifySwitchEvents(switchEvents)
	applog.Info("accounts", "switch.ok", "adapter", adapter, "account", target.DisplayAlias())
	return out, false, nil
}

// SwitchByAdapter matches an account within a specific adapter by id, alias, email, or user.
func (m *Manager) SwitchByAdapter(ctx context.Context, adapter, query string) (AccountView, error) {
	results := m.probeAllDriversLive(ctx)
	m.vaultMu.Lock()
	v := m.readVaultLocked()
	_, switchEvents, _ := m.applyLiveProbeLocked(&v, results)
	idx := findAccountIndex(v.Accounts, query, strings.ToLower(strings.TrimSpace(adapter)))
	if idx < 0 {
		m.vaultMu.Unlock()
		m.notifySwitchEvents(switchEvents)
		return AccountView{}, fmt.Errorf("未找到 %s 账号 %q", adapter, query)
	}
	id := v.Accounts[idx].ID
	m.vaultMu.Unlock()
	m.notifySwitchEvents(switchEvents)
	return m.Switch(ctx, id)
}

// Update edits an account's custom alias and/or inPool status.
func (m *Manager) Update(ctx context.Context, id string, patch UpdatePatch) (AccountView, error) {
	if patch.Alias != nil {
		if err := store.CheckMaxRunes("alias", *patch.Alias, store.MaxTitleRunes); err != nil {
			return AccountView{}, err
		}
	}
	results := m.probeAllDriversLive(ctx)
	m.vaultMu.Lock()
	v := m.readVaultLocked()
	liveIDs, switchEvents, _ := m.applyLiveProbeLocked(&v, results)
	idx := findAccountIndex(v.Accounts, id, "")
	if idx < 0 {
		m.vaultMu.Unlock()
		m.notifySwitchEvents(switchEvents)
		return AccountView{}, fmt.Errorf("未找到账号 %q", id)
	}
	if patch.Alias != nil {
		v.Accounts[idx].Alias = strings.TrimSpace(*patch.Alias)
	}
	if patch.InPool != nil {
		v.Accounts[idx].InPool = *patch.InPool
	}
	v.Accounts[idx].UpdatedAt = time.Now().UTC()
	if err := m.writeVaultLocked(v); err != nil {
		m.vaultMu.Unlock()
		m.notifySwitchEvents(switchEvents)
		return AccountView{}, err
	}
	view := toAccountView(v.Accounts[idx], liveIDs[v.Accounts[idx].Adapter] == v.Accounts[idx].ID, m.quotas[v.Accounts[idx].ID])
	m.vaultMu.Unlock()
	m.notifySwitchEvents(switchEvents)
	return view, nil
}

// Remove forgets an account from Clowder's vault without revoking remote subscriptions or
// mutating standalone host logins when no backup account exists. If the removed account is
// still present in the host's live credential store, it is recorded in DismissedLive so
// subsequent live sync passes do not immediately ghost-reimport it.
func (m *Manager) Remove(ctx context.Context, id string) error {
	results := m.probeAllDriversLive(ctx)
	m.vaultMu.Lock()
	v := m.readVaultLocked()
	liveIDs, switchEvents, _ := m.applyLiveProbeLocked(&v, results)
	idx := findAccountIndex(v.Accounts, id, "")
	if idx < 0 {
		m.vaultMu.Unlock()
		m.notifySwitchEvents(switchEvents)
		return fmt.Errorf("未找到账号 %q", id)
	}
	target := v.Accounts[idx]
	isActive := liveIDs[target.Adapter] == target.ID
	isLiveFound := m.lastLiveFoundIDs[target.Adapter][target.ID]

	var nextID string
	for _, a := range v.Accounts {
		if a.Adapter == target.Adapter && a.ID != target.ID && a.Lapsed == "" {
			nextID = a.ID
			break
		}
	}
	m.vaultMu.Unlock()
	m.notifySwitchEvents(switchEvents)

	switchedBackup := false
	if isActive && nextID != "" {
		if _, err := m.Switch(ctx, nextID); err != nil {
			return fmt.Errorf("切换至备用账号失败: %w", err)
		}
		switchedBackup = true
	}

	profileDir := m.accountProfileDir(target.Adapter, target.ID)
	pmu := m.profileLock(profileDir)
	pmu.Lock()
	m.vaultMu.Lock()
	v, err := m.loadVault()
	if err != nil {
		m.vaultMu.Unlock()
		pmu.Unlock()
		return err
	}
	v.Accounts = slices.DeleteFunc(v.Accounts, func(a Account) bool { return a.ID == target.ID })
	if !switchedBackup && (isActive || isLiveFound) {
		if v.DismissedLive == nil {
			v.DismissedLive = map[string]string{}
		}
		v.DismissedLive[target.ID] = target.Adapter
	}
	err = m.writeVaultLocked(v)
	if err == nil {
		m.mu.Lock()
		delete(m.quotas, target.ID)
		m.mu.Unlock()
	}
	m.vaultMu.Unlock()
	if err == nil {
		if target.Adapter == AdapterClaude {
			m.deleteClaudeKeychainEntries(ctx, profileDir, true)
		}
		m.removeProfile(profileDir)
	}
	pmu.Unlock()
	if err == nil && !switchedBackup {
		m.notifyAccountSwitch(target.Adapter, target.ID, SwitchReasonCredentialRefresh)
	}
	return err
}

// reorderByIDs places items matching orderedIDs first (deduplicated, ignoring
// unknown IDs) and appends any unlisted items in their original relative order.
func reorderByIDs[T any](items []T, keyFn func(T) string, orderedIDs []string) ([]T, bool) {
	if len(items) <= 1 || len(orderedIDs) == 0 {
		return items, false
	}
	byID := make(map[string]int, len(items))
	for i, item := range items {
		byID[keyFn(item)] = i
	}
	out := make([]T, 0, len(items))
	seen := make(map[string]bool, len(items))
	for _, raw := range orderedIDs {
		id := strings.TrimSpace(raw)
		if id == "" || seen[id] {
			continue
		}
		idx, ok := byID[id]
		if !ok {
			continue
		}
		seen[id] = true
		out = append(out, items[idx])
	}
	for _, item := range items {
		if !seen[keyFn(item)] {
			out = append(out, item)
		}
	}
	changed := false
	for i := range items {
		if keyFn(out[i]) != keyFn(items[i]) {
			changed = true
			break
		}
	}
	return out, changed
}

// ReorderAccounts updates the persisted manual order for one adapter's accounts
// without mutating other adapters, triggering CLI writes, or changing the active account.
func (m *Manager) ReorderAccounts(_ context.Context, adapter string, orderedIDs []string) error {
	adp := strings.ToLower(strings.TrimSpace(adapter))
	if _, ok := m.Driver(adp); !ok {
		return fmt.Errorf("不支持的适配器 %q", adapter)
	}
	m.vaultMu.Lock()
	defer m.vaultMu.Unlock()
	v := m.readVaultLocked()
	var slots []int
	var subset []Account
	for i, a := range v.Accounts {
		if a.Adapter == adp {
			slots = append(slots, i)
			subset = append(subset, a)
		}
	}
	reordered, changed := reorderByIDs(subset, func(a Account) string { return a.ID }, orderedIDs)
	if !changed {
		return nil
	}
	for i, slot := range slots {
		v.Accounts[slot] = reordered[i]
	}
	return m.writeVaultLocked(v)
}

// RediscoverLive clears dismissed host-discovered accounts (for a single adapter or all adapters)
// and immediately rescans host live credentials into the vault.
func (m *Manager) RediscoverLive(ctx context.Context, adapter string) (ImportResult, error) {
	adp := strings.ToLower(strings.TrimSpace(adapter))
	if adp != "" {
		if _, ok := m.Driver(adp); !ok {
			return ImportResult{}, fmt.Errorf("不支持的适配器 %q", adapter)
		}
	}

	results := m.probeAllDriversLive(ctx)

	m.vaultMu.Lock()
	v := m.readVaultLocked()
	existing := make(map[string]bool, len(v.Accounts))
	for _, a := range v.Accounts {
		existing[a.ID] = true
	}
	dismissedCleared := false
	if adp == "" {
		if len(v.DismissedLive) > 0 {
			v.DismissedLive = nil
			dismissedCleared = true
		}
	} else if len(v.DismissedLive) > 0 {
		for id, dismissedAdp := range v.DismissedLive {
			if dismissedAdp == adp {
				delete(v.DismissedLive, id)
				dismissedCleared = true
			}
		}
	}

	_, switchEvents, changed := m.applyLiveProbeLocked(&v, results)
	var res ImportResult
	for _, a := range v.Accounts {
		if existing[a.ID] {
			continue
		}
		if adp != "" && a.Adapter != adp {
			continue
		}
		res.Imported++
		res.Names = append(res.Names, a.DisplayAlias())
	}
	var writeErr error
	if changed || dismissedCleared || res.Imported > 0 {
		writeErr = m.writeVaultLocked(v)
	}
	m.vaultMu.Unlock()
	m.notifySwitchEvents(switchEvents)
	if writeErr != nil {
		return res, writeErr
	}
	return res, nil
}

// SetAutoSwitch toggles automatic failover switching on quota exhaustion for any registered adapter.
func (m *Manager) SetAutoSwitch(adapter string, enabled bool) (map[string]bool, error) {
	adp := strings.ToLower(strings.TrimSpace(adapter))
	if _, ok := m.Driver(adp); !ok {
		return nil, fmt.Errorf("不支持的适配器 %q", adapter)
	}
	m.vaultMu.Lock()
	defer m.vaultMu.Unlock()
	v := m.readVaultLocked()
	v.AutoSwitch[adp] = enabled
	if err := m.writeVaultLocked(v); err != nil {
		return nil, err
	}
	cp := map[string]bool{}
	for k, val := range v.AutoSwitch {
		cp[k] = val
	}
	return cp, nil
}

// PrepareIsolatedLoginDir delegates isolated temp login setup to the adapter's driver.
func (m *Manager) PrepareIsolatedLoginDir(adapter string) (dir string, extraEnv map[string]string, stripEnv []string, err error) {
	drv, ok := m.Driver(adapter)
	if !ok {
		return "", nil, nil, fmt.Errorf("暂不支持为 %s 添加多账号", adapter)
	}
	return drv.PrepareIsolatedLogin(m)
}

func (m *Manager) usesDevinLiveSwap() bool {
	return runtime.GOOS == "windows" || (m != nil && m.devinLiveSwapForTest)
}

// CleanupIsolatedLoginDir restores any backed-up live credential snapshot if an
// isolated login flow finishes without importing (e.g. cancelled or failed).
func (m *Manager) CleanupIsolatedLoginDir(adapter, dir string) error {
	if strings.TrimSpace(dir) != "" && strings.EqualFold(strings.TrimSpace(adapter), AdapterDevin) {
		return cleanupDevinLiveSwap(m, dir)
	}
	return nil
}

// syncHostCredentialIfActive mirrors acc into the host CLI store when acc is the
// active host account (or heals an explicitly revoked Kimi 2.x record for the last
// confirmed active account when allowRevokedHeal is true). expectedHostAuth guards
// stale probes/cleanups from overwriting concurrent re-logins.
func (m *Manager) syncHostCredentialIfActive(ctx context.Context, drv AccountDriver, acc Account, expectedHostAuth json.RawMessage, allowRevokedHeal bool) (bool, error) {
	if drv == nil || len(bytes.TrimSpace(acc.Auth)) == 0 {
		return false, nil
	}
	m.switchMu.Lock()
	defer m.switchMu.Unlock()

	found, curLiveID := drv.ReadLive(ctx, m)
	active, needWrite := curLiveID == acc.ID, false
	if active {
		for _, live := range found {
			if live.ID == curLiveID {
				if len(bytes.TrimSpace(expectedHostAuth)) == 0 || jsonRawEqual(live.Auth, expectedHostAuth) {
					needWrite = !jsonRawEqual(live.Auth, acc.Auth) || !jsonRawEqual(live.Profile, acc.Profile)
				}
				break
			}
		}
	} else if allowRevokedHeal && curLiveID == "" && acc.Adapter == AdapterKimi && clowderruntime.HasRevokedKimiCredential(m.kimiHomeFn()) {
		m.mu.Lock()
		needWrite = m.lastConfirmedActiveIDs[acc.Adapter] == acc.ID
		m.mu.Unlock()
	}
	if !needWrite {
		return active, nil
	}
	if err := drv.WriteLive(ctx, m, acc); err != nil {
		return active, err
	}
	m.mu.Lock()
	m.invalidateLiveCacheLocked()
	if m.cachedLiveIDs == nil {
		m.cachedLiveIDs = map[string]string{}
	}
	if m.lastConfirmedActiveIDs == nil {
		m.lastConfirmedActiveIDs = map[string]string{}
	}
	m.cachedLiveIDs[acc.Adapter] = acc.ID
	m.lastConfirmedActiveIDs[acc.Adapter] = acc.ID
	m.mu.Unlock()
	return true, nil
}

func (m *Manager) importAccountWithHostSync(ctx context.Context, drv AccountDriver, inc Account, alias, failLogEvent, failMsg string) (AccountView, error) {
	saved, view, err := m.saveImportedAccount(ctx, inc, alias)
	if err != nil {
		return AccountView{}, err
	}
	// The host credential store is authoritative for the active account: without this write-back
	// the next live sync would roll the vault back to the stale credential just replaced, or leave
	// a revoked host file broken after re-login.
	active, werr := m.syncHostCredentialIfActive(ctx, drv, saved, nil, true)
	if werr != nil {
		applog.Error("accounts", failLogEvent, "adapter", view.Adapter, "account", view.Alias, "err", werr)
		return AccountView{}, fmt.Errorf("%s: %w", failMsg, werr)
	}
	if active {
		view.Active = true
	}
	return view, nil
}

// ImportFromIsolatedDir reads newly authorized credentials from a temp login directory into the vault.
func (m *Manager) ImportFromIsolatedDir(ctx context.Context, adapter, dir, alias string) (AccountView, error) {
	drv, ok := m.Driver(adapter)
	if !ok {
		return AccountView{}, fmt.Errorf("不支持的适配器 %q", adapter)
	}
	inc, err := drv.ImportFromIsolatedDir(ctx, m, dir, alias)
	if err != nil {
		return AccountView{}, err
	}
	return m.importAccountWithHostSync(ctx, drv, inc, alias, "relogin.write_live_fail", "登录成功，但更新本机凭证失败")
}

// AddTokenAccount validates and stores a pasted token / API key / profile JSON for any supporting adapter.
func (m *Manager) AddTokenAccount(ctx context.Context, adapter, token, alias string) (AccountView, error) {
	if err := store.CheckMaxRunes("alias", alias, store.MaxTitleRunes); err != nil {
		return AccountView{}, err
	}
	drv, ok := m.Driver(adapter)
	if !ok {
		return AccountView{}, fmt.Errorf("不支持的适配器 %q", adapter)
	}
	inc, err := drv.AddToken(ctx, m, token, alias)
	if err != nil {
		return AccountView{}, err
	}
	return m.importAccountWithHostSync(ctx, drv, inc, alias, "token.write_live_fail", "凭证已保存，但更新本机凭证失败")
}

// AddClaudeSetupToken is a convenience alias for AddTokenAccount(ctx, AdapterClaude, token, alias).
func (m *Manager) AddClaudeSetupToken(ctx context.Context, token, alias string) (AccountView, error) {
	return m.AddTokenAccount(ctx, AdapterClaude, token, alias)
}

func (m *Manager) saveImportedAccount(ctx context.Context, inc Account, alias string) (Account, AccountView, error) {
	alias = strings.TrimSpace(alias)
	results := m.probeAllDriversLive(ctx)
	m.vaultMu.Lock()
	v := m.readVaultLocked()
	liveIDs, switchEvents, _ := m.applyLiveProbeLocked(&v, results)
	var saved Account
	var credChanged bool
	v.Accounts, saved, _, credChanged = upsertAccount(v.Accounts, inc)
	delete(v.DismissedLive, saved.ID)
	if alias != "" {
		for i := range v.Accounts {
			if v.Accounts[i].ID == saved.ID {
				v.Accounts[i].Alias = alias
				saved = v.Accounts[i]
				break
			}
		}
	}
	err := m.writeVaultLocked(v)
	if err == nil && credChanged {
		switchEvents = mergeAccountSwitchEvent(switchEvents, saved.Adapter, saved.ID, SwitchReasonCredentialRefresh)
	}
	qSnap := m.quotas[saved.ID]
	m.vaultMu.Unlock()
	m.notifySwitchEvents(switchEvents)
	if err != nil {
		return Account{}, AccountView{}, err
	}
	return saved, toAccountView(saved, liveIDs[saved.Adapter] == saved.ID, qSnap), nil
}

func (m *Manager) matchMagpieEntry(e magpieSavedLogin) (Account, bool) {
	if e.Hidden != "" || len(bytes.TrimSpace(e.Auth)) == 0 || string(bytes.TrimSpace(e.Auth)) == "null" {
		return Account{}, false
	}
	for _, sp := range clowderruntime.AllSpecs() {
		drv, ok := m.Driver(sp.ID)
		if !ok {
			continue
		}
		if inc, matched := drv.ImportMagpieEntry(e); matched {
			return inc, true
		}
	}
	return Account{}, false
}

func (m *Manager) inspectMagpieImportable(existing []Account) (available bool, importable int) {
	p := m.magpieLoginsPathFn()
	if p == "" {
		return false, 0
	}
	raw, err := os.ReadFile(p)
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return false, 0
	}
	var entries []magpieSavedLogin
	if json.Unmarshal(raw, &entries) != nil {
		return false, 0
	}
	available = true
	for _, e := range entries {
		inc, matched := m.matchMagpieEntry(e)
		if !matched {
			continue
		}
		if findAccountIndex(existing, inc.User, inc.Adapter) < 0 {
			importable++
		}
	}
	return available, importable
}

// ImportFromMagpie imports all supported CLI accounts from ~/.config/magpie/logins.json.
func (m *Manager) ImportFromMagpie(ctx context.Context) (ImportResult, error) {
	p := m.magpieLoginsPathFn()
	if p == "" {
		return ImportResult{}, errors.New("未定位到 Magpie 登录文件")
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return ImportResult{}, fmt.Errorf("未找到 Magpie 登录文件 (%s)", p)
	}
	var entries []magpieSavedLogin
	if err := json.Unmarshal(raw, &entries); err != nil {
		return ImportResult{}, fmt.Errorf("解析 Magpie logins.json 失败: %w", err)
	}

	results := m.probeAllDriversLive(ctx)
	m.vaultMu.Lock()
	v := m.readVaultLocked()
	_, switchEvents, _ := m.applyLiveProbeLocked(&v, results)

	var res ImportResult
	for _, e := range entries {
		inc, matched := m.matchMagpieEntry(e)
		if !matched {
			continue
		}
		if findAccountIndex(v.Accounts, inc.User, inc.Adapter) >= 0 {
			res.Skipped++
			continue
		}
		var saved Account
		v.Accounts, saved, _, _ = upsertAccount(v.Accounts, inc)
		delete(v.DismissedLive, saved.ID)
		res.Imported++
		res.Names = append(res.Names, saved.DisplayAlias())
		switchEvents = mergeAccountSwitchEvent(switchEvents, saved.Adapter, saved.ID, SwitchReasonCredentialRefresh)
	}

	var writeErr error
	if res.Imported > 0 {
		writeErr = m.writeVaultLocked(v)
	}
	m.vaultMu.Unlock()
	m.notifySwitchEvents(switchEvents)
	if writeErr != nil {
		return res, writeErr
	}
	return res, nil
}
