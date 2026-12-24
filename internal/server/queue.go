package server

import (
	"errors"
	"net/http"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func (s *Server) handleGetTopicQueue(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	snap, err := s.engine.GetTopicQueue(r.Context(), topicID)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleReorderTopicQueue(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		ExpectedRevision int64    `json:"expectedRevision"`
		OrderedIDs       []string `json:"orderedIds"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	snap, err := s.engine.ReorderTopicQueue(r.Context(), topicID, body.ExpectedRevision, body.OrderedIDs)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if errors.Is(err, store.ErrQueueRevisionConflict) || errors.Is(err, store.ErrQueueOrderMismatch) {
		writeErr(w, http.StatusConflict, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleSetTopicQueuePaused(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		Paused bool   `json:"paused"`
		Reason string `json:"reason"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	snap, err := s.engine.SetTopicQueuePaused(r.Context(), topicID, body.Paused, body.Reason)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleClearTopicQueue(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	snap, err := s.engine.ClearTopicQueue(r.Context(), topicID)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleDeleteTopicQueueEntry(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	entryID := r.PathValue("entryId")
	recall := r.URL.Query().Get("recall") == "1" || r.URL.Query().Get("recall") == "true"
	res, err := s.engine.DeleteTopicQueueEntry(r.Context(), topicID, entryID, recall)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleDispatchTopicQueueEntry(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	entryID := r.PathValue("entryId")
	var body engine.DispatchQueueInput
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	res, err := s.engine.DispatchTopicQueueEntry(r.Context(), topicID, entryID, body)
	if err != nil {
		writeErrOrNotFound(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}
