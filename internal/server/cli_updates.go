package server

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/cliupdate"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
)

const (
	cliUpdateAutoCheckKey  = "cli_update_auto_check"
	cliUpdateDismissedKey  = "cli_update_dismissed"
	cliUpdateInitialDelay  = 5 * time.Second
	cliUpdateCheckInterval = 15 * time.Minute
)

type cliUpdateSnapshotResponse struct {
	cliupdate.Snapshot
	AutoCheck         bool              `json:"autoCheck"`
	DismissedVersions map[string]string `json:"dismissedVersions,omitempty"`
}

type cliUpdateLoop struct {
	server    *Server
	initDelay time.Duration
	tickEvery time.Duration

	mu      sync.Mutex
	started bool
	stopCh  chan struct{}
	cancel  context.CancelFunc
	wg      sync.WaitGroup
}

func newCLIUpdateLoop(s *Server) *cliUpdateLoop {
	return &cliUpdateLoop{
		server:    s,
		initDelay: cliUpdateInitialDelay,
		tickEvery: cliUpdateCheckInterval,
	}
}

func (l *cliUpdateLoop) Start() {
	if l == nil || l.server == nil {
		return
	}
	l.mu.Lock()
	if l.started {
		l.mu.Unlock()
		return
	}
	l.started = true
	l.stopCh = make(chan struct{})
	loopCtx, cancel := context.WithCancel(context.Background())
	l.cancel = cancel
	stopCh := l.stopCh
	l.mu.Unlock()

	l.wg.Add(1)
	go func() {
		defer l.wg.Done()
		initTimer := time.NewTimer(l.initDelay)
		select {
		case <-stopCh:
			initTimer.Stop()
			return
		case <-initTimer.C:
			l.runOnce(loopCtx)
		}
		ticker := time.NewTicker(l.tickEvery)
		defer ticker.Stop()
		for {
			select {
			case <-stopCh:
				return
			case <-ticker.C:
				l.runOnce(loopCtx)
			}
		}
	}()
}

func (l *cliUpdateLoop) Stop() {
	if l == nil {
		return
	}
	l.mu.Lock()
	if !l.started {
		l.mu.Unlock()
		return
	}
	l.started = false
	cancel := l.cancel
	l.cancel = nil
	close(l.stopCh)
	l.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	l.wg.Wait()
}

func (l *cliUpdateLoop) runOnce(parent context.Context) {
	if parent == nil {
		parent = context.Background()
	}
	ctx, cancel := context.WithTimeout(parent, 45*time.Second)
	defer cancel()
	enabled, err := l.server.cliUpdateAutoCheckEnabled(ctx)
	if err != nil {
		if ctx.Err() == nil {
			log.Printf("warn: cli update auto-check setting read failed: %v", err)
		}
		return
	}
	if !enabled {
		return
	}
	mgr := l.server.ensureCLIUpdateMgr()
	mgr.CheckAll(ctx, false)
}

func (s *Server) ensureCLIUpdateMgr() *cliupdate.Manager {
	s.updateState.cliMu.Lock()
	defer s.updateState.cliMu.Unlock()
	if s.updateState.cliMgr == nil {
		s.updateState.cliMgr = cliupdate.NewManager(cliupdate.Options{
			WorkingTopicsFn: s.workingTopicsByAdapter,
			OnScanComplete:  s.syncNewLibraryTargets,
			OnChange: func(snap cliupdate.Snapshot) {
				s.publishCLIUpdateState(snap)
			},
			OnUpdated: func(_ string) {
				// Invalidate cached harness versions/models so newly released models show up immediately.
				s.harnessState.mu.Lock()
				s.harnessState.cache = nil
				s.harnessState.mu.Unlock()
				if s.libraryState.mgr != nil {
					s.libraryState.mgr.InvalidateTargetCache()
				}
				s.triggerAsyncHarnessRefresh(true, 15*time.Second)
			},
		})
	}
	return s.updateState.cliMgr
}

func (s *Server) cliUpdateAutoCheckEnabled(ctx context.Context) (bool, error) {
	if s.store == nil {
		return true, nil
	}
	raw, err := s.store.GetSetting(ctx, cliUpdateAutoCheckKey)
	if err != nil {
		return false, err
	}
	if strings.TrimSpace(raw) == "" {
		return true, nil
	}
	return strconv.ParseBool(strings.TrimSpace(raw))
}

func (s *Server) loadCLIUpdateDismissedLocked(ctx context.Context) (map[string]string, error) {
	if s.store == nil {
		return nil, nil
	}
	raw, err := s.store.GetSetting(ctx, cliUpdateDismissedKey)
	if err != nil {
		return nil, err
	}
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, nil
	}
	var parsed map[string]string
	if err := json.Unmarshal([]byte(raw), &parsed); err != nil {
		return nil, nil
	}
	if len(parsed) == 0 {
		return nil, nil
	}
	out := make(map[string]string, len(parsed))
	for k, v := range parsed {
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		if k != "" && v != "" {
			out[k] = v
		}
	}
	if len(out) == 0 {
		return nil, nil
	}
	return out, nil
}

func (s *Server) saveCLIUpdateDismissedLocked(ctx context.Context, m map[string]string) error {
	if s.store == nil {
		return nil
	}
	if len(m) == 0 {
		return s.store.SetSetting(ctx, cliUpdateDismissedKey, "")
	}
	b, err := json.Marshal(m)
	if err != nil {
		return err
	}
	return s.store.SetSetting(ctx, cliUpdateDismissedKey, string(b))
}

// pruneCLIUpdateDismissed removes watermark entries once the installed CLI has caught up
// to (or surpassed) the dismissed version. Each CLI stores at most one watermark (O(1) per CLI).
func pruneCLIUpdateDismissed(m map[string]string, clis []cliupdate.CLIStatus) bool {
	if len(m) == 0 || len(clis) == 0 {
		return false
	}
	changed := false
	for _, c := range clis {
		if !c.Installed || strings.TrimSpace(c.Version) == "" {
			continue
		}
		dVer, ok := m[c.ID]
		if !ok {
			continue
		}
		if !cliupdate.Newer(dVer, c.Version) {
			delete(m, c.ID)
			changed = true
		}
	}
	return changed
}

func (s *Server) cliUpdateDismissedVersions(ctx context.Context, snap cliupdate.Snapshot) map[string]string {
	s.updateState.cliDismissedMu.Lock()
	defer s.updateState.cliDismissedMu.Unlock()

	m, err := s.loadCLIUpdateDismissedLocked(ctx)
	if err != nil {
		if ctx.Err() == nil {
			log.Printf("warn: cli update dismissed setting read failed: %v", err)
		}
		return nil
	}
	if len(m) == 0 {
		return nil
	}
	if pruneCLIUpdateDismissed(m, snap.CLIs) {
		if err := s.saveCLIUpdateDismissedLocked(ctx, m); err != nil && ctx.Err() == nil {
			log.Printf("warn: cli update dismissed setting prune failed: %v", err)
		}
	}
	if len(m) == 0 {
		return nil
	}
	return m
}

func (s *Server) buildCLIUpdateResponse(ctx context.Context, snap cliupdate.Snapshot) cliUpdateSnapshotResponse {
	autoCheck := true
	if v, err := s.cliUpdateAutoCheckEnabled(ctx); err == nil {
		autoCheck = v
	}
	return cliUpdateSnapshotResponse{
		Snapshot:          snap,
		AutoCheck:         autoCheck,
		DismissedVersions: s.cliUpdateDismissedVersions(ctx, snap),
	}
}

func (s *Server) publishCLIUpdateState(snap cliupdate.Snapshot) {
	if s.engine == nil {
		return
	}
	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
		Type: "cli_update_state",
		Data: s.buildCLIUpdateResponse(context.Background(), snap),
	})
}

func (s *Server) workingTopicsByAdapter(ctx context.Context) map[string][]cliupdate.WorkingTopicRef {
	if s.updateState.cliWorkingTopicsOverride != nil {
		return s.updateState.cliWorkingTopicsOverride(ctx)
	}
	if s.engine == nil || s.store == nil {
		return nil
	}
	slots := s.engine.ActiveSlots()
	if len(slots) == 0 {
		return nil
	}
	agents, err := s.store.ListAgents(ctx)
	if err != nil {
		return nil
	}
	agentByID := make(map[string]struct {
		adapter string
		name    string
	}, len(agents))
	for _, a := range agents {
		name := strings.TrimSpace(a.DisplayName)
		if name == "" {
			name = a.Name
		}
		agentByID[a.ID] = struct {
			adapter string
			name    string
		}{adapter: a.Adapter, name: name}
	}

	out := map[string][]cliupdate.WorkingTopicRef{}
	seen := map[string]bool{}
	for _, sl := range slots {
		ag, ok := agentByID[sl.AgentID]
		if !ok || ag.adapter == "" {
			continue
		}
		dedupeKey := ag.adapter + "|" + sl.TopicID
		if seen[dedupeKey] {
			continue
		}
		seen[dedupeKey] = true
		title := sl.TopicID
		if tp, err := s.store.GetTopic(ctx, sl.TopicID); err == nil && strings.TrimSpace(tp.Title) != "" {
			title = tp.Title
		}
		out[ag.adapter] = append(out[ag.adapter], cliupdate.WorkingTopicRef{
			TopicID:   sl.TopicID,
			Title:     title,
			AgentID:   sl.AgentID,
			AgentName: ag.name,
		})
	}
	return out
}

func (s *Server) runAsyncCLIProbe(timeout time.Duration, fn func(context.Context)) {
	s.lifecycle.mu.Lock()
	if s.lifecycle.closed {
		s.lifecycle.mu.Unlock()
		return
	}
	parent := s.lifecycle.ctx
	if parent == nil {
		parent = context.Background()
	}
	s.lifecycle.bgWG.Add(1)
	s.lifecycle.mu.Unlock()

	go func() {
		defer s.lifecycle.bgWG.Done()
		ctx, cancel := context.WithTimeout(parent, timeout)
		defer cancel()
		fn(ctx)
	}()
}

func (s *Server) handleGetCLIUpdates(w http.ResponseWriter, r *http.Request) {
	mgr := s.ensureCLIUpdateMgr()
	autoCheck, err := s.cliUpdateAutoCheckEnabled(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	snap := mgr.Snapshot(r.Context())
	// If never checked yet, trigger a non-blocking initial probe so cached data populates right away.
	// When autoCheck is disabled, scan local installations only without querying upstream registries.
	if snap.CheckedAt == "" && !snap.Checking {
		if autoCheck {
			s.runAsyncCLIProbe(45*time.Second, func(ctx context.Context) {
				mgr.CheckAll(ctx, false)
			})
		} else if !mgr.HasLocalScan() {
			s.runAsyncCLIProbe(45*time.Second, func(ctx context.Context) {
				mgr.ScanLocalAll(ctx)
			})
		}
	}
	writeJSON(w, http.StatusOK, cliUpdateSnapshotResponse{
		Snapshot:          snap,
		AutoCheck:         autoCheck,
		DismissedVersions: s.cliUpdateDismissedVersions(r.Context(), snap),
	})
}

func (s *Server) handleDismissCLIUpdates(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Versions map[string]string `json:"versions"`
	}
	if err := decodeOptionalJSON(r, &body); err != nil {
		writeDecodeErr(w, err, "invalid dismiss payload")
		return
	}

	mgr := s.ensureCLIUpdateMgr()
	snap := mgr.Snapshot(r.Context())

	known := make(map[string]cliupdate.CLIStatus, len(snap.CLIs))
	for _, c := range snap.CLIs {
		known[c.ID] = c
	}

	targets := body.Versions
	if len(targets) == 0 {
		targets = make(map[string]string)
		for _, c := range snap.CLIs {
			if c.Installed && c.UpdateAvailable && strings.TrimSpace(c.Latest) != "" {
				targets[c.ID] = strings.TrimSpace(c.Latest)
			}
		}
	}

	s.updateState.cliDismissedMu.Lock()
	m, err := s.loadCLIUpdateDismissedLocked(r.Context())
	if err != nil {
		s.updateState.cliDismissedMu.Unlock()
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	if m == nil {
		m = make(map[string]string)
	}
	for rawID, rawVer := range targets {
		id := strings.TrimSpace(rawID)
		ver := strings.TrimSpace(rawVer)
		if id == "" || ver == "" {
			continue
		}
		if len(known) > 0 {
			c, ok := known[id]
			if !ok {
				continue
			}
			if c.Installed && strings.TrimSpace(c.Version) != "" && !cliupdate.Newer(ver, c.Version) {
				delete(m, id)
				continue
			}
		}
		if prev := m[id]; prev == "" || cliupdate.Newer(ver, prev) {
			m[id] = ver
		}
	}
	pruneCLIUpdateDismissed(m, snap.CLIs)
	if err := s.saveCLIUpdateDismissedLocked(r.Context(), m); err != nil {
		s.updateState.cliDismissedMu.Unlock()
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	s.updateState.cliDismissedMu.Unlock()

	s.publishCLIUpdateState(snap)
	writeJSON(w, http.StatusOK, s.buildCLIUpdateResponse(r.Context(), snap))
}

func (s *Server) handleSetCLIUpdateAutoCheck(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Enabled *bool `json:"enabled"`
	}
	if err := decodeJSON(r, &body); err != nil || body.Enabled == nil {
		writeDecodeErr(w, err, "enabled must be a boolean")
		return
	}
	if err := s.store.SetSetting(r.Context(), cliUpdateAutoCheckKey, strconv.FormatBool(*body.Enabled)); err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	data := map[string]bool{"enabled": *body.Enabled}
	if s.engine != nil {
		s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
			Type: "cli_update_auto_check",
			Data: data,
		})
	}
	if *body.Enabled {
		mgr := s.ensureCLIUpdateMgr()
		snap := mgr.Snapshot(r.Context())
		if snap.CheckedAt == "" && !snap.Checking {
			s.runAsyncCLIProbe(45*time.Second, func(ctx context.Context) {
				mgr.CheckAll(ctx, false)
			})
		}
	}
	writeJSON(w, http.StatusOK, data)
}

func (s *Server) handleCheckCLIUpdates(w http.ResponseWriter, r *http.Request) {
	force := r.URL.Query().Get("force") == "1" || r.URL.Query().Get("force") == "true"
	var body struct {
		Force bool `json:"force"`
	}
	if err := decodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if body.Force {
		force = true
	}
	mgr := s.ensureCLIUpdateMgr()
	snap := mgr.CheckAll(r.Context(), force)
	writeJSON(w, http.StatusOK, s.buildCLIUpdateResponse(r.Context(), snap))
}

func findCLIStatus(clis []cliupdate.CLIStatus, id string) *cliupdate.CLIStatus {
	for i := range clis {
		if clis[i].ID == id {
			return &clis[i]
		}
	}
	return nil
}

func (s *Server) unknownCLIError(ctx context.Context, id string) error {
	loc := s.store.GetResolvedLocale(ctx)
	return errors.New(i18n.Pick(loc, "未知 CLI "+id, "Unknown CLI "+id))
}

func (s *Server) handleUpgradeOneCLI(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeErr(w, http.StatusBadRequest, errors.New("missing cli id"))
		return
	}
	var body struct {
		Force bool `json:"force"`
	}
	if err := decodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	mgr := s.ensureCLIUpdateMgr()
	snap := mgr.Snapshot(r.Context())
	target := findCLIStatus(snap.CLIs, id)
	if target == nil {
		writeErr(w, http.StatusNotFound, s.unknownCLIError(r.Context(), id))
		return
	}

	// Pre-check working topics synchronously so the UI can show the inline confirmation bar immediately.
	if !body.Force && len(target.WorkingTopics) > 0 {
		label := strings.TrimSpace(target.Label)
		if label == "" {
			label = id
		}
		wtErr := &cliupdate.WorkingTopicsError{CLIID: id, Label: label, Topics: target.WorkingTopics}
		writeJSON(w, http.StatusConflict, map[string]any{
			"error":         wtErr.Error(),
			"code":          "working_topics",
			"workingTopics": target.WorkingTopics,
		})
		return
	}

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 12*time.Minute)
		defer cancel()
		if st, err := mgr.UpdateOne(ctx, id, body.Force); err != nil {
			if st.State != "error" {
				mgr.RecordError(ctx, id, err.Error(), "")
			}
			log.Printf("warn: cli upgrade %s failed: %v", id, err)
		}
	}()

	writeJSON(w, http.StatusAccepted, s.buildCLIUpdateResponse(r.Context(), snap))
}

func (s *Server) handleInstallOneCLI(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeErr(w, http.StatusBadRequest, errors.New("missing cli id"))
		return
	}
	if err := decodeOptionalJSON(r, &struct{}{}); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	mgr := s.ensureCLIUpdateMgr()
	snap := mgr.Snapshot(r.Context())
	target := findCLIStatus(snap.CLIs, id)
	if target == nil {
		writeErr(w, http.StatusNotFound, s.unknownCLIError(r.Context(), id))
		return
	}
	loc := s.store.GetResolvedLocale(r.Context())
	if target.Installed {
		writeJSON(w, http.StatusOK, s.buildCLIUpdateResponse(r.Context(), snap))
		return
	}
	if target.Install != nil && !target.Install.CanInstall {
		msg := target.Install.Note
		if target.Install.MissingPrereq != "" {
			msg = i18n.Pick(loc, "需要先安装 "+target.Install.MissingPrereq, "Requires "+target.Install.MissingPrereq+" first")
		}
		if strings.TrimSpace(msg) == "" {
			msg = i18n.Pick(
				loc,
				target.Label+" 暂不支持自动安装，请按官方页面手动安装",
				target.Label+" does not support auto-install yet. Please install it manually from the official site.",
			)
		}
		writeErr(w, http.StatusBadRequest, errors.New(msg))
		return
	}

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 12*time.Minute)
		defer cancel()
		if st, err := mgr.InstallOne(ctx, id); err != nil {
			if st.State != "error" {
				mgr.RecordError(ctx, id, err.Error(), "")
			}
			log.Printf("warn: cli install %s failed: %v", id, err)
		}
	}()

	writeJSON(w, http.StatusAccepted, s.buildCLIUpdateResponse(r.Context(), snap))
}

func (s *Server) handleCancelCLIUpdate(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeErr(w, http.StatusBadRequest, errors.New("missing cli id"))
		return
	}
	mgr := s.ensureCLIUpdateMgr()
	snap, known := mgr.Cancel(r.Context(), id)
	if !known {
		writeErr(w, http.StatusNotFound, s.unknownCLIError(r.Context(), id))
		return
	}
	writeJSON(w, http.StatusOK, s.buildCLIUpdateResponse(r.Context(), snap))
}

func (s *Server) handleUpgradeAllCLIs(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Force bool `json:"force"`
	}
	if err := decodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	mgr := s.ensureCLIUpdateMgr()
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Minute)
		defer cancel()
		mgr.UpdateAll(ctx, body.Force)
	}()
	writeJSON(w, http.StatusAccepted, s.buildCLIUpdateResponse(r.Context(), mgr.Snapshot(r.Context())))
}
