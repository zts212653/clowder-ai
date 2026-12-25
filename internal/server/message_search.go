package server

import (
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func (s *Server) handleTopicMessageSearch(w http.ResponseWriter, r *http.Request) {
	topicID := strings.TrimSpace(r.PathValue("id"))
	if topicID == "" {
		writeErr(w, http.StatusBadRequest, errors.New("missing topic id"))
		return
	}

	q := r.URL.Query()
	aroundSeq, err := parseOptionalPositiveInt64(q.Get("aroundSeq"))
	if err != nil {
		writeErr(w, http.StatusBadRequest, errors.New("invalid aroundSeq"))
		return
	}
	beforeSeq, err := parseOptionalPositiveInt64(q.Get("beforeSeq"))
	if err != nil {
		writeErr(w, http.StatusBadRequest, errors.New("invalid beforeSeq"))
		return
	}
	afterSeq, err := parseOptionalPositiveInt64(q.Get("afterSeq"))
	if err != nil {
		writeErr(w, http.StatusBadRequest, errors.New("invalid afterSeq"))
		return
	}
	mode := strings.TrimSpace(q.Get("mode"))
	if mode == "context" && aroundSeq == 0 && beforeSeq == 0 && afterSeq == 0 {
		writeErr(w, http.StatusBadRequest, errors.New("missing context cursor"))
		return
	}

	if aroundSeq > 0 || mode == "context" {
		window := parsePositiveInt(q.Get("window"), 0)
		if window == 0 {
			window = parsePositiveInt(q.Get("limit"), 0)
		}
		res, err := s.store.GetTopicMessageContext(r.Context(), store.TopicMessageContextOptions{
			TopicID:   topicID,
			AroundSeq: aroundSeq,
			BeforeSeq: beforeSeq,
			AfterSeq:  afterSeq,
			Window:    window,
		})
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		writeJSON(w, http.StatusOK, res)
		return
	}

	senderType := strings.TrimSpace(q.Get("senderType"))
	if senderType != "" && senderType != string(store.SenderUser) && senderType != string(store.SenderAgent) {
		writeErr(w, http.StatusBadRequest, errors.New("invalid senderType"))
		return
	}

	res, err := s.store.SearchTopicMessages(r.Context(), store.TopicMessageSearchOptions{
		TopicID:    topicID,
		SenderType: senderType,
		AgentID:    strings.TrimSpace(q.Get("agentId")),
		Query:      strings.TrimSpace(q.Get("q")),
		BeforeSeq:  beforeSeq,
		Limit:      parsePositiveInt(q.Get("limit"), 0),
	})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func parseOptionalPositiveInt64(raw string) (int64, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0, nil
	}
	n, err := strconv.ParseInt(trimmed, 10, 64)
	if err != nil || n <= 0 {
		return 0, errors.New("must be positive integer")
	}
	return n, nil
}
