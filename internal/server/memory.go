package server

import (
	"context"
	"errors"
	"fmt"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/memory"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const memoryCompleterTimeout = memory.DefaultExtractTimeout

var memoryStripEnv = []string{"CLOWDER_TOPIC_ID", "CLOWDER_MESSAGE_ID", "CLOWDER_AGENT_ID", "CLOWDER_FRIEND_THREAD_ID", "CLOWDER_FRIEND_DEVICE_ID", "CLOWDER_VISUAL_DIR", "CLOWDER_SCRATCH_DIR", "CLOWDER_API_URL", "CLOWDER_DATA_PATH", "CLOWDER_BIN"}

// SetMemoryDir overrides the directory used for the independent memory.db.
func (s *Server) SetMemoryDir(dir string) {
	dir = strings.TrimSpace(dir)
	s.memoryState.mu.Lock()
	defer s.memoryState.mu.Unlock()
	if s.lifecycle.draining.Load() || s.memoryState.paused {
		return
	}
	s.memoryState.dir = dir
	s.openMemoryLocked(dir)
}

// ResumeMemory restores persisted automation after activation or handover rollback.
func (s *Server) ResumeMemory() {
	s.memoryState.mu.Lock()
	defer s.memoryState.mu.Unlock()
	s.memoryState.paused = false
	if s.memoryState.svc == nil && !s.lifecycle.draining.Load() {
		s.initMemoryLocked(true)
	}
}

func (s *Server) clearDeletedAgentFromMemory(ctx context.Context, deletedID string) {
	deletedID = strings.TrimSpace(deletedID)
	if deletedID == "" {
		return
	}
	s.memoryState.mu.Lock()
	svc := s.memoryState.svc
	s.memoryState.mu.Unlock()
	if svc == nil {
		return
	}
	st, err := svc.Status(ctx)
	if err != nil || strings.TrimSpace(st.Config.AgentID) != deletedID {
		return
	}
	cfg := st.Config
	cfg.AgentID = ""
	cfg.Enabled = false
	cfg.DreamEnabled = false
	_, _ = svc.SetConfig(ctx, cfg)
}
func (s *Server) initMemoryLocked(requireExisting bool) {
	dir := strings.TrimSpace(s.memoryState.dir)
	if dir == "" && s.store != nil {
		if p := s.store.Path(); p != "" && p != ":memory:" {
			dir = filepath.Dir(p)
		}
	}
	if requireExisting {
		if dir == "" {
			return
		}
		if _, err := os.Stat(filepath.Join(dir, "memory.db")); err != nil {
			return
		}
	}
	s.memoryState.dir = dir
	s.openMemoryLocked(dir)
}
func (s *Server) openMemoryLocked(dir string) {
	if s.memoryState.svc != nil {
		_ = s.memoryState.svc.Close()
	}
	opts := []memory.Option{memory.WithCompleter(s.completeMemory)}
	if s.store != nil {
		opts = append(opts, memory.WithLocale(s.store.GetResolvedLocale))
	}
	if s.memoryState.extractTimeout > 0 {
		opts = append(opts, memory.WithExtractTimeout(s.memoryState.extractTimeout))
	}
	if s.memoryState.dreamTimeout > 0 {
		opts = append(opts, memory.WithDreamTimeout(s.memoryState.dreamTimeout))
	}
	if s.engine != nil {
		opts = append(opts, memory.WithNotifier(s.bindMemoryNotifier))
	}
	s.memoryState.svc, _ = memory.NewService(dir, opts...)
}

func (s *Server) memoryFallbackTimeout() time.Duration {
	s.memoryState.mu.RLock()
	d := s.memoryState.extractTimeout
	s.memoryState.mu.RUnlock()
	if d > 0 {
		return d
	}
	return memoryCompleterTimeout
}
func (s *Server) memoryService() *memory.Service {
	s.memoryState.mu.RLock()
	svc := s.memoryState.svc
	s.memoryState.mu.RUnlock()
	if svc != nil {
		return svc
	}
	s.memoryState.mu.Lock()
	defer s.memoryState.mu.Unlock()
	if s.memoryState.svc == nil && !s.lifecycle.draining.Load() && !s.memoryState.paused {
		s.initMemoryLocked(false)
	}
	return s.memoryState.svc
}

// PauseMemory stops the worker before the successor can accept requests.
func (s *Server) PauseMemory() {
	s.memoryState.mu.Lock()
	defer s.memoryState.mu.Unlock()
	s.memoryState.paused = true
	s.closeMemoryLocked()
}
func (s *Server) closeMemory() {
	if s == nil {
		return
	}
	s.memoryState.mu.Lock()
	defer s.memoryState.mu.Unlock()
	s.closeMemoryLocked()
}
func (s *Server) closeMemoryLocked() {
	if s.memoryState.svc != nil {
		_ = s.memoryState.svc.Close()
		s.memoryState.svc = nil
	}
	if s.engine != nil {
		s.engine.SetTurnRecorder(nil)
	}
}

func (s *Server) bindMemoryNotifier(ch chan<- memory.Event) {
	if s.engine == nil {
		return
	}
	if ch == nil {
		s.engine.SetTurnRecorder(nil)
		return
	}
	s.engine.SetTurnRecorder(func(rec engine.TurnRecord) {
		select {
		case ch <- memory.Event{
			Kind:      rec.Kind,
			TopicID:   rec.TopicID,
			AgentID:   rec.AgentID,
			Project:   rec.Project,
			Channel:   rec.Channel,
			MessageID: rec.MessageID,
			UserText:  rec.UserText,
		}:
		default:
		}
	})
}

// completeMemory runs one isolated agent turn (temporary empty cwd, no topic/session
// context, account runtime cleaned up) and returns only its assistant text deltas.
func (s *Server) completeMemory(ctx context.Context, agentID, systemPrompt, userPrompt string) (string, error) {
	agentID = strings.TrimSpace(agentID)
	if agentID == "" {
		return "", memory.ErrAgentRequired
	}
	if s.store == nil || s.runners == nil {
		return "", errors.New("memory runtime not ready")
	}
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, s.memoryFallbackTimeout())
		defer cancel()
	}
	agent, err := s.store.GetAgent(ctx, agentID)
	if errors.Is(err, store.ErrNotFound) {
		return "", fmt.Errorf("%w: %w", memory.ErrAgentRequired, err)
	}
	if err != nil {
		return "", fmt.Errorf("load memory agent: %w", err)
	}
	// Request light reasoning effort for background memory calls so extraction/dreaming do not
	// inherit high/xhigh/persistent from the conversational agent. Actual handling stays in the
	// shared runtime layer (no hardcoded CLI list here): 5 builtin specs statically declare "low",
	// 4 negotiate via ACP (warning and keeping the current value when unsupported), and Gemini CLI
	// currently does not forward ReasoningEffort.
	agent.ReasoningEffort = "low"
	return s.isolatedCompletion(ctx, agent, systemPrompt, userPrompt, nil)
}

var errIsolatedAccount = errors.New("prepare isolated account")

// isolatedCompletion uses an empty workdir and strips inherited workspace and topic access.
func (s *Server) isolatedCompletion(ctx context.Context, agent store.Agent, systemPrompt, userPrompt string, extraEnv map[string]string, hooks ...func(runtime.Event)) (string, error) {
	runner, err := s.runners.Get(agent.Adapter)
	if err != nil {
		return "", fmt.Errorf("isolated agent runner: %w", err)
	}
	var stripEnv []string
	if s.engine != nil {
		binding, err := s.engine.ResolveTurnAccountBinding(ctx, agent)
		if err != nil {
			return "", fmt.Errorf("%w: %w", errIsolatedAccount, err)
		}
		if binding != nil {
			if binding.Route != nil {
				agent = agent.WithRoute(*binding.Route)
				if nextRunner, rErr := s.runners.Get(agent.Adapter); rErr == nil {
					runner = nextRunner
				}
			}
			env := make(map[string]string, len(extraEnv)+len(binding.ExtraEnv))
			maps.Copy(env, extraEnv)
			maps.Copy(env, binding.ExtraEnv)
			extraEnv = env
			stripEnv = append(stripEnv, binding.StripEnv...)
			if binding.Cleanup != nil {
				defer binding.Cleanup()
			}
		}
	}
	dir, err := os.MkdirTemp("", "clowder-isolated-")
	if err != nil {
		return "", fmt.Errorf("isolated workdir: %w", err)
	}
	defer procutil.RemoveAll(dir)
	handle, err := runner.Run(ctx, runtime.RunRequest{
		AgentID: agent.ID, Model: agent.Model, ReasoningEffort: agent.ReasoningEffort, CodexServiceTier: agent.CodexServiceTier, Cwd: dir, IsScratch: true,
		SystemPrompt: systemPrompt, Prompt: userPrompt,
		Env: extraEnv, StripEnv: append(stripEnv, memoryStripEnv...),
	})
	if err != nil {
		if ctx.Err() != nil {
			return "", fmt.Errorf("isolated agent run: %w", ctx.Err())
		}
		return "", fmt.Errorf("isolated agent run: %w", err)
	}
	var out strings.Builder
	for {
		select {
		case <-ctx.Done():
			return "", fmt.Errorf("isolated agent run: %w", ctx.Err())
		case ev, ok := <-handle.Events():
			if !ok {
				if err := ctx.Err(); err != nil {
					return "", fmt.Errorf("isolated agent run: %w", err)
				}
				if text := strings.TrimSpace(out.String()); text != "" {
					return text, nil
				}
				return "", errors.New("isolated agent returned no text")
			}
			for _, hook := range hooks {
				hook(ev)
			}
			if ev.Kind == runtime.EventTextDelta {
				out.WriteString(ev.Text)
			} else if ev.Kind == runtime.EventError {
				if err := ctx.Err(); err != nil {
					return "", fmt.Errorf("isolated agent run: %w", err)
				}
				if strings.TrimSpace(ev.Err) != "" {
					return "", fmt.Errorf("isolated agent run: %s", ev.Err)
				}
				return "", errors.New("isolated agent run failed")
			}
		}
	}
}
func (s *Server) memoryActor(r *http.Request) memory.Actor {
	actor := memory.Actor{Agent: strings.TrimSpace(r.Header.Get(memory.HeaderAgentID))}
	topicID := strings.TrimSpace(r.Header.Get(memory.HeaderTopicID))
	if topicID == "" || s.store == nil {
		return actor
	}
	tp, err := s.store.GetTopic(r.Context(), topicID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			actor.ProjectIssue = memory.ProjectIssueTopicNotFound
		}
		return actor
	}
	if len(tp.Projects) == 0 {
		actor.ProjectIssue = memory.ProjectIssueTopicNoProject
		return actor
	}
	actor.Project = procutil.PathKey(tp.Projects[0].Path)
	return actor
}
func (s *Server) memoryProjectKey(r *http.Request, raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", nil
	}
	if filepath.IsAbs(raw) {
		return procutil.PathKey(raw), nil
	}
	if s.store != nil {
		projects, err := s.store.ListProjects(r.Context())
		if err != nil {
			return "", err
		}
		for _, p := range projects {
			if p.ID == raw {
				return procutil.PathKey(p.Path), nil
			}
		}
	}
	return procutil.PathKey(raw), nil
}
func (s *Server) memoryRoute(fn func(*http.Request, *memory.Service) (any, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		svc := s.memoryService()
		if svc == nil {
			writeErr(w, http.StatusServiceUnavailable, errors.New("server draining"))
			return
		}
		v, err := fn(r, svc)
		if err != nil {
			writeMemoryError(w, r.Context(), err)
			return
		}
		if v == nil {
			v = map[string]bool{"ok": true}
		}
		writeJSON(w, http.StatusOK, v)
	}
}
func (s *Server) registerMemoryRoutes() {
	routes := map[string]func(*http.Request, *memory.Service) (any, error){
		"GET /api/v1/memory/status": s.memStatus, "PUT /api/v1/memory/config": s.memConfig,
		"GET /api/v1/memory/items": s.memItems, "POST /api/v1/memory/items": s.memCreate,
		"PUT /api/v1/memory/items/{id}": s.memUpdate, "DELETE /api/v1/memory/items/{id}": s.memDelete,
		"POST /api/v1/memory/items/{id}/archive": memoryArchiveAction((*memory.Store).Archive),
		"POST /api/v1/memory/items/{id}/restore": memoryArchiveAction((*memory.Store).Restore),
		"GET /api/v1/memory/dreams":              s.memDreams, "GET /api/v1/memory/dreams/{id}": s.memDreamDetail,
		"POST /api/v1/memory/dreams":               s.memDreamCreate,
		"POST /api/v1/memory/dreams/{id}/rollback": s.memRollback,
		"PUT /api/v1/memory/mcp":                   s.memSetMCP,
	}
	for pattern, h := range routes {
		s.mux.HandleFunc(pattern, s.memoryRoute(h))
	}
	s.mux.HandleFunc("POST /api/v1/memory/mcp", func(w http.ResponseWriter, r *http.Request) {
		svc := s.memoryService()
		if svc == nil {
			writeErr(w, http.StatusServiceUnavailable, errors.New("server draining"))
			return
		}
		svc.ServeMCP(w, r, s.memoryActor(r))
	})
}
func writeMemoryError(w http.ResponseWriter, reqCtx context.Context, err error) {
	if _, ok := isRequestBodyTooLarge(err); ok {
		writeErr(w, http.StatusRequestEntityTooLarge, err)
		return
	}
	status, msg, code := http.StatusInternalServerError, "internal error", ""
	switch {
	case errors.Is(err, memory.ErrInvalid):
		status, msg = http.StatusBadRequest, "invalid input"
	case errors.Is(err, memory.ErrAgentRequired):
		status, msg = http.StatusBadRequest, "agent not selected"
	case errors.Is(err, memory.ErrContextRequired):
		status, msg = http.StatusBadRequest, memory.ContextErrorMessage(err)
	case errors.Is(err, memory.ErrNotFound):
		status, msg = http.StatusNotFound, "not found"
	case errors.Is(err, memory.ErrDenied):
		status, msg = http.StatusForbidden, "access denied"
	case errors.Is(err, memory.ErrDreamTimeout):
		status, msg, code = http.StatusGatewayTimeout, "memory consolidation timed out", "memory_dream_timeout"
	case errors.Is(err, memory.ErrDreamBusy):
		writeErrWithFields(w, http.StatusConflict, memory.ErrDreamBusy, map[string]any{"code": "memory_dream_busy"})
		return
	case errors.Is(err, memory.ErrVersionConflict):
		writeErrWithFields(w, http.StatusConflict, memory.ErrVersionConflict, map[string]any{"code": "memory_version_conflict"})
		return
	case errors.Is(err, memory.ErrDreamConflict):
		writeErrWithFields(w, http.StatusConflict, memory.ErrDreamConflict, map[string]any{"code": "memory_dream_conflict"})
		return
	case errors.Is(err, context.DeadlineExceeded):
		status, msg, code = http.StatusGatewayTimeout, "memory operation timed out", "memory_timeout"
	case errors.Is(err, context.Canceled) || (reqCtx != nil && errors.Is(reqCtx.Err(), context.Canceled)):
		status, msg, code = statusClientClosedRequest, "request canceled", "request_canceled"
	}
	payload := map[string]string{"error": msg}
	if code != "" {
		payload["code"] = code
	}
	writeJSON(w, status, payload)
}
func (s *Server) memStatus(r *http.Request, svc *memory.Service) (any, error) {
	return svc.Status(r.Context())
}
func (s *Server) memConfig(r *http.Request, svc *memory.Service) (any, error) {
	var cfg memory.Config
	if err := decodeStrictJSON(r, &cfg); err != nil {
		if _, ok := isRequestBodyTooLarge(err); ok {
			return nil, err
		}
		return nil, memory.ErrInvalid
	}
	saved, err := svc.SetConfig(r.Context(), cfg)
	return memory.Status{Config: saved}, err
}
func scopedMemoryRequest(r *http.Request) bool {
	return strings.TrimSpace(r.Header.Get("X-Clowder-CLI")) == "1" ||
		strings.EqualFold(strings.TrimSpace(r.Header.Get("X-Clowder-Actor")), "agent") ||
		r.Header.Get(memory.HeaderAgentID) != "" || r.Header.Get(memory.HeaderTopicID) != ""
}
func (s *Server) memItems(r *http.Request, svc *memory.Service) (any, error) {
	q, scope := r.URL.Query().Get("q"), r.URL.Query().Get("scope")
	actor := s.memoryActor(r)
	archived := r.URL.Query().Get("archived") == "true"
	var items []memory.ItemView
	var err error
	if scopedMemoryRequest(r) {
		if archived {
			return nil, memory.ErrDenied
		}
		items, err = svc.ListVisibleItems(r.Context(), q, scope, actor)
	} else if archived {
		items, err = svc.ListArchived(r.Context(), q, scope)
	} else {
		items, err = svc.ListItems(r.Context(), q, scope)
	}
	return map[string]any{"items": items}, err
}
func (s *Server) memCreate(r *http.Request, svc *memory.Service) (any, error) {
	var in struct {
		Text      string `json:"text"`
		Kind      string `json:"kind"`
		Scope     string `json:"scope"`
		ProjectID string `json:"projectId"`
		AgentID   string `json:"agentId"`
	}
	if err := decodeJSON(r, &in); err != nil {
		if _, ok := isRequestBodyTooLarge(err); ok {
			return nil, err
		}
		return nil, memory.ErrInvalid
	}
	actor := memory.Actor{}
	if in.Scope == memory.ScopeProject {
		if strings.TrimSpace(in.ProjectID) == "" {
			return nil, &memory.ContextError{Message: "project scope requires projectId"}
		}
		projectKey, err := s.memoryProjectKey(r, in.ProjectID)
		if err != nil {
			return nil, err
		}
		actor.Project = projectKey
	} else if in.Scope == memory.ScopeAgent {
		if strings.TrimSpace(in.AgentID) == "" {
			return nil, &memory.ContextError{Message: "agent scope requires agentId"}
		}
		actor.Agent = in.AgentID
	}
	_, err := svc.Save(r.Context(), actor, memory.Input{Text: in.Text, Kind: in.Kind, Scope: in.Scope})
	return nil, err
}
func (s *Server) memUpdate(r *http.Request, svc *memory.Service) (any, error) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		return nil, memory.ErrInvalid
	}
	var body memory.Input
	if err := decodeJSON(r, &body); err != nil {
		if _, ok := isRequestBodyTooLarge(err); ok {
			return nil, err
		}
		return nil, memory.ErrInvalid
	}
	return nil, svc.UpdateItem(r.Context(), id, body.Text, body.Kind)
}
func memoryArchiveAction(action func(*memory.Store, context.Context, string, int64) error) func(*http.Request, *memory.Service) (any, error) {
	return func(r *http.Request, svc *memory.Service) (any, error) {
		if scopedMemoryRequest(r) {
			return nil, memory.ErrDenied
		}
		var body struct {
			Version int64 `json:"version"`
		}
		if err := decodeStrictJSON(r, &body); err != nil {
			if _, ok := isRequestBodyTooLarge(err); ok {
				return nil, err
			}
			return nil, memory.ErrInvalid
		}
		return nil, action(svc.Store, r.Context(), strings.TrimSpace(r.PathValue("id")), body.Version)
	}
}
func (s *Server) memDelete(r *http.Request, svc *memory.Service) (any, error) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		return nil, memory.ErrInvalid
	}
	return nil, svc.DeleteItem(r.Context(), id)
}
func (s *Server) memDreams(r *http.Request, svc *memory.Service) (any, error) {
	runs, err := svc.ListDreams(r.Context())
	return map[string]any{"runs": runs}, err
}
func (s *Server) memDreamDetail(r *http.Request, svc *memory.Service) (any, error) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		return nil, memory.ErrInvalid
	}
	return svc.GetDreamDetail(r.Context(), id)
}
func (s *Server) memDreamCreate(r *http.Request, svc *memory.Service) (any, error) {
	runs, err := svc.Dream(r.Context())
	if err != nil {
		return nil, err
	}
	resp := map[string]any{"ok": true, "runs": runs}
	if len(runs) > 0 {
		resp["run"] = runs[0]
	}
	return resp, nil
}
func (s *Server) memRollback(r *http.Request, svc *memory.Service) (any, error) {
	if scopedMemoryRequest(r) {
		return nil, memory.ErrDenied
	}
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		return nil, memory.ErrInvalid
	}
	return svc.RollbackDream(r.Context(), id)
}
func (s *Server) memSetMCP(r *http.Request, svc *memory.Service) (any, error) {
	var in struct {
		Enabled *bool `json:"enabled"`
	}
	if err := decodeStrictJSON(r, &in); err != nil {
		if _, ok := isRequestBodyTooLarge(err); ok {
			return nil, err
		}
		return nil, memory.ErrInvalid
	}
	if in.Enabled == nil {
		return nil, memory.ErrInvalid
	}
	return s.toggleContextMCP("memory", *in.Enabled)
}
func (s *Server) toggleContextMCP(tool string, enable bool) (any, error) {
	name := "clowder-" + tool
	mgr := s.libMgr()
	view, err := mgr.View()
	if err != nil {
		return nil, err
	}
	var res library.SyncResult
	if enable {
		entry := library.MCPServer{Name: name, Transport: "stdio", Command: s.browserBinPath(), Args: []string{"mcp", tool}, Local: true}
		if tool == "memory" {
			entry.Note = "本机记忆可按需读写，自动摘要需单独设置。"
		}
		res, err = mgr.UpsertBuiltinMCP(entry)
	} else {
		for _, m := range view.MCP {
			if m.Name == name {
				res, err = mgr.DeleteMCP(name)
				break
			}
		}
	}
	if err != nil {
		return nil, err
	}
	updated, err := mgr.View()
	if err != nil {
		return nil, err
	}
	updated.Problems = res.Problems
	return map[string]any{"view": updated, "sync": res}, nil
}
