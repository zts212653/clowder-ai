package server

import (
	"context"
	"errors"
	"net/http"
	"strings"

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
}

// companionMgr lazily creates the companion manager from the engine data
// path. There is deliberately no fallback to the default data directory:
// without a data path the manager would silently write into the real HOME,
// so callers get an error instead.
func (s *Server) companionMgr() (*companion.Manager, error) {
	if s.companion == nil {
		dataPath := ""
		if s.engine != nil {
			dataPath = s.engine.DataPath()
		}
		if dataPath == "" {
			return nil, errors.New("companion manager unavailable: server has no data path (set a companion manager or configure the engine data path)")
		}
		mgr := companion.NewManager(companion.DefaultDirForDB(dataPath), s.store, s.engine, s.runners)
		s.SetCompanionManager(mgr)
	}
	return s.companion, nil
}

func (s *Server) handleGetCompanion(w http.ResponseWriter, r *http.Request) {
	mgr, mgrErr := s.companionMgr()
	if mgrErr != nil {
		writeErr(w, http.StatusInternalServerError, mgrErr)
		return
	}
	snap, err := mgr.EnsureReady(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handlePatchCompanionConfig(w http.ResponseWriter, r *http.Request) {
	var in companion.UpdateConfigInput
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	mgr, mgrErr := s.companionMgr()
	if mgrErr != nil {
		writeErr(w, http.StatusInternalServerError, mgrErr)
		return
	}
	snap, err := mgr.UpdateConfig(r.Context(), in)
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
	mgr, mgrErr := s.companionMgr()
	if mgrErr != nil {
		writeErr(w, http.StatusInternalServerError, mgrErr)
		return
	}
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
	var in companion.CreateMemoryInput
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	mgr, mgrErr := s.companionMgr()
	if mgrErr != nil {
		writeErr(w, http.StatusInternalServerError, mgrErr)
		return
	}
	mem, err := mgr.CreateMemory(r.Context(), in)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusCreated, mem)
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
	if payload.ByAgent || strings.EqualFold(strings.TrimSpace(r.Header.Get("X-Clowder-Actor")), "agent") {
		in.ByAgent = true
	}
	mgr, mgrErr := s.companionMgr()
	if mgrErr != nil {
		writeErr(w, http.StatusInternalServerError, mgrErr)
		return
	}
	mem, err := mgr.UpdateMemory(r.Context(), id, in)
	if err != nil {
		switch {
		case errors.Is(err, companion.ErrMemoryNotFound):
			writeErr(w, http.StatusNotFound, err)
		case errors.Is(err, companion.ErrMemoryLocked):
			writeErr(w, http.StatusLocked, err)
		default:
			writeErr(w, http.StatusBadRequest, err)
		}
		return
	}
	writeJSON(w, http.StatusOK, mem)
}

func (s *Server) handleDeleteCompanionMemory(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	byAgent := strings.EqualFold(strings.TrimSpace(r.Header.Get("X-Clowder-Actor")), "agent")
	mgr, mgrErr := s.companionMgr()
	if mgrErr != nil {
		writeErr(w, http.StatusInternalServerError, mgrErr)
		return
	}
	if err := mgr.DeleteMemoryByActor(r.Context(), id, byAgent); err != nil {
		switch {
		case errors.Is(err, companion.ErrMemoryNotFound):
			writeErr(w, http.StatusNotFound, err)
		case errors.Is(err, companion.ErrMemoryLocked):
			writeErr(w, http.StatusLocked, err)
		default:
			writeErr(w, http.StatusBadRequest, err)
		}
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
	mgr, mgrErr := s.companionMgr()
	if mgrErr != nil {
		writeErr(w, http.StatusInternalServerError, mgrErr)
		return
	}
	lp, err := mgr.CreateLoop(r.Context(), in)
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
	mgr, mgrErr := s.companionMgr()
	if mgrErr != nil {
		writeErr(w, http.StatusInternalServerError, mgrErr)
		return
	}
	lp, err := mgr.UpdateLoop(r.Context(), id, in)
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
	mgr, mgrErr := s.companionMgr()
	if mgrErr != nil {
		writeErr(w, http.StatusInternalServerError, mgrErr)
		return
	}
	if err := mgr.DeleteLoop(r.Context(), id); err != nil {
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
	mgr, mgrErr := s.companionMgr()
	if mgrErr != nil {
		writeErr(w, http.StatusInternalServerError, mgrErr)
		return
	}
	res, err := mgr.PostProactiveMessage(r.Context(), req.Content, req.Cue)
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
	mgr, mgrErr := s.companionMgr()
	if mgrErr != nil {
		writeErr(w, http.StatusInternalServerError, mgrErr)
		return
	}
	snap, err := mgr.SetGreeting(r.Context(), in)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleClearCompanionGreeting(w http.ResponseWriter, r *http.Request) {
	mgr, mgrErr := s.companionMgr()
	if mgrErr != nil {
		writeErr(w, http.StatusInternalServerError, mgrErr)
		return
	}
	snap, err := mgr.ClearGreeting(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}
