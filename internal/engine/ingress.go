package engine

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	DefaultLocalMaxWakesPerHour = 30
)

type EventInput struct {
	SourceID            string          `json:"sourceId"`
	SourceName          string          `json:"sourceName,omitempty"`
	Local               bool            `json:"local,omitempty"`
	IdempotencyKey      string          `json:"idempotencyKey,omitempty"`
	EventType           string          `json:"eventType,omitempty"`
	Title               string          `json:"title,omitempty"`
	Body                string          `json:"body,omitempty"`
	URL                 string          `json:"url,omitempty"`
	TopicID             string          `json:"topicId,omitempty"`
	TopicKey            string          `json:"topicKey,omitempty"`
	ProjectID           string          `json:"projectId,omitempty"`
	ProjectPath         string          `json:"projectPath,omitempty"`
	Targets             []string        `json:"targets,omitempty"`
	Mode                store.EventMode `json:"mode,omitempty"`
	MaxWakesPerHour     int             `json:"-"`
	DefaultProjectID    string          `json:"-"`
	DefaultTopicID      string          `json:"-"`
	DefaultTargets      []string        `json:"-"`
	WakePattern         string          `json:"-"`
	WakeCooldownSec     int             `json:"-"`
	WakeCheckCmd        string          `json:"-"`
	WakeCheckTimeoutSec int             `json:"-"`
	WakeFallbackMode    store.EventMode `json:"-"`
	RawBody             []byte          `json:"-"`
	BatchCount          int             `json:"-"`
	DroppedCount        int             `json:"-"`
}

type EventResult struct {
	Accepted     bool     `json:"accepted"`
	Deduplicated bool     `json:"deduplicated"`
	TopicID      string   `json:"topicId"`
	MessageID    string   `json:"messageId"`
	Action       string   `json:"action"` // woken | steered | recorded | notified | rate_limited
	Targets      []string `json:"targets,omitempty"`
	Reason       string   `json:"reason,omitempty"`
}

var reExternalEventBoundaryTag = regexp.MustCompile(`(?i)<\s*(/?)\s*(external_event|friend_message|group_message|device_message|quoted_message)\b([^>]*)>`)

func escapeExternalEventBody(body string) string {
	return reExternalEventBoundaryTag.ReplaceAllString(body, "&lt;${1}${2}${3}&gt;")
}

func composeEventMessageContent(title, body string) string {
	title = strings.TrimSpace(title)
	body = strings.TrimSpace(body)
	switch {
	case title != "" && body != "":
		if strings.HasPrefix(body, title) {
			return body
		}
		return "**" + title + "**\n\n" + body
	case title != "":
		return title
	default:
		return body
	}
}

func resolveNamedTargetsStrict(rawTargets []string, agents []store.Agent, requireCallable bool) ([]string, []string) {
	if len(rawTargets) == 0 {
		return nil, nil
	}
	seen := map[string]bool{}
	var out []string
	var invalid []string
	for _, raw := range rawTargets {
		trimmed := strings.TrimSpace(raw)
		tok := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(trimmed, "@")))
		if tok == "" {
			continue
		}
		a, ok := matchNamedTarget(tok, agents)
		if !ok || (requireCallable && !a.IsCallable()) {
			invalid = append(invalid, trimmed)
			continue
		}
		if !seen[a.ID] {
			seen[a.ID] = true
			out = append(out, a.ID)
		}
	}
	return out, invalid
}

// ValidateNamedTargets verifies that every non-empty target token matches an
// existing agent by ID, name, displayName, or alias.
func (e *Engine) ValidateNamedTargets(ctx context.Context, rawTargets []string) error {
	hasNonEmpty := false
	for _, raw := range rawTargets {
		if strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(raw), "@")) != "" {
			hasNonEmpty = true
			break
		}
	}
	if !hasNonEmpty {
		return nil
	}
	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return err
	}
	_, invalid := resolveNamedTargetsStrict(rawTargets, agents, false)
	if len(invalid) > 0 {
		return fmt.Errorf("unknown target agent(s): %s", strings.Join(invalid, ", "))
	}
	return nil
}

func resolveNamedTargets(rawTargets []string, agents []store.Agent) []string {
	out, _ := resolveNamedTargetsStrict(rawTargets, agents, true)
	return out
}

func matchNamedTarget(tok string, agents []store.Agent) (store.Agent, bool) {
	// Priority 1: exact agent ID match (if matched to an offline agent, do not fall through to another agent).
	for _, a := range agents {
		if strings.ToLower(strings.TrimSpace(a.ID)) == tok {
			return a, true
		}
	}
	// Priority 2: explicit custom name or explicit alias (prefer callable over offline if duplicates exist).
	for _, passCallable := range []bool{true, false} {
		for _, a := range agents {
			if a.IsCallable() != passCallable {
				continue
			}
			if matchesExplicitNameOrAlias(tok, a) {
				return a, true
			}
		}
	}
	// Priority 3: active default Name/DisplayName for non-custom agents.
	for _, a := range agents {
		if a.CustomName || !a.IsCallable() {
			continue
		}
		if strings.ToLower(strings.TrimSpace(a.Name)) == tok ||
			strings.ToLower(strings.TrimSpace(a.DisplayName)) == tok {
			return a, true
		}
	}
	// Priority 4: cross-style / cross-locale implicit preset aliases for non-custom agents.
	for _, a := range agents {
		if a.CustomName || !a.IsCallable() {
			continue
		}
		for _, c := range store.ImplicitMentionAliases(a) {
			if strings.ToLower(strings.TrimSpace(strings.TrimPrefix(c, "@"))) == tok {
				return a, true
			}
		}
	}
	return store.Agent{}, false
}

func matchesExplicitNameOrAlias(tok string, a store.Agent) bool {
	if a.CustomName {
		if strings.ToLower(strings.TrimSpace(a.Name)) == tok ||
			strings.ToLower(strings.TrimSpace(a.DisplayName)) == tok {
			return true
		}
	}
	for _, al := range a.Aliases {
		if strings.ToLower(strings.TrimSpace(strings.TrimPrefix(al, "@"))) == tok {
			return true
		}
	}
	return false
}

func (e *Engine) IngestEvent(ctx context.Context, in EventInput) (EventResult, error) {
	res, err := e.ingestOneEvent(ctx, in, nil)
	return res, err
}

func (e *Engine) ingestOneEvent(ctx context.Context, in EventInput, batchWake *batchWakeContext) (EventResult, error) {
	sourceID, err := store.NormalizeIngressSourceID(in.SourceID)
	if err != nil {
		return EventResult{}, err
	}
	if !in.Local && strings.TrimSpace(in.ProjectPath) != "" {
		return EventResult{}, errors.New("projectPath is only allowed for local events")
	}
	if !in.Local {
		// Remote/untrusted events cannot override source-level bindings or inject arbitrary
		// local topic/project/target selectors.
		in.TopicID = ""
		in.ProjectID = ""
		in.ProjectPath = ""
		in.Targets = nil
		if strings.TrimSpace(in.DefaultTopicID) != "" {
			in.TopicKey = ""
		}
	}
	sourceName := strings.TrimSpace(in.SourceName)
	if sourceName == "" {
		sourceName = sourceID
	}
	if err := store.CheckMaxRunes("sourceName", sourceName, store.MaxTitleRunes); err != nil {
		return EventResult{}, err
	}
	if err := store.CheckMaxRunes("title", in.Title, store.MaxTitleRunes); err != nil {
		return EventResult{}, err
	}
	if err := store.CheckMaxRunes("eventType", in.EventType, store.MaxTitleRunes); err != nil {
		return EventResult{}, err
	}
	if err := store.CheckMaxRunes("topicKey", in.TopicKey, store.MaxTitleRunes); err != nil {
		return EventResult{}, err
	}
	mode, err := store.NormalizeEventMode(in.Mode)
	if err != nil {
		return EventResult{}, err
	}

	title := strings.TrimSpace(in.Title)
	body := strings.TrimSpace(in.Body)
	content := composeEventMessageContent(title, body)
	if content == "" {
		return EventResult{}, errors.New("event title or body is required")
	}

	if len(in.Targets) > 0 || (mode == store.EventModeWake && len(in.DefaultTargets) > 0) {
		agents, aErr := e.listResolvedAgents(ctx)
		if aErr != nil {
			return EventResult{}, aErr
		}
		explicit, invalid := resolveNamedTargetsStrict(in.Targets, agents, true)
		if len(invalid) > 0 {
			return EventResult{}, fmt.Errorf("unknown or unavailable event target(s): %s", strings.Join(invalid, ", "))
		}
		if len(explicit) == 0 && mode == store.EventModeWake && len(in.DefaultTargets) > 0 {
			if _, invalid := resolveNamedTargetsStrict(in.DefaultTargets, agents, true); len(invalid) > 0 {
				return EventResult{}, fmt.Errorf("unknown or unavailable default target(s): %s", strings.Join(invalid, ", "))
			}
		}
	}

	idemKey := strings.TrimSpace(in.IdempotencyKey)
	claimedExplicit := false
	if idemKey != "" {
		existing, claimed, err := e.store.ClaimEventReceipt(ctx, sourceID, idemKey)
		if err != nil {
			return EventResult{}, err
		}
		if !claimed && existing != nil {
			if strings.TrimSpace(existing.MessageID) == "" {
				return EventResult{}, errors.New("event receipt is currently in flight")
			}
			return EventResult{
				Accepted:     true,
				Deduplicated: true,
				TopicID:      existing.TopicID,
				MessageID:    existing.MessageID,
				Action:       existing.Action,
				Reason:       "duplicate idempotency key",
			}, nil
		}
		claimedExplicit = true
	}

	releaseClaim := func() {
		if claimedExplicit {
			_ = e.store.DeleteEventReceipt(context.Background(), sourceID, idemKey)
		}
	}

	tp, eventMsg, err := e.persistIncomingEventMessage(ctx, sourceID, sourceName, mode, idemKey, title, body, content, in)
	if err != nil {
		releaseClaim()
		return EventResult{}, err
	}

	receiptKey := idemKey
	if receiptKey == "" {
		receiptKey = "auto:" + uuid.NewString()
		_, _, _ = e.store.ClaimEventReceipt(ctx, sourceID, receiptKey)
	}
	finalizeReceipt := func(action string, woke bool) {
		_ = e.store.CompleteEventReceipt(context.Background(), store.EventReceipt{
			SourceID:       sourceID,
			IdempotencyKey: receiptKey,
			TopicID:        tp.ID,
			MessageID:      eventMsg.ID,
			Action:         action,
			Woke:           woke,
		})
	}

	switch mode {
	case store.EventModeRecord:
		finalizeReceipt("recorded", false)
		return EventResult{Accepted: true, TopicID: tp.ID, MessageID: eventMsg.ID, Action: "recorded"}, nil
	case store.EventModeNotify:
		return e.finalizeNotifyEvent(ctx, tp, eventMsg, sourceName, title, body, finalizeReceipt), nil
	default:
		batchCount := in.BatchCount
		if batchCount < 1 {
			batchCount = 1
		}
		if matched, reason := e.evaluateWakeConditions(ctx, tp, sourceID, sourceName, title, content, in, batchCount, in.DroppedCount, batchWake); !matched {
			return e.finalizeConditionFallback(ctx, tp, eventMsg, sourceName, title, body, in.WakeFallbackMode, reason, finalizeReceipt), nil
		}
		if batchWake != nil {
			e.replaceDeferredWake(batchWake, batchWakeContext{
				tp:              tp,
				msg:             eventMsg,
				sourceID:        sourceID,
				sourceName:      sourceName,
				in:              in,
				finalizeReceipt: finalizeReceipt,
			})
			return EventResult{Accepted: true, TopicID: tp.ID, MessageID: eventMsg.ID, Action: "recorded"}, nil
		}
		return e.dispatchWakeEvent(ctx, tp, eventMsg, sourceID, sourceName, in, finalizeReceipt)
	}
}

func (e *Engine) persistIncomingEventMessage(
	ctx context.Context,
	sourceID, sourceName string,
	mode store.EventMode,
	idemKey, title, body, content string,
	in EventInput,
) (store.Topic, store.Message, error) {
	tp, _, err := e.resolveEventTopic(ctx, sourceID, sourceName, in, title, body)
	if err != nil {
		return store.Topic{}, store.Message{}, err
	}
	if tp.Archived {
		if mode == store.EventModeWake {
			return store.Topic{}, store.Message{}, fmt.Errorf("话题 %q 已归档，无法通过外部事件唤醒，请先恢复话题", tp.ID)
		}
		tp.Archived = false
		tp.ArchivedAt = nil
		updated, uErr := e.store.UpdateTopic(ctx, tp)
		if uErr != nil {
			return store.Topic{}, store.Message{}, uErr
		}
		tp = updated
		e.publishTopicUpdated(tp)
	}

	sanitized := SanitizeExternalEventMeta(store.EventMeta{
		SourceID:     sourceID,
		SourceName:   sourceName,
		EventType:    in.EventType,
		Title:        title,
		URL:          in.URL,
		ExternalID:   idemKey,
		TopicKey:     in.TopicKey,
		Mode:         mode,
		Local:        in.Local,
		ReplyTracked: mode == store.EventModeWake,
	}, sourceID, "")
	meta := &sanitized
	eventMsg, err := e.store.CreateMessage(ctx, store.Message{
		TopicID:    tp.ID,
		Channel:    store.ChannelPublic,
		SenderType: store.SenderEvent,
		SenderName: sourceName,
		Content:    content,
		EventMeta:  meta,
		Status:     store.StatusComplete,
	})
	if err != nil {
		return store.Topic{}, store.Message{}, err
	}

	if fresh, fErr := e.store.GetTopic(ctx, tp.ID); fErr == nil {
		tp = fresh
	}
	e.publishTopicUpdated(tp)
	e.broker.Publish(tp.ID, SSEEvent{Type: "message_created", Data: eventMsg})
	return tp, eventMsg, nil
}

func (e *Engine) finalizeNotifyEvent(
	ctx context.Context,
	tp store.Topic,
	eventMsg store.Message,
	sourceName, title, body string,
	finalizeReceipt func(action string, woke bool),
) EventResult {
	note := title
	if note == "" {
		note = deriveTitle(body, nil)
	}
	if note == "" {
		note = fmt.Sprintf("来自 %s 的外部事件", sourceName)
	}
	eventMsg.RoutingNote = "已标为等你回复"
	_ = e.store.UpdateMessage(context.Background(), eventMsg)
	e.broker.Publish(tp.ID, SSEEvent{Type: "message_done", Data: eventMsg})
	tp.Status = store.TopicNeedsReply
	tp.NeedsReplyNote = note
	tp.StatusNote = "外部事件提醒：" + note
	if updated, uErr := e.store.UpdateTopic(ctx, tp); uErr == nil {
		tp = updated
		e.publishTopicUpdated(tp)
	}
	finalizeReceipt("notified", false)
	return EventResult{
		Accepted:  true,
		TopicID:   tp.ID,
		MessageID: eventMsg.ID,
		Action:    "notified",
		Reason:    note,
	}
}

func (e *Engine) dispatchWakeEvent(
	ctx context.Context,
	tp store.Topic,
	eventMsg store.Message,
	sourceID, sourceName string,
	in EventInput,
	finalizeReceipt func(action string, woke bool),
) (EventResult, error) {
	maxWakes := in.MaxWakesPerHour
	if maxWakes == 0 {
		if in.Local {
			maxWakes = DefaultLocalMaxWakesPerHour
		} else {
			maxWakes = store.DefaultMaxWakesPerHour
		}
	}
	if maxWakes > 0 {
		recent, cErr := e.store.CountRecentEventWakes(ctx, sourceID, time.Now().UTC().Add(-1*time.Hour))
		if cErr == nil && recent >= maxWakes {
			reason := fmt.Sprintf("已达 %s 每小时唤醒上限（%d 次），仅留痕未唤醒", sourceName, maxWakes)
			eventMsg.RoutingNote = reason
			_ = e.store.UpdateMessage(context.Background(), eventMsg)
			e.broker.Publish(tp.ID, SSEEvent{Type: "message_done", Data: eventMsg})
			finalizeReceipt("rate_limited", false)
			return EventResult{Accepted: true, TopicID: tp.ID, MessageID: eventMsg.ID, Action: "rate_limited", Reason: reason}, nil
		}
	}

	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		finalizeReceipt("recorded", false)
		return EventResult{}, err
	}
	history, err := e.store.ListRoutingHistory(ctx, tp.ID)
	if err != nil {
		finalizeReceipt("recorded", false)
		return EventResult{}, err
	}

	targetIDs, routingMode, routingNote, reason := e.resolveEventTargets(tp, agents, history, eventMsg, in)
	// External events are automatic wakes: skip members already known to be out of quota.
	targetIDs, exhausted := splitExhausted(targetIDs, agents)
	if len(exhausted) > 0 {
		skip := quotaSkipWakeNote(exhausted, e.resolvedLocale(ctx))
		if len(targetIDs) == 0 {
			reason = skip
		} else {
			routingNote = joinNotes(routingNote, skip)
		}
	}
	if len(targetIDs) == 0 {
		if reason != "" {
			eventMsg.RoutingNote = reason
			_ = e.store.UpdateMessage(context.Background(), eventMsg)
			e.broker.Publish(tp.ID, SSEEvent{Type: "message_done", Data: eventMsg})
		}
		finalizeReceipt("recorded", false)
		return EventResult{Accepted: true, TopicID: tp.ID, MessageID: eventMsg.ID, Action: "recorded", Reason: reason}, nil
	}

	action, err := e.deliverEventToTargets(ctx, tp, eventMsg, agents, targetIDs, routingMode, routingNote)
	if err != nil {
		finalizeReceipt("recorded", false)
		return EventResult{}, err
	}
	finalizeReceipt(action, true)
	e.ingressMu.Lock()
	e.ingressTopics.Store(tp.ID, true)
	e.ingressMu.Unlock()
	e.recordIngressReplies(tp.ID)
	return EventResult{
		Accepted:  true,
		TopicID:   tp.ID,
		MessageID: eventMsg.ID,
		Action:    action,
		Targets:   targetIDs,
		Reason:    reason,
	}, nil
}

func (e *Engine) deliverEventToTargets(
	ctx context.Context,
	tp store.Topic,
	eventMsg store.Message,
	agents []store.Agent,
	targetIDs []string,
	routingMode RoutingMode,
	routingNote string,
) (string, error) {
	agentNames := map[string]string{}
	for _, a := range agents {
		agentNames[a.ID] = a.DisplayName
	}

	evLoc := e.resolvedLocale(ctx)
	steerPayload := e.formatExternalEventPromptForLocale(eventMsg, evLoc)
	var steeredIDs, queuedIDs []string
	for _, id := range targetIDs {
		if e.isAgentActive(tp.ID, id) {
			if ok, _ := e.steerPublic(tp.ID, id, steerPayload, eventMsg.ID); ok {
				steeredIDs = append(steeredIDs, id)
				continue
			}
		}
		queuedIDs = append(queuedIDs, id)
	}

	action := "woken"
	if len(steeredIDs) > 0 && len(queuedIDs) == 0 {
		action = "steered"
	}
	e.updateEventRoutingNote(tp.ID, eventMsg, steeredIDs, agentNames, evLoc, routingNote)

	if len(queuedIDs) > 0 {
		if err := e.dispatchOrQueueEventTargets(ctx, tp.ID, eventMsg, queuedIDs, routingMode, routingNote); err != nil {
			return "", err
		}
	}
	return action, nil
}

func (e *Engine) updateEventRoutingNote(
	topicID string,
	eventMsg store.Message,
	steeredIDs []string,
	agentNames map[string]string,
	evLoc i18n.Locale,
	routingNote string,
) {
	if len(steeredIDs) > 0 {
		names := make([]string, 0, len(steeredIDs))
		for _, id := range steeredIDs {
			if n, ok := agentNames[id]; ok && n != "" {
				names = append(names, n)
			} else {
				names = append(names, id)
			}
		}
		if i18n.IsEnglish(evLoc) {
			eventMsg.RoutingNote = fmt.Sprintf("Steered live to %s", strings.Join(names, ", "))
		} else {
			eventMsg.RoutingNote = fmt.Sprintf("已实时注入给 %s", strings.Join(names, "、"))
		}
		_ = e.store.UpdateMessage(context.Background(), eventMsg)
		e.broker.Publish(topicID, SSEEvent{Type: "message_done", Data: eventMsg})
	} else if routingNote != "" {
		eventMsg.RoutingNote = routingNote
		_ = e.store.UpdateMessage(context.Background(), eventMsg)
		e.broker.Publish(topicID, SSEEvent{Type: "message_done", Data: eventMsg})
	}
}

func (e *Engine) dispatchOrQueueEventTargets(
	ctx context.Context,
	topicID string,
	eventMsg store.Message,
	queuedIDs []string,
	routingMode RoutingMode,
	routingNote string,
) error {
	summary := strings.TrimSpace(eventMsg.Content)
	if eventMsg.EventMeta != nil && strings.TrimSpace(eventMsg.EventMeta.Title) != "" {
		summary = fmt.Sprintf("[%s] %s", strings.TrimSpace(eventMsg.EventMeta.EventType), strings.TrimSpace(eventMsg.EventMeta.Title))
		summary = strings.TrimPrefix(summary, "[] ")
	}
	return e.deliverOrQueueTargets(
		ctx,
		topicID,
		queuedIDs,
		store.QueueEntry{SourceType: store.QueueSourceEvent, SenderName: eventMsg.SenderName, Content: summary, Priority: 1},
		dispatchRequest{mode: routingMode, trigger: eventMsg, routingNote: routingNote},
		"enqueue event targets",
		"",
	)
}

func (e *Engine) resolveEventTopic(
	ctx context.Context,
	sourceID, sourceName string,
	in EventInput,
	title, body string,
) (store.Topic, bool, error) {
	rejectProtected := func(tp store.Topic) (store.Topic, bool, error) {
		if store.IsProtectedIngressTopicKey(tp.ExternalKey) {
			return store.Topic{}, false, fmt.Errorf("topic %q is a protected internal topic and cannot receive external events", tp.ID)
		}
		return tp, false, nil
	}
	resolveDefaultTopic := func() (store.Topic, bool, error) {
		defTID := strings.TrimSpace(in.DefaultTopicID)
		if defTID == "" {
			return store.Topic{}, false, nil
		}
		existing, err := e.store.GetTopic(ctx, defTID)
		if err != nil {
			if errors.Is(err, store.ErrNotFound) {
				return store.Topic{}, false, nil
			}
			return store.Topic{}, false, err
		}
		tp, _, err := rejectProtected(existing)
		if err != nil {
			return store.Topic{}, false, err
		}
		return tp, true, nil
	}

	if in.Local {
		if tid := strings.TrimSpace(in.TopicID); tid != "" {
			tp, err := e.store.GetTopic(ctx, tid)
			if err != nil {
				return store.Topic{}, false, fmt.Errorf("topic %q: %w", tid, err)
			}
			return rejectProtected(tp)
		}
	} else {
		if tp, ok, err := resolveDefaultTopic(); err != nil {
			return store.Topic{}, false, err
		} else if ok {
			return tp, false, nil
		}
	}

	topicKey := strings.TrimSpace(in.TopicKey)
	if topicKey != "" {
		extKey := sourceID + ":" + topicKey
		if store.IsProtectedIngressTopicKey(extKey) {
			return store.Topic{}, false, fmt.Errorf("topic key %q collides with a protected internal namespace", extKey)
		}
		if existing, err := e.store.GetTopicByExternalKey(ctx, extKey); err == nil {
			return rejectProtected(existing)
		} else if !errors.Is(err, store.ErrNotFound) {
			return store.Topic{}, false, err
		}
		projectIDs, err := e.resolveEventProjectIDs(ctx, in)
		if err != nil {
			return store.Topic{}, false, err
		}
		topicTitle := title
		titleSource := store.TitleSourceManual
		if topicTitle == "" {
			topicTitle = deriveTitle(body, nil)
			titleSource = store.TitleSourceAuto
		}
		if topicTitle == "" {
			topicTitle = fmt.Sprintf("[%s] %s", sourceName, topicKey)
		}
		created, err := e.store.CreateTopic(ctx, store.Topic{
			Title:       topicTitle,
			TitleSource: titleSource,
			ExternalKey: extKey,
		}, projectIDs)
		if err != nil {
			// Handle concurrent creation racing on the same external_key.
			if existing, gErr := e.store.GetTopicByExternalKey(ctx, extKey); gErr == nil {
				return rejectProtected(existing)
			}
			return store.Topic{}, false, err
		}
		return created, true, nil
	}

	if in.Local {
		if tp, ok, err := resolveDefaultTopic(); err != nil {
			return store.Topic{}, false, err
		} else if ok {
			return tp, false, nil
		}
	}

	projectIDs, err := e.resolveEventProjectIDs(ctx, in)
	if err != nil {
		return store.Topic{}, false, err
	}
	topicTitle := title
	titleSource := store.TitleSourceManual
	if topicTitle == "" {
		topicTitle = deriveTitle(body, nil)
		titleSource = store.TitleSourceAuto
	}
	if topicTitle == "" {
		topicTitle = fmt.Sprintf("[%s] 外部事件", sourceName)
	}
	created, err := e.store.CreateTopic(ctx, store.Topic{
		Title:       topicTitle,
		TitleSource: titleSource,
	}, projectIDs)
	if err != nil {
		return store.Topic{}, false, err
	}
	return created, true, nil
}

func (e *Engine) resolveEventProjectIDs(ctx context.Context, in EventInput) ([]string, error) {
	if in.Local {
		if pid := strings.TrimSpace(in.ProjectID); pid != "" {
			return []string{pid}, nil
		}
		if p := strings.TrimSpace(in.ProjectPath); p != "" {
			proj, err := e.store.EnsureProject(ctx, "", p)
			if err != nil {
				return nil, err
			}
			return []string{proj.ID}, nil
		}
	}
	if pid := strings.TrimSpace(in.DefaultProjectID); pid != "" {
		return []string{pid}, nil
	}
	return nil, nil
}

func (e *Engine) resolveEventTargets(
	tp store.Topic,
	agents []store.Agent,
	history []store.RoutingHistoryMessage,
	eventMsg store.Message,
	in EventInput,
) (targets []string, mode RoutingMode, routingNote string, reason string) {
	mode = ModeIdeate

	if in.Local {
		if explicit := resolveNamedTargets(in.Targets, agents); len(explicit) > 0 {
			return explicit, ModeIdeate, "", "按事件指定目标唤醒"
		}
	}
	if len(in.DefaultTargets) > 0 {
		if def := resolveNamedTargets(in.DefaultTargets, agents); len(def) > 0 {
			return def, ModeIdeate, "", "按收件口默认目标唤醒"
		}
		return nil, ModeIdeate, "", "收件口默认目标当前不可用，事件仅留痕"
	}

	// Check explicit @mentions inside the event body without falling back to arbitrary agents.
	dec := ResolveExplicitOrFallbackRouting(eventMsg.Content, tp, agents, history, false)
	if dec.Explicit && len(dec.TargetAgentIDs) > 0 {
		return dec.TargetAgentIDs, dec.Mode, "", "按正文显式 @ 唤醒"
	}

	// Local CLI events can fall back gracefully; untrusted remote events without explicit targets fail closed to record-only.
	if active := e.ActivePublicAgents(tp.ID); len(active) > 0 && in.Local {
		return active, ModeIdeate, "", "注入当前干活中的成员"
	}
	if in.Local {
		fb := ResolveExplicitOrFallbackRouting(eventMsg.Content, tp, agents, history, true)
		if len(fb.TargetAgentIDs) > 0 {
			return fb.TargetAgentIDs, fb.Mode, "", "按话题默认成员唤醒"
		}
	}
	return nil, ModeIdeate, "", "未指定目标成员，事件仅留痕"
}
