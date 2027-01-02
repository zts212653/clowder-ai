package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type httpRawToolEventsMessage struct {
	store.Message
	ToolEvents json.RawMessage `json:"toolEvents,omitempty"`
}

// slimToolEventWire decodes/re-encodes ToolEvent JSON without unescaping giant input/output strings.
type slimToolEventWire struct {
	ID           string            `json:"id"`
	Type         string            `json:"type"`
	ToolName     string            `json:"toolName"`
	Input        json.RawMessage   `json:"input,omitempty"`
	Output       json.RawMessage   `json:"output,omitempty"`
	Status       string            `json:"status,omitempty"`
	ExitCode     *int              `json:"exitCode,omitempty"`
	DurationMS   int64             `json:"durationMs,omitempty"`
	TextOffset   int               `json:"textOffset,omitempty"`
	RefMessageID string            `json:"refMessageId,omitempty"`
	Images       []store.ToolImage `json:"images,omitempty"`
	Timestamp    time.Time         `json:"timestamp"`
}

var (
	jsonEllipsisRaw    = json.RawMessage(`"…"`)
	jsonEmptyStringRaw = json.RawMessage(`""`)
)

func hasNonEmptyJSONString(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) <= 2 || bytes.Equal(trimmed, []byte("null")) || bytes.Equal(trimmed, jsonEmptyStringRaw) {
		return false
	}
	if len(trimmed) <= 64 {
		var s string
		if err := json.Unmarshal(trimmed, &s); err == nil {
			return strings.TrimSpace(s) != ""
		}
	}
	return true
}

func slimToolEventsRaw(raw json.RawMessage) (json.RawMessage, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) <= 2 || bytes.Equal(trimmed, []byte("null")) {
		return raw, false
	}
	var wire []slimToolEventWire
	if err := json.Unmarshal(trimmed, &wire); err != nil {
		return raw, false
	}
	slimmed := false
	for i := range wire {
		ev := &wire[i]
		switch ev.Type {
		case "steer":
			// Keep steer senderName/preview intact for inline timeline dividers.
		case "thinking":
			hasContent := hasNonEmptyJSONString(ev.Output) || hasNonEmptyJSONString(ev.Input)
			if len(ev.Input) > 0 || (len(ev.Output) > 0 && !bytes.Equal(ev.Output, jsonEllipsisRaw)) {
				slimmed = true
			}
			ev.Input = nil
			if hasContent {
				ev.Output = jsonEllipsisRaw
			} else {
				ev.Output = nil
			}
		default:
			if hasNonEmptyJSONString(ev.Input) || hasNonEmptyJSONString(ev.Output) {
				slimmed = true
			}
			if len(ev.ToolName) > 64 {
				ev.ToolName = truncateRunes(ev.ToolName, 64)
				slimmed = true
			}
			ev.Input = nil
			ev.Output = nil
		}
	}
	if !slimmed {
		return raw, false
	}
	out, err := json.Marshal(wire)
	if err != nil {
		return raw, false
	}
	return out, true
}

func slimToolEventsSlice(events []store.ToolEvent) ([]store.ToolEvent, bool) {
	if len(events) == 0 {
		return events, false
	}
	slimmed := false
	out := make([]store.ToolEvent, len(events))
	for i, ev := range events {
		switch ev.Type {
		case "steer":
			out[i] = ev
		case "thinking":
			hasContent := strings.TrimSpace(ev.Output) != "" || strings.TrimSpace(ev.Input) != ""
			if ev.Input != "" || (ev.Output != "" && ev.Output != "…") {
				slimmed = true
			}
			ev.Input = ""
			if hasContent {
				ev.Output = "…"
			} else {
				ev.Output = ""
			}
			out[i] = ev
		default:
			if ev.Input != "" || ev.Output != "" {
				slimmed = true
			}
			if len(ev.ToolName) > 64 {
				ev.ToolName = truncateRunes(ev.ToolName, 64)
				slimmed = true
			}
			ev.Input = ""
			ev.Output = ""
			out[i] = ev
		}
	}
	if !slimmed {
		return events, false
	}
	return out, true
}

func slimMessagesForSummary(msgs []store.Message) {
	for i := range msgs {
		m := &msgs[i]
		if m.Status == store.StatusStreaming {
			continue
		}
		changed := false
		if len(m.Thinking) > 120 {
			m.Thinking = truncateRunes(m.Thinking, 120)
			changed = true
		}
		if len(m.RawToolEvents) > 0 {
			if nextRaw, ok := slimToolEventsRaw(m.RawToolEvents); ok {
				m.RawToolEvents = nextRaw
				changed = true
			}
		} else if len(m.ToolEvents) > 0 {
			if nextSlice, ok := slimToolEventsSlice(m.ToolEvents); ok {
				m.ToolEvents = nextSlice
				changed = true
			}
		}
		if changed {
			m.ToolEventsSlimmed = true
		}
	}
}

func wrapMessagesForHTTP(msgs []store.Message) any {
	hasRaw := false
	for i := range msgs {
		if msgs[i].Status != store.StatusStreaming && len(msgs[i].RawToolEvents) > 0 {
			hasRaw = true
			break
		}
	}
	if !hasRaw {
		return msgs
	}
	out := make([]any, len(msgs))
	for i := range msgs {
		m := msgs[i]
		if m.Status != store.StatusStreaming && len(m.RawToolEvents) > 0 {
			out[i] = httpRawToolEventsMessage{
				Message:    m,
				ToolEvents: m.RawToolEvents,
			}
		} else {
			out[i] = m
		}
	}
	return out
}

func truncateRunes(s string, max int) string {
	if max <= 0 || len(s) <= max {
		return s
	}
	runes := []rune(s)
	if len(runes) <= max {
		return s
	}
	return string(runes[:max]) + "…"
}

func compactMessagesForMobile(msgs []store.Message) []store.Message {
	out := make([]store.Message, 0, len(msgs))
	for _, m := range msgs {
		if m.Channel == store.ChannelDM {
			continue
		}
		cp := m
		if len(cp.Thinking) > 1200 {
			cp.Thinking = truncateRunes(cp.Thinking, 1200)
		}
		if len(cp.ToolEvents) > 0 {
			evs := make([]store.ToolEvent, len(cp.ToolEvents))
			for i, ev := range cp.ToolEvents {
				ev.Input = truncateRunes(ev.Input, 400)
				ev.Output = truncateRunes(ev.Output, 400)
				ev.Images = nil
				evs[i] = ev
			}
			cp.ToolEvents = evs
		}
		out = append(out, cp)
	}
	return out
}

func (s *Server) handleListMessages(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	queueSnap, err := s.engine.GetTopicQueue(r.Context(), topicID)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	q := r.URL.Query()
	var afterSeq, beforeSeq int64
	var limit int
	if raw := q.Get("afterSeq"); raw != "" {
		afterSeq, _ = strconv.ParseInt(raw, 10, 64)
	}
	if raw := q.Get("beforeSeq"); raw != "" {
		beforeSeq, _ = strconv.ParseInt(raw, 10, 64)
	}
	if raw := q.Get("limit"); raw != "" {
		limit, _ = strconv.Atoi(raw)
	}
	compact := q.Get("compact") == "1" || q.Get("compact") == "true"
	stepsSummary := !compact && strings.EqualFold(strings.TrimSpace(q.Get("steps")), "summary")

	page, err := s.store.ListMessagesPage(r.Context(), topicID, store.MessagePageOptions{
		AfterSeq:      afterSeq,
		BeforeSeq:     beforeSeq,
		Limit:         limit,
		ExcludeDM:     compact,
		RawToolEvents: !compact,
	})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	msgs := page.Messages
	s.engine.HydrateStreamingMessages(topicID, msgs)
	if compact {
		msgs = compactMessagesForMobile(msgs)
	} else if stepsSummary {
		slimMessagesForSummary(msgs)
	}
	var oldestSeq int64
	if len(msgs) > 0 {
		oldestSeq = msgs[0].Seq
	}
	resp := map[string]any{
		"messages":          wrapMessagesForHTTP(msgs),
		"activeAgents":      s.engine.ActivePublicAgents(topicID),
		"activeAgentStates": s.engine.ActiveAgentStates(topicID),
		"queue":             queueSnap,
	}
	if limit > 0 || beforeSeq > 0 || compact {
		resp["hasMore"] = page.HasMore
		resp["oldestSeq"] = oldestSeq
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleGetMessageSteps(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	msgID := r.PathValue("msgId")
	msg, err := s.store.GetMessage(r.Context(), msgID)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	if msg.TopicID != topicID {
		writeErr(w, http.StatusNotFound, store.ErrNotFound)
		return
	}
	if msg.Status == store.StatusStreaming {
		single := []store.Message{msg}
		s.engine.HydrateStreamingMessages(topicID, single)
		msg = single[0]
	}
	events := msg.ToolEvents
	if events == nil {
		events = []store.ToolEvent{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"messageId":  msg.ID,
		"thinking":   msg.Thinking,
		"toolEvents": events,
	})
}

func (s *Server) handlePostMessage(w http.ResponseWriter, r *http.Request) {
	var res engine.PostResult
	fail := func(status int, err error) {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			status = http.StatusInternalServerError
		}
		extra := map[string]any{"messageSaved": res.Message.ID != ""}
		if res.Message.ID != "" {
			extra["messageId"] = res.Message.ID
		}
		writeErrWithFields(w, status, err, extra)
	}
	topicID := r.PathValue("id")
	var body struct {
		SenderName    string              `json:"senderName"`
		Content       string              `json:"content"`
		AttachmentIDs []string            `json:"attachmentIds"`
		Quote         *store.MessageQuote `json:"quote,omitempty"`
		Delivery      engine.DeliveryMode `json:"delivery"`
		ExternalEvent *store.EventMeta    `json:"externalEvent,omitempty"`
	}
	if err := decodeJSONWithLimit(r, &body, largeJSONBodyLimitBytes); err != nil {
		fail(http.StatusBadRequest, err)
		return
	}
	if _, err := engine.ValidateDeliveryMode(body.Delivery); err != nil {
		fail(http.StatusBadRequest, err)
		return
	}
	var externalEvent *store.EventMeta
	if body.ExternalEvent != nil {
		if !isLoopbackRequest(r) {
			writeErr(w, http.StatusForbidden, errors.New("externalEvent is restricted to direct loopback requests"))
			return
		}
		ev := engine.SanitizeExternalEventMeta(*body.ExternalEvent, "plugin", "external_message")
		externalEvent = &ev
	}
	var attachments []store.Attachment
	tp, tpErr := s.store.GetTopic(r.Context(), topicID)
	if externalEvent != nil && tpErr == nil && store.IsSystemTopicExternalKey(tp.ExternalKey) {
		fail(http.StatusBadRequest, errors.New("externalEvent cannot be posted to protected system topics"))
		return
	}
	if len(body.AttachmentIDs) > 0 {
		if tpErr != nil {
			if errors.Is(tpErr, store.ErrNotFound) {
				fail(http.StatusNotFound, tpErr)
				return
			}
			fail(http.StatusInternalServerError, tpErr)
			return
		}
		var aErr error
		attachments, aErr = s.resolveAndCommitAttachments(topicID, body.AttachmentIDs)
		if aErr != nil {
			fail(http.StatusBadRequest, aErr)
			return
		}
	}
	quote := s.resolveOutboundQuote(r.Context(), topicID, tp, tpErr == nil, body.Quote)
	if tpErr == nil && store.IsGroupTopicExternalKey(tp.ExternalKey) {
		s.handlePostGroupTopicMessage(w, r, tp, body.SenderName, body.Content, attachments, quote)
		s.notifyTelemetryActivity()
		return
	}
	if tpErr == nil && store.IsFriendTopicExternalKey(tp.ExternalKey) {
		s.handlePostFriendDirectMessage(w, r, tp, body.SenderName, body.Content, attachments, quote)
		s.notifyTelemetryActivity()
		return
	}
	senderName := strings.TrimSpace(body.SenderName)
	if senderName == "" {
		senderName = s.resolveUserProfile(r.Context()).Name
	}
	res, err := s.engine.PostUserMessage(r.Context(), engine.PostInput{
		TopicID:       topicID,
		SenderName:    senderName,
		Content:       body.Content,
		Attachments:   attachments,
		Quote:         quote,
		Delivery:      body.Delivery,
		ExternalEvent: externalEvent,
	})
	if errors.Is(err, store.ErrNotFound) {
		fail(http.StatusNotFound, err)
		return
	}
	if errors.Is(err, engine.ErrQueueFull) {
		fail(http.StatusTooManyRequests, err)
		return
	}
	if err != nil {
		fail(http.StatusBadRequest, err)
		return
	}
	s.notifyTelemetryActivity()
	writeJSON(w, http.StatusCreated, res)
}

func (s *Server) handleSendPeerDM(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		FromTopicID string `json:"fromTopicId"`
		FromAgentID string `json:"fromAgentId"`
		ToAgentID   string `json:"toAgentId"`
		Content     string `json:"content"`
	}
	if err := decodeJSONWithLimit(r, &body, largeJSONBodyLimitBytes); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	fromTopicID, ok := s.resolveOptionalTopicID(r.Context(), w, body.FromTopicID)
	if !ok {
		return
	}
	res, err := s.engine.SendPeerDM(r.Context(), engine.PeerDMInput{
		TopicID:     topicID,
		FromTopicID: fromTopicID,
		FromAgentID: body.FromAgentID,
		ToAgentID:   body.ToAgentID,
		Content:     body.Content,
	})
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if errors.Is(err, engine.ErrQueueFull) {
		writeErr(w, http.StatusTooManyRequests, err)
		return
	}
	if err != nil {
		writeErrOrNotFound(w, http.StatusBadRequest, err)
		return
	}
	s.notifyTelemetryActivity()
	writeJSON(w, http.StatusCreated, res)
}

func (s *Server) handleListPeerTopics(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	parseBool := func(v string) bool {
		v = strings.ToLower(strings.TrimSpace(v))
		return v == "1" || v == "true" || v == "yes"
	}
	limit := 20
	if raw := strings.TrimSpace(q.Get("limit")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			limit = n
		}
	}
	currentTopicID, ok := s.resolveOptionalTopicID(r.Context(), w, q.Get("currentTopicId"))
	if !ok {
		return
	}
	topics, err := s.engine.ListPeerTopics(r.Context(), engine.ListPeerTopicsOptions{
		CurrentTopicID:  currentTopicID,
		OnlyActive:      parseBool(q.Get("active")),
		OnlySameProject: parseBool(q.Get("sameProject")),
		IncludeCurrent:  parseBool(q.Get("includeCurrent")),
		Limit:           limit,
	})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"topics": topics})
}

func (s *Server) handlePeekPeerTopic(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	q := r.URL.Query()
	limit := 8
	if raw := strings.TrimSpace(q.Get("limit")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			limit = n
		}
	}
	viewerTopicID, ok := s.resolveOptionalTopicID(r.Context(), w, q.Get("viewerTopicId"))
	if !ok {
		return
	}
	peek, err := s.engine.PeekTopic(
		r.Context(),
		topicID,
		strings.TrimSpace(q.Get("viewerAgentId")),
		viewerTopicID,
		limit,
	)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, peek)
}

func (s *Server) handlePingHuman(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		FromAgentID string `json:"fromAgentId"`
		Reason      string `json:"reason"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	res, err := s.engine.PingHuman(r.Context(), engine.PingHumanInput{
		TopicID:     topicID,
		FromAgentID: body.FromAgentID,
		Reason:      body.Reason,
	})
	if err != nil {
		writeErrOrNotFound(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleQueueHandoff(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		FromAgentID string   `json:"fromAgentId"`
		Target      string   `json:"target"`
		Targets     []string `json:"targets"`
		Goal        string   `json:"goal"`
		Effort      string   `json:"effort"`
		ThenNotify  string   `json:"thenNotify"`
		Title       string   `json:"title"`
		Parallel    bool     `json:"parallel"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	targets := append([]string(nil), body.Targets...)
	if strings.TrimSpace(body.Target) != "" {
		targets = append(targets, body.Target)
	}
	res, err := s.engine.QueueHandoff(r.Context(), engine.QueueHandoffInput{
		TopicID:     topicID,
		FromAgentID: body.FromAgentID,
		Targets:     targets,
		Goal:        body.Goal,
		Effort:      body.Effort,
		ThenNotify:  body.ThenNotify,
		Title:       body.Title,
		Parallel:    body.Parallel,
	})
	if err != nil {
		writeErrOrNotFound(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleSetTopicTitle(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		Title       string `json:"title"`
		FromAgentID string `json:"fromAgentId"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	updated, applied, err := s.engine.SetTopicTitle(r.Context(), topicID, body.FromAgentID, body.Title)
	if err != nil {
		writeErrOrNotFound(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"topic":   updated,
		"applied": applied,
	})
}

func (s *Server) handleSetTopicEndlessGoal(w http.ResponseWriter, r *http.Request) {
	if relay.IsRestrictedRemoteTunnel(r.Context()) {
		writePermissionDenied(w, "remote tunnel is not allowed to change the RSI goal")
		return
	}
	topicID := r.PathValue("id")
	var body struct {
		Goal        string `json:"goal"`
		FromAgentID string `json:"fromAgentId"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	updated, applied, err := s.engine.SetTopicEndlessGoal(r.Context(), topicID, body.FromAgentID, body.Goal)
	if err != nil {
		writeErrOrNotFound(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"topic":   updated,
		"applied": applied,
	})
}

func (s *Server) handleMarkTopicRead(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		UpToSeq *int64 `json:"upToSeq"`
	}
	if err := decodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	var upToSeq int64
	if body.UpToSeq != nil {
		if *body.UpToSeq <= 0 {
			writeErr(w, http.StatusBadRequest, errors.New("upToSeq must be a positive integer"))
			return
		}
		upToSeq = *body.UpToSeq
	}
	updated, err := s.engine.MarkTopicRead(r.Context(), topicID, upToSeq)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleMarkTopicsReadBatch(w http.ResponseWriter, r *http.Request) {
	var body struct {
		TopicIDs []string `json:"topicIds"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	updated, err := s.engine.MarkTopicsRead(r.Context(), body.TopicIDs)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"topics": updated})
}

func (s *Server) handleMarkTopicUnread(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	updated, err := s.engine.MarkTopicUnread(r.Context(), topicID)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleDismissNeedsReply(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	updated, err := s.engine.DismissNeedsReply(r.Context(), topicID)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handlePreviewRouting(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		Content string `json:"content"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if tp, err := s.store.GetTopic(r.Context(), topicID); err == nil {
		if store.IsGroupTopicExternalKey(tp.ExternalKey) {
			writeJSON(w, http.StatusOK, s.previewGroupRouting(r.Context(), tp, body.Content))
			return
		}
		if store.IsFriendTopicExternalKey(tp.ExternalKey) {
			writeJSON(w, http.StatusOK, s.previewFriendDirectRouting(r.Context(), tp, body.Content))
			return
		}
	}
	dec, err := s.engine.PreviewRouting(r.Context(), topicID, body.Content)
	if err != nil {
		writeErrOrNotFound(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, dec)
}

func (s *Server) handleRunning(w http.ResponseWriter, r *http.Request) {
	if s.rejectNonHumanRequest(w, r, "local user required") {
		return
	}
	if r.Method == http.MethodPost {
		if err := decodeOptionalJSON(r, &struct{}{}); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		if err := s.engine.StopRunning("", ""); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
		return
	}
	writeJSON(w, http.StatusOK, s.engine.RunningTopics())
}

func (s *Server) handleCancel(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("id")
	var body struct {
		AgentID   string `json:"agentId"`
		KeepQueue bool   `json:"keepQueue"`
	}
	if err := decodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if body.KeepQueue {
		if err := s.engine.StopRunning(topicID, body.AgentID); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
	} else {
		s.engine.Cancel(topicID, body.AgentID)
	}
	queueSnap, _ := s.engine.GetTopicQueue(r.Context(), topicID)
	writeJSON(w, http.StatusOK, map[string]any{"canceled": true, "queue": queueSnap})
}
