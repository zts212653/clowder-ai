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
	aroundSeq := parsePositiveInt64(q.Get("aroundSeq"))
	beforeSeq := parsePositiveInt64(q.Get("beforeSeq"))
	afterSeq := parsePositiveInt64(q.Get("afterSeq"))
	mode := strings.TrimSpace(q.Get("mode"))

	if aroundSeq > 0 || (mode == "context" && (beforeSeq > 0 || afterSeq > 0)) {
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

func parsePositiveInt64(raw string) int64 {
	n, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
	if err != nil || n <= 0 {
		return 0
	}
	return n
}
