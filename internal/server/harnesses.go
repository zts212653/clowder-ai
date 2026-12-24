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
	res, err := s.store.Search(r.Context(), store.SearchOptions{
		Query:       q,
		ProjectID:   strings.TrimSpace(r.URL.Query().Get("project_id")),
		ProjectPath: strings.TrimSpace(r.URL.Query().Get("project_path")),
		TopicID:     strings.TrimSpace(r.URL.Query().Get("topic_id")),
		Channel:     strings.TrimSpace(r.URL.Query().Get("channel")),
		Archived:    strings.TrimSpace(r.URL.Query().Get("archived")),
		Limit:       limit,
	})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

const defaultHarnessFastWait = 400 * time.Millisecond

func (s *Server) harnessFastWait() time.Duration {
	s.harnessState.mu.Lock()
	d := s.harnessState.fastWait
	s.harnessState.mu.Unlock()
	if d > 0 {
		return d
	}
	return defaultHarnessFastWait
}

func (s *Server) invalidateHarnessesCache() {
	s.harnessState.mu.Lock()
	s.harnessState.cache = nil
	s.harnessState.cachePartial = false
	s.harnessState.generation++
	s.harnessState.mu.Unlock()
}

// triggerAsyncHarnessRefresh schedules a tracked background harness refresh that is
// cancelled and reaped when Server.Close() runs.
func (s *Server) triggerAsyncHarnessRefresh(refresh bool, timeout time.Duration) {
	s.lifecycle.mu.Lock()
	if s.lifecycle.closed {
		s.lifecycle.mu.Unlock()
		return
	}
	parent := s.lifecycle.ctx
	s.lifecycle.bgWG.Add(1)
	s.lifecycle.mu.Unlock()

	go func() {
		defer s.lifecycle.bgWG.Done()
		ctx, cancel := context.WithTimeout(parent, timeout)
		defer cancel()
		_, _ = s.getHarnesses(ctx, refresh)
	}()
}

// WarmHarnesses asynchronously primes the local harness & model cache after startup.
func (s *Server) WarmHarnesses(ctx context.Context) {
	s.lifecycle.mu.Lock()
	if s.lifecycle.closed {
		s.lifecycle.mu.Unlock()
		return
	}
	lifeCtx := s.lifecycle.ctx
	s.lifecycle.bgWG.Add(1)
	s.lifecycle.mu.Unlock()

	go func() {
		defer s.lifecycle.bgWG.Done()
		if ctx == nil {
			ctx = lifeCtx
		} else {
			var cancel context.CancelFunc
			ctx, cancel = context.WithCancel(ctx)
			stop := context.AfterFunc(lifeCtx, cancel)
			defer stop()
			defer cancel()
		}
		_, _ = s.getHarnesses(ctx, false)
	}()
}

// ensureHarnessProbe returns an already-complete cached snapshot when available,
// or joins/starts the single in-flight background probe for the current cache generation.
func (s *Server) ensureHarnessProbe(refresh bool) ([]runtime.DetectedHarness, *harnessProbeRun, error) {
	s.harnessState.mu.Lock()
	if !refresh && len(s.harnessState.cache) > 0 && !s.harnessState.cachePartial {
		cached := s.harnessState.cache
		s.harnessState.mu.Unlock()
		return cached, nil, nil
	}
	if run := s.harnessState.inFlight; run != nil && run.gen == s.harnessState.generation {
		s.harnessState.mu.Unlock()
		return nil, run, nil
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
	if !refresh && len(s.harnessState.cache) > 0 && !s.harnessState.cachePartial {
		cached := s.harnessState.cache
		s.harnessState.mu.Unlock()
		s.lifecycle.bgWG.Done()
		return cached, nil, nil
	}
	if run := s.harnessState.inFlight; run != nil && run.gen == s.harnessState.generation {
		s.harnessState.mu.Unlock()
		s.lifecycle.bgWG.Done()
		return nil, run, nil
	}
	run := &harnessProbeRun{
		done:      make(chan struct{}),
		startedAt: time.Now(),
		gen:       s.harnessState.generation,
		refresh:   refresh,
		baseCache: s.harnessState.cache,
	}
	s.harnessState.inFlight = run
	s.harnessState.mu.Unlock()

	go s.runHarnessProbe(baseCtx, run)
	return nil, run, nil
}

func (s *Server) getHarnesses(ctx context.Context, refresh bool) ([]runtime.DetectedHarness, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		cached, run, err := s.ensureHarnessProbe(refresh)
		if err != nil {
			return nil, err
		}
		if run == nil {
			return cached, nil
		}
		select {
		case <-run.done:
			if s.lifecycle.ctx != nil {
				if err := s.lifecycle.ctx.Err(); err != nil {
					return nil, err
				}
			}
			s.harnessState.mu.Lock()
			cached = s.harnessState.cache
			partial := s.harnessState.cachePartial
			s.harnessState.mu.Unlock()
			if len(cached) > 0 && !partial {
				return cached, nil
			}
			refresh = false
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

// getHarnessesFast serves HTTP callers within a short bounded fast window while
// letting slow CLI probes finish asynchronously in the background.
func (s *Server) getHarnessesFast(ctx context.Context, refresh bool) ([]runtime.DetectedHarness, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	cached, run, err := s.ensureHarnessProbe(refresh)
	if err != nil {
		return nil, err
	}
	if run == nil {
		return cached, nil
	}

	remaining := s.harnessFastWait() - time.Since(run.startedAt)
	if remaining > 0 {
		timer := time.NewTimer(remaining)
		defer timer.Stop()
		select {
		case <-run.done:
		case <-timer.C:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	if s.lifecycle.ctx != nil {
		if err := s.lifecycle.ctx.Err(); err != nil {
			return nil, err
		}
	}

	s.harnessState.mu.Lock()
	snap := s.harnessState.cache
	s.harnessState.mu.Unlock()
	if len(snap) > 0 {
		return snap, nil
	}
	return runtime.BuildLocalHarnessSkeletons(), nil
}

func (s *Server) runHarnessProbe(baseCtx context.Context, run *harnessProbeRun) {
	defer s.lifecycle.bgWG.Done()
	doneClosed := false
	closeRun := func() {
		if !doneClosed {
			doneClosed = true
			close(run.done)
		}
	}
	defer func() {
		s.harnessState.mu.Lock()
		if s.harnessState.inFlight == run {
			s.harnessState.inFlight = nil
		}
		s.harnessState.mu.Unlock()
		closeRun()
	}()

	if run.refresh {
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
		detected = runtime.DetectLocalHarnessesProgressive(probeCtx, func(partial []runtime.DetectedHarness) {
			if baseCtx.Err() != nil {
				return
			}
			preserveCachedHarnessFields(partial, run.baseCache)
			s.harnessState.mu.Lock()
			if s.harnessState.generation == run.gen {
				s.harnessState.cache = partial
				s.harnessState.cachePartial = true
			}
			s.harnessState.mu.Unlock()
		})
	}
	if baseCtx.Err() != nil {
		return
	}

	preserveCachedLiveModels(detected, run.baseCache)

	s.harnessState.mu.Lock()
	current := s.harnessState.generation == run.gen
	if current {
		s.harnessState.cache = detected
		s.harnessState.cachePartial = false
	}
	if s.harnessState.inFlight == run {
		s.harnessState.inFlight = nil
	}
	s.harnessState.mu.Unlock()

	if !current {
		closeRun()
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

	// Unblock callers waiting on the probe result as soon as cache & auth readiness are updated.
	closeRun()

	s.syncNewLibraryTargets()
	s.maybeAutoProvisionAgents(baseCtx, readyAdaptersFromHarnesses(detected))
	s.publishAgentsChanged(context.Background(), nil)
	s.publishHarnessesChanged(detected)
}

func (s *Server) publishHarnessesChanged(harnesses []runtime.DetectedHarness) {
	if s == nil || s.engine == nil || len(harnesses) == 0 {
		return
	}
	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
		Type: "harnesses_changed",
		Data: map[string]any{"harnesses": harnesses},
	})
}

func preserveCachedHarnessFields(partial, cached []runtime.DetectedHarness) {
	if len(cached) == 0 {
		return
	}
	prevByID := make(map[string]runtime.DetectedHarness, len(cached))
	for _, prev := range cached {
		prevByID[prev.ID] = prev
	}
	for i := range partial {
		cur := partial[i]
		if !cur.Installed {
			continue
		}
		prev, ok := prevByID[cur.ID]
		if !ok || !prev.Installed {
			continue
		}
		if cur.Version == "" && prev.Version != "" {
			partial[i].Version = prev.Version
		}
		if cur.AuthStatus == "" && prev.AuthStatus != "" {
			partial[i].AuthStatus = prev.AuthStatus
			partial[i].AuthAccount = prev.AuthAccount
			partial[i].AuthDetail = prev.AuthDetail
			partial[i].AuthProvider = prev.AuthProvider
		}
		if cur.ModelsSource != "live" && prev.ModelsSource == "live" {
			partial[i].Models = prev.Models
			partial[i].ModelOptions = prev.ModelOptions
			partial[i].ModelsSource = prev.ModelsSource
			partial[i].DefaultModel = prev.DefaultModel
			partial[i].DefaultModelLabel = prev.DefaultModelLabel
			partial[i].DefaultEffortLevels = prev.DefaultEffortLevels
			partial[i].DefaultEffort = prev.DefaultEffort
		}
	}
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

	detected, err := s.getHarnessesFast(r.Context(), refresh)
	if err != nil {
		writeErr(w, http.StatusRequestTimeout, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"harnesses": detected})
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
