package server

import (
	"fmt"
	"net/http"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type workOpenEvent struct {
	Work    store.Work `json:"work"`
	Version int        `json:"version,omitempty"`
	TopicID string     `json:"topicId,omitempty"`
}

func (s *Server) publishWorkOpenEvent(work store.Work, version int, topicID string) workOpenEvent {
	ev := workOpenEvent{Work: work, Version: version, TopicID: topicID}
	if s.engine != nil {
		s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{Type: "work_open", Data: ev})
	}
	return ev
}

func (s *Server) handleOpenWork(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	work, err := s.store.GetWork(r.Context(), id)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	var req struct {
		Version int    `json:"version"`
		TopicID string `json:"topicId"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, fmt.Errorf("invalid open request: %w", err))
		return
	}
	ver := req.Version
	if ver <= 0 {
		ver = work.LatestVersion
	}
	topicID, ok := s.resolveOptionalTopicID(r.Context(), w, req.TopicID)
	if !ok {
		return
	}
	if topicID == "" {
		topicID = work.TopicID
	}
	s.decorateWork(&work)
	decorateWorkSource(&work, true, map[string]string{})
	ev := s.publishWorkOpenEvent(work, ver, topicID)
	if !isOwnerControlRequest(r) {
		ev.Work = cloneWorkWithoutSource(ev.Work)
	}
	writeJSON(w, http.StatusOK, ev)
}
