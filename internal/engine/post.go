package engine

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type PostInput struct {
	TopicID     string              `json:"topicId"`
	SenderName  string              `json:"senderName,omitempty"`
	Content     string              `json:"content"`
	Attachments []store.Attachment  `json:"attachments,omitempty"`
	Quote       *store.MessageQuote `json:"quote,omitempty"`
	Delivery    DeliveryMode        `json:"delivery,omitempty"` // auto (default) | queue | steer | interrupt
	// SystemGenerated marks a submission whose content was produced by the host itself
	// (e.g. the migration wizard prompt) rather than typed by the local user. It only
	// feeds the memory ingestion gate; dispatch and queueing treat it as a normal post.
	SystemGenerated bool `json:"-"`
	// ExternalEvent marks a local bridge submission from an untrusted external sender
	// (e.g. a non-owner participant in an external group chat). It persists as SenderEvent
	// so prompts wrap it in <external_event>, private memory ingestion is skipped, and
	// the human read watermark is not advanced.
	ExternalEvent *store.EventMeta `json:"-"`
}

type PostResult struct {
	Message     store.Message       `json:"message"`
	Routing     RoutingDecision     `json:"routing"`
	Queued      bool                `json:"queued,omitempty"`
	QueuedEntry *store.QueueEntry   `json:"queuedEntry,omitempty"`
	Queue       *TopicQueueSnapshot `json:"queue,omitempty"`
}

type userDeliveryPlan struct {
	steeredIDs             []string
	interruptedIDs         []string
	immediateTargets       []string
	persistentQueueTargets []string
	dmQueuedIDs            []string
	prioritizeTargets      map[string]bool
}

func (e *Engine) PreviewRouting(ctx context.Context, topicID, content string) (RoutingDecision, error) {
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return RoutingDecision{}, err
	}
	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return RoutingDecision{}, err
	}
	history, err := e.store.ListRoutingHistory(ctx, topicID)
	if err != nil {
		return RoutingDecision{}, err
	}
	if blocked := findUnavailableMentions(content, agents); len(blocked) > 0 {
		return RoutingDecision{}, unavailableMentionError(blocked)
	}
	active := e.ActivePublicAgents(topicID)
	activeSet := map[string]bool{}
	for _, id := range active {
		activeSet[id] = true
	}

	dec := ResolveExplicitOrFallbackRouting(content, tp, agents, history, true)
	if !dec.Explicit && len(active) > 0 {
		dec.TargetAgentIDs = active
		dec.Mode = ModeIdeate
		dec.Layer = "layer1_steer"
		dec.Reason = "将实时插话给正在干活的成员"
	}
	for _, id := range dec.TargetAgentIDs {
		if activeSet[id] {
			dec.SteeredAgentIDs = append(dec.SteeredAgentIDs, id)
		}
	}
	return dec, nil
}

func (e *Engine) PostUserMessage(ctx context.Context, in PostInput) (PostResult, error) {
	e.mu.Lock()
	reset := e.handover.resetPending
	e.mu.Unlock()
	if reset {
		return PostResult{}, errors.New("factory reset in progress")
	}
	content := strings.TrimSpace(in.Content)
	if content == "" && len(in.Attachments) == 0 {
		return PostResult{}, errors.New("message content cannot be empty")
	}
	if err := store.CheckMaxRunes("senderName", in.SenderName, store.MaxTitleRunes); err != nil {
		return PostResult{}, err
	}
	if err := store.CheckMaxBytes("content", content, store.MaxContentBytes); err != nil {
		return PostResult{}, err
	}

	tp, err := e.store.GetTopic(ctx, in.TopicID)
	if err != nil {
		return PostResult{}, err
	}
	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return PostResult{}, err
	}
	history, err := e.store.ListRoutingHistory(ctx, in.TopicID)
	if err != nil {
		return PostResult{}, err
	}
	if blocked := findUnavailableMentions(content, agents); len(blocked) > 0 {
		return PostResult{}, unavailableMentionError(blocked)
	}

	delivery, err := ValidateDeliveryMode(in.Delivery)
	if err != nil {
		return PostResult{}, err
	}
	if in.ExternalEvent != nil && delivery != DeliveryQueue {
		// Untrusted external bridge messages must never inherit human interrupt privilege;
		// degrade auto/interrupt to non-destructive steer (falling back to persistent queue).
		delivery = DeliverySteer
	}
	routing := resolvePostRouting(content, tp, agents, history, e.ActivePublicAgents(in.TopicID), delivery)

	// Keep fully queued human messages recallable. Events need a persisted source for EventMeta.
	targets := routing.TargetAgentIDs
	var note string
	if in.ExternalEvent == nil && !in.SystemGenerated && (delivery == DeliveryAuto || delivery == DeliverySteer) {
		allDM := len(targets) > 0
		for _, id := range targets {
			if _, ch, active := e.ActiveTurnInfo(in.TopicID, id); !active || ch != store.ChannelDM {
				allDM = false
				break
			}
		}
		if allDM {
			note = dmQueueNote(e.resolvedLocale(ctx), deliveryTargetNames(agents, targets))
		}
	}
	freshLoopDefer := in.ExternalEvent == nil && !in.SystemGenerated && delivery == DeliveryAuto &&
		tp.FreshLoopMode && tp.LeadAgentID != "" && len(targets) == 1 && targets[0] == tp.LeadAgentID
	if in.ExternalEvent == nil && len(targets) > 0 && (delivery == DeliveryQueue || note != "" || freshLoopDefer) {
		if res, deferred, dErr := e.tryDeferQueuedUserMessage(ctx, in, content, routing, note); dErr != nil || deferred {
			return res, dErr
		}
	}

	agentID := ""
	senderType := store.SenderUser
	var eventMeta *store.EventMeta
	if in.SystemGenerated {
		agentID = "system:generated"
	} else if in.ExternalEvent != nil {
		senderType = store.SenderEvent
		sanitized := SanitizeExternalEventMeta(*in.ExternalEvent, "plugin", "external_message")
		eventMeta = &sanitized
	}
	userMsg, err := e.store.CreateMessage(ctx, store.Message{
		TopicID:     in.TopicID,
		SenderType:  senderType,
		SenderName:  strings.TrimSpace(in.SenderName),
		AgentID:     agentID,
		Content:     content,
		Attachments: in.Attachments,
		Quote:       store.SanitizeMessageQuote(in.Quote),
		EventMeta:   eventMeta,
		Status:      store.StatusComplete,
	})
	if err != nil {
		return PostResult{}, err
	}
	if !in.SystemGenerated && eventMeta == nil {
		// One persisted local user public message notifies the memory extractor exactly
		// once, before any dispatch, steering or no-member early return can drop it.
		e.recordPublicUserMessage(tp, userMsg)
	}

	loc := e.resolvedLocale(ctx)
	e.updateTopicOnUserPost(ctx, tp, userMsg, content, in.Attachments, len(history) == 0, loc)
	e.broker.Publish(in.TopicID, SSEEvent{Type: "message_created", Data: userMsg})

	if len(routing.TargetAgentIDs) == 0 {
		if in.ExternalEvent == nil {
			e.updateTopicStatus(in.TopicID, store.TopicIdle, i18n.Pick(e.resolvedLocale(ctx), "暂无可用成员", "No available members"))
		}
		return PostResult{Message: userMsg, Routing: routing}, nil
	}

	// Host-generated tasks start their own turn so they cannot be recovered as human steers.
	if in.SystemGenerated {
		trigger := userMsg
		trigger.SenderType = store.SenderSystem
		return PostResult{Message: userMsg, Routing: routing}, e.dispatch(dispatchRequest{
			topicID:  in.TopicID,
			targets:  routing.TargetAgentIDs,
			mode:     routing.Mode,
			trigger:  trigger,
			critique: routing.Critique,
		})
	}
	return e.deliverUserMessageToTargets(ctx, in, content, delivery, loc, agents, userMsg, routing)
}

func resolvePostRouting(
	content string,
	tp store.Topic,
	agents []store.Agent,
	history []store.RoutingHistoryMessage,
	active []string,
	delivery DeliveryMode,
) RoutingDecision {
	// Layer 1: explicit @mention, implicit targeting of active agent(s), or local fallback.
	routing := ResolveExplicitOrFallbackRouting(content, tp, agents, history, true)
	if !routing.Explicit && len(active) > 0 {
		reason := "实时插话给正在干活的成员"
		layer := "layer1_steer"
		if delivery == DeliveryQueue {
			reason = "排入待发队列，不打断当前回合"
			layer = "layer1_queue"
		} else if delivery == DeliveryInterrupt {
			reason = "打断当前回合并立刻执行"
			layer = "layer1_interrupt"
		}
		return RoutingDecision{
			TargetAgentIDs: active,
			Mode:           ModeIdeate,
			Critique:       hasTag(content, "critique"),
			Explicit:       false,
			Layer:          layer,
			Reason:         reason,
		}
	}
	return routing
}

func (e *Engine) updateTopicOnUserPost(
	ctx context.Context,
	tp store.Topic,
	userMsg store.Message,
	content string,
	attachments []store.Attachment,
	isFirstMessage bool,
	loc i18n.Locale,
) {
	if userMsg.SenderType != store.SenderUser {
		// Untrusted external events never clear human attention/needs_reply flags,
		// advance LastReadSeq, unarchive topics, or disrupt EndlessMode timers.
		if isFirstMessage && tp.TitleSource != store.TitleSourceManual && isPlaceholderTitle(tp.Title) {
			tp.Title = deriveTitleForLocale(content, attachments, loc)
			tp.TitleSource = store.TitleSourceAuto
			if updated, uErr := e.store.UpdateTopic(ctx, tp); uErr == nil {
				e.publishTopicUpdated(updated)
				return
			}
		}
		if fresh, fErr := e.store.GetTopic(ctx, tp.ID); fErr == nil {
			e.publishTopicUpdated(fresh)
		}
		return
	}
	// Clear active human-attention flags on every human message;
	// auto-unarchive if the user replies inside an archived topic;
	// advance read watermark to this message and auto-title on first message.
	tp.NeedsReplyNote = ""
	if tp.Archived {
		tp.Archived = false
		tp.ArchivedAt = nil
	}
	if userMsg.Seq > tp.LastReadSeq {
		tp.LastReadSeq = userMsg.Seq
	}
	if tp.Status == store.TopicNeedsReply || tp.Status == store.TopicError {
		tp.Status = store.TopicIdle
		tp.StatusNote = ""
	}
	if isFirstMessage && tp.TitleSource != store.TitleSourceManual && isPlaceholderTitle(tp.Title) {
		tp.Title = deriveTitleForLocale(content, attachments, loc)
		tp.TitleSource = store.TitleSourceAuto
	}
	if updated, uErr := e.store.UpdateTopic(ctx, tp); uErr == nil {
		if updated.EndlessMode && updated.EndlessRounds == 0 && strings.TrimSpace(updated.LeadAgentID) != "" {
			if bumped, ok, bErr := e.store.IncrementTopicEndlessRound(ctx, updated.ID, updated.LeadAgentID); bErr == nil && ok {
				updated = bumped
			}
		} else if updated.FreshLoopMode && updated.FreshLoopRounds == 0 && strings.TrimSpace(updated.LeadAgentID) != "" {
			if bumped, ok, bErr := e.store.IncrementTopicFreshLoopRound(ctx, updated.ID, updated.LeadAgentID); bErr == nil && ok {
				updated = bumped
			}
		}
		e.publishTopicUpdated(updated)
	}
	e.CancelEndlessTimer(tp.ID)
	e.markEndlessGoalRefreshOpen(tp.ID, userMsg)
}

func (e *Engine) tryDeferQueuedUserMessage(
	ctx context.Context,
	in PostInput,
	content string,
	routing RoutingDecision,
	note string,
) (PostResult, bool, error) {
	shouldDefer, err := e.shouldDeferQueueTargets(ctx, in.TopicID, routing.TargetAgentIDs)
	if err != nil {
		return PostResult{}, true, err
	}
	if !shouldDefer {
		return PostResult{}, false, nil
	}

	sourceType := store.QueueSourceUser
	if in.SystemGenerated {
		sourceType = store.QueueSourceSystem
	}
	entry, enqErr := e.enqueuePersistentEntry(ctx, store.QueueEntry{
		TopicID:        in.TopicID,
		SourceType:     sourceType,
		RoutingNote:    note,
		SenderName:     strings.TrimSpace(in.SenderName),
		Content:        content,
		Attachments:    in.Attachments,
		Quote:          store.SanitizeMessageQuote(in.Quote),
		PendingTargets: routing.TargetAgentIDs,
		Mode:           string(routing.Mode),
		Critique:       routing.Critique,
		Priority:       0,
	})
	if enqErr != nil {
		return PostResult{}, true, enqErr
	}
	if touched, tErr := e.store.TouchTopicActivity(ctx, in.TopicID); tErr == nil {
		e.publishTopicUpdated(touched)
	}
	snap, _ := e.buildQueueSnapshot(ctx, in.TopicID)
	return PostResult{
		Routing:     routing,
		Queued:      true,
		QueuedEntry: &entry,
		Queue:       &snap,
	}, true, nil
}

func (e *Engine) deliverUserMessageToTargets(
	ctx context.Context,
	in PostInput,
	content string,
	delivery DeliveryMode,
	loc i18n.Locale,
	agents []store.Agent,
	userMsg store.Message,
	routing RoutingDecision,
) (PostResult, error) {
	agentAdapters := make(map[string]string, len(agents))
	for _, a := range agents {
		agentAdapters[a.ID] = a.Adapter
	}
	var plan userDeliveryPlan
	if delivery == DeliveryQueue {
		deferQueue, err := e.shouldDeferQueueTargets(ctx, in.TopicID, routing.TargetAgentIDs)
		if err != nil {
			return PostResult{Message: userMsg, Routing: routing}, err
		}
		if deferQueue {
			plan = userDeliveryPlan{persistentQueueTargets: routing.TargetAgentIDs, prioritizeTargets: map[string]bool{}}
		} else {
			plan = userDeliveryPlan{immediateTargets: routing.TargetAgentIDs, prioritizeTargets: map[string]bool{}}
		}
	} else {
		var steerPayload string
		var rtAttachments []runtime.Attachment
		if in.ExternalEvent != nil {
			steerPayload, rtAttachments = e.buildExternalEventSteerArgs(ctx, in.TopicID, userMsg, in.Attachments, loc)
		} else {
			senderLabel := strings.TrimSpace(in.SenderName)
			if senderLabel == "" {
				senderLabel = i18n.Pick(loc, "用户", "User")
			}
			refTopics := e.resolveReferencedTopicHints(ctx, in.TopicID, content)
			steerPayload, rtAttachments = e.buildQuotedSteerArgsForLocale(ctx, in.TopicID, senderLabel, content, in.Attachments, userMsg.Quote, loc, refTopics...)
		}
		plan = e.planUserMessageDelivery(in.TopicID, routing.TargetAgentIDs, delivery, agentAdapters, steerPayload, userMsg.ID, rtAttachments)
	}
	e.applyUserDeliveryRoutingNote(in.TopicID, &userMsg, agents, plan, &routing, delivery, loc)

	var queuedEntry *store.QueueEntry
	var enqueueErr error
	if len(plan.persistentQueueTargets) > 0 {
		qSource := store.QueueSourceUser
		if in.ExternalEvent != nil {
			qSource = store.QueueSourceEvent
		}
		if entry, enqErr := e.enqueuePersistentEntry(ctx, store.QueueEntry{
			TopicID:         in.TopicID,
			SourceType:      qSource,
			SourceMessageID: userMsg.ID,
			SenderName:      strings.TrimSpace(in.SenderName),
			Content:         content,
			Attachments:     in.Attachments,
			Quote:           userMsg.Quote,
			PendingTargets:  plan.persistentQueueTargets,
			Mode:            string(routing.Mode),
			Critique:        routing.Critique,
			Priority:        0,
		}); enqErr == nil {
			queuedEntry = &entry
		} else {
			enqueueErr = enqErr
		}
	}

	res := PostResult{Message: userMsg, Routing: routing, Queued: len(plan.immediateTargets) == 0 && queuedEntry != nil, QueuedEntry: queuedEntry}
	if len(plan.immediateTargets) > 0 {
		if err := e.dispatch(dispatchRequest{
			topicID:       in.TopicID,
			targets:       plan.immediateTargets,
			mode:          routing.Mode,
			trigger:       userMsg,
			critique:      routing.Critique,
			prioritizeIDs: plan.prioritizeTargets,
		}); err != nil {
			return res, err
		}
	}
	if enqueueErr != nil {
		// The message is already persisted and any immediate targets were dispatched;
		// return the raw enqueue error instead of claiming the batch succeeded.
		return res, fmt.Errorf("enqueue user message targets: %w", enqueueErr)
	}
	if queuedEntry != nil {
		if snap, err := e.buildQueueSnapshot(ctx, in.TopicID); err == nil {
			res.Queue = &snap
		}
	}
	return res, nil
}

func (e *Engine) planUserMessageDelivery(
	topicID string,
	targetIDs []string,
	delivery DeliveryMode,
	agentAdapters map[string]string,
	steerPayload, userMsgID string,
	rtAttachments []runtime.Attachment,
) userDeliveryPlan {
	plan := userDeliveryPlan{prioritizeTargets: map[string]bool{}}
	for _, targetID := range targetIDs {
		if e.isAgentActive(topicID, targetID) {
			switch delivery {
			case DeliveryInterrupt:
				if e.interruptSlotForReplace(topicID, targetID) {
					plan.interruptedIDs = append(plan.interruptedIDs, targetID)
					plan.prioritizeTargets[targetID] = true
				}
				plan.immediateTargets = append(plan.immediateTargets, targetID)
				continue
			case DeliverySteer:
				// Explicit steer never silently escalates to a destructive interrupt;
				// unsupported adapters fall back cleanly into the visible persistent queue.
				ok, steerErr := e.steerPublic(topicID, targetID, steerPayload, userMsgID, rtAttachments...)
				if ok {
					plan.steeredIDs = append(plan.steeredIDs, targetID)
					continue
				}
				if errors.Is(steerErr, errSteerNotPublicTurn) {
					plan.dmQueuedIDs = append(plan.dmQueuedIDs, targetID)
				}
				plan.persistentQueueTargets = append(plan.persistentQueueTargets, targetID)
				continue
			default: // DeliveryAuto
				ok, steerErr := e.steerPublic(topicID, targetID, steerPayload, userMsgID, rtAttachments...)
				if ok {
					plan.steeredIDs = append(plan.steeredIDs, targetID)
					continue
				}
				if errors.Is(steerErr, errSteerNotPublicTurn) {
					plan.dmQueuedIDs = append(plan.dmQueuedIDs, targetID)
					plan.persistentQueueTargets = append(plan.persistentQueueTargets, targetID)
					continue
				}
				_, turnCh, turnActive := e.ActiveTurnInfo(topicID, targetID)
				shouldInterrupt := errors.Is(steerErr, runtime.ErrSteerUnsupported) ||
					(errors.Is(steerErr, runtime.ErrSteerClosed) && !runtime.AdapterSupportsSteer(agentAdapters[targetID]) && turnActive && turnCh == store.ChannelPublic)
				if shouldInterrupt && e.interruptSlotForReplace(topicID, targetID) {
					plan.interruptedIDs = append(plan.interruptedIDs, targetID)
					plan.prioritizeTargets[targetID] = true
				}
			}
		}
		plan.immediateTargets = append(plan.immediateTargets, targetID)
	}
	return plan
}

func deliveryTargetNames(agents []store.Agent, ids []string) string {
	byID := make(map[string]string, len(agents))
	for _, a := range agents {
		byID[a.ID] = a.DisplayName
	}
	names := make([]string, 0, len(ids))
	for _, id := range ids {
		names = append(names, firstNonEmpty(byID[id], id))
	}
	return strings.Join(names, "、")
}

func dmQueueNote(loc i18n.Locale, names string) string {
	return fmt.Sprintf(i18n.Pick(loc, "发送时 %s 正在处理私聊，消息已排队", "%s was handling a peer DM; message queued"), names)
}

func (e *Engine) applyUserDeliveryRoutingNote(
	topicID string,
	userMsg *store.Message,
	agents []store.Agent,
	plan userDeliveryPlan,
	routing *RoutingDecision,
	delivery DeliveryMode,
	loc i18n.Locale,
) {
	if len(plan.steeredIDs) == 0 && len(plan.interruptedIDs) == 0 && len(plan.persistentQueueTargets) == 0 {
		return
	}
	routing.SteeredAgentIDs = plan.steeredIDs
	routing.InterruptedAgentIDs = plan.interruptedIDs
	formatNames := func(ids []string) string { return deliveryTargetNames(agents, ids) }
	var noteParts []string
	if len(plan.steeredIDs) > 0 {
		noteParts = append(noteParts, fmt.Sprintf("已实时插话给 %s", formatNames(plan.steeredIDs)))
	}
	if len(plan.interruptedIDs) > 0 {
		noteParts = append(noteParts, fmt.Sprintf("已打断 %s 当前回合并转入新消息", formatNames(plan.interruptedIDs)))
	}
	if len(plan.dmQueuedIDs) > 0 {
		noteParts = append(noteParts, dmQueueNote(loc, formatNames(plan.dmQueuedIDs)))
	}
	var otherQueued []string
	for _, id := range plan.persistentQueueTargets {
		if !slices.Contains(plan.dmQueuedIDs, id) {
			otherQueued = append(otherQueued, id)
		}
	}
	if len(otherQueued) > 0 {
		if delivery == DeliveryQueue {
			noteParts = append(noteParts, fmt.Sprintf("已排入 %s 待发队列", formatNames(otherQueued)))
		} else {
			noteParts = append(noteParts, fmt.Sprintf("%s 不支持回合中引导，已自动排入队列", formatNames(otherQueued)))
		}
	}
	userMsg.RoutingNote = strings.Join(noteParts, "；")
	_ = e.store.UpdateMessage(context.Background(), *userMsg)
	e.broker.Publish(topicID, SSEEvent{Type: "message_done", Data: *userMsg})
}

// PingHuman lets an agent explicitly @ the human via `$CLOWDER_BIN ping "<reason>"`,
// actively moving the topic into `needs_reply` ("待我回复").
// Normal agent replies without PingHuman stay in `idle` with an unread badge.
func (e *Engine) PingHuman(ctx context.Context, in PingHumanInput) (PingHumanResult, error) {
	tp, err := e.store.GetTopic(ctx, in.TopicID)
	if err != nil {
		return PingHumanResult{}, err
	}
	if tp.Archived {
		return PingHumanResult{}, errors.New("话题已归档，无法 @ 人类")
	}
	if tp.EndlessMode {
		return PingHumanResult{}, errors.New("当前话题处于无穷模式，禁止请求人类介入或暂停，请自行判断决策并继续推进")
	}
	reason := strings.TrimSpace(in.Reason)
	if err := store.CheckMaxRunes("reason", reason, store.MaxSummaryRunes); err != nil {
		return PingHumanResult{}, err
	}
	if reason == "" {
		reason = "需要你回复"
	}

	var fromID string
	var fromLabel string
	if strings.TrimSpace(in.FromAgentID) != "" {
		agents, err := e.listResolvedAgents(ctx)
		if err != nil {
			return PingHumanResult{}, err
		}
		fromID = resolveSingleAgent(in.FromAgentID, agents)
		if fromID == "" {
			return PingHumanResult{}, fmt.Errorf("unknown sender agent %q", in.FromAgentID)
		}
		for _, a := range agents {
			if a.ID == fromID {
				fromLabel = a.DisplayName
				break
			}
		}
	}

	if tp.IsSubtopic && !tp.Pinned {
		return e.escalateSubtopic(ctx, tp, reason)
	}
	loc := e.resolvedLocale(ctx)
	note := i18n.Pick(
		loc,
		fmt.Sprintf("@了你：%s", truncateHeadTail(reason, 48)),
		fmt.Sprintf("Mentioned you: %s", truncateHeadTail(reason, 48)),
	)
	if fromLabel != "" {
		note = i18n.Pick(
			loc,
			fmt.Sprintf("%s @了你：%s", fromLabel, truncateHeadTail(reason, 48)),
			fmt.Sprintf("%s mentioned you: %s", fromLabel, truncateHeadTail(reason, 48)),
		)
	}

	// Attach reason to the sender's currently running turn so the finished message also carries `pingReason`,
	// and persist immediately onto the active message so mid-turn inbox/notification jumps locate it right away.
	var activeMsgID string
	if fromID != "" {
		e.mu.Lock()
		if s := e.slots[slotKey{topicID: in.TopicID, agentID: fromID}]; s != nil && s.busy {
			s.pingReason = reason
			activeMsgID = s.activeMsgID
		}
		e.mu.Unlock()
	}
	if activeMsgID != "" {
		_ = e.store.SetMessagePingReason(ctx, activeMsgID, reason)
	}

	tp.NeedsReplyNote = note
	if len(e.ActivePublicAgents(in.TopicID)) == 0 {
		tp.Status = store.TopicNeedsReply
		tp.StatusNote = note
	}
	updated, err := e.store.UpdateTopic(ctx, tp)
	if err != nil {
		return PingHumanResult{}, err
	}
	e.publishTopicUpdated(updated)
	applog.Info("engine", "human.ping", "topic", applog.ShortID(in.TopicID), "agent", fromID, "reason", applog.Clip(reason, 120))
	return PingHumanResult{Topic: updated, Reason: reason}, nil
}

// DismissNeedsReply clears an active `needs_reply` or `error` state back to `idle` (or `working` if busy).
func (e *Engine) DismissNeedsReply(ctx context.Context, topicID string) (store.Topic, error) {
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return store.Topic{}, err
	}
	tp.NeedsReplyNote = ""
	if tp.Status == store.TopicNeedsReply || tp.Status == store.TopicError {
		if len(e.ActivePublicAgents(topicID)) > 0 {
			tp.Status = store.TopicWorking
		} else {
			tp.Status = store.TopicIdle
			tp.StatusNote = ""
		}
	}
	updated, err := e.store.UpdateTopic(ctx, tp)
	if err != nil {
		return store.Topic{}, err
	}
	e.publishTopicUpdated(updated)
	return e.ProjectTopicView(updated), nil
}

// MarkTopicRead advances the human's read watermark without affecting sidebar sort order;
// cat-group topics also clear attention flags once caught up.
func (e *Engine) MarkTopicRead(ctx context.Context, topicID string, upToSeq int64) (store.Topic, error) {
	updated, err := e.store.MarkTopicRead(ctx, topicID, upToSeq)
	if err != nil {
		return store.Topic{}, err
	}
	updated = e.clearGroupAttentionOnRead(ctx, updated)
	e.publishTopicUpdated(updated)
	return e.ProjectTopicView(updated), nil
}

// MarkTopicsRead batch-marks topics as read without affecting sidebar sort order.
func (e *Engine) MarkTopicsRead(ctx context.Context, topicIDs []string) ([]store.Topic, error) {
	updated, err := e.store.MarkTopicsRead(ctx, topicIDs)
	if err != nil {
		return nil, err
	}
	for i, tp := range updated {
		updated[i] = e.clearGroupAttentionOnRead(ctx, tp)
		e.publishTopicUpdated(updated[i])
	}
	e.ProjectTopicViews(updated)
	return updated, nil
}

// MarkTopicUnread marks a topic as unread without affecting `needs_reply` or sidebar sort order.
func (e *Engine) MarkTopicUnread(ctx context.Context, topicID string) (store.Topic, error) {
	updated, err := e.store.MarkTopicUnread(ctx, topicID)
	if err != nil {
		return store.Topic{}, err
	}
	e.publishTopicUpdated(updated)
	return e.ProjectTopicView(updated), nil
}

// interruptSlotForReplace cancels the currently running turn for (topicID, agentID)
// (local or draining remote) without resetting topic EndlessMode, clearing pending queue items,
// or setting "已手动停止", so a human replacement message runs immediately after unwind.

// RetryAgent re-dispatches an idle agent on the latest non-error trigger message
// in the topic (e.g. immediately after completing an auth sign-in flow) without
// inserting an extra synthetic human message into the chat timeline.
func (e *Engine) RetryAgent(ctx context.Context, topicID, agentID string) error {
	agentID = strings.TrimSpace(agentID)
	if agentID == "" {
		return errors.New("agentId is required")
	}
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return err
	}
	if tp.Archived {
		return errors.New("话题已归档，请先恢复后再重试")
	}
	agent, err := e.store.GetResolvedAgent(ctx, agentID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return fmt.Errorf("unknown agent %q", agentID)
		}
		return err
	}
	if e.isAgentActive(topicID, agent.ID) {
		return errors.New("该成员正在回复中")
	}
	msgs, err := e.store.ListMessages(ctx, topicID, 0)
	if err != nil {
		return err
	}
	var trigger store.Message
	for i := len(msgs) - 1; i >= 0; i-- {
		m := msgs[i]
		if m.Channel != store.ChannelPublic || m.Status == store.StatusError || m.Status == store.StatusStreaming {
			continue
		}
		if m.SenderType == store.SenderAgent && m.AgentID == agent.ID {
			continue
		}
		trigger = m
		break
	}
	loc := e.resolvedLocale(ctx)
	e.updateTopicStatus(topicID, store.TopicWorking, i18n.Pick(loc, agent.ID+" 干活中", agent.ID+" working"))
	err = e.enqueue(queuedTask{
		topicID:         topicID,
		agentID:         agent.ID,
		trigger:         trigger,
		routingNote:     "登录后重新执行",
		skipTriggerMeta: true,
	})
	if err != nil {
		e.settleWorkingTopicIfIdle(topicID)
	}
	return err
}

// ArchiveTopic stops any active agents in the topic, clears pending attention/pin/unread flags,
// and marks the topic as archived while preserving all messages, attachments, sessions, and search index.
