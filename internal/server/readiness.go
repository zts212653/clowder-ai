package server

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"github.com/meow-club/clowder-ai-air/internal/usage"
)

const (
	defaultRuntimeQuotaCooldown = 30 * time.Minute
	// unverifiableQuotaBackoffWindow controls how long consecutive runtime quota errors
	// on probe-less adapters (e.g. delegated/plugin CLIs) escalate their short cooldown
	// before resetting back to the initial probe window.
	unverifiableQuotaBackoffWindow = 15 * time.Minute
)

var defaultUnverifiableQuotaBackoff = []time.Duration{
	60 * time.Second,
	3 * time.Minute,
	10 * time.Minute,
}

type agentAuthFailureKey struct {
	adapter   string
	accountID string
	memberID  string
	provider  string
}

type agentQuotaFailureKey struct {
	adapter    string
	accountID  string
	modelGroup string
	memberID   string
	provider   string
}

type agentQuotaExhaustion struct {
	recordedAt  time.Time
	expiresAt   time.Time
	resetAt     *time.Time
	consecutive int
	provisional bool
}

func makeAuthFailureKey(adapter, accountID string) agentAuthFailureKey {
	return agentAuthFailureKey{
		adapter:   strings.ToLower(strings.TrimSpace(adapter)),
		accountID: strings.TrimSpace(accountID),
	}
}

func memberFailureKey(a store.Agent) agentAuthFailureKey {
	k := makeAuthFailureKey(a.Adapter, a.AccountID)
	if k.adapter == "deepseek" && k.accountID == "" {
		k.memberID = a.ID
		k.provider = runtime.DSHModelTupleProvider(a.Model)
	}
	return k
}

func resolveAgentQuotaModel(adapter, model string, harnessMap map[string]runtime.DetectedHarness) string {
	adp := strings.ToLower(strings.TrimSpace(adapter))
	if h, ok := harnessMap[adp]; ok {
		res := h.ResolveEffectiveModel(model)
		if res.Option != nil {
			if rm := strings.TrimSpace(res.Option.ResolvedModel); rm != "" {
				return rm
			}
			if id := strings.TrimSpace(res.Option.ID); id != "" {
				return id
			}
		}
		if res.CanonicalID != "" {
			return res.CanonicalID
		}
	}
	return accounts.ResolveQuotaModel(adp, model)
}

func (s *Server) resolveAgentQuotaModel(a store.Agent) string {
	var harnessMap map[string]runtime.DetectedHarness
	if s != nil {
		harnessMap = s.snapshotHarnessesMap()
	}
	return resolveAgentQuotaModel(a.Adapter, a.Model, harnessMap)
}

func isExternalProvider(adapter, provider string) bool {
	p := strings.ToLower(strings.TrimSpace(provider))
	if p == "" {
		return false
	}
	return (adapter == accounts.AdapterDeepSeek && p != "deepseek-official") ||
		(adapter == accounts.AdapterPi && p != "google-ai-ultra")
}

func externalModelProvider(adapter, effectiveModel string) string {
	switch adapter {
	case accounts.AdapterDeepSeek:
		if p := runtime.DSHModelTupleProvider(effectiveModel); isExternalProvider(adapter, p) {
			return strings.TrimSpace(p)
		}
	case accounts.AdapterPi:
		if prov, _, ok := strings.Cut(strings.TrimSpace(effectiveModel), "/"); ok && isExternalProvider(adapter, prov) {
			return strings.ToLower(strings.TrimSpace(prov))
		}
	}
	return ""
}

func agentUsesNativeSubscriptionQuota(a store.Agent, effectiveModel string) bool {
	accID := strings.TrimSpace(a.AccountID)
	if strings.HasPrefix(accID, accounts.ProviderKeyBindingPrefix) {
		return false
	}
	adp := strings.ToLower(strings.TrimSpace(a.Adapter))
	if adp == accounts.AdapterDeepSeek && accID != "" {
		return true
	}
	return externalModelProvider(adp, effectiveModel) == ""
}

func memberQuotaFailureKey(a store.Agent) agentQuotaFailureKey {
	return memberQuotaFailureKeyForModel(a, accounts.ResolveQuotaModel(a.Adapter, a.Model))
}

func memberQuotaFailureKeyForModel(a store.Agent, effectiveModel string) agentQuotaFailureKey {
	adp := strings.ToLower(strings.TrimSpace(a.Adapter))
	k := agentQuotaFailureKey{
		adapter:   adp,
		accountID: strings.TrimSpace(a.AccountID),
	}
	if adp == accounts.AdapterAntigravity {
		k.modelGroup = accounts.QuotaModelGroupKey(effectiveModel)
	}
	if adp == accounts.AdapterDeepSeek && k.accountID == "" {
		k.memberID = a.ID
		k.provider = runtime.DSHModelTupleProvider(effectiveModel)
	} else if adp == accounts.AdapterPi {
		k.provider = externalModelProvider(adp, effectiveModel)
	}
	if k.modelGroup == "" && (!usage.SupportsDirectQuota(adp) || strings.HasPrefix(k.accountID, accounts.ProviderKeyBindingPrefix) || isExternalProvider(adp, k.provider)) {
		k.modelGroup = strings.ToLower(strings.TrimSpace(effectiveModel))
	}
	return k
}

func isBuiltinAdapter(adapter string) bool {
	_, ok := runtime.FindSpec(adapter)
	return ok
}

// EvaluateAgentsReadiness annotates resolved agents with runtime readiness metadata
// (`RuntimeUnavailable` / `RuntimeUnavailableReason`).
// Policy: conservatively keep `unknown` states callable (e.g. offline/probe timeout/unwarmed cache),
// and mark an agent unavailable only when all routes are confirmed missing, logged out / missing API key,
// vault-lapsed, or hit a confirmed runtime auth failure. Multi-route agents stay callable whenever
// at least one route is ready and not quota-exhausted.
func (s *Server) EvaluateAgentsReadiness(ctx context.Context, agents []store.Agent) []store.Agent {
	if s == nil || len(agents) == 0 {
		return agents
	}
	env := s.snapshotRouteEvalEnv(ctx, time.Now().UTC())

	out := make([]store.Agent, len(agents))
	for i, a := range agents {
		if routes := a.EffectiveRoutes(); len(routes) > 1 {
			out[i] = s.evaluateMultiRouteReadiness(a, routes, env)
			continue
		}
		evaluated := s.evaluateSingleAgentReadinessWithHostAuth(a, env.loc, env.harnessMap, env.hostLoggedOut, env.failures)
		if !evaluated.RuntimeUnavailable {
			evaluated, _, _ = s.evaluateSingleAgentQuota(evaluated, env.loc, env.now, env.harnessMap, env.quotaExhaustions, true)
		}
		out[i] = evaluated
	}
	return out
}

func (s *Server) snapshotQuotaExhaustions(now time.Time) map[agentQuotaFailureKey]agentQuotaExhaustion {
	s.harnessState.quotaExhaustedMu.RLock()
	defer s.harnessState.quotaExhaustedMu.RUnlock()
	if len(s.harnessState.quotaExhaustions) == 0 {
		return nil
	}
	m := make(map[agentQuotaFailureKey]agentQuotaExhaustion, len(s.harnessState.quotaExhaustions))
	for k, v := range s.harnessState.quotaExhaustions {
		if now.Before(v.expiresAt) {
			m[k] = v
		}
	}
	return m
}

func (s *Server) evaluateSingleAgentQuota(
	a store.Agent,
	loc i18n.Locale,
	now time.Time,
	harnessMap map[string]runtime.DetectedHarness,
	runtimeExhaustions map[agentQuotaFailureKey]agentQuotaExhaustion,
	allowAutoSwitch bool,
) (store.Agent, bool, float64) {
	a.QuotaExhausted = false
	a.QuotaResetAt = nil
	a.QuotaExhaustedReason = ""

	adapter := strings.ToLower(strings.TrimSpace(a.Adapter))
	if !isBuiltinAdapter(adapter) {
		return a, false, 0
	}
	effectiveModel := resolveAgentQuotaModel(adapter, a.Model, harnessMap)

	var accountStatus accounts.AgentQuotaStatus
	if s.accountsManager() != nil && agentUsesNativeSubscriptionQuota(a, effectiveModel) {
		if allowAutoSwitch {
			accountStatus = s.accountsManager().CheckAgentQuotaStatus(adapter, a.AccountID, effectiveModel, now)
		} else {
			accountStatus = s.accountsManager().CheckPinnedAccountQuotaStatus(adapter, a.AccountID, effectiveModel, now)
		}
		if accountStatus.Exhausted {
			a.QuotaExhausted = true
			a.QuotaResetAt = accountStatus.ResetAt
			a.QuotaExhaustedReason = formatQuotaExhaustedReason(loc, accountStatus.ResetAt, now)
			return a, accountStatus.HasUsedPercent, accountStatus.UsedPercent
		}
	}

	if rec, ok := runtimeExhaustions[memberQuotaFailureKeyForModel(a, effectiveModel)]; ok && now.Before(rec.expiresAt) {
		// If a fresh account quota probe taken AFTER the runtime failure authoritatively confirms headroom,
		// prefer the fresher authoritative probe over the stale cooldown record.
		if accountStatus.ConfirmedHeadroom && accountStatus.ReadAt != nil && accountStatus.ReadAt.After(rec.recordedAt) {
			return a, accountStatus.HasUsedPercent, accountStatus.UsedPercent
		}
		a.QuotaExhausted = true
		a.QuotaResetAt = rec.resetAt
		if rec.provisional {
			exp := rec.expiresAt
			a.QuotaResetAt = &exp
			a.QuotaExhaustedReason = formatProvisionalQuotaReason(loc, &exp, now)
		} else {
			a.QuotaExhaustedReason = formatQuotaExhaustedReason(loc, rec.resetAt, now)
		}
		return a, true, 100
	}
	return a, accountStatus.HasUsedPercent, accountStatus.UsedPercent
}

func formatQuotaResetClock(resetAt time.Time, now time.Time) string {
	localNow := now.Local()
	localReset := resetAt.Local()
	if localReset.Year() == localNow.Year() && localReset.YearDay() == localNow.YearDay() {
		return localReset.Format("15:04")
	}
	return localReset.Format("01-02 15:04")
}

func formatQuotaExhaustedReason(loc i18n.Locale, resetAt *time.Time, now time.Time) string {
	if resetAt != nil && resetAt.After(now) {
		ts := formatQuotaResetClock(*resetAt, now)
		if i18n.IsEnglish(loc) {
			return fmt.Sprintf("Quota exhausted (resets ~%s)", ts)
		}
		return fmt.Sprintf("额度已耗尽（预计 %s 恢复）", ts)
	}
	return i18n.Pick(loc, "额度已耗尽", "Quota exhausted")
}

func formatProvisionalQuotaReason(loc i18n.Locale, resumeAt *time.Time, now time.Time) string {
	if resumeAt != nil && resumeAt.After(now) {
		ts := formatQuotaResetClock(*resumeAt, now)
		if i18n.IsEnglish(loc) {
			return fmt.Sprintf("Quota temporarily limited (auto-resumes ~%s)", ts)
		}
		return fmt.Sprintf("额度暂时受限（约 %s 自动恢复）", ts)
	}
	return i18n.Pick(loc, "额度暂时受限，稍后自动恢复", "Quota temporarily limited; auto-resuming shortly")
}

func (s *Server) snapshotHarnessesMap() map[string]runtime.DetectedHarness {
	m, _ := s.snapshotHarnessesAndHostAuth()
	return m
}

func (s *Server) snapshotHarnessesAndHostAuth() (map[string]runtime.DetectedHarness, map[string]string) {
	s.harnessState.mu.Lock()
	defer s.harnessState.mu.Unlock()
	var m map[string]runtime.DetectedHarness
	if len(s.harnessState.cache) > 0 {
		m = make(map[string]runtime.DetectedHarness, len(s.harnessState.cache))
		for _, h := range s.harnessState.cache {
			m[strings.ToLower(strings.TrimSpace(h.ID))] = h
		}
	}
	var hostOut map[string]string
	if len(s.harnessState.hostLoggedOutDetail) > 0 {
		hostOut = make(map[string]string, len(s.harnessState.hostLoggedOutDetail))
		for k, v := range s.harnessState.hostLoggedOutDetail {
			hostOut[k] = v
		}
	}
	return m, hostOut
}

func (s *Server) snapshotAuthFailures() map[agentAuthFailureKey]string {
	s.harnessState.authFailureMu.RLock()
	defer s.harnessState.authFailureMu.RUnlock()
	if len(s.harnessState.authFailures) == 0 {
		return nil
	}
	m := make(map[agentAuthFailureKey]string, len(s.harnessState.authFailures))
	for k, v := range s.harnessState.authFailures {
		m[k] = v
	}
	return m
}

func (s *Server) evaluateSingleAgentReadiness(
	a store.Agent,
	loc i18n.Locale,
	harnessMap map[string]runtime.DetectedHarness,
	failures map[agentAuthFailureKey]string,
) store.Agent {
	return s.evaluateSingleAgentReadinessWithHostAuth(a, loc, harnessMap, nil, failures)
}

func (s *Server) evaluateSingleAgentReadinessWithHostAuth(
	a store.Agent,
	loc i18n.Locale,
	harnessMap map[string]runtime.DetectedHarness,
	hostLoggedOut map[string]string,
	failures map[agentAuthFailureKey]string,
) store.Agent {
	a.RuntimeUnavailable = false
	a.RuntimeUnavailableReason = ""
	adapter := strings.ToLower(strings.TrimSpace(a.Adapter))
	if !isBuiltinAdapter(adapter) {
		return a
	}
	if harnessMap != nil {
		if h, ok := harnessMap[adapter]; ok && !h.Installed {
			a.RuntimeUnavailable = true
			a.RuntimeUnavailableReason = i18n.Pick(loc, "CLI 未安装", "CLI not installed")
			return a
		}
	}

	// Explicit account / API provider key binding overrides host default login state.
	if strings.TrimSpace(a.AccountID) != "" {
		if s.accountsManager() != nil {
			if st := s.accountsManager().CheckAgentAccountReadiness(adapter, a.AccountID); st.ExplicitlyInvalid {
				a.RuntimeUnavailable = true
				a.RuntimeUnavailableReason = st.Reason
				return a
			}
		}
		if reason, failed := failures[makeAuthFailureKey(adapter, a.AccountID)]; failed {
			a.RuntimeUnavailable = true
			a.RuntimeUnavailableReason = reason
		}
		return a
	}

	// Default (unbound) member: consult host CLI auth probe (including when a managed
	// vault account supplied harness models while the host itself remains logged out),
	// vault lapsed state, and live turn auth failures.
	if harnessMap != nil {
		if h, ok := harnessMap[adapter]; ok && h.AuthStatus == runtime.AuthStateLoggedOut {
			reason := strings.TrimSpace(h.AuthDetail)
			if reason == "" {
				reason = i18n.Pick(loc, "未登录或未配置有效凭证", "Not signed in or missing valid credentials")
			}
			a.RuntimeUnavailable = true
			a.RuntimeUnavailableReason = reason
			return a
		}
	}
	if detail, hostOut := hostLoggedOut[adapter]; hostOut {
		reason := strings.TrimSpace(detail)
		if reason == "" {
			reason = i18n.Pick(loc, "未登录或未配置有效凭证", "Not signed in or missing valid credentials")
		}
		a.RuntimeUnavailable = true
		a.RuntimeUnavailableReason = reason
		return a
	}
	h := harnessMap[adapter]
	providerReady := h.AuthStatus == runtime.AuthStateLoggedIn && strings.TrimSpace(h.AuthProvider) != ""
	if s.accountsManager() != nil && !providerReady {
		if st := s.accountsManager().CheckAgentAccountReadiness(adapter, ""); st.ExplicitlyInvalid {
			a.RuntimeUnavailable = true
			a.RuntimeUnavailableReason = st.Reason
			return a
		}
	}
	if reason, failed := failures[memberFailureKey(a)]; failed {
		a.RuntimeUnavailable = true
		a.RuntimeUnavailableReason = reason
	}
	return a
}

// ReportAgentAuthFailure records a confirmed runtime auth/missing-key failure for an agent
// and immediately broadcasts updated agent readiness over SSE.
func (s *Server) ReportAgentAuthFailure(agent store.Agent, reason string) {
	if s == nil {
		return
	}
	adapter := strings.ToLower(strings.TrimSpace(agent.Adapter))
	if !isBuiltinAdapter(adapter) {
		return
	}
	reason = strings.TrimSpace(reason)
	if reason == "" {
		loc := i18n.LocaleZhCN
		if s.store != nil {
			loc = s.store.GetResolvedLocale(context.Background())
		}
		reason = i18n.Pick(loc, "未登录或凭证无效", "Not signed in or invalid credentials")
	}
	key := memberFailureKey(agent)
	s.harnessState.authFailureMu.Lock()
	if s.harnessState.authFailures == nil {
		s.harnessState.authFailures = map[agentAuthFailureKey]string{}
	}
	prev, existed := s.harnessState.authFailures[key]
	s.harnessState.authFailures[key] = reason
	s.harnessState.authFailureMu.Unlock()

	if !existed || prev != reason {
		s.publishAgentsChanged(context.Background(), nil)
	}
}

// ClearAgentAuthFailure removes any recorded runtime auth failure for an agent after a successful turn.
func (s *Server) ClearAgentAuthFailure(agent store.Agent) {
	if s == nil {
		return
	}
	key := memberFailureKey(agent)
	s.harnessState.authFailureMu.Lock()
	_, existed := s.harnessState.authFailures[key]
	if existed {
		delete(s.harnessState.authFailures, key)
	}
	s.harnessState.authFailureMu.Unlock()

	if existed {
		s.publishAgentsChanged(context.Background(), nil)
	}
}

// ClearAdapterAuthFailures drops runtime auth failures for an adapter (or all adapters when empty)
// after credentials, accounts, or API providers change.
func (s *Server) ClearAdapterAuthFailures(adapter string) bool {
	return s.clearAuthFailures(adapter, "")
}

// ClearAccountAuthFailure drops runtime auth failure state for a single bound account only.
func (s *Server) ClearAccountAuthFailure(adapter, accountID string) bool {
	return s.clearAuthFailures(adapter, accountID)
}

func (s *Server) clearAuthFailures(adapter, accountID string) bool {
	if s == nil {
		return false
	}
	needle := strings.ToLower(strings.TrimSpace(adapter))
	acct := strings.TrimSpace(accountID)
	s.harnessState.authFailureMu.Lock()
	changed := false
	for k := range s.harnessState.authFailures {
		if (needle == "" || k.adapter == needle) && (acct == "" || k.accountID == acct) {
			delete(s.harnessState.authFailures, k)
			changed = true
		}
	}
	s.harnessState.authFailureMu.Unlock()
	return changed
}

func (s *Server) agentSupportsQuotaProbe(agent store.Agent) bool {
	if !agentUsesNativeSubscriptionQuota(agent, s.resolveAgentQuotaModel(agent)) {
		return false
	}
	if s != nil && s.accountsManager() != nil {
		return s.accountsManager().AccountHasAuthoritativeQuota(agent.Adapter, agent.AccountID)
	}
	return usage.SupportsDirectQuota(agent.Adapter)
}

func (s *Server) unverifiableQuotaCooldownLocked(consecutive int) time.Duration {
	schedule := s.harnessState.provisionalQuotaBackoff
	if len(schedule) == 0 {
		schedule = defaultUnverifiableQuotaBackoff
	}
	idx := consecutive - 1
	if idx < 0 {
		idx = 0
	}
	if idx >= len(schedule) {
		idx = len(schedule) - 1
	}
	return schedule[idx]
}

func (s *Server) scheduleQuotaCooldownExpiry(key agentQuotaFailureKey, recordedAt time.Time, delay time.Duration) {
	if s == nil || delay <= 0 {
		return
	}
	s.goBackground(false, func(lifeCtx context.Context) {
		wait := delay
		for {
			timer := time.NewTimer(wait)
			select {
			case <-timer.C:
			case <-lifeCtx.Done():
				timer.Stop()
				return
			}
			now := time.Now().UTC()
			var remaining time.Duration
			shouldBroadcast := false
			s.harnessState.quotaExhaustedMu.RLock()
			if rec, ok := s.harnessState.quotaExhaustions[key]; ok && rec.recordedAt.Equal(recordedAt) {
				if now.Before(rec.expiresAt) {
					remaining = rec.expiresAt.Sub(now)
				} else {
					shouldBroadcast = true
				}
			}
			s.harnessState.quotaExhaustedMu.RUnlock()
			if remaining > 0 {
				wait = remaining
				continue
			}
			if shouldBroadcast {
				s.publishAgentsChanged(lifeCtx, nil)
			}
			return
		}
	})
}

// ReportAgentQuotaExhausted records a confirmed runtime quota-exhaustion failure for an agent.
// Adapters with authoritative quota probes trigger a non-blocking background refresh so real
// reset times or remaining headroom quickly reconcile the cooldown. Probe-less adapters (such
// as delegated/plugin CLIs without a quota API) use short progressive provisional cooldowns
// with automatic expiry broadcast so transient concurrency errors never deadlock delegation
// for 30 minutes.
func (s *Server) ReportAgentQuotaExhausted(agent store.Agent, errText string) {
	if s == nil {
		return
	}
	adapter := strings.ToLower(strings.TrimSpace(agent.Adapter))
	if !isBuiltinAdapter(adapter) {
		return
	}
	now := time.Now().UTC()
	hasProbe := s.agentSupportsQuotaProbe(agent)
	effectiveModel := s.resolveAgentQuotaModel(agent)

	var resetAt *time.Time
	expiresAt := now.Add(defaultRuntimeQuotaCooldown)
	if hasProbe && s.accountsManager() != nil {
		st := s.accountsManager().CheckAgentQuotaStatus(adapter, agent.AccountID, effectiveModel, now)
		if st.ResetAt != nil && st.ResetAt.After(now) {
			cp := st.ResetAt.UTC()
			resetAt = &cp
			expiresAt = cp
		}
	}
	parsedDur, hasParsedReset := engine.ParseQuotaResetDuration(errText)
	if hasParsedReset {
		parsed := now.Add(parsedDur).UTC()
		if resetAt == nil || parsed.After(*resetAt) {
			resetAt = &parsed
			expiresAt = parsed
		}
	}

	key := memberQuotaFailureKeyForModel(agent, effectiveModel)
	var scheduleExpiry time.Duration
	s.harnessState.quotaExhaustedMu.Lock()
	if s.harnessState.quotaExhaustions == nil {
		s.harnessState.quotaExhaustions = map[agentQuotaFailureKey]agentQuotaExhaustion{}
	}
	prev, existed := s.harnessState.quotaExhaustions[key]
	rec := agentQuotaExhaustion{
		recordedAt: now,
		expiresAt:  expiresAt,
		resetAt:    resetAt,
	}
	if !hasProbe {
		if hasParsedReset {
			scheduleExpiry = parsedDur
		} else {
			consecutive := 1
			if existed && prev.provisional && now.Sub(prev.recordedAt) <= unverifiableQuotaBackoffWindow {
				consecutive = prev.consecutive + 1
			}
			cooldown := s.unverifiableQuotaCooldownLocked(consecutive)
			exp := now.Add(cooldown)
			rec.expiresAt = exp
			rec.resetAt = &exp
			rec.consecutive = consecutive
			rec.provisional = true
			scheduleExpiry = cooldown
		}
	}
	s.harnessState.quotaExhaustions[key] = rec
	s.harnessState.quotaExhaustedMu.Unlock()

	if hasProbe && s.quotas != nil {
		s.quotas.TriggerBackgroundRefresh(adapter, true)
	}
	if scheduleExpiry > 0 {
		s.scheduleQuotaCooldownExpiry(key, now, scheduleExpiry)
	}
	if !existed || !prev.expiresAt.Equal(rec.expiresAt) || prev.provisional != rec.provisional {
		s.publishAgentsChanged(context.Background(), nil)
	}
}

// ClearAgentQuotaExhausted removes any recorded runtime quota exhaustion for an agent after a successful turn.
func (s *Server) ClearAgentQuotaExhausted(agent store.Agent) {
	if s == nil {
		return
	}
	key := memberQuotaFailureKeyForModel(agent, s.resolveAgentQuotaModel(agent))
	now := time.Now().UTC()
	s.harnessState.quotaExhaustedMu.Lock()
	prev, existed := s.harnessState.quotaExhaustions[key]
	if existed {
		delete(s.harnessState.quotaExhaustions, key)
	}
	s.harnessState.quotaExhaustedMu.Unlock()

	if existed && now.Before(prev.expiresAt) {
		s.publishAgentsChanged(context.Background(), nil)
	}
}

// ClearAdapterQuotaExhaustions drops runtime quota exhaustion markers for an adapter (or all when empty)
// after accounts switch or credentials change.
func (s *Server) ClearAdapterQuotaExhaustions(adapter string) bool {
	return s.clearQuotaExhaustions(adapter, "")
}

// ClearAccountQuotaExhaustion drops runtime quota exhaustion markers for a single bound account only.
func (s *Server) ClearAccountQuotaExhaustion(adapter, accountID string) bool {
	return s.clearQuotaExhaustions(adapter, accountID)
}

func (s *Server) clearQuotaExhaustions(adapter, accountID string) bool {
	if s == nil {
		return false
	}
	needle := strings.ToLower(strings.TrimSpace(adapter))
	acct := strings.TrimSpace(accountID)
	s.harnessState.quotaExhaustedMu.Lock()
	changed := false
	for k := range s.harnessState.quotaExhaustions {
		if (needle == "" || k.adapter == needle) && (acct == "" || k.accountID == acct) {
			delete(s.harnessState.quotaExhaustions, k)
			changed = true
		}
	}
	s.harnessState.quotaExhaustedMu.Unlock()
	return changed
}

// ReconcileQuotaObserverUpdates prunes stale runtime exhaustion cooldowns and auth failures
// superseded by fresh account quota probes and broadcasts agents_changed whenever any member
// flips exhausted or unavailable state.
func (s *Server) ReconcileQuotaObserverUpdates(ctx context.Context, views []accounts.AccountView) {
	if s == nil || len(views) == 0 {
		return
	}
	now := time.Now().UTC()
	refreshedAdapters := make(map[string]bool, len(views))
	authCleared := false
	hasHealthyView := false
	s.harnessState.authFailureMu.Lock()
	for _, v := range views {
		adp := strings.ToLower(strings.TrimSpace(v.Adapter))
		if adp == "" {
			continue
		}
		refreshedAdapters[adp] = true
		if v.Lapsed == "" && v.Quota != nil && strings.TrimSpace(v.Quota.Error) == "" {
			hasHealthyView = true
			if id := strings.TrimSpace(v.ID); id != "" {
				k := makeAuthFailureKey(adp, id)
				if reason, ok := s.harnessState.authFailures[k]; ok && probeSupersedesAuthFailure(reason) {
					delete(s.harnessState.authFailures, k)
					authCleared = true
				}
			}
			if v.Active {
				k := makeAuthFailureKey(adp, "")
				if reason, ok := s.harnessState.authFailures[k]; ok && probeSupersedesAuthFailure(reason) {
					delete(s.harnessState.authFailures, k)
					authCleared = true
				}
			}
		}
	}
	s.harnessState.authFailureMu.Unlock()

	s.harnessState.quotaExhaustedMu.Lock()
	for k, rec := range s.harnessState.quotaExhaustions {
		if !now.Before(rec.expiresAt) {
			if !rec.provisional || now.Sub(rec.recordedAt) > unverifiableQuotaBackoffWindow {
				delete(s.harnessState.quotaExhaustions, k)
			}
			continue
		}
		if !refreshedAdapters[k.adapter] || s.accountsManager() == nil {
			continue
		}
		if strings.HasPrefix(k.accountID, accounts.ProviderKeyBindingPrefix) || isExternalProvider(k.adapter, k.provider) {
			continue
		}
		st := s.accountsManager().CheckAgentQuotaGroupStatus(k.adapter, k.accountID, k.modelGroup, now)
		if st.ConfirmedHeadroom && st.ReadAt != nil && st.ReadAt.After(rec.recordedAt) {
			delete(s.harnessState.quotaExhaustions, k)
		} else if st.Exhausted && st.ResetAt != nil && st.ResetAt.After(now) {
			cp := st.ResetAt.UTC()
			rec.resetAt = &cp
			rec.expiresAt = cp
			s.harnessState.quotaExhaustions[k] = rec
		}
	}
	s.harnessState.quotaExhaustedMu.Unlock()

	if s.store == nil {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	agents, err := s.listResolvedAgents(ctx)
	if err != nil {
		return
	}
	flipped := authCleared
	s.harnessState.quotaExhaustedMu.Lock()
	if s.harnessState.quotaLastState == nil {
		s.harnessState.quotaLastState = make(map[string]agentReadinessState, len(agents))
		for _, a := range agents {
			st := agentReadinessState{exhausted: a.QuotaExhausted, unavailable: a.RuntimeUnavailable}
			s.harnessState.quotaLastState[a.ID] = st
			if st.exhausted || st.unavailable || hasHealthyView {
				flipped = true
			}
		}
	} else {
		next := make(map[string]agentReadinessState, len(agents))
		for _, a := range agents {
			st := agentReadinessState{exhausted: a.QuotaExhausted, unavailable: a.RuntimeUnavailable}
			next[a.ID] = st
			if prev, ok := s.harnessState.quotaLastState[a.ID]; !ok || prev != st {
				flipped = true
			}
		}
		s.harnessState.quotaLastState = next
	}
	s.harnessState.quotaExhaustedMu.Unlock()
	if flipped {
		s.publishAgentsChanged(ctx, nil)
	}
}

func (s *Server) listResolvedAgents(ctx context.Context) ([]store.Agent, error) {
	agents, err := s.store.ListResolvedAgents(ctx)
	if err != nil {
		return nil, err
	}
	return s.EvaluateAgentsReadiness(ctx, agents), nil
}

func (s *Server) resolveAgentWithReadiness(ctx context.Context, a store.Agent, style store.UIStyle) store.Agent {
	loc := s.store.GetResolvedLocale(ctx)
	resolved := store.ResolveAgentForStyleAndLocale(a, style, loc)
	if evaluated := s.EvaluateAgentsReadiness(ctx, []store.Agent{resolved}); len(evaluated) == 1 {
		return evaluated[0]
	}
	return resolved
}
