package server

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func (s *Server) handleSearch(w http.ResponseWriter, r *http.Request) {
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	perTopic := queryInt(r, "per_topic", 0)
	if perTopic > 5 {
		perTopic = 5
	}
	sender := strings.TrimSpace(r.URL.Query().Get("sender_type"))
	if sender != "" && sender != "user" && sender != "agent" {
		writeErr(w, http.StatusBadRequest, errors.New("invalid sender_type"))
		return
	}
	speakers := r.URL.Query().Get("include_speakers")
	rawWorks := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("include_works")))
	res, err := s.store.Search(r.Context(), store.SearchOptions{
		Query:        q,
		ProjectID:    strings.TrimSpace(r.URL.Query().Get("project_id")),
		ProjectPath:  strings.TrimSpace(r.URL.Query().Get("project_path")),
		TopicID:      strings.TrimSpace(r.URL.Query().Get("topic_id")),
		Channel:      "public", // HTTP has no authenticated agent viewer.
		Archived:     strings.TrimSpace(r.URL.Query().Get("archived")),
		Limit:        queryInt(r, "limit", 30),
		Offset:       queryInt(r, "offset", 0),
		PerTopic:     perTopic,
		IncludeWorks: rawWorks == "1" || rawWorks == "true",

		SenderType:      sender,
		AgentID:         strings.TrimSpace(r.URL.Query().Get("agent_id")),
		IncludeSpeakers: speakers == "1" || speakers == "true",
	})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func queryInt(r *http.Request, key string, def int) int {
	if n, err := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get(key))); err == nil && n > 0 {
		return n
	}
	return def
}

func (s *Server) invalidateHarnessesCache() {
	s.harnessState.mu.Lock()
	s.harnessState.cache = nil
	s.harnessState.hostLoggedOutDetail = nil
	s.harnessState.generation++
	s.harnessState.inFlight = nil
	s.harnessState.mu.Unlock()
}

// supersedeHarnessesProbeForAdapter resets cached auth/model state for adapter back to its
// fallback skeleton and cancels any stale in-flight probe while preserving Installed/Path/Version
// and other adapters' cached entries until the replacement probe finishes.
// It reports whether any prior cache or in-flight probe existed and should be refreshed.
func (s *Server) supersedeHarnessesProbeForAdapter(adapter string) bool {
	adp := strings.ToLower(strings.TrimSpace(adapter))
	s.harnessState.mu.Lock()
	hadState := len(s.harnessState.cache) > 0 || s.harnessState.inFlight != nil
	if adp != "" && len(s.harnessState.cache) > 0 {
		next := make([]runtime.DetectedHarness, len(s.harnessState.cache))
		copy(next, s.harnessState.cache)
		for i := range next {
			if strings.EqualFold(next[i].ID, adp) {
				if skel, ok := runtime.BuildHarnessSkeleton(next[i].ID); ok {
					skel.Installed = next[i].Installed
					skel.Path = next[i].Path
					skel.Version = next[i].Version
					next[i] = skel
				} else {
					next[i].ModelsSource = "fallback"
					next[i].Models = nil
					next[i].ModelOptions = nil
					next[i].DefaultModel = ""
					next[i].DefaultModelLabel = ""
					next[i].AuthStatus = runtime.AuthStateUnknown
					next[i].AuthAccount = ""
					next[i].AuthDetail = ""
					next[i].AuthProvider = ""
				}
			}
		}
		s.harnessState.cache = next
	}
	if adp != "" && s.harnessState.hostLoggedOutDetail != nil {
		delete(s.harnessState.hostLoggedOutDetail, adp)
	}
	s.harnessState.generation++
	s.harnessState.inFlight = nil
	s.harnessState.mu.Unlock()
	return hadState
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
	baseCtx, doneBg, err := s.acquireBackground(false)
	if err != nil {
		return nil, nil, err
	}

	s.harnessState.mu.Lock()
	if !refresh && len(s.harnessState.cache) > 0 {
		cached := s.harnessState.cache
		s.harnessState.mu.Unlock()
		doneBg()
		return cached, nil, nil
	}
	if ch := s.harnessState.inFlight; ch != nil {
		cached := s.harnessState.cache
		s.harnessState.mu.Unlock()
		doneBg()
		return cached, ch, nil
	}
	ch := make(chan struct{})
	gen := s.harnessState.generation
	baseCache := s.harnessState.cache
	s.harnessState.inFlight = ch
	s.harnessState.mu.Unlock()

	go s.runHarnessProbe(baseCtx, doneBg, ch, gen, refresh, baseCache)
	return baseCache, ch, nil
}

func (s *Server) cachedHarnesses() []runtime.DetectedHarness {
	s.harnessState.mu.Lock()
	cached := s.harnessState.cache
	s.harnessState.mu.Unlock()
	return cached
}

func (s *Server) waitCachedHarnesses(ctx context.Context, timeout time.Duration) []runtime.DetectedHarness {
	s.harnessState.mu.Lock()
	cached, ch := s.harnessState.cache, s.harnessState.inFlight
	s.harnessState.mu.Unlock()
	if len(cached) == 0 && ch != nil {
		timer := time.NewTimer(timeout)
		select {
		case <-ch:
			cached = s.cachedHarnesses()
		case <-ctx.Done():
		case <-timer.C:
		}
		timer.Stop()
	}
	return cached
}

func (s *Server) clearLoggedOutHarnessCache(adapter string) bool {
	s.harnessState.mu.Lock()
	defer s.harnessState.mu.Unlock()
	for i, h := range s.harnessState.cache {
		if h.AuthStatus == runtime.AuthStateLoggedOut && strings.EqualFold(h.ID, adapter) {
			// Readers may still hold the previous snapshot.
			cache := slices.Clone(s.harnessState.cache)
			cache[i].AuthStatus, cache[i].AuthDetail, cache[i].AuthAccount = runtime.AuthStateUnknown, "", ""
			s.harnessState.cache = cache
			return true
		}
	}
	return false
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
			if err := s.lifecycleCtxErr(); err != nil {
				return nil, err
			}
			cached = s.cachedHarnesses()
			if len(cached) > 0 {
				return cached, nil
			}
			refresh = false
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

func (s *Server) runHarnessProbe(baseCtx context.Context, doneBg func(), ch chan struct{}, gen uint64, refresh bool, baseCache []runtime.DetectedHarness) {
	defer doneBg()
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
		if s.accountsManager() != nil {
			s.accountsManager().InvalidateCache()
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
	var managedBindings map[string]string
	var hostLoggedOut map[string]string
	if detectFn != nil {
		detected = detectFn(probeCtx)
	} else {
		if baseCtx.Err() == nil && s.accountsManager() != nil {
			_ = s.accountsManager().ReconcileDSHProviders()
		}
		detected = runtime.DetectLocalHarnesses(probeCtx)
		if baseCtx.Err() == nil && s.accountsManager() != nil {
			managedCtx, managedCancel := context.WithTimeout(baseCtx, 15*time.Second)
			managedBindings, hostLoggedOut = s.enrichHarnessesFromManagedAccounts(managedCtx, detected)
			managedCancel()
		}
	}
	if baseCtx.Err() != nil {
		return
	}

	preserveCachedLiveModels(detected, baseCache)

	s.harnessState.mu.Lock()
	current := s.harnessState.generation == gen
	if current {
		s.harnessState.cache = detected
		s.harnessState.hostLoggedOutDetail = hostLoggedOut
	}
	if s.harnessState.inFlight == ch {
		s.harnessState.inFlight = nil
	}
	s.harnessState.mu.Unlock()

	if !current {
		closeDone()
		return
	}

	// Clear auth failures only for the identity actually verified by this probe.
	s.harnessState.authFailureMu.Lock()
	for _, h := range detected {
		if h.Installed && h.AuthStatus == runtime.AuthStateLoggedIn {
			key := makeAuthFailureKey(h.ID, managedBindings[h.ID])
			if probeSupersedesAuthFailure(s.harnessState.authFailures[key]) {
				delete(s.harnessState.authFailures, key)
			}
		}
	}
	s.harnessState.authFailureMu.Unlock()

	closeDone()
	s.syncNewLibraryTargets()
	s.maybeAutoProvisionAgentsWithAccounts(baseCtx, readyAdaptersFromHarnesses(detected), managedBindings)
	s.publishAgentsChanged(context.Background(), nil)
}

// enrichHarnessesFromManagedAccounts falls back to the best non-lapsed vault account
// ONLY when an installed CLI's host probe explicitly reported logged_out, and replaces
// the harness auth & model catalog ONLY when the managed account itself verifies logged_in.
func (s *Server) enrichHarnessesFromManagedAccounts(ctx context.Context, detected []runtime.DetectedHarness) (map[string]string, map[string]string) {
	if s == nil || s.accountsManager() == nil || len(detected) == 0 || ctx.Err() != nil {
		return nil, nil
	}
	type probeOutcome struct {
		applied    bool
		managed    runtime.DetectedHarness
		accountID  string
		hostDetail string
	}
	outcomes := make([]probeOutcome, len(detected))
	var wg sync.WaitGroup
	for i := range detected {
		h := detected[i]
		if !h.Installed || h.AuthStatus != runtime.AuthStateLoggedOut {
			continue
		}
		wg.Add(1)
		go func(idx int, orig runtime.DetectedHarness) {
			defer wg.Done()
			prep, ok, err := s.accountsManager().PrepareProbeRuntime(ctx, orig.ID)
			if err != nil || !ok {
				return
			}
			if prep.Cleanup != nil {
				defer prep.Cleanup()
			}
			managed := runtime.DetectedHarness{
				ID:        orig.ID,
				Installed: orig.Installed,
				Path:      orig.Path,
			}
			if !runtime.ProbeHarnessWithEnv(ctx, &managed, runtime.ProbeEnvOverrides{
				ExtraEnv: prep.ExtraEnv,
				StripEnv: prep.StripEnv,
			}) || managed.AuthStatus != runtime.AuthStateLoggedIn {
				return
			}
			if strings.TrimSpace(managed.AuthAccount) == "" {
				managed.AuthAccount = prep.AccountAlias
			}
			outcomes[idx] = probeOutcome{
				applied:    true,
				managed:    managed,
				accountID:  prep.AccountID,
				hostDetail: orig.AuthDetail,
			}
		}(i, h)
	}
	wg.Wait()

	var bindings, hostLoggedOut map[string]string
	for i, out := range outcomes {
		if !out.applied {
			continue
		}
		dst := &detected[i]
		if out.managed.ModelsSource == "live" && len(out.managed.ModelOptions) > 0 {
			copyLiveModelFields(dst, out.managed)
		}
		dst.AuthStatus = runtime.AuthStateLoggedIn
		dst.AuthAccount = out.managed.AuthAccount
		dst.AuthDetail = out.managed.AuthDetail
		dst.AuthProvider = out.managed.AuthProvider
		if bindings == nil {
			bindings = map[string]string{}
			hostLoggedOut = map[string]string{}
		}
		adp := strings.ToLower(strings.TrimSpace(dst.ID))
		bindings[dst.ID] = out.accountID
		hostLoggedOut[adp] = out.hostDetail
	}
	return bindings, hostLoggedOut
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
	if s.accountsManager() != nil && len(accountByAdapter) > 0 {
		filteredAdapters := make([]string, 0, len(readyAdapters))
		filteredBindings := make(map[string]string, len(accountByAdapter))
		for _, adp := range readyAdapters {
			if accID := strings.TrimSpace(accountByAdapter[adp]); accID != "" {
				if s.accountsManager().CheckAgentAccountReadiness(adp, accID).ExplicitlyInvalid {
					continue
				}
				filteredBindings[adp] = accID
			}
			filteredAdapters = append(filteredAdapters, adp)
		}
		if len(filteredAdapters) == 0 {
			return 0
		}
		readyAdapters = filteredAdapters
		accountByAdapter = filteredBindings
	}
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

func copyLiveModelFields(dst *runtime.DetectedHarness, src runtime.DetectedHarness) {
	dst.Models = src.Models
	dst.ModelOptions = src.ModelOptions
	dst.ModelsSource = src.ModelsSource
	dst.DefaultModel = src.DefaultModel
	dst.DefaultModelLabel = src.DefaultModelLabel
	if len(src.DefaultEffortLevels) > 0 {
		dst.DefaultEffortLevels = src.DefaultEffortLevels
	}
	if src.DefaultEffort != "" {
		dst.DefaultEffort = src.DefaultEffort
	}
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
			copyLiveModelFields(&detected[i], prev)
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
	if q := r.URL.Query().Get("slim"); q == "1" || q == "true" {
		agents, _ := s.store.ListAgents(r.Context())
		cached = slimHarnessesForAgents(cached, agents)
	}
	writeJSON(w, http.StatusOK, map[string]any{"harnesses": cached})
}

func (s *Server) lookupDefaultEffort(_ context.Context, adapter, model string) string {
	adapter = strings.TrimSpace(adapter)
	if adapter == "" || strings.EqualFold(adapter, "mock") {
		return ""
	}
	s.harnessState.mu.Lock()
	cached := s.harnessState.cache
	s.harnessState.mu.Unlock()
	if h, res, ok := runtime.ResolveEffectiveModel(cached, adapter, model); ok {
		if res.Option != nil && strings.TrimSpace(res.Option.DefaultEffort) != "" {
			return strings.TrimSpace(res.Option.DefaultEffort)
		}
		if strings.TrimSpace(h.DefaultEffort) != "" {
			return strings.TrimSpace(h.DefaultEffort)
		}
	}
	if spec, ok := runtime.FindSpec(adapter); ok {
		return strings.TrimSpace(spec.DefaultEffort)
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
