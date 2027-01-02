package accounts

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/usage"
)

type quotaFlight struct {
	done chan struct{}
	view AccountView
	err  error
}

type quotaJob struct {
	*quotaFlight
	acc      Account
	origAuth json.RawMessage
	active   bool
	drv      AccountDriver
	q        AccountQuota
	lapsed   bool
	stale    bool
}

func (m *Manager) ProbeQuota(ctx context.Context, id string) (AccountView, error) {
	return m.ProbeQuotaWithOptions(ctx, id, true, 0)
}

func (m *Manager) ProbeQuotaWithOptions(ctx context.Context, id string, force bool, ttl time.Duration) (AccountView, error) {
	return m.probeAccounts(ctx, []string{id}, force, ttl)
}

func (m *Manager) ProbeBatch(ctx context.Context, ids []string, force bool, ttl time.Duration) {
	if len(ids) > 0 {
		_, _ = m.probeAccounts(ctx, ids, force, ttl)
	}
}

// Reserve all targets before starting network I/O. Only the owner of each
// flight commits its result, so overlapping batches can wait without deadlock.
func (m *Manager) probeAccounts(ctx context.Context, ids []string, force bool, ttl time.Duration) (AccountView, error) {
	if err := ctx.Err(); err != nil {
		return AccountView{}, err
	}
	if m.isClosed() {
		return AccountView{}, context.Canceled
	}
	results := m.probeAllDriversLive(ctx)

	var jobs []*quotaJob
	var waits []*quotaFlight
	var view AccountView
	var err error
	m.vaultMu.Lock()
	if m.isClosed() {
		m.vaultMu.Unlock()
		return AccountView{}, context.Canceled
	}
	v := m.readVaultLocked()
	live, switchEvents, changed := m.applyLiveProbeLocked(&v, results)
	if changed {
		_ = m.writeVaultLocked(v)
	}
	if m.probeInFlight == nil {
		m.probeInFlight = make(map[string]*quotaFlight)
	}
	for _, id := range ids {
		i := findAccountIndex(v.Accounts, id, "")
		if i < 0 {
			err = fmt.Errorf("未找到账号 %q", id)
			continue
		}
		acc := v.Accounts[i]
		if f := m.probeInFlight[acc.ID]; f != nil {
			waits = append(waits, f)
			continue
		}
		active := live[acc.Adapter] == acc.ID
		if q := m.quotaFor(acc.ID); !force && q.ReadAt != nil && time.Since(*q.ReadAt) < ttl {
			view = toAccountView(acc, active, q)
			continue
		}
		drv, ok := m.Driver(acc.Adapter)
		if !ok {
			err = fmt.Errorf("暂不支持查询 %s 额度", acc.Adapter)
			continue
		}
		f := &quotaFlight{done: make(chan struct{})}
		m.probeInFlight[acc.ID] = f
		jobs = append(jobs, &quotaJob{quotaFlight: f, acc: acc, origAuth: cloneRaw(acc.Auth), active: active, drv: drv})
	}
	if len(jobs) > 0 {
		m.bgWG.Add(1)
	}
	m.vaultMu.Unlock()
	m.notifySwitchEvents(switchEvents)
	if len(jobs) > 0 {
		for _, j := range jobs {
			waits = append(waits, j.quotaFlight)
		}
		go m.runQuotaJobs(ctx, jobs)
	}
	for _, f := range waits {
		select {
		case <-ctx.Done():
			return AccountView{}, ctx.Err()
		case <-f.done:
			view, err = f.view, f.err
		}
	}
	return view, err
}

// Each caller can leave independently. A shared probe follows manager lifecycle with its own deadline.
func (m *Manager) runQuotaJobs(parent context.Context, jobs []*quotaJob) {
	defer m.bgWG.Done()
	ctx, cancel := context.WithTimeout(m.backgroundCtx(), time.Minute)
	defer cancel()
	var wg sync.WaitGroup
	for _, j := range jobs {
		wg.Add(1)
		go func(job *quotaJob) {
			defer wg.Done()
			job.q, job.lapsed = job.drv.ProbeQuota(ctx, m, job.acc, job.active, time.Now().UTC())
		}(j)
	}
	wg.Wait()

	m.vaultMu.Lock()
	if m.isClosed() || ctx.Err() != nil {
		abortErr := ctx.Err()
		if abortErr == nil {
			abortErr = context.Canceled
		}
		for _, j := range jobs {
			j.err = abortErr
			delete(m.probeInFlight, j.acc.ID)
			close(j.done)
		}
		m.vaultMu.Unlock()
		return
	}
	v := m.readVaultLocked()
	updates := make(map[string]AccountQuota, len(jobs))
	for _, j := range jobs {
		if q, ok := m.applyQuotaJobResultLocked(&v, j); ok {
			updates[j.acc.ID] = q
		}
	}
	var writeErr error
	if len(updates) > 0 {
		m.setQuotas(updates)
		writeErr = m.writeVaultLocked(v)
	}
	observe := m.getQuotaObserver()
	for _, j := range jobs {
		if j.err == nil && !j.stale {
			j.err = writeErr
		}
		delete(m.probeInFlight, j.acc.ID)
	}
	m.vaultMu.Unlock()

	var committed []AccountView
	for _, j := range jobs {
		if j.err != nil || j.stale {
			continue
		}
		if len(j.q.UpdatedAuth) > 0 && j.active {
			_, _ = m.syncHostCredentialIfActive(ctx, j.drv, j.acc, j.origAuth, false)
		}
		raw := j.view
		raw.Quota = j.acc.LastQuota
		committed = append(committed, raw)
	}
	if observe != nil && len(committed) > 0 {
		observe(parent, committed)
	}
	for _, j := range jobs {
		close(j.done)
	}
}

func (m *Manager) applyQuotaJobResultLocked(v *VaultFile, j *quotaJob) (AccountQuota, bool) {
	i := findAccountIndex(v.Accounts, j.acc.ID, "")
	if i < 0 {
		j.err = fmt.Errorf("未找到账号 %q", j.acc.ID)
		return AccountQuota{}, false
	}
	// If the account's credential changed while this probe was in flight (e.g. concurrent
	// re-login or token rotation), discard the stale probe result instead of overwriting vault/host.
	if !jsonRawEqual(v.Accounts[i].Auth, j.acc.Auth) {
		j.stale = true
		j.q.UpdatedAuth = nil
		j.acc = v.Accounts[i]
		j.view = toAccountView(j.acc, j.active, m.quotaFor(j.acc.ID))
		return AccountQuota{}, false
	}
	acc, q, markLapsed := j.acc, j.q, j.lapsed
	now := time.Now().UTC()
	updatedAuth := q.UpdatedAuth
	q.UpdatedAuth = nil
	if len(bytes.TrimSpace(updatedAuth)) > 0 {
		v.Accounts[i].Auth = updatedAuth
		v.Accounts[i].UpdatedAt = now
	}
	if em := strings.TrimSpace(q.Email); em != "" && strings.Contains(em, "@") {
		if strings.TrimSpace(v.Accounts[i].Email) == "" {
			v.Accounts[i].Email = em
		}
		if strings.HasPrefix(v.Accounts[i].User, v.Accounts[i].Adapter+"-") {
			v.Accounts[i].User = em
		}
	}
	if markLapsed {
		v.Accounts[i].Lapsed = q.Error
	} else if q.Renewable {
		v.Accounts[i].Lapsed = ""
	} else if q.Error == "" {
		v.Accounts[i].Lapsed = ""
		if q.Plan != "" {
			v.Accounts[i].Plan = q.Plan
		}
		if q.Until != nil {
			v.Accounts[i].Until = q.Until
		}
	}
	if q.Error != "" && !markLapsed {
		if prev, had := m.lookupQuota(acc.ID); had && (len(prev.Windows) > 0 || prev.Balance != "") && len(q.Windows) == 0 {
			prev.Error = q.Error
			q = prev
		}
	}
	qPersist := q
	qPersist.UpdatedAuth = nil
	v.Accounts[i].LastQuota = &qPersist

	j.acc = v.Accounts[i]
	j.view = toAccountView(j.acc, j.active, q)
	return q, true
}

func (m *Manager) commitClaudeRateLimit(id string, liveAuth, liveProf []byte, info clowderruntime.ClaudeRateLimitInfo, now time.Time) {
	var acc Account
	var q AccountQuota
	var notify func(context.Context, []AccountView)
	var ok bool
	var err error
	m.vaultMu.Lock()
	v := m.readVaultLocked()
	i := findAccountIndex(v.Accounts, id, AdapterClaude)
	cached := m.cachedLiveID(AdapterClaude)
	if id != "" && i >= 0 && v.Accounts[i].Adapter == AdapterClaude && (cached == "" || cached == id) {
		if len(bytes.TrimSpace(liveAuth)) > 0 && !jsonRawEqual(v.Accounts[i].Auth, liveAuth) {
			v.Accounts[i].Auth = cloneRaw(liveAuth)
			v.Accounts[i].UpdatedAt = now
		}
		if len(bytes.TrimSpace(liveProf)) > 0 && !jsonRawEqual(v.Accounts[i].Profile, liveProf) {
			v.Accounts[i].Profile = cloneRaw(liveProf)
			v.Accounts[i].UpdatedAt = now
		}
		v.Accounts[i].Lapsed = ""
		q = m.quotaFor(id)
		var windows []usage.QuotaWindow
		for _, w := range q.Windows {
			windows = append(windows, usage.QuotaWindow{Name: w.Name, Group: w.Group, UsedPercent: w.UsedPercent, SpanSeconds: w.SpanSeconds, ResetsAt: w.ResetsAt, Display: w.Display})
		}
		q.Windows = convertUsageWindows(usage.MergeClaudeRateLimit(windows, info, now))
		if info.RateLimitType != "" {
			q.ReadAt = &now // without a reading, keep the old timestamp so the next probe is not delayed
		}
		q.Error = ""
		v.Accounts[i].LastQuota = &q
		m.setQuota(id, q)
		acc = v.Accounts[i]
		notify = m.getQuotaObserver()
		ok = true
	}
	if ok {
		err = m.writeVaultLocked(v)
	}
	m.vaultMu.Unlock()
	if ok && err == nil && notify != nil {
		sample := toAccountView(acc, true, q)
		sample.Quota = &q
		if info.RateLimitType == "" {
			sample.Quota = &AccountQuota{} // signals login recovery without recording the old reading as a new trend point
		}
		notify(context.Background(), []AccountView{sample})
	}
}

func (m *Manager) ProbeAll(ctx context.Context) ListSnapshot {
	snap := m.ListFresh(ctx)
	var ids []string
	for _, a := range snap.Accounts {
		if a.Lapsed == "" || a.Active {
			ids = append(ids, a.ID)
		}
	}
	m.ProbeBatch(ctx, ids, true, 0)
	var wg sync.WaitGroup
	for _, p := range snap.Providers {
		for _, k := range p.Keys {
			if !k.Active {
				continue
			}
			wg.Add(1)
			go func(pid, kid string) {
				defer wg.Done()
				_, _ = m.probeProviderKey(ctx, pid, kid, true)
			}(p.ID, k.ID)
		}
	}
	wg.Wait()
	return m.List(ctx)
}

// MaybeAutoSwitchForModel checks whether auto-switch is enabled for adapter and whether the active
// account's quota is exhausted (>= 100%), optionally scoping exhaustion checks to the matching
// model group (e.g. Antigravity Gemini vs Claude/GPT) and allowing reactive mid-turn 429 failures
// (force=true) to bypass the 2-minute quota cache TTL.
func (m *Manager) MaybeAutoSwitchForModel(ctx context.Context, adapter, modelHint string, force bool) (switchedTo *AccountView, switched bool) {
	active, switched, _ := m.MaybeAutoSwitchFromAccount(ctx, adapter, modelHint, "", force)
	return active, switched
}

func (m *Manager) liveViewLocked(v VaultFile, adapter, id string) AccountView {
	if i := findAccountIndex(v.Accounts, id, adapter); id != "" && i >= 0 {
		return toAccountView(v.Accounts[i], true, m.quotaFor(id))
	}
	return AccountView{}
}

// MaybeAutoSwitchFromAccount ignores late failures from an account already switched away.
func (m *Manager) MaybeAutoSwitchFromAccount(ctx context.Context, adapter, modelHint, failedAccountID string, force bool) (active *AccountView, switched, alreadySwitched bool) {
	adp := strings.ToLower(strings.TrimSpace(adapter))
	if _, ok := m.Driver(adp); !ok {
		return nil, false, false
	}
	effectiveModel := ResolveQuotaModel(adp, modelHint)

	if m.isClosed() {
		return nil, false, false
	}
	if !m.readVault().AutoSwitch[adp] {
		return nil, false, false
	}

	results := m.probeAllDriversLive(ctx)

	m.vaultMu.Lock()
	if m.isClosed() {
		m.vaultMu.Unlock()
		return nil, false, false
	}
	v := m.readVaultLocked()
	if !v.AutoSwitch[adp] {
		m.vaultMu.Unlock()
		return nil, false, false
	}
	liveIDs, switchEvents, changed := m.applyLiveProbeLocked(&v, results)
	if changed {
		_ = m.writeVaultLocked(v)
	}
	activeID := liveIDs[adp]
	if activeID == "" {
		m.vaultMu.Unlock()
		m.notifySwitchEvents(switchEvents)
		return nil, false, false
	}
	if failedAccountID != "" && activeID != failedAccountID {
		current := m.liveViewLocked(v, adp, activeID)
		m.vaultMu.Unlock()
		m.notifySwitchEvents(switchEvents)
		return &current, false, true
	}
	activeQuota := m.quotaFor(activeID)
	m.vaultMu.Unlock()
	m.notifySwitchEvents(switchEvents)

	now := time.Now().UTC()
	if !force {
		if activeQuota.ReadAt == nil || now.Sub(*activeQuota.ReadAt) > 2*time.Minute {
			if refreshed, err := m.ProbeQuotaWithOptions(ctx, activeID, false, 2*time.Minute); err == nil && refreshed.Quota != nil {
				activeQuota = *refreshed.Quota
			}
		}
		if !isQuotaExhaustedForModel(activeQuota, now, effectiveModel) {
			return nil, false, false
		}
	} else {
		_, _ = m.ProbeQuota(ctx, activeID)
	}

	var ids []string
	for _, c := range m.List(ctx).Accounts {
		if c.Adapter == adp && c.ID != activeID && c.InPool && c.Lapsed == "" {
			ids = append(ids, c.ID)
		}
	}
	m.ProbeBatch(ctx, ids, force, 3*time.Minute)
	type choice struct {
		id    string
		reset time.Time
	}
	var choices []choice
	var earliest time.Time
	now = time.Now()
	for _, c := range m.Snapshot().Accounts {
		if c.Adapter == adp && c.Active && c.ID != activeID {
			return &c, false, true
		}
		q := c.Quota
		if c.Adapter != adp || c.ID == activeID || !c.InPool || c.Lapsed != "" || q == nil || q.Error != "" || isQuotaExhaustedForModel(*q, now, effectiveModel) {
			continue
		}
		item := choice{id: c.ID}
		windows := MainQuotaWindows(*q, now)
		i, ok := windows[QuotaModelGroupKey(effectiveModel)]
		if !ok {
			i, ok = windows[""]
		}
		if ok {
			item.reset = *q.Windows[i].ResetsAt
			if earliest.IsZero() || item.reset.Before(earliest) {
				earliest = item.reset
			}
		}
		choices = append(choices, item)
	}
	sort.SliceStable(choices, func(i, j int) bool {
		a, b := choices[i].reset, choices[j].reset
		if a.IsZero() || b.IsZero() {
			return !a.IsZero()
		}
		return b.Sub(earliest) > time.Hour && a.Before(b)
	})
	for _, c := range choices {
		if target, changed, err := m.switchAccount(ctx, c.id, activeID); err == nil {
			if changed {
				return &target, false, true
			}
			applog.Warn("accounts", "autoswitch.ok", "adapter", adp, "from", applog.ShortID(activeID), "to", target.Alias)
			return &target, true, false
		}
	}
	return nil, false, false
}

// AgentQuotaStatus summarizes cached quota exhaustion for one agent without performing network I/O.
// ConfirmedHeadroom is true only when a non-error probe contains measurable numeric window(s)
// covering the agent's quota pool (never for display-only cards, probe errors, or partial pools).
type AgentQuotaStatus struct {
	Exhausted         bool
	ConfirmedHeadroom bool
	HasUsedPercent    bool
	UsedPercent       float64
	ResetAt           *time.Time
	ReadAt            *time.Time
}

func selectTargetAccount(matching []Account, accountID, liveID string) (Account, bool) {
	wantID := accountID
	if wantID == "" {
		wantID = liveID
	}
	if wantID != "" {
		for _, acc := range matching {
			if acc.ID == wantID {
				return acc, true
			}
		}
		return Account{}, false
	}
	var sole Account
	n := 0
	for _, acc := range matching {
		if strings.TrimSpace(acc.Lapsed) == "" {
			sole, n = acc, n+1
		}
	}
	return sole, n == 1
}

// CheckAgentQuotaStatus evaluates cached account quota for an agent (bound or active default)
// scoped to the agent's model group. It never performs network or live-credential disk probes.
func (m *Manager) CheckAgentQuotaStatus(adapter, accountID, model string, now time.Time) AgentQuotaStatus {
	return m.checkAgentQuotaStatus(adapter, accountID, model, now, true)
}

// CheckPinnedAccountQuotaStatus evaluates cached quota strictly for the target account
// (bound accountID, or the host's currently active account when accountID is empty) without
// counting headroom from other pool accounts via host auto-switch.
func (m *Manager) CheckPinnedAccountQuotaStatus(adapter, accountID, model string, now time.Time) AgentQuotaStatus {
	return m.checkAgentQuotaStatus(adapter, accountID, model, now, false)
}

func (m *Manager) checkAgentQuotaStatus(adapter, accountID, model string, now time.Time, allowAutoSwitch bool) AgentQuotaStatus {
	adp := strings.ToLower(strings.TrimSpace(adapter))
	if adp == "" {
		return AgentQuotaStatus{}
	}
	effectiveModel := ResolveQuotaModel(adp, model)
	return m.checkAgentQuotaGroupStatus(adp, accountID, QuotaModelGroupKey(effectiveModel), now, allowAutoSwitch)
}

// CheckAgentQuotaGroupStatus evaluates cached account quota for an already-resolved modelGroup
// (empty string means unscoped across all quota pools for adapter).
func (m *Manager) CheckAgentQuotaGroupStatus(adapter, accountID, modelGroup string, now time.Time) AgentQuotaStatus {
	return m.checkAgentQuotaGroupStatus(adapter, accountID, modelGroup, now, true)
}

func (m *Manager) checkAgentQuotaGroupStatus(adapter, accountID, modelGroup string, now time.Time, allowAutoSwitch bool) AgentQuotaStatus {
	if m == nil {
		return AgentQuotaStatus{}
	}
	adp := strings.ToLower(strings.TrimSpace(adapter))
	accID := strings.TrimSpace(accountID)
	if adp == "" {
		return AgentQuotaStatus{}
	}
	if accID != "" {
		if _, _, isProv := parseProviderBindingID(accID); isProv {
			return AgentQuotaStatus{}
		}
	}

	v := m.readVault()
	autoSwitch := v.AutoSwitch[adp]
	var matching []Account
	for _, acc := range v.Accounts {
		if acc.Adapter != adp || isStaleDSHYAMLAccount(acc) {
			continue
		}
		matching = append(matching, acc)
	}
	liveID, quotas, closed := m.snapshotAdapterQuotas(adp, matching)
	if closed {
		return AgentQuotaStatus{}
	}

	target, ok := selectTargetAccount(matching, accID, liveID)
	if !ok {
		return AgentQuotaStatus{}
	}
	q, hasQ := quotas[target.ID]
	if !hasQ {
		return AgentQuotaStatus{}
	}
	exhausted, resetAt, confirmed, hasUsed, maxUsed := assessQuotaForGroup(adp, q, now, modelGroup)
	if accID != "" || !exhausted {
		return AgentQuotaStatus{
			Exhausted: exhausted, ConfirmedHeadroom: confirmed,
			HasUsedPercent: hasUsed, UsedPercent: maxUsed,
			ResetAt: resetAt, ReadAt: q.ReadAt,
		}
	}
	// If auto-switch is enabled (single-route host switching) and another healthy in-pool account
	// has headroom (or unknown quota), the agent will automatically rotate before running and should
	// not be flagged exhausted. Multi-route evaluation sets allowAutoSwitch=false so unbound routes
	// match the exact host active account that prepareIsolatedRouteBinding will run.
	if allowAutoSwitch && autoSwitch {
		for _, cand := range matching {
			if cand.ID == target.ID || !cand.InPool || strings.TrimSpace(cand.Lapsed) != "" {
				continue
			}
			candQ, hasCandQ := quotas[cand.ID]
			if !hasCandQ {
				return AgentQuotaStatus{}
			}
			candEx, _, candConf, candHasUsed, candMaxUsed := assessQuotaForGroup(adp, candQ, now, modelGroup)
			if !candEx && candQ.Error == "" {
				return AgentQuotaStatus{
					ConfirmedHeadroom: candConf,
					HasUsedPercent:    candHasUsed,
					UsedPercent:       candMaxUsed,
					ReadAt:            candQ.ReadAt,
				}
			}
		}
	}
	return AgentQuotaStatus{
		Exhausted: true, HasUsedPercent: hasUsed, UsedPercent: maxUsed,
		ResetAt: resetAt, ReadAt: q.ReadAt,
	}
}

// IsPiGoogleAIUltraAccount reports whether a Pi account represents a Google AI Ultra
// OAuth subscription (which has an authoritative quota endpoint, unlike Pi BYOK profiles).
func IsPiGoogleAIUltraAccount(plan, quotaPlan, user string) bool {
	return strings.EqualFold(strings.TrimSpace(plan), "Ultra") ||
		strings.EqualFold(strings.TrimSpace(quotaPlan), "Ultra") ||
		strings.Contains(strings.ToLower(strings.TrimSpace(user)), "google-ai-ultra")
}

// AccountHasAuthoritativeQuota reports whether (adapter, accountID) has an authoritative
// subscription quota probe (provider keys and non-Ultra Pi BYOK profiles return false).
func (m *Manager) AccountHasAuthoritativeQuota(adapter, accountID string) bool {
	adp, accID := strings.ToLower(strings.TrimSpace(adapter)), strings.TrimSpace(accountID)
	if adp == "" {
		return false
	}
	if _, _, isProv := parseProviderBindingID(accID); isProv {
		return false
	}
	if adp == AdapterPi {
		if m == nil {
			return false
		}
		var piAccs []Account
		for _, acc := range m.readVault().Accounts {
			if acc.Adapter == AdapterPi {
				piAccs = append(piAccs, acc)
			}
		}
		liveID, quotas, _ := m.snapshotAdapterQuotas(AdapterPi, piAccs)
		target, ok := selectTargetAccount(piAccs, accID, liveID)
		if !ok {
			return false
		}
		return IsPiGoogleAIUltraAccount(target.Plan, quotas[target.ID].Plan, target.User)
	}
	if m != nil {
		if drv, ok := m.Driver(adp); ok {
			if spec, specOK := clowderruntime.FindSpec(adp); specOK {
				return drv.Capability(spec, true).SupportsQuota
			}
		}
	}
	return usage.SupportsDirectQuota(adp)
}

// ResolveQuotaModel returns model when explicitly configured, or falls back to the
// adapter's primary fallback model from runtime.FindSpec so multi-pool adapters
// (e.g. Antigravity) scope default-model quota checks to the pool their default model runs on.
func ResolveQuotaModel(adapter, model string) string {
	if m := strings.TrimSpace(model); m != "" {
		return m
	}
	return clowderruntime.FallbackDefaultModel(adapter)
}

// QuotaModelGroupKey normalizes a model or quota window group name into its shared quota bucket key
// when an adapter partitions subscription quotas across model families (e.g. Antigravity Gemini vs Claude/GPT).
func QuotaModelGroupKey(model string) string {
	m := strings.ToLower(strings.TrimSpace(model))
	if m == "" {
		return ""
	}
	if strings.Contains(m, "gemini") {
		return "gemini"
	}
	if strings.Contains(m, "claude") || strings.Contains(m, "opus") || strings.Contains(m, "sonnet") || strings.Contains(m, "haiku") || strings.Contains(m, "gpt") {
		return "claude_gpt"
	}
	return ""
}

// MainQuotaWindows returns the first longest live numeric window per model pool.
// A short exhausted window still disqualifies that pool.
func MainQuotaWindows(q AccountQuota, now time.Time) map[string]int {
	main := map[string]int{}
	for i, w := range q.Windows {
		if w.Display != "" || w.ResetsAt == nil || !w.ResetsAt.After(now) || w.SpanSeconds < 7*86400 {
			continue
		}
		key := QuotaModelGroupKey(w.Group)
		if prev, ok := main[key]; !ok || w.SpanSeconds > q.Windows[prev].SpanSeconds {
			main[key] = i
		}
	}
	for key := range main {
		if exhausted, _, _, _, _ := assessQuotaForGroup("", q, now, key); exhausted {
			delete(main, key)
		}
	}
	return main
}

func isQuotaExhaustedForModel(q AccountQuota, now time.Time, modelHint string) bool {
	exhausted, _, _, _, _ := assessQuotaForGroup("", q, now, QuotaModelGroupKey(modelHint))
	return exhausted
}

func assessQuotaForGroup(adapter string, q AccountQuota, now time.Time, modelGroup string) (exhausted bool, latestReset *time.Time, confirmedHeadroom bool, hasUsed bool, maxUsed float64) {
	matchedAnyGroup := false
	if modelGroup != "" {
		for _, w := range q.Windows {
			if QuotaModelGroupKey(w.Group) == modelGroup {
				matchedAnyGroup = true
				break
			}
		}
	}
	exhausted = q.Held
	if q.Held {
		hasUsed, maxUsed = true, 100
	}
	measurableInScope, sawStaleExhausted := 0, false
	for _, w := range q.Windows {
		winGroup := QuotaModelGroupKey(w.Group)
		if modelGroup != "" && winGroup != modelGroup && (winGroup != "" || (matchedAnyGroup && strings.TrimSpace(w.Group) != "")) {
			continue
		}
		if w.Display != "" && w.UsedPercent == 0 {
			continue
		}
		if w.ResetsAt != nil && !w.ResetsAt.After(now) {
			if w.UsedPercent >= 99.5 {
				sawStaleExhausted = true
			}
			continue
		}
		measurableInScope++
		if !hasUsed || w.UsedPercent > maxUsed {
			hasUsed = true
			maxUsed = w.UsedPercent
		}
		if w.UsedPercent >= 99.5 {
			exhausted = true
			if w.ResetsAt != nil {
				cp := w.ResetsAt.UTC()
				if latestReset == nil || cp.After(*latestReset) {
					latestReset = &cp
				}
			}
		}
	}
	confirmedHeadroom = !exhausted && !sawStaleExhausted && q.ReadAt != nil && strings.TrimSpace(q.Error) == "" &&
		(measurableInScope > 0 || (adapter == AdapterDeepSeek && strings.TrimSpace(q.Balance) != ""))
	return exhausted, latestReset, confirmedHeadroom, hasUsed, maxUsed
}
