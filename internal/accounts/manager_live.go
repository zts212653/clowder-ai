package accounts

import (
	"bytes"
	"context"
	"errors"
	"maps"
	"sort"
	"strings"
	"sync"
	"time"

	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
)

type liveProbeResult struct {
	adapter  string
	found    []Account
	activeID string
}

// AgentAccountReadiness summarizes whether an agent's bound or default vault credentials
// are explicitly known to be valid or invalid (without issuing any network probes).
type AgentAccountReadiness struct {
	ExplicitlyInvalid bool
	ExplicitlyValid   bool
	Reason            string
}

func (m *Manager) probeAllDriversLive(ctx context.Context) []liveProbeResult {
	specs := clowderruntime.AllSpecs()
	results := make([]liveProbeResult, len(specs))
	var wg sync.WaitGroup
	for i, sp := range specs {
		drv, ok := m.Driver(sp.ID)
		if !ok {
			continue
		}
		wg.Add(1)
		go func(idx int, adapter string, d AccountDriver) {
			defer wg.Done()
			found, activeID := d.ReadLive(ctx, m)
			results[idx] = liveProbeResult{
				adapter:  adapter,
				found:    found,
				activeID: activeID,
			}
		}(i, sp.ID, drv)
	}
	wg.Wait()
	return results
}

func (m *Manager) cachedLiveIDLocked(adapter string) string { return m.cachedLiveIDs[adapter] }

func (m *Manager) isLastConfirmedActive(adapter, accountID string) bool {
	var ok bool
	m.withStateLock(func() { ok = m.lastConfirmedActiveIDs[adapter] == accountID })
	return ok
}

func (m *Manager) isLastLiveFound(adapter, accountID string) bool {
	return m.lastLiveFoundIDs[adapter][accountID]
}

func (m *Manager) recordConfirmedLiveAccount(adapter, accountID string, invalidate bool) {
	m.withStateLock(func() {
		if invalidate {
			m.invalidateLiveCacheLocked()
		}
		if m.cachedLiveIDs == nil {
			m.cachedLiveIDs = map[string]string{}
		}
		if m.lastConfirmedActiveIDs == nil {
			m.lastConfirmedActiveIDs = map[string]string{}
		}
		m.cachedLiveIDs[adapter] = accountID
		m.lastConfirmedActiveIDs[adapter] = accountID
	})
}

// withLiveVault probes host live credentials outside locks, merges them into the
// vault under vaultMu, runs fn, and dispatches switch events after releasing vaultMu.
func (m *Manager) withLiveVault(ctx context.Context, fn func(v *VaultFile, liveIDs map[string]string, switchEvents *[]SwitchEvent, changed bool) error) error {
	results := m.probeAllDriversLive(ctx)
	var switchEvents []SwitchEvent
	err := m.withVaultLockErr(func() error {
		v := m.readVaultLocked()
		liveIDs, events, changed := m.applyLiveProbeLocked(&v, results)
		switchEvents = events
		return fn(&v, liveIDs, &switchEvents, changed)
	})
	m.notifySwitchEvents(switchEvents)
	return err
}

// applyLiveProbeLocked merges already-probed host CLI credentials into v.
// Hold vaultMu across the merge and commit. Probe and notify outside both locks.
func (m *Manager) applyLiveProbeLocked(v *VaultFile, results []liveProbeResult) (liveIDs map[string]string, switchEvents []SwitchEvent, changed bool) {
	m.withStateLock(func() {
		liveIDs = map[string]string{}
		if len(v.Accounts) > 0 {
			filtered := v.Accounts[:0]
			for _, a := range v.Accounts {
				if isStaleDSHYAMLAccount(a) || isStalePiOAuthProfile(a) {
					changed = true
					continue
				}
				filtered = append(filtered, a)
			}
			v.Accounts = filtered
		}

		dismissedCounts := map[string]int{}
		foundByAdapter := map[string]map[string]bool{}
		for _, res := range results {
			prevActiveID := m.lastConfirmedActiveIDs[res.adapter]
			foundIDs := make(map[string]bool, len(res.found))
			for _, inc := range res.found {
				id := inc.ID
				if id == "" {
					id = stableAccountID(inc.Adapter, inc.User)
				}
				foundIDs[id] = true
			}
			foundByAdapter[res.adapter] = foundIDs

			// Auto-clean stale dismissals once the host signs out or switches to a different account.
			if len(v.DismissedLive) > 0 && res.adapter != "" {
				for id, dismissedAdp := range v.DismissedLive {
					if dismissedAdp == res.adapter && !foundIDs[id] {
						delete(v.DismissedLive, id)
						changed = true
					}
				}
			}

			credChanged := false
			for _, inc := range res.found {
				incID := inc.ID
				if incID == "" {
					incID = stableAccountID(inc.Adapter, inc.User)
				}
				if _, dismissed := v.DismissedLive[incID]; dismissed && findAccountIndex(v.Accounts, incID, inc.Adapter) < 0 {
					dismissedCounts[res.adapter]++
					continue
				}
				var saved Account
				var mutated, credentialChanged bool
				v.Accounts, saved, mutated, credentialChanged = upsertAccount(v.Accounts, inc)
				if res.activeID != "" && (inc.ID == res.activeID || saved.ID == res.activeID) {
					liveIDs[res.adapter] = saved.ID
				}
				if mutated {
					changed = true
					if credentialChanged {
						credChanged = true
					}
				}
			}
			nextActiveID := liveIDs[res.adapter]
			if nextActiveID != "" {
				if prevActiveID != "" && prevActiveID != nextActiveID {
					switchEvents = mergeSwitchEvent(switchEvents, res.adapter, SwitchReasonActiveSwitch)
				} else if credChanged {
					switchEvents = mergeSwitchEvent(switchEvents, res.adapter, SwitchReasonCredentialRefresh)
				}
				if m.lastConfirmedActiveIDs == nil {
					m.lastConfirmedActiveIDs = map[string]string{}
				}
				m.lastConfirmedActiveIDs[res.adapter] = nextActiveID
			} else if credChanged {
				switchEvents = mergeSwitchEvent(switchEvents, res.adapter, SwitchReasonCredentialRefresh)
			}
		}
		m.lastDismissedLive = dismissedCounts
		m.lastLiveFoundIDs = foundByAdapter
		m.cachedLiveIDs = maps.Clone(liveIDs)
	})
	return liveIDs, switchEvents, changed
}

// CheckAgentAccountReadiness evaluates vault-backed credentials for an agent.
//   - When accountID is set, readiness follows that exact bound native account or provider key.
//   - When accountID is empty, it reports ExplicitlyInvalid only if all known accounts for the
//     adapter are explicitly lapsed and no valid synced API provider covers it.
func (m *Manager) CheckAgentAccountReadiness(adapter, accountID string) AgentAccountReadiness {
	if m == nil {
		return AgentAccountReadiness{}
	}
	adapter = strings.ToLower(strings.TrimSpace(adapter))
	accountID = strings.TrimSpace(accountID)
	if adapter == "" {
		return AgentAccountReadiness{}
	}

	v, err := m.loadVault()
	if err != nil {
		// Fail open on transient vault read errors (e.g. concurrent Windows rename) instead
		// of falsely declaring bound accounts removed.
		return AgentAccountReadiness{}
	}
	probes := m.providerProbesSnapshot()

	if accountID != "" {
		return checkBoundAccountReadiness(v, probes, accountID)
	}

	// Default (unbound) agent: check whether any valid synced API provider exists for this BYOK adapter.
	hasValidSyncedProvider := false
	for _, p := range v.Providers {
		if !p.Targets[adapter] {
			continue
		}
		for _, k := range p.Keys {
			if strings.TrimSpace(k.APIKey) == "" {
				continue
			}
			if pr, hasProbe := probes[providerKeyProbeCacheKey(p.ID, k.ID)]; hasProbe && pr.Invalid {
				continue
			}
			hasValidSyncedProvider = true
			break
		}
		if hasValidSyncedProvider {
			break
		}
	}

	totalAccounts := 0
	lapsedCount := 0
	for _, acc := range v.Accounts {
		if acc.Adapter != adapter || isStaleDSHYAMLAccount(acc) {
			continue
		}
		totalAccounts++
		if strings.TrimSpace(acc.Lapsed) != "" {
			lapsedCount++
		}
	}
	if totalAccounts > 0 && lapsedCount == totalAccounts && !hasValidSyncedProvider {
		return AgentAccountReadiness{ExplicitlyInvalid: true, Reason: "账号凭证已失效"}
	}
	return AgentAccountReadiness{}
}

func checkBoundAccountReadiness(v VaultFile, probes map[string]APIProviderKeyProbe, accountID string) AgentAccountReadiness {
	if provID, keyID, ok := parseProviderBindingID(accountID); ok {
		for _, p := range v.Providers {
			if p.ID != provID {
				continue
			}
			for _, k := range p.Keys {
				if k.ID != keyID {
					continue
				}
				if strings.TrimSpace(k.APIKey) == "" {
					return AgentAccountReadiness{ExplicitlyInvalid: true, Reason: "绑定的 API 密钥为空"}
				}
				if pr, hasProbe := probes[providerKeyProbeCacheKey(p.ID, k.ID)]; hasProbe && pr.Invalid {
					reason := strings.TrimSpace(pr.Error)
					if reason == "" {
						reason = "绑定的 API 密钥无效"
					}
					return AgentAccountReadiness{ExplicitlyInvalid: true, Reason: reason}
				}
				return AgentAccountReadiness{ExplicitlyValid: true}
			}
		}
		return AgentAccountReadiness{ExplicitlyInvalid: true, Reason: "绑定的 API 密钥已移除"}
	}
	for _, acc := range v.Accounts {
		if acc.ID != accountID {
			continue
		}
		if isStaleDSHYAMLAccount(acc) {
			return AgentAccountReadiness{ExplicitlyInvalid: true, Reason: "未配置 DEEPSEEK_API_KEY"}
		}
		if strings.TrimSpace(acc.Lapsed) != "" {
			return AgentAccountReadiness{ExplicitlyInvalid: true, Reason: "绑定账号凭证已失效"}
		}
		return AgentAccountReadiness{ExplicitlyValid: true}
	}
	return AgentAccountReadiness{ExplicitlyInvalid: true, Reason: "绑定的账号已移除"}
}

// List returns the secret-free snapshot, reusing the short-TTL live host discovery cache when fresh.
func (m *Manager) List(ctx context.Context) ListSnapshot {
	return m.list(ctx, false, false)
}

// ListFresh bypasses the short-TTL live host discovery and capability caches and rescans the host.
func (m *Manager) ListFresh(ctx context.Context) ListSnapshot {
	m.InvalidateCache()
	return m.list(ctx, true, false)
}

func (m *Manager) Snapshot() ListSnapshot { return m.list(context.Background(), false, true) }

func (m *Manager) tryCachedLiveForListLocked(sig string, forceRefresh, snapshot bool) (liveIDs map[string]string, dismissedLive map[string]int, ok bool) {
	useCached := !forceRefresh &&
		m.liveSyncTTL > 0 &&
		!m.liveSyncedAt.IsZero() &&
		time.Since(m.liveSyncedAt) < m.liveSyncTTL &&
		m.liveSyncSpecSig == sig &&
		m.cachedLiveIDs != nil
	if !((snapshot && m.cachedLiveIDs != nil) || useCached) {
		return nil, nil, false
	}
	return maps.Clone(m.cachedLiveIDs), maps.Clone(m.cachedDismissedLive), true
}

func (m *Manager) commitLiveForListLocked(v *VaultFile, sig string, results []liveProbeResult) (liveIDs map[string]string, dismissedLive map[string]int, switchEvents []SwitchEvent) {
	var changed bool
	liveIDs, switchEvents, changed = m.applyLiveProbeLocked(v, results)
	if len(m.lastDismissedLive) > 0 {
		dismissedLive = maps.Clone(m.lastDismissedLive)
	}
	if changed {
		_ = m.writeVaultLocked(*v)
	}
	m.withStateLock(func() {
		if m.liveSyncTTL > 0 {
			m.cachedDismissedLive = maps.Clone(dismissedLive)
			m.liveSyncSpecSig = sig
			m.liveSyncedAt = time.Now()
		}
	})
	return liveIDs, dismissedLive, switchEvents
}

func (m *Manager) list(ctx context.Context, forceRefresh, snapshot bool) ListSnapshot {
	specs := clowderruntime.AllSpecs()
	sig := specSignature(specs)

	var v VaultFile
	var liveIDs map[string]string
	var dismissedLive map[string]int
	var cacheHit bool
	var waitFlight, myFlight chan struct{}
	var switchEvents []SwitchEvent
	var quotasCopy map[string]AccountQuota
	var probesCopy map[string]APIProviderKeyProbe
	m.withVaultLock(func() {
		v = m.readVaultLocked()
		m.withStateLock(func() {
			liveIDs, dismissedLive, cacheHit = m.tryCachedLiveForListLocked(sig, forceRefresh, snapshot)
			if cacheHit {
				quotasCopy = m.cloneQuotasLocked()
				probesCopy = m.cloneProviderProbesLocked()
				return
			}
			if !forceRefresh && !snapshot {
				if m.liveProbeFlight != nil {
					waitFlight = m.liveProbeFlight
				} else {
					myFlight = make(chan struct{})
					m.liveProbeFlight = myFlight
				}
			}
		})
	})
	finishFlight := func() {
		if myFlight == nil {
			return
		}
		m.withStateLock(func() {
			if m.liveProbeFlight == myFlight {
				m.liveProbeFlight = nil
			}
		})
		close(myFlight)
		myFlight = nil
	}
	defer finishFlight()
	if waitFlight != nil {
		canceled := false
		select {
		case <-waitFlight:
		case <-ctx.Done():
			canceled = true
		}
		m.withVaultLock(func() {
			v = m.readVaultLocked()
			m.withStateLock(func() {
				liveIDs, dismissedLive, cacheHit = m.tryCachedLiveForListLocked(sig, forceRefresh, snapshot)
				if !cacheHit && canceled {
					liveIDs, dismissedLive, cacheHit = maps.Clone(m.cachedLiveIDs), maps.Clone(m.cachedDismissedLive), true
				} else if !cacheHit && !forceRefresh && !snapshot && m.liveProbeFlight == nil {
					myFlight = make(chan struct{})
					m.liveProbeFlight = myFlight
				}
				if cacheHit {
					quotasCopy = m.cloneQuotasLocked()
					probesCopy = m.cloneProviderProbesLocked()
				}
			})
		})
	}
	if !cacheHit {
		results := m.probeAllDriversLive(ctx)
		if !v.ProvidersSeeded {
			m.discoverProviders()
		}
		m.withVaultLock(func() {
			v = m.readVaultLocked()
			liveIDs, dismissedLive, switchEvents = m.commitLiveForListLocked(&v, sig, results)
			m.withStateLock(func() {
				quotasCopy = m.cloneQuotasLocked()
				probesCopy = m.cloneProviderProbesLocked()
			})
		})
	}
	finishFlight()
	// Cold snapshots discover identity only. Switch hooks also schedule network probes.
	if !snapshot {
		m.notifySwitchEvents(switchEvents)
	}

	views := make([]AccountView, 0, len(v.Accounts))
	for _, a := range v.Accounts {
		views = append(views, toAccountView(a, liveIDs[a.Adapter] == a.ID, quotasCopy[a.ID]))
	}
	markPreviousKimiLogins(v.Accounts, views, liveIDs[AdapterKimi])
	sort.SliceStable(views, func(i, j int) bool {
		oi, _ := m.adapterOrderIndex(views[i].Adapter)
		oj, _ := m.adapterOrderIndex(views[j].Adapter)
		if oi != oj {
			return oi < oj
		}
		if views[i].Active != views[j].Active {
			return views[i].Active
		}
		return false
	})

	providerViews := make([]APIProviderView, 0, len(v.Providers))
	for _, p := range v.Providers {
		providerViews = append(providerViews, m.toProviderView(p, probesCopy))
	}

	magpieAvail, magpieCount := m.inspectMagpieImportable(v.Accounts)
	autoCopy := map[string]bool{}
	for k, val := range v.AutoSwitch {
		autoCopy[k] = val
	}
	caps := m.Capabilities()
	return ListSnapshot{
		Adapters:          caps,
		Accounts:          views,
		Providers:         providerViews,
		ProviderPresets:   BuiltinProviderPresets(),
		ProviderTargets:   m.providerTargetsFromCaps(caps),
		AutoSwitch:        autoCopy,
		DismissedLive:     dismissedLive,
		MagpieAvailable:   magpieAvail,
		MagpieImportCount: magpieCount,
	}
}

func toAccountView(a Account, active bool, q AccountQuota) AccountView {
	var qPtr *AccountQuota
	if q.ReadAt != nil || len(q.Windows) > 0 || q.Error != "" {
		cp := q
		now := time.Now()
		cp.Windows = append([]QuotaWindow(nil), q.Windows...)
		for i, w := range q.Windows {
			if w.ResetsAt != nil && !w.ResetsAt.After(now) {
				cp.Windows[i].UsedPercent = 0
				cp.Windows[i].ResetsAt = nil
			}
		}
		qPtr = &cp
	}
	plan := a.Plan
	if plan == "" && q.Plan != "" {
		plan = q.Plan
	}
	until := a.Until
	if until == nil && q.Until != nil {
		until = q.Until
	}
	kind := a.AuthKind
	if kind == "" {
		kind = AuthKindOAuth
	}
	return AccountView{
		ID:        a.ID,
		Adapter:   a.Adapter,
		User:      a.User,
		Email:     a.Email,
		Alias:     a.DisplayAlias(),
		Plan:      plan,
		Until:     until,
		Source:    a.Source,
		AuthKind:  kind,
		Active:    active,
		InPool:    a.InPool,
		Lapsed:    a.Lapsed,
		SeenAt:    a.SeenAt,
		UpdatedAt: a.UpdatedAt,
		Quota:     qPtr,
	}
}

// ActiveAccount returns the currently active account view for an adapter (if any).
func (m *Manager) ActiveAccount(ctx context.Context, adapter string) (AccountView, bool) {
	snap := m.List(ctx)
	for _, a := range snap.Accounts {
		if a.Adapter == adapter && a.Active {
			return a, true
		}
	}
	return AccountView{}, false
}

// BestCodexAuth returns an accessToken and accountID for built-in websearch,
// preferring the active live Codex account and falling back to another non-lapsed vault account.
func (m *Manager) BestCodexAuth(ctx context.Context) (accessToken, accountID, email string, ok bool) {
	v := m.readVault()
	var liveID string
	var cacheHit bool
	m.withStateLock(func() {
		cacheHit = m.liveSyncTTL > 0 && !m.liveSyncedAt.IsZero() && time.Since(m.liveSyncedAt) < m.liveSyncTTL && m.cachedLiveIDs != nil
		if cacheHit {
			liveID = m.cachedLiveIDs[AdapterCodex]
		}
	})

	if !cacheHit {
		if drv, hasCodex := m.Driver(AdapterCodex); hasCodex {
			found, activeID := drv.ReadLive(ctx, m)
			for _, inc := range found {
				incID := inc.ID
				if incID == "" {
					incID = stableAccountID(inc.Adapter, inc.User)
				}
				if _, dismissed := v.DismissedLive[incID]; dismissed && findAccountIndex(v.Accounts, incID, inc.Adapter) < 0 {
					continue
				}
				var saved Account
				v.Accounts, saved, _, _ = upsertAccount(v.Accounts, inc)
				if activeID != "" && (inc.ID == activeID || saved.ID == activeID) {
					liveID = saved.ID
				}
			}
		}
	}

	tryAcc := func(a Account) (string, string, string, bool) {
		if a.Adapter != AdapterCodex || a.Lapsed != "" {
			return "", "", "", false
		}
		id, p, parsed := parseCodexAuth(a.Auth)
		if !parsed || strings.TrimSpace(p.Tokens.AccessToken) == "" {
			return "", "", "", false
		}
		return strings.TrimSpace(p.Tokens.AccessToken), strings.TrimSpace(id.AccountID), id.Email, true
	}

	for _, a := range v.Accounts {
		if a.ID == liveID {
			if tok, aid, em, ok := tryAcc(a); ok {
				return tok, aid, em, true
			}
		}
	}
	for _, a := range v.Accounts {
		if a.ID == liveID {
			continue
		}
		if tok, aid, em, ok := tryAcc(a); ok {
			return tok, aid, em, true
		}
	}
	return "", "", "", false
}

// PrepareProbeRuntime selects the best non-lapsed managed account in the vault for adapter
// (preferring the host-active account if present, else the first non-lapsed account)
// and materializes its isolated runtime environment for harness auth and model probing.
func (m *Manager) PrepareProbeRuntime(ctx context.Context, adapter string) (PreparedRuntime, bool, error) {
	if m == nil {
		return PreparedRuntime{}, false, nil
	}
	adp := strings.ToLower(strings.TrimSpace(adapter))
	drv, ok := m.Driver(adp)
	if !ok {
		return PreparedRuntime{}, false, nil
	}

	v := m.readVault()
	var activeID string
	m.withStateLock(func() { activeID = m.cachedLiveIDs[adp] })
	var selected *Account
	for i := range v.Accounts {
		a := &v.Accounts[i]
		if a.Adapter != adp || strings.TrimSpace(a.Lapsed) != "" || len(bytes.TrimSpace(a.Auth)) == 0 {
			continue
		}
		if isStaleDSHYAMLAccount(*a) || isStalePiOAuthProfile(*a) {
			continue
		}
		if a.ID == activeID {
			selected = a
			break
		}
		if selected == nil {
			selected = a
		}
	}
	if selected == nil {
		return PreparedRuntime{}, false, nil
	}
	acc := *selected
	profileDir := m.accountProfileDir(adp, acc.ID)

	prep, err := m.prepareAccountRuntimeForAccount(ctx, drv, adp, acc, profileDir)
	if err != nil {
		if errors.Is(err, errAccountUnavailable) {
			return PreparedRuntime{}, false, nil
		}
		return PreparedRuntime{}, false, err
	}
	return prep, true, nil
}
