package server

import (
	"errors"
	"net/http"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func writeTopicWakeErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, store.ErrNotFound):
		writeErr(w, http.StatusNotFound, err)
	case errors.Is(err, engine.ErrInvalidTopicWake):
		writeErr(w, http.StatusBadRequest, err)
	default:
		writeErr(w, http.StatusInternalServerError, err)
	}
}

func (s *Server) handleGetTopicWake(w http.ResponseWriter, r *http.Request) {
	wake, err := s.engine.GetTopicWake(r.Context(), strings.TrimSpace(r.PathValue("id")))
	if err != nil {
		writeTopicWakeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"wake": wake})
}

func (s *Server) handleSetTopicWake(w http.ResponseWriter, r *http.Request) {
	var body engine.SetTopicWakeInput
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	body.TopicID = strings.TrimSpace(r.PathValue("id"))
	wake, err := s.engine.SetTopicWake(r.Context(), body)
	if err != nil {
		writeTopicWakeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"wake": wake})
}

func (s *Server) handleCancelTopicWake(w http.ResponseWriter, r *http.Request) {
	topicID := strings.TrimSpace(r.PathValue("id"))
	if _, err := s.store.GetTopic(r.Context(), topicID); err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	canceled, err := s.engine.CancelTopicWake(r.Context(), topicID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"canceled": canceled})
}
