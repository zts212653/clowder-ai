package server

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	goruntime "runtime"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	adapters := s.runners.Adapters()
	sort.Strings(adapters)
	resp := map[string]any{
		"status":   "ok",
		"adapters": adapters,
		"os":       goruntime.GOOS,
	}
	if ver := s.serverVersion(); ver != "" {
		resp["version"] = ver
	}
	policy := s.currentHostRelayPolicy()
	if s.remoteState.relay != nil {
		policy = s.remoteState.relay.Policy()
	}
	if policy.DisableRemoteDevices {
		resp["remoteDevicesDisabled"] = true
	}
	if policy.DisablePublicRelay {
		resp["publicRelayDisabled"] = true
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleSearch(w http.ResponseWriter, r *http.Request) {
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	limit := 30
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			limit = n
		}
	}
	perTopic := 0
	if raw := strings.TrimSpace(r.URL.Query().Get("per_topic")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			if n > 5 {
				n = 5
			}
			perTopic = n
		}
	}
	rawWorks := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("include_works")))
	includeWorks := rawWorks == "1" || rawWorks == "true"
	res, err := s.store.Search(r.Context(), store.SearchOptions{
		Query:        q,
		ProjectID:    strings.TrimSpace(r.URL.Query().Get("project_id")),
		ProjectPath:  strings.TrimSpace(r.URL.Query().Get("project_path")),
		TopicID:      strings.TrimSpace(r.URL.Query().Get("topic_id")),
		Channel:      strings.TrimSpace(r.URL.Query().Get("channel")),
		Archived:     strings.TrimSpace(r.URL.Query().Get("archived")),
		Limit:        limit,
		PerTopic:     perTopic,
		IncludeWorks: includeWorks,
	})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) invalidateHarnessesCache() {
	s.harnessState.mu.Lock()
	s.harnessState.cache = nil
	s.harnessState.generation++
	s.harnessState.inFlight = nil
	s.harnessState.mu.Unlock()
}

// triggerAsyncHarnessRefresh schedules a tracked background harness refresh that is
// cancelled and reaped when Server.Close() runs.
func (s *Server) triggerAsyncHarnessRefresh(refresh bool, _ time.Duration) {
	_, _, _ = s.startHarnessProbe(refresh)
}

// WarmHarnesses asynchronously primes the local harness & model cache after startup.
func (s *Server) WarmHarnesses(_ context.Context) {
	_, _, _ = s.startHarnessProbe(false)
}

// startHarnessProbe returns an existing cache hit immediately, or joins/starts the
// single background probe for the current cache generation without blocking callers.
func (s *Server) startHarnessProbe(refresh bool) ([]runtime.DetectedHarness, chan struct{}, error) {
	s.harnessState.mu.Lock()
	if !refresh && len(s.harnessState.cache) > 0 {
		cached := s.harnessState.cache
		s.harnessState.mu.Unlock()
		return cached, nil, nil
	}
	if ch := s.harnessState.inFlight; ch != nil {
		cached := s.harnessState.cache
		s.harnessState.mu.Unlock()
		return cached, ch, nil
	}
	s.harnessState.mu.Unlock()

	// Acquire lifecycle.mu outside harnessState.mu to avoid lock nesting.
	s.lifecycle.mu.Lock()
	if s.lifecycle.closed {
		s.lifecycle.mu.Unlock()
		return nil, nil, context.Canceled
	}
	baseCtx := s.lifecycle.ctx
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	if err := baseCtx.Err(); err != nil {
		s.lifecycle.mu.Unlock()
		return nil, nil, err
	}
	s.lifecycle.bgWG.Add(1)
	s.lifecycle.mu.Unlock()

	s.harnessState.mu.Lock()
	if !refresh && len(s.harnessState.cache) > 0 {
		cached := s.harnessState.cache
		s.harnessState.mu.Unlock()
		s.lifecycle.bgWG.Done()
		return cached, nil, nil
	}
	if ch := s.harnessState.inFlight; ch != nil {
		cached := s.harnessState.cache
		s.harnessState.mu.Unlock()
		s.lifecycle.bgWG.Done()
		return cached, ch, nil
	}
	ch := make(chan struct{})
	gen := s.harnessState.generation
	baseCache := s.harnessState.cache
	s.harnessState.inFlight = ch
	s.harnessState.mu.Unlock()

	go s.runHarnessProbe(baseCtx, ch, gen, refresh, baseCache)
	return baseCache, ch, nil
}

func (s *Server) getHarnesses(ctx context.Context, refresh bool) ([]runtime.DetectedHarness, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		cached, ch, err := s.startHarnessProbe(refresh)
		if err != nil {
			return nil, err
		}
		if ch == nil {
			return cached, nil
		}
		select {
		case <-ch:
			if s.lifecycle.ctx != nil && s.lifecycle.ctx.Err() != nil {
				return nil, s.lifecycle.ctx.Err()
			}
			s.harnessState.mu.Lock()
			cached = s.harnessState.cache
			s.harnessState.mu.Unlock()
			if len(cached) > 0 {
				return cached, nil
			}
			refresh = false
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

func (s *Server) runHarnessProbe(baseCtx context.Context, ch chan struct{}, gen uint64, refresh bool, baseCache []runtime.DetectedHarness) {
	defer s.lifecycle.bgWG.Done()
	closed := false
	closeDone := func() {
		if !closed {
			closed = true
			close(ch)
		}
	}
	defer func() {
		s.harnessState.mu.Lock()
		if s.harnessState.inFlight == ch {
			s.harnessState.inFlight = nil
		}
		s.harnessState.mu.Unlock()
		closeDone()
	}()

	if refresh {
		runtime.HydrateProcessPATH(true)
		if s.accounts != nil {
			s.accounts.InvalidateCache()
		}
	}
	if baseCtx.Err() != nil {
		return
	}

	probeCtx, cancel := context.WithTimeout(baseCtx, 15*time.Second)
	defer cancel()

	s.harnessState.mu.Lock()
	detectFn := s.harnessState.detectFn
	s.harnessState.mu.Unlock()

	var detected []runtime.DetectedHarness
	if detectFn != nil {
		detected = detectFn(probeCtx)
	} else {
		detected = runtime.DetectLocalHarnesses(probeCtx)
	}
	if baseCtx.Err() != nil {
		return
	}

	preserveCachedLiveModels(detected, baseCache)

	s.harnessState.mu.Lock()
	current := s.harnessState.generation == gen
	if current {
		s.harnessState.cache = detected
	}
	if s.harnessState.inFlight == ch {
		s.harnessState.inFlight = nil
	}
	s.harnessState.mu.Unlock()

	if !current {
		closeDone()
		return
	}

	// A CLI probe verifies only the default identity, not bound accounts or per-member providers.
	s.harnessState.authFailureMu.Lock()
	for _, h := range detected {
		if h.Installed && h.AuthStatus == runtime.AuthStateLoggedIn {
			delete(s.harnessState.authFailures, makeAuthFailureKey(h.ID, ""))
		}
	}
	s.harnessState.authFailureMu.Unlock()

	closeDone()
	s.syncNewLibraryTargets()
	s.maybeAutoProvisionAgents(baseCtx, readyAdaptersFromHarnesses(detected))
	s.publishAgentsChanged(context.Background(), nil)
}

func (s *Server) lifeCtxOrBg() context.Context {
	if s != nil && s.lifecycle.ctx != nil {
		return s.lifecycle.ctx
	}
	return context.Background()
}

func readyAdaptersFromHarnesses(detected []runtime.DetectedHarness) []string {
	loggedIn := make([]string, 0, len(detected))
	unknown := make([]string, 0, len(detected))
	for _, h := range detected {
		if !h.Installed || h.AuthStatus == runtime.AuthStateLoggedOut {
			continue
		}
		if h.AuthStatus == runtime.AuthStateLoggedIn {
			loggedIn = append(loggedIn, h.ID)
		} else {
			unknown = append(unknown, h.ID)
		}
	}
	return append(loggedIn, unknown...)
}

func (s *Server) isAdapterInstalledForProvision(adapter string) bool {
	adp := strings.ToLower(strings.TrimSpace(adapter))
	if adp == "" {
		return false
	}
	if hm := s.snapshotHarnessesMap(); hm != nil {
		if h, ok := hm[adp]; ok {
			return h.Installed
		}
		return false
	}
	sp, ok := runtime.FindSpec(adp)
	if !ok {
		return false
	}
	_, found := runtime.ResolveSpecBinary(sp)
	return found
}

// maybeAutoProvisionAgents idempotently seeds starter agents on a blank install
// strictly when agents == 0 and agents_auto_seeded != "1".
func (s *Server) maybeAutoProvisionAgents(ctx context.Context, readyAdapters []string) int {
	return s.maybeAutoProvisionAgentsWithAccounts(ctx, readyAdapters, nil)
}

func (s *Server) maybeAutoProvisionAgentsWithAccounts(ctx context.Context, readyAdapters []string, accountByAdapter map[string]string) int {
	if s == nil || s.store == nil || len(readyAdapters) == 0 {
		return 0
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		return 0
	}
	s.harnessState.autoProvisionMu.Lock()
	defer s.harnessState.autoProvisionMu.Unlock()
	created, err := s.store.AutoProvisionAgentsWithAccounts(ctx, readyAdapters, accountByAdapter)
	if err != nil {
		log.Printf("warn: auto-provision agents: %v", err)
		return 0
	}
	return len(created)
}

func (s *Server) maybeAutoProvisionForAdapter(ctx context.Context, adapter string) int {
	return s.maybeAutoProvisionForAdaptersWithAccounts(ctx, []string{adapter}, nil)
}

func (s *Server) maybeAutoProvisionForAdapterWithAccount(ctx context.Context, adapter, accountID string) int {
	adp := strings.ToLower(strings.TrimSpace(adapter))
	var bindings map[string]string
	if adp != "" && strings.TrimSpace(accountID) != "" {
		bindings = map[string]string{adp: strings.TrimSpace(accountID)}
	}
	return s.maybeAutoProvisionForAdaptersWithAccounts(ctx, []string{adp}, bindings)
}

func (s *Server) maybeAutoProvisionForAdaptersWithAccounts(ctx context.Context, adapters []string, accountByAdapter map[string]string) int {
	if s == nil || s.store == nil || len(adapters) == 0 {
		return 0
	}
	seen := make(map[string]bool, len(adapters))
	installed := make([]string, 0, len(adapters))
	for _, raw := range adapters {
		adp := strings.ToLower(strings.TrimSpace(raw))
		if adp == "" || seen[adp] {
			continue
		}
		seen[adp] = true
		if s.isAdapterInstalledForProvision(adp) {
			installed = append(installed, adp)
		}
	}
	return s.maybeAutoProvisionAgentsWithAccounts(ctx, installed, accountByAdapter)
}

func preserveCachedLiveModels(detected, cached []runtime.DetectedHarness) {
	if len(cached) == 0 {
		return
	}
	prevByID := make(map[string]runtime.DetectedHarness, len(cached))
	for _, prev := range cached {
		prevByID[prev.ID] = prev
	}
	for i := range detected {
		cur := detected[i]
		if cur.ModelsSource == "live" || !cur.Installed {
			continue
		}
		if prev, ok := prevByID[cur.ID]; ok && prev.Installed && prev.ModelsSource == "live" {
			detected[i].Models = prev.Models
			detected[i].ModelOptions = prev.ModelOptions
			detected[i].ModelsSource = prev.ModelsSource
			detected[i].DefaultModel = prev.DefaultModel
			detected[i].DefaultModelLabel = prev.DefaultModelLabel
			detected[i].DefaultEffortLevels = prev.DefaultEffortLevels
			detected[i].DefaultEffort = prev.DefaultEffort
		}
	}
}

func (s *Server) handleListHarnesses(w http.ResponseWriter, r *http.Request) {
	refresh := r.URL.Query().Get("refresh") == "1" || r.URL.Query().Get("refresh") == "true"
	cached, _, err := s.startHarnessProbe(refresh)
	if err != nil {
		writeErr(w, http.StatusRequestTimeout, err)
		return
	}
	if len(cached) == 0 {
		cached = runtime.BuildLocalHarnessSkeletons()
	}
	writeJSON(w, http.StatusOK, map[string]any{"harnesses": cached})
}

func (s *Server) lookupDefaultEffort(_ context.Context, adapter, model string) string {
	adapter = strings.TrimSpace(adapter)
	model = strings.TrimSpace(model)
	if adapter == "" || strings.EqualFold(adapter, "mock") {
		return ""
	}
	s.harnessState.mu.Lock()
	cached := s.harnessState.cache
	s.harnessState.mu.Unlock()
	for _, h := range cached {
		if !strings.EqualFold(h.ID, adapter) {
			continue
		}
		if model != "" {
			if opt := runtime.ResolveModelOption(h.ModelOptions, model); opt != nil && strings.TrimSpace(opt.DefaultEffort) != "" {
				return strings.TrimSpace(opt.DefaultEffort)
			}
		}
		if strings.TrimSpace(h.DefaultEffort) != "" {
			return strings.TrimSpace(h.DefaultEffort)
		}
	}
	for _, spec := range runtime.AllSpecs() {
		if strings.EqualFold(spec.ID, adapter) {
			return strings.TrimSpace(spec.DefaultEffort)
		}
	}
	return ""
}

func (s *Server) handleStartHarnessLogin(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		Method string `json:"method"`
	}
	if err := decodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	snap, err := s.harnessState.loginMgr.Start(id, body.Method)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"flow": snap})
}

func (s *Server) handleGetHarnessLogin(w http.ResponseWriter, r *http.Request) {
	flowID := strings.TrimSpace(r.PathValue("flowId"))
	snap, ok := s.harnessState.loginMgr.Get(flowID)
	if !ok {
		writeErr(w, http.StatusNotFound, errors.New("login flow not found"))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"flow": snap})
}

func (s *Server) handleHarnessLoginInput(w http.ResponseWriter, r *http.Request) {
	flowID := strings.TrimSpace(r.PathValue("flowId"))
	var body struct {
		Text string `json:"text"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if strings.TrimSpace(body.Text) == "" {
		writeErr(w, http.StatusBadRequest, errors.New("input text is required"))
		return
	}
	snap, err := s.harnessState.loginMgr.SendInput(flowID, body.Text)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"flow": snap})
}

func (s *Server) handleCancelHarnessLogin(w http.ResponseWriter, r *http.Request) {
	flowID := strings.TrimSpace(r.PathValue("flowId"))
	snap, ok := s.harnessState.loginMgr.Cancel(flowID)
	if !ok {
		writeErr(w, http.StatusNotFound, errors.New("login flow not found"))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"flow": snap})
}

func (s *Server) handleRetryAgent(w http.ResponseWriter, r *http.Request) {
	topicID := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		AgentID string `json:"agentId"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if err := s.engine.RetryAgent(r.Context(), topicID, body.AgentID); err != nil {
		writeErrOrNotFound(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// --- UI Style & Locale ---

func (s *Server) buildUIStyleSnapshot(ctx context.Context) (map[string]any, error) {
	style, err := s.store.GetUIStyle(ctx)
	if err != nil {
		return nil, err
	}
	localePref, err := s.store.GetLocalePref(ctx)
	if err != nil {
		return nil, err
	}
	resolvedLocale := i18n.ResolveLocale(localePref)
	rawAgents, err := s.store.ListAgents(ctx)
	if err != nil {
		return nil, err
	}
	resolvedAgents := store.ResolveAgentsForStyleAndLocale(rawAgents, style, resolvedLocale)
	agents := s.EvaluateAgentsReadiness(ctx, resolvedAgents)
	return map[string]any{
		"style":          style,
		"locale":         localePref,
		"resolvedLocale": resolvedLocale,
		"presets":        store.AllCatCafePresetsForLocale(resolvedLocale),
		"agents":         agents,
		"userProfile":    s.resolveUserProfile(ctx),
	}, nil
}

func (s *Server) handleGetUIStyle(w http.ResponseWriter, r *http.Request) {
	snap, err := s.buildUIStyleSnapshot(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleSetUIStyle(w http.ResponseWriter, r *http.Request) {
	var raw map[string]json.RawMessage
	if err := decodeJSON(r, &raw); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	rawStyle, hasStyle := raw["style"]
	rawLocale, hasLocale := raw["locale"]
	if !hasStyle && !hasLocale {
		writeErr(w, http.StatusBadRequest, errors.New("at least one of style or locale is required"))
		return
	}
	var parsedStyle store.UIStyle
	if hasStyle {
		var styleStr string
		if strings.TrimSpace(string(rawStyle)) == "null" || json.Unmarshal(rawStyle, &styleStr) != nil {
			writeErr(w, http.StatusBadRequest, errors.New("style must be catcafe or minimal"))
			return
		}
		parsed, ok := store.ParseUIStyle(styleStr)
		if !ok {
			writeErr(w, http.StatusBadRequest, errors.New("style must be catcafe or minimal"))
			return
		}
		parsedStyle = parsed
	}
	var parsedLocale i18n.LocalePref
	if hasLocale {
		var localeStr string
		if strings.TrimSpace(string(rawLocale)) == "null" || json.Unmarshal(rawLocale, &localeStr) != nil {
			writeErr(w, http.StatusBadRequest, errors.New("locale must be auto, zh-CN, or en"))
			return
		}
		parsed, ok := i18n.ParseLocalePref(localeStr)
		if !ok {
			writeErr(w, http.StatusBadRequest, errors.New("locale must be auto, zh-CN, or en"))
			return
		}
		parsedLocale = parsed
	}
	s.harnessState.agentMutationMu.Lock()
	if hasStyle {
		if err := s.store.SetUIStyle(r.Context(), parsedStyle); err != nil {
			s.harnessState.agentMutationMu.Unlock()
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
	}
	if hasLocale {
		if err := s.store.SetLocalePref(r.Context(), parsedLocale); err != nil {
			s.harnessState.agentMutationMu.Unlock()
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
	}
	nextStyle, _ := s.store.GetUIStyle(r.Context())
	nextLoc := s.store.GetResolvedLocale(r.Context())
	if _, err := s.store.ReconcileAgentNamesForStyleAndLocale(r.Context(), nextStyle, nextLoc); err != nil {
		s.harnessState.agentMutationMu.Unlock()
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	s.harnessState.agentMutationMu.Unlock()
	snap, err := s.buildUIStyleSnapshot(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
		Type: "ui_style_changed",
		Data: snap,
	})
	writeJSON(w, http.StatusOK, snap)
}
