package server

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	goruntime "runtime"
	"sort"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/opener"
)

const systemRestartDispatchDelay = 120 * time.Millisecond

func (s *Server) isDraining() bool { return s.lifecycle.draining.Load() }

// SetDesktopEmbedded informs subsystems (such as anonymous telemetry) whether this server
// is hosted inside clowder-desktop rather than running as a standalone CLI daemon.
func (s *Server) SetDesktopEmbedded(desktop bool) {
	if s.diagnostics.telemetry != nil {
		s.diagnostics.telemetry.SetDesktopEmbedded(desktop)
	}
}

func (s *Server) sseStopChan() <-chan struct{} { return s.lifecycle.sseStopCh }

func (s *Server) lifecycleCtxErr() error {
	s.lifecycle.mu.Lock()
	ctx := s.lifecycle.ctx
	s.lifecycle.mu.Unlock()
	if ctx != nil {
		return ctx.Err()
	}
	return nil
}

func (s *Server) acquireBackground(requireLiveCtx bool) (context.Context, func(), error) {
	s.lifecycle.mu.Lock()
	if s.lifecycle.closed {
		s.lifecycle.mu.Unlock()
		return nil, nil, context.Canceled
	}
	baseCtx := s.lifecycle.ctx
	if requireLiveCtx {
		if baseCtx == nil || baseCtx.Err() != nil {
			s.lifecycle.mu.Unlock()
			return nil, nil, context.Canceled
		}
	} else {
		if baseCtx == nil {
			baseCtx = context.Background()
		}
		if err := baseCtx.Err(); err != nil {
			s.lifecycle.mu.Unlock()
			return nil, nil, err
		}
	}
	s.lifecycle.bgWG.Add(1)
	s.lifecycle.mu.Unlock()
	return baseCtx, s.lifecycle.bgWG.Done, nil
}

func (s *Server) goBackground(requireLiveCtx bool, fn func(context.Context)) bool {
	ctx, done, err := s.acquireBackground(requireLiveCtx)
	if err != nil {
		return false
	}
	go func() {
		defer done()
		fn(ctx)
	}()
	return true
}

func (s *Server) handoverHook() func(context.Context, HandoverRequest) (HandoverResult, error) {
	s.lifecycle.handoverMu.RLock()
	defer s.lifecycle.handoverMu.RUnlock()
	return s.lifecycle.handoverFn
}

func (s *Server) deferRestartHook() func(context.Context, DeferRestartRequest) (DeferRestartResult, error) {
	s.lifecycle.handoverMu.RLock()
	defer s.lifecycle.handoverMu.RUnlock()
	return s.lifecycle.deferRestartFn
}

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

// SystemRuntimeInfo summarizes host runtime state and available local self-rescue actions.
type SystemRuntimeInfo struct {
	Version             string   `json:"version"`
	OS                  string   `json:"os"`
	PID                 int      `json:"pid"`
	StartedAt           string   `json:"startedAt,omitempty"`
	ListenURL           string   `json:"listenUrl,omitempty"`
	DataDir             string   `json:"dataDir,omitempty"`
	LogPath             string   `json:"logPath,omitempty"`
	ManagedByDesktop    bool     `json:"managedByDesktop,omitempty"`
	SupportsHotHandover bool     `json:"supportsHotHandover"`
	CanRestart          bool     `json:"canRestart"`
	CanOpenLocalPaths   bool     `json:"canOpenLocalPaths"`
	PendingIdleRestart  bool     `json:"pendingIdleRestart,omitempty"`
	WorkingTopics       []string `json:"workingTopics,omitempty"`
}

// SystemRestartRequest controls a user-initiated restart via POST /api/v1/system/restart.
type SystemRestartRequest = handoff.SystemRestartRequest

// SystemRestartResult reports the accepted or guarded outcome of POST /api/v1/system/restart.
type SystemRestartResult = handoff.SystemRestartResult

// SystemOpenRequest opens a host log file or data directory locally via POST /api/v1/system/open.
type SystemOpenRequest struct {
	Target string `json:"target"` // "log" | "data_dir"
}

// SystemOpenResult reports which local path was opened.
type SystemOpenResult struct {
	Opened   bool   `json:"opened"`
	Target   string `json:"target"`
	Path     string `json:"path"`
	Fallback bool   `json:"fallback,omitempty"`
}

func (s *Server) systemDataAndLogPaths() (dataDir, logPath string) {
	s.diagnostics.feedback.mu.Lock()
	dbPath := strings.TrimSpace(s.diagnostics.feedback.dataPath)
	s.diagnostics.feedback.mu.Unlock()
	if dbPath == "" {
		return "", ""
	}
	dir := filepath.Dir(dbPath)
	return dir, filepath.Join(dir, "server.log")
}

func (s *Server) activeWorkingTopicTitles(ctx context.Context) []string {
	if s.engine == nil {
		return nil
	}
	ids := s.engine.ActiveTopicIDs()
	if len(ids) == 0 {
		return nil
	}
	titles := make([]string, 0, len(ids))
	for _, id := range ids {
		title := id
		if s.store != nil {
			if tp, err := s.store.GetTopic(ctx, id); err == nil && strings.TrimSpace(tp.Title) != "" {
				title = strings.TrimSpace(tp.Title)
			}
		}
		titles = append(titles, title)
	}
	return titles
}

func (s *Server) handleGetSystemRuntime(w http.ResponseWriter, r *http.Request) {
	local := isOwnerControlRequest(r)
	physicalLocal := isLoopbackRequest(r)
	s.lifecycle.handoverMu.RLock()
	hoFn := s.lifecycle.handoverFn
	deferFn := s.lifecycle.deferRestartFn
	coldFn := s.lifecycle.coldRestartFn
	startedAt := s.lifecycle.startedAt
	s.lifecycle.handoverMu.RUnlock()

	dataDir, logPath := s.systemDataAndLogPaths()
	supportsHot := hoFn != nil && handoff.Supported()
	info := SystemRuntimeInfo{
		Version:             s.serverVersion(),
		OS:                  goruntime.GOOS,
		PID:                 os.Getpid(),
		ListenURL:           strings.TrimSpace(s.browserState.url),
		SupportsHotHandover: supportsHot,
		CanRestart:          local && (hoFn != nil || coldFn != nil || deferFn != nil),
		CanOpenLocalPaths:   physicalLocal && dataDir != "",
		PendingIdleRestart:  s.lifecycle.idleRestartPending.Load(),
		WorkingTopics:       s.activeWorkingTopicTitles(r.Context()),
	}
	if !startedAt.IsZero() {
		info.StartedAt = startedAt.UTC().Format(time.RFC3339)
	}
	if local {
		info.DataDir = dataDir
		info.LogPath = logPath
		info.ManagedByDesktop = s.lifecycle.managedByDesktop.Load()
	}
	writeJSON(w, http.StatusOK, info)
}

func (s *Server) handleSystemRestart(w http.ResponseWriter, r *http.Request) {
	if !localStorageRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("system restart is only available on localhost"))
		return
	}
	var req SystemRestartRequest
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	mode := strings.ToLower(strings.TrimSpace(req.Mode))
	if mode == "" {
		mode = "auto"
	}
	if mode != "auto" && mode != "now" && mode != "when_idle" {
		writeErr(w, http.StatusBadRequest, fmt.Errorf("invalid restart mode %q (expected auto, now, or when_idle)", mode))
		return
	}
	reason := strings.TrimSpace(req.Reason)
	if reason == "" {
		reason = "ui manual restart"
	}

	s.lifecycle.handoverMu.RLock()
	hoFn := s.lifecycle.handoverFn
	plannedFn := s.lifecycle.plannedRestartFn
	deferFn := s.lifecycle.deferRestartFn
	coldFn := s.lifecycle.coldRestartFn
	s.lifecycle.handoverMu.RUnlock()

	working := s.activeWorkingTopicTitles(r.Context())

	// 1. Hot handover path (Unix): seamless zero-downtime restart unless caller explicitly asked to wait for idle.
	if hoFn != nil && mode != "when_idle" {
		if !s.lifecycle.restartInFlight.CompareAndSwap(false, true) {
			writeJSON(w, http.StatusAccepted, SystemRestartResult{
				Status:        "restarting",
				Strategy:      "hot_handover",
				WorkingTopics: working,
			})
			return
		}
		go func() {
			time.Sleep(systemRestartDispatchDelay)
			ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
			defer cancel()
			if _, err := hoFn(ctx, HandoverRequest{Reason: reason}); err != nil {
				s.lifecycle.restartInFlight.Store(false)
				log.Printf("warn: manual hot handover restart failed: %v", err)
			}
		}()
		writeJSON(w, http.StatusAccepted, SystemRestartResult{
			Status:        "restarting",
			Strategy:      "hot_handover",
			WorkingTopics: working,
		})
		return
	}

	// 2. Cold restart path (Windows or instances without hot handover): guard active topics on "auto".
	if mode == "auto" && len(working) > 0 {
		writeJSON(w, http.StatusOK, SystemRestartResult{
			Status:        "confirm_required",
			WorkingTopics: working,
		})
		return
	}

	// 3. Deferred idle restart.
	if mode == "when_idle" {
		if deferFn == nil {
			writeErr(w, http.StatusNotImplemented, errors.New("deferred idle restart is not enabled on this instance"))
			return
		}
		res, err := deferFn(r.Context(), DeferRestartRequest{
			TargetVersion: s.serverVersion(),
			Reason:        reason,
		})
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		s.lifecycle.idleRestartPending.Store(res.Armed)
		wt := res.WorkingTopics
		if len(wt) == 0 {
			wt = working
		}
		writeJSON(w, http.StatusOK, SystemRestartResult{
			Status:        "waiting_idle",
			Strategy:      "deferred_idle",
			WorkingTopics: wt,
		})
		return
	}

	// 4. Immediate guarded cold restart (mode == "now", or "auto" with no active topics).
	if coldFn == nil && deferFn == nil {
		writeErr(w, http.StatusNotImplemented, errors.New("restart is not enabled on this instance"))
		return
	}
	if !s.lifecycle.restartInFlight.CompareAndSwap(false, true) {
		writeJSON(w, http.StatusAccepted, SystemRestartResult{
			Status:        "restarting",
			Strategy:      "planned_restart",
			WorkingTopics: working,
		})
		return
	}
	var prepErr error
	if plannedFn != nil {
		_, prepErr = plannedFn(r.Context(), PlannedRestartRequest{Reason: reason})
	} else if s.engine != nil {
		_, prepErr = s.engine.PreparePlannedRestart(r.Context(), reason)
	}
	if prepErr != nil {
		s.lifecycle.restartInFlight.Store(false)
		writeErr(w, http.StatusInternalServerError, prepErr)
		return
	}
	go func() {
		time.Sleep(systemRestartDispatchDelay)
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		var err error
		if coldFn != nil {
			err = coldFn(ctx, reason)
		} else if deferFn != nil {
			_, err = deferFn(ctx, DeferRestartRequest{TargetVersion: s.serverVersion(), Reason: reason})
		}
		if err != nil {
			_, _ = s.clearPlannedRestart(ctx)
			s.lifecycle.restartInFlight.Store(false)
			log.Printf("warn: manual cold restart failed: %v", err)
		}
	}()
	writeJSON(w, http.StatusAccepted, SystemRestartResult{
		Status:        "restarting",
		Strategy:      "planned_restart",
		WorkingTopics: working,
	})
}

func (s *Server) handleSystemOpen(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("opening local system paths is only available on localhost"))
		return
	}
	var req SystemOpenRequest
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	target := strings.ToLower(strings.TrimSpace(req.Target))
	if target != "log" && target != "data_dir" {
		writeErr(w, http.StatusBadRequest, fmt.Errorf("invalid target %q (expected log or data_dir)", target))
		return
	}
	dataDir, logPath := s.systemDataAndLogPaths()
	if dataDir == "" {
		writeErr(w, http.StatusNotFound, errors.New("data directory is not configured"))
		return
	}

	openFn := s.osHooks.openFile
	if openFn == nil {
		openFn = opener.OpenFile
	}

	openPath := dataDir
	fallback := false
	if target == "log" {
		if fi, err := os.Stat(logPath); err == nil && !fi.IsDir() {
			openPath = logPath
		} else {
			fallback = true
		}
	}
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		writeErr(w, http.StatusInternalServerError, fmt.Errorf("ensure data directory: %w", err))
		return
	}
	if err := openFn(openPath); err != nil {
		writeErr(w, http.StatusInternalServerError, fmt.Errorf("open %s: %w", target, err))
		return
	}
	writeJSON(w, http.StatusOK, SystemOpenResult{
		Opened:   true,
		Target:   target,
		Path:     openPath,
		Fallback: fallback,
	})
}
