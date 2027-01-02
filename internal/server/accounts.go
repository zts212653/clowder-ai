package server

import (
	"context"
	"errors"
	"log"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"github.com/meow-club/clowder-ai-air/internal/usage"
)

// SetAccountsManager attaches the multi-account vault manager and wires cross-module
// invalidation (harnesses, quota cards, Codex websearch fallback, and opt-in auto-switch).
func (s *Server) SetAccountsManager(mgr *accounts.Manager) {
	s.accounts.Store(mgr)
	if mgr == nil {
		return
	}
	mgr.OnSwitch(func(ev accounts.SwitchEvent) {
		adapter := ev.Adapter
		if ev.AccountID != "" && ev.Reason == accounts.SwitchReasonCredentialRefresh {
			s.ClearAccountAuthFailure(adapter, ev.AccountID)
			s.ClearAccountQuotaExhaustion(adapter, ev.AccountID)
		} else {
			s.ClearAdapterAuthFailures(adapter)
			s.ClearAdapterQuotaExhaustions(adapter)
		}
		switch ev.Reason {
		case accounts.SwitchReasonActiveSwitch, accounts.SwitchReasonProviderChange:
			if s.store != nil {
				affected, deleted, err := s.store.ClearUnboundAdapterSessions(context.Background(), adapter)
				if err != nil {
					log.Printf("accounts: clear unbound sessions failed adapter=%s reason=%s affected_agents=%d deleted_sessions=%d err=%v", adapter, ev.Reason, affected, deleted, err)
				} else {
					log.Printf("accounts: cleared unbound sessions adapter=%s reason=%s affected_agents=%d deleted_sessions=%d", adapter, ev.Reason, affected, deleted)
				}
			}
		default:
			log.Printf("accounts: preserved unbound sessions adapter=%s reason=%s affected_agents=0 deleted_sessions=0", adapter, ev.Reason)
		}
		shouldRefresh := s.supersedeHarnessesProbeForAdapter(adapter)
		if s.quotas != nil {
			s.quotas.InvalidateProvider(adapter)
			if ev.Reason == accounts.SwitchReasonActiveSwitch {
				s.publishEnrichedUsageQuotas(context.Background())
			}
			s.quotas.TriggerBackgroundRefresh(adapter, true)
		}
		s.publishAgentsChanged(context.Background(), nil)
		if shouldRefresh {
			s.triggerAsyncHarnessRefresh(true, 12*time.Second)
		}
	})
	if s.webSearch != nil {
		s.webSearch.SetCodexAuthProvider(mgr.BestCodexAuth)
	}
	s.wireAccountQuotaObservers(mgr)
	if s.engine != nil {
		s.engine.SetBeforeRunHook(func(ctx context.Context, req engine.TurnBindingRequest) (engine.TurnAccountBinding, error) {
			return s.prepareTurnAccountBinding(ctx, mgr, req)
		})
		s.engine.SetOnQuotaExhaustedHook(func(ctx context.Context, req engine.TurnBindingRequest) (engine.TurnAccountBinding, bool) {
			return s.handleTurnQuotaExhausted(ctx, mgr, req)
		})
	}
}

func (s *Server) wireAccountQuotaObservers(mgr *accounts.Manager) {
	if s.quotas == nil {
		return
	}
	s.quotas.SetBoundOpenCodeGo(mgr.ProbeBoundOpenCodeGo)
	mgr.OnProviderChange(s.refreshProviderQuota)
	mgr.SetDirectQuotaObserver(func(card usage.QuotaCard) { s.quotas.SeedDirectCard(card, time.Now().UTC()) })
	s.quotas.SetAccountQuotaSource(accountQuotaSource{mgr})
	runtime.SetClaudeRateLimitObserver(mgr.BindClaudeRateLimit)
	mgr.SetQuotaObserver(func(ctx context.Context, views []accounts.AccountView) {
		cards := make([]usage.QuotaCard, 0, len(views))
		for _, view := range views {
			cards = append(cards, accountViewToQuotaCard(view, usage.AdapterQuotaProvider(view.Adapter), ""))
		}
		s.quotas.RecordAccountCards(ctx, cards)
		s.ReconcileQuotaObserverUpdates(ctx, views)
	})
}

func prepareUnboundRuntimeOrLabel(
	ctx context.Context,
	mgr *accounts.Manager,
	agent store.Agent,
	preferredID, accountLabel string,
	stripAPIKeyEnv, resetSession bool,
) (engine.TurnAccountBinding, error) {
	if followsCodexProvider(agent) {
		prep, err := mgr.PrepareDefaultCodexRuntime(ctx, "", false)
		return engine.TurnAccountBinding{
			ExtraEnv: prep.ExtraEnv, Cleanup: prep.Cleanup, ResetSession: resetSession,
		}, err
	}
	// Isolate default config home for adapters that opt in (Codex and plugins declaring
	// accounts.isolateDefaultHome=true) so Clowder turns never pollute host session lists.
	if prep, isolated, err := mgr.PrepareDefaultIsolatedRuntime(ctx, agent.Adapter, preferredID, stripAPIKeyEnv); isolated && err == nil {
		label := strings.TrimSpace(prep.AccountAlias)
		if label == "" {
			label = accountLabel
		}
		return engine.TurnAccountBinding{
			AccountID: preferredID, AccountLabel: label, ExtraEnv: prep.ExtraEnv, StripEnv: prep.StripEnv,
			ResetSession: resetSession, Cleanup: prep.Cleanup,
		}, nil
	}
	if accountLabel != "" || resetSession {
		return engine.TurnAccountBinding{AccountID: preferredID, AccountLabel: accountLabel, ResetSession: resetSession}, nil
	}
	return engine.TurnAccountBinding{}, nil
}

func (s *Server) prepareSingleRouteAccountBinding(ctx context.Context, mgr *accounts.Manager, agent store.Agent) (engine.TurnAccountBinding, error) {
	if mgr == nil {
		return engine.TurnAccountBinding{}, nil
	}
	if strings.TrimSpace(agent.AccountID) != "" {
		prep, err := mgr.PrepareAccountRuntime(ctx, agent.Adapter, agent.AccountID)
		if err != nil {
			return engine.TurnAccountBinding{}, err
		}
		return engine.TurnAccountBinding{
			AccountID:    prep.AccountID,
			AccountLabel: prep.AccountAlias,
			ExtraEnv:     prep.ExtraEnv,
			StripEnv:     prep.StripEnv,
			Cleanup:      prep.Cleanup,
		}, nil
	}
	if followsCodexProvider(agent) {
		return prepareUnboundRuntimeOrLabel(ctx, mgr, agent, "", "", false, false)
	}
	var preferredID, accountLabel string
	var stripAPIKeyEnv, switchedNow bool
	if switched, ok := mgr.MaybeAutoSwitchForModel(ctx, agent.Adapter, s.resolveAgentQuotaModel(agent), false); ok && switched != nil {
		preferredID, accountLabel, stripAPIKeyEnv, switchedNow = switched.ID, switched.Alias, true, true
	} else if active, ok := mgr.ActiveAccount(ctx, agent.Adapter); ok {
		preferredID, accountLabel = active.ID, active.Alias
	}
	return prepareUnboundRuntimeOrLabel(ctx, mgr, agent, preferredID, accountLabel, stripAPIKeyEnv, switchedNow)
}

func followsCodexProvider(agent store.Agent) bool {
	if !strings.EqualFold(strings.TrimSpace(agent.Adapter), accounts.AdapterCodex) {
		return false
	}
	_, ok := runtime.CodexProviderAt(runtime.CodexHomeDir())
	return ok
}

func (s *Server) handleSingleRouteQuotaExhausted(ctx context.Context, mgr *accounts.Manager, req engine.TurnBindingRequest) (engine.TurnAccountBinding, bool) {
	agent := req.Agent
	if mgr == nil {
		return engine.TurnAccountBinding{}, false
	}
	// Only auto-switch unbound agents (dedicated account_id bindings stay pinned).
	if strings.TrimSpace(agent.AccountID) != "" || followsCodexProvider(agent) {
		return engine.TurnAccountBinding{}, false
	}
	switched, ok, already := mgr.MaybeAutoSwitchFromAccount(ctx, agent.Adapter, s.resolveAgentQuotaModel(agent), req.FailedAccountID, true)
	if (!ok && !already) || switched == nil || switched.ID == "" {
		return engine.TurnAccountBinding{}, false
	}
	if req.MidTurn {
		return engine.TurnAccountBinding{AccountID: switched.ID, AccountLabel: switched.Alias, SwitchedWithoutReplay: true}, true
	}
	binding, _ := prepareUnboundRuntimeOrLabel(ctx, mgr, agent, switched.ID, switched.Alias, true, true)
	return binding, true
}

func (s *Server) requireAccounts(w http.ResponseWriter) *accounts.Manager {
	if s.accountsManager() == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("multi-account manager not initialized"))
		return nil
	}
	return s.accountsManager()
}

func localizeAccountView(v accounts.AccountView, loc i18n.Locale) accounts.AccountView {
	if loc != i18n.LocaleEn || v.Quota == nil {
		return v
	}
	qCopy := *v.Quota
	qCopy.Error = usage.LocalizeQuotaError(qCopy.Error, loc)
	qCopy.Windows = slices.Clone(qCopy.Windows)
	for i, w := range qCopy.Windows {
		w.Name = usage.LocalizeQuotaText(w.Name, loc)
		w.Display = usage.LocalizeQuotaText(w.Display, loc)
		qCopy.Windows[i] = w
	}
	v.Quota = &qCopy
	return v
}

func localizeAccountsSnapshot(snap accounts.ListSnapshot, loc i18n.Locale) accounts.ListSnapshot {
	if loc != i18n.LocaleEn || len(snap.Accounts) == 0 {
		return snap
	}
	accs := make([]accounts.AccountView, len(snap.Accounts))
	for i, a := range snap.Accounts {
		accs[i] = localizeAccountView(a, loc)
	}
	snap.Accounts = accs
	return snap
}

func (s *Server) handleListAccounts(w http.ResponseWriter, r *http.Request) {
	mgr := s.requireAccounts(w)
	if mgr == nil {
		return
	}
	q := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("refresh")))
	var snap accounts.ListSnapshot
	if r.URL.Query().Get("snapshot") == "1" {
		snap = mgr.Snapshot()
	} else if q == "1" || q == "true" {
		snap = mgr.ListFresh(r.Context())
	} else {
		snap = mgr.List(r.Context())
	}
	if s.quotas != nil && r.URL.Query().Get("snapshot") != "1" {
		s.quotas.TriggerAccountRefresh()
	}
	snap = localizeAccountsSnapshot(snap, s.store.GetResolvedLocale(r.Context()))
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleSwitchAccount(w http.ResponseWriter, r *http.Request) {
	mgr := s.requireAccounts(w)
	if mgr == nil {
		return
	}
	var body struct {
		ID      string `json:"id"`
		Adapter string `json:"adapter"`
		Query   string `json:"query"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	var (
		view accounts.AccountView
		err  error
	)
	if strings.TrimSpace(body.ID) != "" {
		view, err = mgr.Switch(r.Context(), body.ID)
	} else if strings.TrimSpace(body.Adapter) != "" && strings.TrimSpace(body.Query) != "" {
		view, err = mgr.SwitchByAdapter(r.Context(), body.Adapter, body.Query)
	} else {
		writeErr(w, http.StatusBadRequest, errors.New("id or adapter+query is required"))
		return
	}
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"account":  view,
		"snapshot": mgr.List(r.Context()),
	})
}

func (s *Server) handleStartAddAccount(w http.ResponseWriter, r *http.Request) {
	mgr := s.requireAccounts(w)
	if mgr == nil {
		return
	}
	var body struct {
		Adapter string `json:"adapter"`
		Method  string `json:"method"`
		Alias   string `json:"alias"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	adp := strings.ToLower(strings.TrimSpace(body.Adapter))
	alias := strings.TrimSpace(body.Alias)
	if err := store.CheckMaxRunes("alias", alias, store.MaxTitleRunes); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	var dir string
	snap, err := s.harnessState.loginMgr.StartWithOptions(adp, body.Method, runtime.LoginStartOptions{
		Prepare: func() (map[string]string, []string, error) {
			d, extra, strip, err := mgr.PrepareIsolatedLoginDir(adp)
			dir = d
			return extra, strip, err
		},
		OnFinished: func(succeeded bool) (string, error) {
			if !succeeded {
				return "", nil
			}
			imported, impErr := mgr.ImportFromIsolatedDir(context.Background(), adp, dir, alias)
			if impErr != nil {
				return "", impErr
			}
			s.ClearAdapterAuthFailures(adp)
			s.maybeAutoProvisionForAdapterWithAccount(s.lifeCtxOrBg(), adp, imported.ID)
			s.publishAgentsChanged(s.lifeCtxOrBg(), nil)
			go func() {
				ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
				defer cancel()
				_, _ = mgr.ProbeQuota(ctx, imported.ID)
			}()
			return imported.Alias, nil
		},
		Cleanup: func() {
			if err := mgr.CleanupIsolatedLoginDir(adp, dir); err != nil {
				log.Printf("login cleanup failed, retained %s: %v", dir, err)
				return
			}
			_ = procutil.RemoveAll(dir)
		},
	})
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"flow": snap})
}

func (s *Server) handleAddTokenAccount(w http.ResponseWriter, r *http.Request) {
	mgr := s.requireAccounts(w)
	if mgr == nil {
		return
	}
	var body struct {
		Adapter string `json:"adapter"`
		Token   string `json:"token"`
		Alias   string `json:"alias"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	view, err := mgr.AddTokenAccount(r.Context(), body.Adapter, body.Token, body.Alias)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	s.ClearAdapterAuthFailures(body.Adapter)
	s.maybeAutoProvisionForAdapterWithAccount(r.Context(), body.Adapter, view.ID)
	s.publishAgentsChanged(r.Context(), nil)
	writeJSON(w, http.StatusCreated, map[string]any{
		"account":  view,
		"snapshot": mgr.List(r.Context()),
	})
}

func (s *Server) handleAddClaudeSetupToken(w http.ResponseWriter, r *http.Request) {
	mgr := s.requireAccounts(w)
	if mgr == nil {
		return
	}
	var body struct {
		Token string `json:"token"`
		Alias string `json:"alias"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	view, err := mgr.AddClaudeSetupToken(r.Context(), body.Token, body.Alias)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	s.ClearAdapterAuthFailures(accounts.AdapterClaude)
	s.maybeAutoProvisionForAdapterWithAccount(r.Context(), accounts.AdapterClaude, view.ID)
	s.publishAgentsChanged(r.Context(), nil)
	writeJSON(w, http.StatusCreated, map[string]any{
		"account":  view,
		"snapshot": mgr.List(r.Context()),
	})
}

func (s *Server) handleImportMagpieAccounts(w http.ResponseWriter, r *http.Request) {
	mgr := s.requireAccounts(w)
	if mgr == nil {
		return
	}
	res, err := mgr.ImportFromMagpie(r.Context())
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	s.ClearAdapterAuthFailures("")
	adapters, bindings := readyAdaptersFromAccountsSnapshot(mgr.Snapshot())
	s.maybeAutoProvisionForAdaptersWithAccounts(r.Context(), adapters, bindings)
	s.publishAgentsChanged(r.Context(), nil)
	writeJSON(w, http.StatusOK, map[string]any{
		"result":   res,
		"snapshot": mgr.List(r.Context()),
	})
}

func (s *Server) handleRediscoverAccounts(w http.ResponseWriter, r *http.Request) {
	mgr := s.requireAccounts(w)
	if mgr == nil {
		return
	}
	var body struct {
		Adapter string `json:"adapter"`
	}
	if err := decodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	res, err := mgr.RediscoverLive(r.Context(), body.Adapter)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	s.ClearAdapterAuthFailures(body.Adapter)
	adapters, bindings := readyAdaptersFromAccountsSnapshot(mgr.Snapshot())
	if target := strings.ToLower(strings.TrimSpace(body.Adapter)); target != "" {
		if acctID, ok := bindings[target]; ok {
			s.maybeAutoProvisionForAdapterWithAccount(r.Context(), target, acctID)
		}
	} else {
		s.maybeAutoProvisionForAdaptersWithAccounts(r.Context(), adapters, bindings)
	}
	s.publishAgentsChanged(r.Context(), nil)
	writeJSON(w, http.StatusOK, map[string]any{
		"result":   res,
		"snapshot": mgr.ListFresh(r.Context()),
	})
}

func (s *Server) handleUpdateAccount(w http.ResponseWriter, r *http.Request) {
	mgr := s.requireAccounts(w)
	if mgr == nil {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	var patch accounts.UpdatePatch
	if err := decodeJSON(r, &patch); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	view, err := mgr.Update(r.Context(), id, patch)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"account":  view,
		"snapshot": mgr.List(r.Context()),
	})
}

func (s *Server) handleDeleteAccount(w http.ResponseWriter, r *http.Request) {
	mgr := s.requireAccounts(w)
	if mgr == nil {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	if err := mgr.Remove(r.Context(), id); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	s.harnessState.autoProvisionMu.Lock()
	_ = s.store.ClearAgentAccountID(r.Context(), id)
	s.harnessState.autoProvisionMu.Unlock()
	s.publishAgentsChanged(r.Context(), nil)
	s.publishEnrichedUsageQuotas(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"snapshot": mgr.List(r.Context()),
	})
}

func (s *Server) handleRefreshAccountQuota(w http.ResponseWriter, r *http.Request) {
	mgr := s.requireAccounts(w)
	if mgr == nil {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	view, err := mgr.ProbeQuota(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if view.Lapsed == "" {
		s.ClearAdapterAuthFailures(view.Adapter)
	}

	s.publishAgentsChanged(r.Context(), nil)
	loc := s.store.GetResolvedLocale(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{
		"account":  localizeAccountView(view, loc),
		"snapshot": localizeAccountsSnapshot(mgr.List(r.Context()), loc),
	})
}

func (s *Server) handleRefreshAllAccountsQuota(w http.ResponseWriter, r *http.Request) {
	mgr := s.requireAccounts(w)
	if mgr == nil {
		return
	}
	snap := localizeAccountsSnapshot(mgr.ProbeAll(r.Context()), s.store.GetResolvedLocale(r.Context()))
	s.publishAgentsChanged(r.Context(), nil)
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleSetAccountAutoSwitch(w http.ResponseWriter, r *http.Request) {
	mgr := s.requireAccounts(w)
	if mgr == nil {
		return
	}
	var body struct {
		Adapter string `json:"adapter"`
		Enabled bool   `json:"enabled"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	auto, err := mgr.SetAutoSwitch(body.Adapter, body.Enabled)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"autoSwitch": auto,
		"snapshot":   mgr.List(r.Context()),
	})
}

func (s *Server) handleReorderAccounts(w http.ResponseWriter, r *http.Request) {
	mgr := s.requireAccounts(w)
	if mgr == nil {
		return
	}
	var body struct {
		Adapter string   `json:"adapter"`
		IDs     []string `json:"ids"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if err := mgr.ReorderAccounts(r.Context(), body.Adapter, body.IDs); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	s.publishEnrichedUsageQuotas(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{
		"snapshot": localizeAccountsSnapshot(mgr.List(r.Context()), s.store.GetResolvedLocale(r.Context())),
	})
}

func (s *Server) handleCreateAPIProvider(w http.ResponseWriter, r *http.Request) {
	mgr := s.requireAccounts(w)
	if mgr == nil {
		return
	}
	var body accounts.CreateAPIProviderRequest
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	view, err := mgr.CreateProvider(r.Context(), body)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"provider": view,
		"snapshot": mgr.List(r.Context()),
	})
}

func (s *Server) handleUpdateAPIProvider(w http.ResponseWriter, r *http.Request) {
	mgr := s.requireAccounts(w)
	if mgr == nil {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	var body accounts.UpdateAPIProviderRequest
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	view, err := mgr.UpdateProvider(r.Context(), id, body)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"provider": view,
		"snapshot": mgr.List(r.Context()),
	})
}

func (s *Server) handleDeleteAPIProvider(w http.ResponseWriter, r *http.Request) {
	mgr := s.requireAccounts(w)
	if mgr == nil {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	removedBindings, err := mgr.DeleteProvider(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	for _, bID := range removedBindings {
		_ = s.store.ClearAgentAccountID(r.Context(), bID)
	}
	if len(removedBindings) > 0 {
		s.publishAgentsChanged(r.Context(), nil)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"snapshot": mgr.List(r.Context()),
	})
}

func (s *Server) handleAddAPIProviderKey(w http.ResponseWriter, r *http.Request) {
	mgr := s.requireAccounts(w)
	if mgr == nil {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	var body accounts.AddAPIProviderKeyRequest
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	view, err := mgr.AddProviderKey(r.Context(), id, body)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"provider": view,
		"snapshot": mgr.List(r.Context()),
	})
}

func (s *Server) handleReorderAPIProviderKeys(w http.ResponseWriter, r *http.Request) {
	mgr := s.requireAccounts(w)
	if mgr == nil {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		IDs []string `json:"ids"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	view, err := mgr.ReorderProviderKeys(r.Context(), id, body.IDs)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, accounts.ErrProviderNotFound) {
			status = http.StatusNotFound
		}
		writeErr(w, status, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"provider": view,
		"snapshot": localizeAccountsSnapshot(mgr.List(r.Context()), s.store.GetResolvedLocale(r.Context())),
	})
}

func (s *Server) handleUpdateAPIProviderKey(w http.ResponseWriter, r *http.Request) {
	mgr := s.requireAccounts(w)
	if mgr == nil {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	keyID := strings.TrimSpace(r.PathValue("keyId"))
	var body accounts.UpdateAPIProviderKeyRequest
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	view, err := mgr.UpdateProviderKey(r.Context(), id, keyID, body)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"provider": view,
		"snapshot": mgr.List(r.Context()),
	})
}

func (s *Server) handleDeleteAPIProviderKey(w http.ResponseWriter, r *http.Request) {
	mgr := s.requireAccounts(w)
	if mgr == nil {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	keyID := strings.TrimSpace(r.PathValue("keyId"))
	view, removedBinding, err := mgr.DeleteProviderKey(r.Context(), id, keyID)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if removedBinding != "" {
		_ = s.store.ClearAgentAccountID(r.Context(), removedBinding)
		s.publishAgentsChanged(r.Context(), nil)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"provider": view,
		"snapshot": mgr.List(r.Context()),
	})
}

func (s *Server) handleProbeAPIProviderKey(w http.ResponseWriter, r *http.Request) {
	mgr := s.requireAccounts(w)
	if mgr == nil {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	keyID := strings.TrimSpace(r.PathValue("keyId"))
	view, err := mgr.ProbeProviderKey(r.Context(), id, keyID)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	s.publishAgentsChanged(r.Context(), nil)
	writeJSON(w, http.StatusOK, map[string]any{
		"provider": view,
		"snapshot": mgr.List(r.Context()),
	})
}

func (s *Server) refreshProviderQuota(preset string) {
	if preset == "opencode-go" && s.quotas != nil {
		s.quotas.InvalidateProvider(preset)
		s.quotas.TriggerBackgroundRefresh(preset, true)
	}
}

func readyAdaptersFromAccountsSnapshot(snap accounts.ListSnapshot) ([]string, map[string]string) {
	seen := make(map[string]bool, len(snap.Accounts))
	out := make([]string, 0, len(snap.Accounts))
	bindings := make(map[string]string, len(snap.Accounts))
	for _, a := range snap.Accounts {
		if strings.TrimSpace(a.Lapsed) != "" {
			continue
		}
		adp := strings.ToLower(strings.TrimSpace(a.Adapter))
		if adp != "" && !seen[adp] {
			seen[adp] = true
			out = append(out, adp)
			if id := strings.TrimSpace(a.ID); id != "" {
				bindings[adp] = id
			}
		}
	}
	return out, bindings
}
