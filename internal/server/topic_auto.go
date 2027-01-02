package server

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const autoGroupSafetyTimeout = 10 * time.Minute

type autoStatus struct {
	Code    string `json:"lastErrorCode,omitempty"`
	Message string `json:"lastErrorMessage,omitempty"`
	At      string `json:"lastRunAt,omitempty"`
}
type autoEntry struct {
	project      string
	created, due time.Time
}

// All fields are protected by suggestState.mu. A single timer wakes the next
// project batch. During classification the worker owns the next wakeup.
type autoGroups struct {
	pending map[string]*autoEntry
	last    map[string]autoStatus
	timer   *time.Timer
	running string
	cancel  context.CancelFunc
	active  map[string]bool
	delay   time.Duration
}

func (s *Server) handleAutoGroups(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	ctx := r.Context()
	cfg, err := s.store.GetAutoGroup(ctx, id)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	if r.Method == "PUT" {
		var body struct {
			Enabled *bool  `json:"enabled"`
			AgentID string `json:"agentId"`
		}
		if err := decodeJSON(r, &body); err != nil {
			writeErr(w, 400, err)
			return
		}
		if body.Enabled == nil {
			writeErr(w, 400, errors.New("enabled required"))
			return
		}
		cfg = store.AutoGroupConfig{}
		if *body.Enabled {
			cfg.Enabled = true
			cfg.AgentID = strings.TrimSpace(body.AgentID)
			if cfg.AgentID == "" {
				writeErr(w, 400, errors.New("agentId required"))
				return
			}
			agent, code, err := s.pickSuggestionAgent(ctx, id, &groupOptions{AgentID: cfg.AgentID})
			if err != nil {
				writeErr(w, code, err)
				return
			}
			if _, err := s.autoGroupEffort(ctx, agent); err != nil {
				if errors.Is(err, errAutoEffort) {
					writeJSON(w, 400, map[string]string{"error": err.Error(), "code": "effort"})
				} else {
					writeErr(w, 500, err)
				}
				return
			}
		}
		if err := s.store.SetAutoGroup(ctx, id, cfg); err != nil {
			writeErr(w, 500, err)
			return
		}
		s.forgetProject(id)
		s.publishProjectsChanged(ctx, "")
	}
	s.suggestState.mu.Lock()
	last := s.suggestState.auto.last[id]
	s.suggestState.mu.Unlock()
	writeJSON(w, 200, struct {
		store.AutoGroupConfig
		autoStatus
	}{cfg, last})
}

func (s *Server) registerAuto(ctx context.Context, t store.Topic) {
	if t.IsSubtopic || t.ExternalKey != "" || t.ScheduleID != "" || len(t.Projects) == 0 || t.GroupName != "" {
		return
	}
	project := t.Projects[0].ID
	cfg, err := s.store.GetAutoGroup(ctx, project)
	if err != nil || !cfg.Enabled {
		return
	}
	s.suggestState.mu.Lock()
	defer s.suggestState.mu.Unlock()
	if s.suggestState.closed {
		return
	}
	a := &s.suggestState.auto
	if a.pending == nil {
		a.pending = make(map[string]*autoEntry)
	}
	if len(a.pending) >= 512 {
		oldest := ""
		for id, e := range a.pending {
			if oldest == "" || e.created.Before(a.pending[oldest].created) {
				oldest = id
			}
		}
		delete(a.pending, oldest)
	}
	a.pending[t.ID] = &autoEntry{project: project, created: time.Now()}
}

func (s *Server) publicCompleted(id string) {
	s.suggestState.mu.Lock()
	defer s.suggestState.mu.Unlock()
	e := s.suggestState.auto.pending[id]
	if e == nil || s.suggestState.closed || !e.due.IsZero() {
		return
	}
	if time.Since(e.created) >= 2*time.Hour {
		delete(s.suggestState.auto.pending, id)
		return
	}
	delay := s.suggestState.auto.delay
	if delay <= 0 {
		delay = 10 * time.Second
	}
	e.due = time.Now().Add(delay)
	if s.suggestState.auto.timer == nil && s.suggestState.auto.running == "" {
		s.scheduleAutoLocked()
	}
}

func (a *autoGroups) cancelRun(project string) {
	if a.running == project && a.cancel != nil {
		a.cancel()
	}
}

func (a *autoGroups) stop() {
	if a.timer != nil {
		a.timer.Stop()
	}
	if a.cancel != nil {
		a.cancel()
	}
	clear(a.pending)
}

func (s *Server) forgetProject(project string) {
	s.suggestState.mu.Lock()
	defer s.suggestState.mu.Unlock()
	a := &s.suggestState.auto
	a.cancelRun(project)
	delete(a.last, project)
	for id, e := range a.pending {
		if e.project == project {
			delete(a.pending, id)
		}
	}
}

func (s *Server) forgetTopic(id string) {
	s.suggestState.mu.Lock()
	a := &s.suggestState.auto
	delete(a.pending, id)
	if a.active[id] {
		delete(a.active, id)
		if len(a.active) == 0 {
			a.cancel()
		}
	}
	s.suggestState.mu.Unlock()
	s.revokeElevateTopic(id)
}

func (s *Server) scheduleAutoLocked() {
	a := &s.suggestState.auto
	if s.suggestState.closed {
		return
	}
	var first *autoEntry
	for id, e := range a.pending {
		if time.Since(e.created) >= 2*time.Hour {
			delete(a.pending, id)
			continue
		}
		if !e.due.IsZero() && (first == nil || e.due.Before(first.due)) {
			first = e
		}
	}
	if first != nil {
		a.timer = time.AfterFunc(time.Until(first.due), s.startAuto)
	}
}

func (s *Server) startAuto() {
	s.suggestState.mu.Lock()
	defer s.suggestState.mu.Unlock()
	a := &s.suggestState.auto
	a.timer = nil
	if s.suggestState.closed {
		return
	}
	project := ""
	now := time.Now()
	for id, e := range a.pending {
		if now.Sub(e.created) >= 2*time.Hour {
			delete(a.pending, id)
			continue
		}
		if !e.due.IsZero() && !e.due.After(now) {
			project = e.project
			break
		}
	}
	if project == "" {
		s.scheduleAutoLocked()
		return
	}
	var ids []string
	a.active = make(map[string]bool)
	for id, e := range a.pending {
		if e.project == project && !e.due.IsZero() {
			ids = append(ids, id)
			a.active[id] = true
			e.due = time.Time{}
			if len(ids) == 40 {
				break
			}
		}
	}
	if t := s.suggestState.tasks[project]; t != nil && (t.Status == "running" || t.Status == "done" || t.Status == "partial_error") {
		for _, id := range ids {
			delete(a.pending, id)
		}
		a.active = nil
		a.record(project, "manual_pending", "Manual suggestions pending")
		s.scheduleAutoLocked()
		return
	}
	_, doneBg, bgErr := s.acquireBackground(false)
	if bgErr != nil {
		a.active = nil
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), autoGroupSafetyTimeout)
	a.running, a.cancel = project, cancel
	go func() {
		defer doneBg()
		defer cancel()
		ran, err := s.runAuto(ctx, project, ids)
		s.suggestState.mu.Lock()
		defer s.suggestState.mu.Unlock()
		if (ran || err != nil) && !s.suggestState.closed && !errors.Is(ctx.Err(), context.Canceled) {
			var code, msg string
			if err != nil {
				code, msg, _ = suggestionError(err)
			}
			if errors.Is(err, errAutoEffort) {
				code, msg = "effort", "No lightweight effort available"
			}
			a.record(project, code, msg)
		}
		a.running, a.active, a.cancel = "", nil, nil
		s.scheduleAutoLocked()
	}()
}

func (a *autoGroups) record(project, code, msg string) {
	if a.last == nil {
		a.last = make(map[string]autoStatus)
	}
	a.last[project] = autoStatus{code, msg, time.Now().UTC().Format(time.RFC3339)}
}

func (s *Server) runAuto(ctx context.Context, project string, ids []string) (bool, error) {
	topics, err := s.store.AutoGroupCandidates(ctx, project, ids)
	titles := make(map[string]string)
	waiting := make(map[string]bool)
	for _, t := range topics {
		if engine.AwaitTopicTitle(t) {
			waiting[t.ID] = true
			continue
		}
		titles[t.ID] = t.Title
	}
	s.suggestState.mu.Lock()
	for _, id := range ids {
		if !waiting[id] {
			delete(s.suggestState.auto.pending, id)
		}
		if !s.suggestState.auto.active[id] {
			delete(titles, id)
		}
		if _, ok := titles[id]; !ok {
			delete(s.suggestState.auto.active, id)
		}
	}
	s.suggestState.mu.Unlock()
	if err != nil || len(titles) == 0 {
		return false, err
	}
	cfg, err := s.store.GetAutoGroup(ctx, project)
	if err != nil || !cfg.Enabled {
		return false, err
	}
	p, err := s.store.AutoGroupProject(ctx, project)
	if err != nil || len(p.TopicGroups) == 0 {
		return false, err
	}
	matches, err := s.classifyAuto(ctx, cfg.AgentID, p.TopicGroups, titles)
	if err != nil {
		return true, err
	}
	s.suggestState.mu.Lock()
	var rows []store.Assignment
	if !s.suggestState.closed && ctx.Err() == nil {
		for id, name := range matches {
			if s.suggestState.auto.active[id] {
				rows = append(rows, store.Assignment{TopicID: id, GroupName: name})
			}
		}
	}
	s.suggestState.mu.Unlock()
	if len(rows) == 0 {
		return true, ctx.Err()
	}
	result, err := s.store.ApplyAutoGroups(ctx, project, rows, titles)
	if err == nil && len(result.Updated) > 0 && s.engine != nil {
		s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{Type: "topic_groups_changed", Data: result})
	}
	return true, err
}
