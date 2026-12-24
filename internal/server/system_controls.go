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
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/opener"
)

const systemRestartDispatchDelay = 120 * time.Millisecond

// SystemRuntimeInfo summarizes host runtime state and available local self-rescue actions.
type SystemRuntimeInfo struct {
	Version             string   `json:"version"`
	OS                  string   `json:"os"`
	PID                 int      `json:"pid"`
	StartedAt           string   `json:"startedAt,omitempty"`
	ListenURL           string   `json:"listenUrl,omitempty"`
	DataDir             string   `json:"dataDir,omitempty"`
	LogPath             string   `json:"logPath,omitempty"`
	SupportsHotHandover bool     `json:"supportsHotHandover"`
	CanRestart          bool     `json:"canRestart"`
	CanOpenLocalPaths   bool     `json:"canOpenLocalPaths"`
	PendingIdleRestart  bool     `json:"pendingIdleRestart,omitempty"`
	WorkingTopics       []string `json:"workingTopics,omitempty"`
}

// SystemRestartRequest controls a user-initiated restart via POST /api/v1/system/restart.
type SystemRestartRequest struct {
	Mode   string `json:"mode,omitempty"` // "auto" (default) | "now" | "when_idle"
	Reason string `json:"reason,omitempty"`
}

// SystemRestartResult reports the accepted or guarded outcome of POST /api/v1/system/restart.
type SystemRestartResult struct {
	Status        string   `json:"status"`             // "restarting" | "waiting_idle" | "confirm_required"
	Strategy      string   `json:"strategy,omitempty"` // "hot_handover" | "planned_restart" | "deferred_idle"
	WorkingTopics []string `json:"workingTopics,omitempty"`
}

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
	local := localStorageRequest(r)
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
		CanOpenLocalPaths:   local && dataDir != "",
		PendingIdleRestart:  s.lifecycle.idleRestartPending.Load(),
		WorkingTopics:       s.activeWorkingTopicTitles(r.Context()),
	}
	if !startedAt.IsZero() {
		info.StartedAt = startedAt.UTC().Format(time.RFC3339)
	}
	if local {
		info.DataDir = dataDir
		info.LogPath = logPath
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
	if plannedFn != nil {
		_, _ = plannedFn(r.Context(), PlannedRestartRequest{Reason: reason})
	} else if s.engine != nil {
		_, _ = s.engine.PreparePlannedRestart(r.Context(), reason)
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
	if !localStorageRequest(r) {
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
