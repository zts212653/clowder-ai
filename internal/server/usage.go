package server

import (
	"context"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"time"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/usage"
)

func (s *Server) resolveCanonicalModel(adapter, model string) string {
	adapter = strings.TrimSpace(adapter)
	model = strings.TrimSpace(model)
	if adapter == "" || model == "" {
		return model
	}
	s.harnessState.mu.Lock()
	cached := s.harnessState.cache
	s.harnessState.mu.Unlock()
	if _, res, ok := runtime.ResolveEffectiveModel(cached, adapter, model); ok && res.CanonicalID != "" {
		return res.CanonicalID
	}
	return model
}

func accountBillingKind(acc accounts.AccountView) string {
	qPlan := ""
	if acc.Quota != nil {
		qPlan = acc.Quota.Plan
	}
	if acc.Adapter == accounts.AdapterPi && accounts.IsPiGoogleAIUltraAccount(acc.Plan, qPlan, acc.User) {
		return "subscription"
	}
	switch strings.ToLower(strings.TrimSpace(acc.AuthKind)) {
	case accounts.AuthKindAPIKey:
		return "api"
	case accounts.AuthKindOAuth, accounts.AuthKindSetupToken:
		return "subscription"
	}
	// Generic profiles (e.g. OpenCode official login or Pi BYOK) cannot prove how billing works.
	return "unknown"
}

func billingResolverFromSnapshot(snap accounts.ListSnapshot) usage.BillingResolver {
	kinds := map[string]string{}
	for _, acc := range snap.Accounts {
		adapter := strings.ToLower(strings.TrimSpace(acc.Adapter))
		kind := accountBillingKind(acc)
		for _, label := range []string{acc.Alias, acc.User, acc.Email, acc.ID} {
			if label = strings.ToLower(strings.TrimSpace(label)); label != "" {
				kinds[adapter+"\x00"+label] = kind
			}
		}
	}
	providerAliases := map[string]string{}
	for _, prov := range snap.Providers {
		name := strings.TrimSpace(prov.Name)
		if name == "" {
			continue
		}
		kind := "api"
		if prov.Preset == "opencode-go" && usage.IsOpenCodeGoURL(prov.BaseURL) {
			kind = "subscription"
		}
		providerAliases[strings.ToLower(name)] = kind
		for _, key := range prov.Keys {
			if alias := strings.TrimSpace(key.Alias); alias != "" && alias != "默认 Key" {
				providerAliases[strings.ToLower(name+" · "+alias)] = kind
			}
		}
	}
	return func(adapter, account string) string {
		acct := strings.ToLower(strings.TrimSpace(account))
		if acct == "" {
			return "unknown"
		}
		if kind, ok := kinds[strings.ToLower(strings.TrimSpace(adapter))+"\x00"+acct]; ok {
			return kind
		}
		if kind, ok := providerAliases[acct]; ok {
			return kind
		}
		return "unknown"
	}
}

func (s *Server) usageBillingResolver() usage.BillingResolver {
	if s.accounts == nil {
		return func(string, string) string { return "unknown" }
	}
	return billingResolverFromSnapshot(s.accounts.Snapshot())
}

func (s *Server) usageContext(ctx context.Context) context.Context {
	ctx = usage.WithBillingResolver(ctx, s.usageBillingResolver())
	s.harnessState.mu.Lock()
	cached, ch := s.harnessState.cache, s.harnessState.inFlight
	s.harnessState.mu.Unlock()
	if len(cached) == 0 && ch != nil {
		timer := time.NewTimer(2 * time.Second)
		select {
		case <-ch:
			s.harnessState.mu.Lock()
			cached = s.harnessState.cache
			s.harnessState.mu.Unlock()
		case <-ctx.Done():
		case <-timer.C:
		}
		timer.Stop()
	}
	byAdapter := make(map[string][]runtime.ModelOption, len(cached))
	for _, h := range cached {
		if id := strings.ToLower(strings.TrimSpace(h.ID)); id != "" && len(h.ModelOptions) > 0 {
			byAdapter[id] = h.ModelOptions
		}
	}
	if len(byAdapter) == 0 {
		return ctx
	}
	return usage.WithModelResolver(ctx, func(adapter, model string) string {
		return runtime.ResolveCanonicalModel(byAdapter[strings.ToLower(strings.TrimSpace(adapter))], model)
	})
}

func (s *Server) handleUsageSummary(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	loc := usage.ParseLocation(q.Get("tz"))
	res, err := usage.BuildSummary(s.usageContext(r.Context()), s.store, q.Get("period"), q.Get("from"), q.Get("to"), loc, time.Now())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleUsageRequests(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	loc := usage.ParseLocation(q.Get("tz"))
	offset, _ := strconv.Atoi(q.Get("offset"))
	limit, _ := strconv.Atoi(q.Get("limit"))
	if limit <= 0 {
		limit = 50
	}
	f := usageFilterFromQuery(r, loc)
	res, err := usage.BuildLedger(s.usageContext(r.Context()), s.store, q.Get("period"), q.Get("from"), q.Get("to"), f, offset, limit, time.Now())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func sanitizeCSVFilenameToken(raw string) string {
	var b strings.Builder
	b.Grow(len(raw))
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' {
			b.WriteByte(c)
		} else {
			b.WriteByte('-')
		}
	}
	out := strings.Trim(b.String(), "-.")
	if out == "" {
		return "30d"
	}
	return out
}

func (s *Server) handleUsageRequestsCSV(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	loc := usage.ParseLocation(q.Get("tz"))
	f := usageFilterFromQuery(r, loc)
	now := time.Now()
	stamp := strings.TrimSpace(q.Get("period"))
	if stamp == "" {
		stamp = "30d"
	}
	if f.Day != "" {
		stamp = "day-" + f.Day
	}
	stamp = sanitizeCSVFilenameToken(stamp)
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="clowder-usage-%s-%s.csv"`, stamp, now.In(loc).Format("2006-01-02")))
	if err := usage.WriteCSV(s.usageContext(r.Context()), s.store, w, q.Get("period"), q.Get("from"), q.Get("to"), f, now); err != nil {
		// Headers may already be sent; log silently if partial.
		return
	}
}

func (s *Server) handleUsageHeatmap(w http.ResponseWriter, r *http.Request) {
	loc := usage.ParseLocation(r.URL.Query().Get("tz"))
	f := usageFilterFromQuery(r, loc)
	res, err := usage.BuildHeatmap(s.usageContext(r.Context()), s.store, f, time.Now())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func filterQuotaCards(cards []usage.QuotaCard, providerQuery, accountID string) []usage.QuotaCard {
	provNorm := usage.CanonicalQuotaProvider(providerQuery)
	accID := strings.TrimSpace(accountID)
	if provNorm == "" && accID == "" {
		return cards
	}
	out := make([]usage.QuotaCard, 0, len(cards))
	for _, c := range cards {
		if accID != "" && c.AccountID != accID {
			continue
		}
		if provNorm != "" && usage.CanonicalQuotaProvider(c.Provider) != provNorm {
			continue
		}
		out = append(out, c)
	}
	return out
}

func (s *Server) handleUsageQuotas(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	force := q.Get("refresh") == "1" || q.Get("refresh") == "true"
	days := usage.DefaultQuotaHistoryDays
	if raw := strings.TrimSpace(q.Get("days")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil {
			days = n
		}
	}
	provider := strings.TrimSpace(q.Get("provider"))
	accountID := strings.TrimSpace(q.Get("accountId"))
	res := s.quotaResponse(r.Context(), force, provider, accountID, days)
	res.Cards = filterQuotaCards(res.Cards, provider, accountID)
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleRefreshUsageQuotas(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	days := usage.DefaultQuotaHistoryDays
	if raw := strings.TrimSpace(q.Get("days")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil {
			days = n
		}
	}
	provider := strings.TrimSpace(q.Get("provider"))
	accountID := strings.TrimSpace(q.Get("accountId"))

	writeJSON(w, http.StatusOK, s.quotaResponse(r.Context(), true, provider, accountID, days))
}

func (s *Server) quotaResponse(ctx context.Context, force bool, provider, id string, days int) usage.QuotasResponse {
	var res usage.QuotasResponse
	if force && id != "" && s.accounts != nil {
		_, _ = s.accounts.ProbeQuota(ctx, id)
		res = s.quotas.Snapshot(ctx, days)
	} else {
		res = s.quotas.GetQuotas(ctx, force, provider, days)
	}
	return usage.LocalizeQuotasResponse(res, s.store.GetResolvedLocale(ctx))
}

func usageProviderDisplayName(provider, fallback string) string {
	switch strings.ToLower(strings.TrimSpace(provider)) {
	case "codex":
		return "Codex · ChatGPT"
	case "agy":
		return "Antigravity"
	case "opencode-go":
		return "OpenCode Go"
	case "deepseek":
		return "DeepSeek"
	case "copilot":
		return "GitHub Copilot"
	case "google-ai-ultra":
		return "Google AI Ultra"
	}
	if spec, ok := runtime.FindSpec(provider); ok && strings.TrimSpace(spec.Label) != "" {
		return spec.Label
	}
	if fallback != "" {
		return fallback
	}
	return provider
}

func accountEligibleForUsageQuota(acc accounts.AccountView, caps map[string]accounts.AdapterCapability) bool {
	capInfo, ok := caps[acc.Adapter]
	if !ok || !capInfo.SupportsQuota {
		return false
	}
	// Pi BYOK profiles (e.g. openai-codex / zai-coding-cn) are not subscription quota cards
	// unless backed by Google AI Ultra OAuth.
	if acc.Adapter == accounts.AdapterPi {
		qPlan := ""
		if acc.Quota != nil {
			qPlan = acc.Quota.Plan
		}
		return accounts.IsPiGoogleAIUltraAccount(acc.Plan, qPlan, acc.User)
	}
	return true
}

func accountViewToQuotaCard(acc accounts.AccountView, provider, fallbackName string) usage.QuotaCard {
	active := acc.Active
	accountLabel := strings.TrimSpace(acc.Email)
	if accountLabel == "" {
		accountLabel = strings.TrimSpace(acc.User)
	}
	alias := strings.TrimSpace(acc.Alias)
	if alias == accountLabel || alias == strings.TrimSpace(acc.User) || alias == strings.TrimSpace(acc.Email) {
		alias = ""
	}
	var until *time.Time
	if acc.Until != nil && acc.Until.After(time.Now().UTC()) {
		until = acc.Until
	}
	card := usage.QuotaCard{
		Provider:  provider,
		Name:      usageProviderDisplayName(provider, fallbackName),
		AccountID: acc.ID,
		Account:   accountLabel,
		Alias:     alias,
		Active:    &active,
		Plan:      strings.TrimSpace(acc.Plan),
		Until:     until,
		Windows:   []usage.QuotaWindow{},
	}
	if acc.Lapsed != "" {
		card.Lapsed = true
		card.Error = "登录态已过期，请重新登录"
	}
	if acc.Quota != nil {
		if strings.TrimSpace(acc.Quota.Plan) != "" {
			card.Plan = strings.TrimSpace(acc.Quota.Plan)
		}
		if strings.TrimSpace(acc.Quota.Balance) != "" {
			card.Balance = strings.TrimSpace(acc.Quota.Balance)
		}
		if acc.Quota.Until != nil && acc.Quota.Until.After(time.Now().UTC()) {
			card.Until = acc.Quota.Until
		}
		card.Held = acc.Quota.Held
		if acc.Quota.ReadAt != nil {
			card.ReadAt = acc.Quota.ReadAt
		}
		if acc.Lapsed == "" && strings.TrimSpace(acc.Quota.Error) != "" {
			card.Error = strings.TrimSpace(acc.Quota.Error)
		}
		if len(acc.Quota.Windows) > 0 {
			wins := make([]usage.QuotaWindow, 0, len(acc.Quota.Windows))
			for _, w := range acc.Quota.Windows {
				wins = append(wins, usage.QuotaWindow{
					Name:        w.Name,
					Group:       w.Group,
					UsedPercent: w.UsedPercent,
					SpanSeconds: w.SpanSeconds,
					ResetsAt:    w.ResetsAt,
					Display:     w.Display,
				})
			}
			card.Windows = wins
		}
	}
	return card
}

type accountQuotaSource struct{ mgr *accounts.Manager }

func (a accountQuotaSource) AccountQuotaCards() []usage.QuotaCard {
	snap := a.mgr.Snapshot()
	caps := quotaCapabilities(snap)
	cards := make([]usage.QuotaCard, 0, len(snap.Accounts))
	now := time.Now()
	type pool struct{ adapter, group string }
	active, best := map[pool]*usage.QuotaWindow{}, map[pool]*usage.QuotaWindow{}
	for _, acc := range snap.Accounts {
		if accountEligibleForUsageQuota(acc, caps) {
			cards = append(cards, accountViewToQuotaCard(acc, usage.AdapterQuotaProvider(acc.Adapter), caps[acc.Adapter].Label))
			q := acc.Quota
			if !acc.InPool || acc.Lapsed != "" || q == nil || q.Error != "" || q.ReadAt == nil || now.Sub(*q.ReadAt) > 90*time.Minute {
				continue
			}
			for group, i := range accounts.MainQuotaWindows(*q, now) {
				k := pool{acc.Adapter, group}
				w := &cards[len(cards)-1].Windows[i]
				if acc.Active {
					active[k] = w
				} else if w.UsedPercent <= 70 && w.ResetsAt.Sub(now) <= 24*time.Hour && (best[k] == nil || w.ResetsAt.Before(*best[k].ResetsAt)) {
					best[k] = w
				}
			}
		}
	}
	for k, w := range best {
		if cur := active[k]; cur != nil && cur.ResetsAt.Sub(*w.ResetsAt) >= time.Hour {
			w.ResetSoon = true
		}
	}
	return cards
}

func quotaCapabilities(snap accounts.ListSnapshot) map[string]accounts.AdapterCapability {
	caps := make(map[string]accounts.AdapterCapability, len(snap.Adapters))
	for _, c := range snap.Adapters {
		caps[c.ID] = c
	}
	return caps
}

func (a accountQuotaSource) RefreshAccountQuotas(ctx context.Context, provider, accountID string, force bool, ttl time.Duration, activeOnly bool) {
	if ctx.Err() != nil {
		return
	}
	snap := a.mgr.List(ctx)
	if ctx.Err() != nil {
		return
	}
	caps := quotaCapabilities(snap)
	provider = usage.CanonicalQuotaProvider(provider)
	var ids []string
	if activeOnly && !force && provider == "" && accountID == "" {
		now := time.Now()
		pools := map[string]bool{}
		for _, acc := range snap.Accounts {
			if acc.Active && acc.InPool && acc.Lapsed == "" && accountEligibleForUsageQuota(acc, caps) {
				pools[acc.Adapter] = true
			}
		}
		var stale []string
		for _, acc := range snap.Accounts {
			if acc.Active || !acc.InPool || acc.Lapsed != "" || !pools[acc.Adapter] || !accountEligibleForUsageQuota(acc, caps) {
				continue
			}
			if q := acc.Quota; q == nil || !q.Held && (q.ReadAt == nil || now.Sub(*q.ReadAt) > time.Hour) {
				stale = append(stale, acc.ID)
			}
		}
		if len(stale) > 0 {
			ids = append(ids, stale[(now.Unix()/300)%int64(len(stale))])
		}
	}
	for _, acc := range snap.Accounts {
		if (acc.Lapsed != "" && !(force && (acc.Active || accountID != ""))) || (activeOnly && !acc.Active) || !accountEligibleForUsageQuota(acc, caps) {
			continue
		}
		if provider != "" && provider != usage.AdapterQuotaProvider(acc.Adapter) || accountID != "" && accountID != acc.ID {
			continue
		}
		ids = append(ids, acc.ID)
	}
	a.mgr.ProbeBatch(ctx, ids, force, ttl)
}

func (s *Server) publishEnrichedUsageQuotas(ctx context.Context) {
	if s.engine == nil || s.quotas == nil {
		return
	}
	res := s.quotas.Snapshot(ctx, usage.DefaultQuotaHistoryDays)
	res = usage.LocalizeQuotasResponse(res, s.store.GetResolvedLocale(ctx))
	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
		Type: "usage_quotas_updated",
		Data: res,
	})
}

func (s *Server) handleGetUsageSettings(w http.ResponseWriter, r *http.Request) {
	cfg := usage.LoadSettings(r.Context(), s.store)
	writeJSON(w, http.StatusOK, cfg)
}

func (s *Server) handleSaveUsageSettings(w http.ResponseWriter, r *http.Request) {
	var in usage.Settings
	if err := decodeJSON(r, &in); err != nil {
		writeDecodeErr(w, err, "invalid JSON payload")
		return
	}
	saved, err := usage.SaveSettings(r.Context(), s.store, in)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

func usageFilterFromQuery(r *http.Request, loc *time.Location) usage.Filter {
	q := r.URL.Query()
	return usage.Filter{
		AgentID:   strings.TrimSpace(q.Get("agentId")),
		Model:     strings.TrimSpace(q.Get("model")),
		ProjectID: strings.TrimSpace(q.Get("projectId")),
		TopicID:   strings.TrimSpace(q.Get("topicId")),
		Status:    strings.TrimSpace(q.Get("status")),
		Day:       strings.TrimSpace(q.Get("day")),
		Query:     strings.TrimSpace(q.Get("q")),
		SplitBy:   strings.TrimSpace(q.Get("splitBy")),
		Loc:       loc,
	}
}
