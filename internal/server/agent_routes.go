package server

import (
	"context"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	routeBalanceWindow       = 5 * time.Minute
	routeUnknownUsedFallback = 50.0
	routeActiveTurnPenalty   = 25.0
	routeRecentPickPenalty   = 15.0
)

type routeBalanceTracker struct {
	mu    sync.Mutex
	picks map[string][]time.Time
}

func routeBalanceKey(adapter, accountID string) string {
	return strings.ToLower(strings.TrimSpace(adapter)) + "\x00" + strings.TrimSpace(accountID)
}

func pruneTimestampsAfter(list []time.Time, cutoff time.Time) []time.Time {
	kept := list[:0]
	for _, ts := range list {
		if ts.After(cutoff) {
			kept = append(kept, ts)
		}
	}
	return kept
}

func (t *routeBalanceTracker) recentCount(key string, now time.Time) int {
	if t == nil {
		return 0
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	kept := pruneTimestampsAfter(t.picks[key], now.Add(-routeBalanceWindow))
	if len(kept) == 0 {
		delete(t.picks, key)
		return 0
	}
	t.picks[key] = kept
	return len(kept)
}

func (t *routeBalanceTracker) record(key string, now time.Time) {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.picks == nil {
		t.picks = map[string][]time.Time{}
	}
	t.picks[key] = append(pruneTimestampsAfter(t.picks[key], now.Add(-routeBalanceWindow)), now)
}

type routeEvalEnv struct {
	loc              i18n.Locale
	now              time.Time
	harnessMap       map[string]runtime.DetectedHarness
	hostLoggedOut    map[string]string
	failures         map[agentAuthFailureKey]string
	quotaExhaustions map[agentQuotaFailureKey]agentQuotaExhaustion
}

func (s *Server) snapshotRouteEvalEnv(ctx context.Context, now time.Time) routeEvalEnv {
	loc := i18n.LocaleZhCN
	if s.store != nil {
		loc = s.store.GetResolvedLocale(ctx)
	}
	harnessMap, hostLoggedOut := s.snapshotHarnessesAndHostAuth()
	return routeEvalEnv{
		loc:              loc,
		now:              now,
		harnessMap:       harnessMap,
		hostLoggedOut:    hostLoggedOut,
		failures:         s.snapshotAuthFailures(),
		quotaExhaustions: s.snapshotQuotaExhaustions(now),
	}
}

type routeHealthAssessment struct {
	runtimeUnavailable       bool
	runtimeUnavailableReason string
	quotaExhausted           bool
	quotaResetAt             *time.Time
	quotaExhaustedReason     string
	hasUsedPercent           bool
	usedPercent              float64
}

func (h routeHealthAssessment) isHealthy() bool {
	return !h.runtimeUnavailable && !h.quotaExhausted
}

func (s *Server) evaluateRouteHealth(a store.Agent, r store.AgentRoute, env routeEvalEnv) routeHealthAssessment {
	evaluated := s.evaluateSingleAgentReadinessWithHostAuth(a.WithRoute(r), env.loc, env.harnessMap, env.hostLoggedOut, env.failures)
	res := routeHealthAssessment{
		runtimeUnavailable:       evaluated.RuntimeUnavailable,
		runtimeUnavailableReason: evaluated.RuntimeUnavailableReason,
	}
	if evaluated.RuntimeUnavailable {
		return res
	}
	// Multi-route unbound routes always execute on the current host active account without
	// mutating host credentials, so evaluate quota strictly for that account (allowAutoSwitch=false).
	quotaEval, hasUsed, usedPct := s.evaluateSingleAgentQuota(evaluated, env.loc, env.now, env.harnessMap, env.quotaExhaustions, false)
	res.quotaExhausted = quotaEval.QuotaExhausted
	res.quotaResetAt = quotaEval.QuotaResetAt
	res.quotaExhaustedReason = quotaEval.QuotaExhaustedReason
	res.hasUsedPercent = hasUsed
	res.usedPercent = usedPct
	return res
}

func (s *Server) evaluateMultiRouteReadiness(a store.Agent, routes []store.AgentRoute, env routeEvalEnv) store.Agent {
	a.RuntimeUnavailable, a.RuntimeUnavailableReason = false, ""
	a.QuotaExhausted, a.QuotaResetAt, a.QuotaExhaustedReason = false, nil, ""

	anyReady, anyCallable := false, false
	firstUnavailableReason, firstQuotaReason := "", ""
	var earliestReset *time.Time
	for _, r := range routes {
		h := s.evaluateRouteHealth(a, r, env)
		if h.runtimeUnavailable {
			if firstUnavailableReason == "" {
				firstUnavailableReason = h.runtimeUnavailableReason
			}
			continue
		}
		anyReady = true
		if !h.quotaExhausted {
			anyCallable = true
			break
		}
		if firstQuotaReason == "" {
			firstQuotaReason = h.quotaExhaustedReason
		}
		if h.quotaResetAt != nil && (earliestReset == nil || h.quotaResetAt.Before(*earliestReset)) {
			cp := h.quotaResetAt.UTC()
			earliestReset = &cp
		}
	}
	if !anyCallable {
		if !anyReady {
			a.RuntimeUnavailable = true
			a.RuntimeUnavailableReason = firstUnavailableReason
		} else {
			a.QuotaExhausted = true
			a.QuotaResetAt = earliestReset
			if earliestReset != nil || firstQuotaReason == "" {
				a.QuotaExhaustedReason = formatQuotaExhaustedReason(env.loc, earliestReset, env.now)
			} else {
				a.QuotaExhaustedReason = firstQuotaReason
			}
		}
	}
	return a
}

type evaluatedRouteCandidate struct {
	idx    int
	route  store.AgentRoute
	health routeHealthAssessment
}

type routeAttempt struct {
	cand         evaluatedRouteCandidate
	resetSession bool
	balanceKey   string
}

func (s *Server) assessAgentRoutes(ctx context.Context, agent store.Agent, routes []store.AgentRoute, now time.Time) ([]evaluatedRouteCandidate, map[string]runtime.DetectedHarness) {
	env := s.snapshotRouteEvalEnv(ctx, now)
	out := make([]evaluatedRouteCandidate, len(routes))
	for i, r := range routes {
		out[i] = evaluatedRouteCandidate{
			idx:    i,
			route:  r,
			health: s.evaluateRouteHealth(agent, r, env),
		}
	}
	return out, env.harnessMap
}

// buildRouteAttemptPlan orders all routes into a single deduplicated try sequence:
//  1. Healthy sticky route (preserves Prompt Cache without resetting session)
//  2. Under "balance", healthy routes sharing the primary CLI & effective model sorted by score
//  3. Remaining healthy routes in priority order
//  4. Non-healthy fallback routes in priority order (prevents stale cache deadlocks)
func (s *Server) buildRouteAttemptPlan(
	candidates []evaluatedRouteCandidate,
	routes []store.AgentRoute,
	policy string,
	sticky *store.AgentRoute,
	harnessMap map[string]runtime.DetectedHarness,
	now time.Time,
) []routeAttempt {
	plan := make([]routeAttempt, 0, len(candidates))
	added := make([]bool, len(candidates))
	add := func(c evaluatedRouteCandidate, reset bool, balKey string) {
		if added[c.idx] {
			return
		}
		added[c.idx] = true
		plan = append(plan, routeAttempt{cand: c, resetSession: reset, balanceKey: balKey})
	}

	// 1. Sticky route first (resetSession=false). Any other choice when sticky was set resets session.
	resetOthers := sticky != nil
	if sticky != nil {
		for _, c := range candidates {
			if c.route.SameSlot(*sticky) && c.health.isHealthy() {
				add(c, false, "")
				break
			}
		}
	}

	// 2. Balanced same-model primary candidates.
	if policy == store.RoutePolicyBalance {
		primary := routes[0]
		primaryModel := resolveAgentQuotaModel(primary.Adapter, primary.Model, harnessMap)
		type scoredCand struct {
			cand  evaluatedRouteCandidate
			score float64
			key   string
		}
		var sameModel []scoredCand
		var activeCounts map[string]int
		if s.engine != nil {
			activeCounts = s.engine.ActiveAccountTurnCounts()
		}
		for _, c := range candidates {
			if added[c.idx] || !c.health.isHealthy() || !strings.EqualFold(c.route.Adapter, primary.Adapter) {
				continue
			}
			if !strings.EqualFold(resolveAgentQuotaModel(c.route.Adapter, c.route.Model, harnessMap), primaryModel) {
				continue
			}
			used := routeUnknownUsedFallback
			if c.health.hasUsedPercent {
				used = c.health.usedPercent
			}
			k := routeBalanceKey(c.route.Adapter, c.route.AccountID)
			score := used +
				float64(activeCounts[k])*routeActiveTurnPenalty +
				float64(s.harnessState.routeBalance.recentCount(k, now))*routeRecentPickPenalty
			sameModel = append(sameModel, scoredCand{cand: c, score: score, key: k})
		}
		sort.SliceStable(sameModel, func(i, j int) bool {
			return sameModel[i].score < sameModel[j].score
		})
		for _, item := range sameModel {
			add(item.cand, resetOthers, item.key)
		}
	}

	// 3. Remaining healthy routes in priority order.
	for _, c := range candidates {
		if c.health.isHealthy() {
			add(c, resetOthers, "")
		}
	}

	// 4. Stale-cache fallback in priority order.
	for _, c := range candidates {
		add(c, resetOthers, "")
	}
	return plan
}

func (s *Server) prepareTurnAccountBinding(ctx context.Context, mgr *accounts.Manager, req engine.TurnBindingRequest) (engine.TurnAccountBinding, error) {
	routes := req.Agent.EffectiveRoutes()
	if len(routes) <= 1 {
		return s.prepareSingleRouteAccountBinding(ctx, mgr, req.Agent)
	}

	now := time.Now().UTC()
	candidates, harnessMap := s.assessAgentRoutes(ctx, req.Agent, routes, now)
	plan := s.buildRouteAttemptPlan(candidates, routes, req.Agent.EffectiveRoutePolicy(), req.StickyRoute, harnessMap, now)

	var lastErr error
	for _, attempt := range plan {
		binding, err := s.prepareIsolatedRouteBinding(ctx, mgr, req.Agent, attempt.cand.route, attempt.cand.idx, attempt.resetSession)
		if err == nil {
			if attempt.balanceKey != "" {
				s.harnessState.routeBalance.record(attempt.balanceKey, now)
			}
			return binding, nil
		}
		lastErr = err
	}
	if lastErr != nil {
		return engine.TurnAccountBinding{}, lastErr
	}
	return engine.TurnAccountBinding{}, nil
}

func (s *Server) handleTurnQuotaExhausted(ctx context.Context, mgr *accounts.Manager, req engine.TurnBindingRequest) (engine.TurnAccountBinding, bool) {
	routes := req.Agent.EffectiveRoutes()
	if len(routes) <= 1 {
		if req.ErrorKind != engine.ErrorKindQuotaExhausted || len(req.TriedIndices) > 1 {
			return engine.TurnAccountBinding{}, false
		}
		return s.handleSingleRouteQuotaExhausted(ctx, mgr, req.Agent)
	}

	tried := make(map[int]bool, len(req.TriedIndices)+1)
	for _, idx := range req.TriedIndices {
		tried[idx] = true
	}
	if req.CurrentIndex >= 0 && req.CurrentIndex < len(routes) {
		tried[req.CurrentIndex] = true
	}

	now := time.Now().UTC()
	candidates, _ := s.assessAgentRoutes(ctx, req.Agent, routes, now)
	for _, c := range candidates {
		if tried[c.idx] || !c.health.isHealthy() {
			continue
		}
		binding, err := s.prepareIsolatedRouteBinding(ctx, mgr, req.Agent, c.route, c.idx, true)
		if err == nil {
			// Report the failed route once only when actually failing over away from it;
			// when no fallback exists, finalize reports the terminal failed route once.
			if req.CurrentRoute != nil {
				failed := req.Agent.WithRoute(*req.CurrentRoute)
				switch req.ErrorKind {
				case engine.ErrorKindQuotaExhausted:
					s.ReportAgentQuotaExhausted(failed, req.ErrorText)
				case engine.ErrorKindAuth:
					if req.ErrorSummary == "" {
						req.ErrorSummary = req.ErrorText
					}
					s.ReportAgentAuthFailure(failed, req.ErrorSummary)
				}
			}
			return binding, true
		}
	}
	return engine.TurnAccountBinding{}, false
}

// prepareIsolatedRouteBinding materializes credentials for a single route in a multi-route
// agent without ever mutating the host's globally active CLI account.
func (s *Server) prepareIsolatedRouteBinding(
	ctx context.Context,
	mgr *accounts.Manager,
	agent store.Agent,
	route store.AgentRoute,
	routeIdx int,
	resetSession bool,
) (engine.TurnAccountBinding, error) {
	r := store.NormalizeAgentRoute(route)
	if mgr == nil {
		return engine.TurnAccountBinding{
			Route: &r, RouteIndex: routeIdx, AccountID: r.AccountID, ResetSession: resetSession,
		}, nil
	}
	if r.AccountID != "" {
		prep, err := mgr.PrepareAccountRuntime(ctx, r.Adapter, r.AccountID)
		if err != nil {
			return engine.TurnAccountBinding{}, err
		}
		return engine.TurnAccountBinding{
			Route: &r, RouteIndex: routeIdx, AccountID: prep.AccountID, AccountLabel: prep.AccountAlias,
			ExtraEnv: prep.ExtraEnv, StripEnv: prep.StripEnv, ResetSession: resetSession, Cleanup: prep.Cleanup,
		}, nil
	}
	var activeID, accountLabel string
	if active, ok := mgr.ActiveAccount(ctx, r.Adapter); ok {
		activeID, accountLabel = active.ID, active.Alias
	}
	binding, err := prepareUnboundRuntimeOrLabel(ctx, mgr, agent.WithRoute(r), activeID, accountLabel, false, resetSession)
	if err != nil {
		return engine.TurnAccountBinding{}, err
	}
	binding.Route = &r
	binding.RouteIndex = routeIdx
	return binding, nil
}

// Login and quota probes cannot prove inference eligibility.
func probeSupersedesAuthFailure(reason string) bool {
	return reason != engine.AuthSummaryAccountIneligible && reason != engine.AuthSummarySubscriptionInvalid
}
