package server

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/browser"
	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/library"
)

func librarySyncerFor(lib *library.Manager) companion.LibrarySyncer {
	if lib == nil {
		return companion.LibrarySyncer{}
	}
	return companion.LibrarySyncer{
		Upsert: func(id, name, text string, agents []string, on bool) error {
			_, err := lib.UpsertManagedInstructionSet(id, name, text, agents, on)
			return err
		},
		Remove: func(id string) error {
			_, err := lib.RemoveManagedInstructionSet(id)
			return err
		},
	}
}

func (s *Server) SetCompanionManager(mgr *companion.Manager) {
	if mgr == nil {
		return
	}
	s.companion = mgr
	mgr.SetAgentReadinessResolver(s.EvaluateAgentsReadiness)
	if s.libraryState.mgr != nil {
		mgr.SetLibrarySyncer(librarySyncerFor(s.libraryState.mgr))
	}
	if s.engine != nil {
		s.engine.SetCompanionPromptResolver(mgr.BuildPromptContext)
	}
	if s.browserState.relay != nil {
		s.browserState.relay.SetCaptureHandler(func(ctx context.Context, payload browser.CapturePayload) (browser.CaptureResult, error) {
			capItem, dedup, err := mgr.AddCapture(ctx, companion.CreateCaptureInput{
				Kind:      payload.Kind,
				Source:    payload.Source,
				URL:       payload.URL,
				Title:     payload.Title,
				Selection: payload.Selection,
				Excerpt:   payload.Excerpt,
				Note:      payload.Note,
			})
			if err != nil {
				return browser.CaptureResult{}, err
			}
			return browser.CaptureResult{ID: capItem.ID, Deduplicated: dedup}, nil
		})
	}
}

func (s *Server) companionMgr() *companion.Manager {
	if s.companion == nil {
		dir := companion.DefaultDirForDB("")
		if s.engine != nil && s.engine.DataPath() != "" {
			dir = companion.DefaultDirForDB(s.engine.DataPath())
		}
		mgr := companion.NewManager(dir, s.store, s.engine, s.runners)
		s.SetCompanionManager(mgr)
	}
	return s.companion
}

func (s *Server) handleGetCompanion(w http.ResponseWriter, r *http.Request) {
	snap, err := s.companionMgr().EnsureReady(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handlePatchCompanionConfig(w http.ResponseWriter, r *http.Request) {
	if s.rejectAgentOrCLIRequest(w, r, "修改主猫配置仅限用户本人操作") {
		return
	}
	var in companion.UpdateConfigInput
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	snap, err := s.companionMgr().UpdateConfig(r.Context(), in)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func writeMainAgentNotReadyErr(w http.ResponseWriter, err error) bool {
	var notReady *companion.MainAgentNotReadyError
	if !errors.As(err, &notReady) {
		return false
	}
	writeJSON(w, http.StatusConflict, map[string]any{
		"error":       notReady.Error(),
		"code":        "main_agent_not_ready",
		"mainAgentId": notReady.AgentID,
		"reason":      notReady.Reason,
	})
	return true
}

func (s *Server) handleOrganizeCompanion(w http.ResponseWriter, r *http.Request) {
	mgr := s.companionMgr()
	if _, err := mgr.EnsureReady(r.Context()); err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	if _, err := mgr.CheckMainAgentReady(r.Context()); err != nil {
		if writeMainAgentNotReadyErr(w, err) {
			return
		}
		writeErr(w, http.StatusConflict, err)
		return
	}
	if r.URL.Query().Get("async") == "1" {
		go func() {
			_, _ = mgr.OrganizeNow(context.Background(), true)
		}()
		writeJSON(w, http.StatusAccepted, map[string]any{"started": true})
		return
	}
	res, err := mgr.OrganizeNow(r.Context(), true)
	if err != nil {
		if writeMainAgentNotReadyErr(w, err) {
			return
		}
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleCreateCompanionMemory(w http.ResponseWriter, r *http.Request) {
	if isAgentOrCLIRequest(r) {
		writeCompanionMemoryErr(w, companion.ErrMemoryLocked)
		return
	}
	var in companion.CreateMemoryInput
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	mem, err := s.companionMgr().CreateMemory(r.Context(), in)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusCreated, mem)
}

func writeCompanionMemoryErr(w http.ResponseWriter, err error) {
	var conflict *companion.MemoryConflictError
	switch {
	case errors.As(err, &conflict):
		writeJSON(w, http.StatusConflict, map[string]any{
			"error":           conflict.Error(),
			"code":            "version_conflict",
			"memoryId":        conflict.MemoryID,
			"expectedVersion": conflict.ExpectedVersion,
			"currentVersion":  conflict.CurrentVersion,
			"currentContent":  conflict.CurrentContent,
		})
	case errors.Is(err, companion.ErrMemoryNotFound), errors.Is(err, companion.ErrMemorySnapshotNotFound):
		writeErr(w, http.StatusNotFound, err)
	case errors.Is(err, companion.ErrMemoryLocked):
		writeErr(w, http.StatusLocked, err)
	case errors.Is(err, companion.ErrMemoryTooLong), errors.Is(err, companion.ErrMemoryBadRequest):
		writeErr(w, http.StatusBadRequest, err)
	default:
		writeErr(w, http.StatusInternalServerError, err)
	}
}

func (s *Server) handlePatchCompanionMemory(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	var payload struct {
		companion.UpdateMemoryInput
		ByAgent bool `json:"byAgent,omitempty"`
	}
	if err := decodeJSON(r, &payload); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	in := payload.UpdateMemoryInput
	if payload.ByAgent || isAgentOrCLIRequest(r) {
		writeCompanionMemoryErr(w, companion.ErrMemoryLocked)
		return
	}
	mem, err := s.companionMgr().UpdateMemory(r.Context(), id, in)
	if err != nil {
		writeCompanionMemoryErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, mem)
}

func (s *Server) handleGetCompanionMemoryHistory(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	view, err := s.companionMgr().GetMemoryHistory(r.Context(), id)
	if err != nil {
		writeCompanionMemoryErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, view)
}

func (s *Server) handleRestoreCompanionMemory(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	var payload struct {
		companion.RestoreMemoryInput
		Force *bool `json:"force,omitempty"`
	}
	if err := decodeJSON(r, &payload); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if payload.Force != nil && *payload.Force {
		writeErr(w, http.StatusBadRequest, errors.New("force restore is not supported; pass expectedVersion matching current version"))
		return
	}
	in := payload.RestoreMemoryInput
	in.ByAgent = in.ByAgent || isAgentOrCLIRequest(r)
	mem, err := s.companionMgr().RestoreMemory(r.Context(), id, in)
	if err != nil {
		writeCompanionMemoryErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, mem)
}

func (s *Server) handleDeleteCompanionMemory(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if isAgentOrCLIRequest(r) {
		writeCompanionMemoryErr(w, companion.ErrMemoryLocked)
		return
	}
	if err := s.companionMgr().DeleteMemoryByActor(r.Context(), id, false); err != nil {
		writeCompanionMemoryErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true, "id": id})
}

func (s *Server) handleCreateCompanionLoop(w http.ResponseWriter, r *http.Request) {
	var in companion.CreateLoopInput
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	lp, err := s.companionMgr().CreateLoop(r.Context(), in)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusCreated, lp)
}

func (s *Server) handlePatchCompanionLoop(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	var in companion.UpdateLoopInput
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	lp, err := s.companionMgr().UpdateLoop(r.Context(), id, in)
	if err != nil {
		if errors.Is(err, companion.ErrLoopNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, lp)
}

func (s *Server) handleDeleteCompanionLoop(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if err := s.companionMgr().DeleteLoop(r.Context(), id); err != nil {
		if errors.Is(err, companion.ErrLoopNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true, "id": id})
}

func (s *Server) handleCompanionSay(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Content string `json:"content"`
		Cue     string `json:"cue,omitempty"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	res, err := s.companionMgr().PostProactiveMessage(r.Context(), req.Content, req.Cue)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleSetCompanionGreeting(w http.ResponseWriter, r *http.Request) {
	var in companion.SetGreetingInput
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if strings.TrimSpace(in.AgentID) == "" {
		in.AgentID = strings.TrimSpace(r.Header.Get("X-Clowder-Agent-ID"))
	}
	snap, err := s.companionMgr().SetGreeting(r.Context(), in)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleClearCompanionGreeting(w http.ResponseWriter, r *http.Request) {
	snap, err := s.companionMgr().ClearGreeting(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleListCompanionCaptures(w http.ResponseWriter, r *http.Request) {
	status := strings.TrimSpace(r.URL.Query().Get("status"))
	limit := 0
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil {
			limit = n
		}
	}
	items, err := s.companionMgr().ListCaptures(r.Context(), status, limit)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"captures": items})
}

func (s *Server) handleCreateCompanionCapture(w http.ResponseWriter, r *http.Request) {
	if s.rejectAgentOrCLIRequest(w, r, "外部阅读投喂仅限用户本人或浏览器扩展提交") {
		return
	}
	var in companion.CreateCaptureInput
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	item, deduplicated, err := s.companionMgr().AddCapture(r.Context(), in)
	if err != nil {
		if errors.Is(err, companion.ErrCaptureQueueFull) {
			writeErr(w, http.StatusConflict, err)
			return
		}
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	code := http.StatusCreated
	if deduplicated {
		code = http.StatusOK
	}
	writeJSON(w, code, map[string]any{
		"capture":      item,
		"deduplicated": deduplicated,
	})
}

func (s *Server) handleDeleteCompanionCapture(w http.ResponseWriter, r *http.Request) {
	if s.rejectAgentOrCLIRequest(w, r, "删除外部阅读投喂仅限用户本人操作") {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	if err := s.companionMgr().DeleteCapture(r.Context(), id); err != nil {
		if errors.Is(err, companion.ErrCaptureNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true, "id": id})
}
