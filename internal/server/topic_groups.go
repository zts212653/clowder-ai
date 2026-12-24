package server

import (
	"errors"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"net/http"
	"strings"
)

func (s *Server) handleTopicGroups(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name string `json:"name"`
		From string `json:"fromName"`
		To   string `json:"toName"`
		store.GroupChanges
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, 400, err)
		return
	}
	var op store.GroupOperation
	apply := strings.HasSuffix(r.URL.Path, "/apply")
	switch {
	case apply:
		op.GroupChanges = body.GroupChanges
	case r.Method == "POST":
		op.Add = []string{body.Name}
	default:
		op.ReplaceGroup = strings.TrimSpace(body.Name)
		if r.Method == "PATCH" {
			op.ReplaceGroup = strings.TrimSpace(body.From)
			op.Replacement = strings.TrimSpace(body.To)
		}
		if op.ReplaceGroup == "" || r.Method == "PATCH" && op.Replacement == "" {
			writeErr(w, 400, store.ErrInvalidGroupName)
			return
		}
	}
	result, err := s.store.ChangeGroups(r.Context(), r.PathValue("id"), op)
	if err != nil {
		code := http.StatusInternalServerError
		switch {
		case errors.Is(err, store.ErrNotFound):
			code = http.StatusNotFound
		case errors.Is(err, store.ErrInvalidGroupName):
			code = http.StatusBadRequest
		case errors.Is(err, store.ErrGroupConflict):
			code = http.StatusConflict
		}
		writeErr(w, code, err)
		return
	}
	for _, a := range op.Assignments {
		s.forgetTopic(a.TopicID)
	}
	if op.ReplaceGroup != "" {
		for _, a := range result.Updated {
			s.forgetTopic(a.TopicID)
		}
	}
	if apply {
		id := r.PathValue("id")
		s.suggestState.mu.Lock()
		if t := s.suggestState.tasks[id]; t != nil && (t.Status == "done" || t.Status == "partial_error") {
			delete(s.suggestState.tasks, id)
			s.publishSuggestion(suggestProgress{ProjectID: id, RunID: t.RunID, Status: "idle"})
		}
		s.suggestState.mu.Unlock()
	}
	if s.engine != nil {
		s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{Type: "topic_groups_changed", Data: result})
	}
	if !apply && r.Method == "POST" {
		writeJSON(w, 201, result.Project)
		return
	}
	writeJSON(w, 200, result)
}
