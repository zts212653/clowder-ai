package engine

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// SendPeerDM delivers a private agent-to-agent message inside the topic's DM channel,
// or across topics when FromTopicID differs from TopicID.
// Active recipients receive a live mid-turn Steer() (falling back to queue if unsupported);
// idle recipients are woken in a quiet DM turn that never pollutes the public timeline.
func (e *Engine) SendPeerDM(ctx context.Context, in PeerDMInput) (PeerDMResult, error) {
	content := strings.TrimSpace(in.Content)
	if content == "" {
		return PeerDMResult{}, errors.New("DM content cannot be empty")
	}
	if err := store.CheckMaxBytes("content", content, store.MaxContentBytes); err != nil {
		return PeerDMResult{}, err
	}

	fromTopic, toTopic, fromAgent, toAgent, isCrossTopic, err := e.resolvePeerDMContext(ctx, in)
	if err != nil {
		return PeerDMResult{}, err
	}

	// Record that the sender actively sent a DM to (toTopic, toID) during this turn so we don't duplicate on turn end.
	e.mu.Lock()
	if s := e.slots[slotKey{topicID: fromTopic.ID, agentID: fromAgent.ID}]; s != nil && s.busy {
		if s.dmSentTargets == nil {
			s.dmSentTargets = map[slotKey]bool{}
		}
		s.dmSentTargets[slotKey{topicID: toTopic.ID, agentID: toAgent.ID}] = true
	}
	e.mu.Unlock()

	return e.deliverPeerDM(ctx, fromTopic, toTopic, fromAgent, toAgent, content, isCrossTopic)
}

func (e *Engine) resolvePeerDMContext(
	ctx context.Context,
	in PeerDMInput,
) (fromTopic, toTopic store.Topic, fromAgent, toAgent store.Agent, isCrossTopic bool, err error) {
	targetTopicID := strings.TrimSpace(in.TopicID)
	fromTopicID := strings.TrimSpace(in.FromTopicID)
	if fromTopicID == "" {
		fromTopicID = targetTopicID
	}
	isCrossTopic = fromTopicID != targetTopicID

	toTopic, err = e.store.GetTopic(ctx, targetTopicID)
	if err != nil {
		return store.Topic{}, store.Topic{}, store.Agent{}, store.Agent{}, false, err
	}
	if toTopic.Archived {
		return store.Topic{}, store.Topic{}, store.Agent{}, store.Agent{}, false, errors.New("目标话题已归档，无法发送私聊（如需查阅请使用 clowder peer peek）")
	}
	fromTopic = toTopic
	if isCrossTopic {
		fromTopic, err = e.store.GetTopic(ctx, fromTopicID)
		if err != nil {
			return store.Topic{}, store.Topic{}, store.Agent{}, store.Agent{}, false, err
		}
	}

	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return store.Topic{}, store.Topic{}, store.Agent{}, store.Agent{}, false, err
	}

	fromID := resolveSingleAgent(in.FromAgentID, agents)
	if fromID == "" {
		return store.Topic{}, store.Topic{}, store.Agent{}, store.Agent{}, false, fmt.Errorf("unknown sender agent %q", in.FromAgentID)
	}
	toID := resolveSingleAgent(in.ToAgentID, agents)
	if toID == "" {
		return store.Topic{}, store.Topic{}, store.Agent{}, store.Agent{}, false, fmt.Errorf("unknown target agent %q", in.ToAgentID)
	}
	if !isCrossTopic && fromID == toID {
		return store.Topic{}, store.Topic{}, store.Agent{}, store.Agent{}, false, errors.New("cannot send a peer DM to yourself in the same topic")
	}

	for _, a := range agents {
		if a.ID == fromID {
			fromAgent = a
		}
		if a.ID == toID {
			toAgent = a
		}
	}
	if toAgent.QuotaExhausted {
		return store.Topic{}, store.Topic{}, store.Agent{}, store.Agent{}, false, quotaExhaustedDelegationError([]store.Agent{toAgent}, e.resolvedLocale(ctx))
	}
	return fromTopic, toTopic, fromAgent, toAgent, isCrossTopic, nil
}

func (e *Engine) deliverPeerDM(
	ctx context.Context,
	fromTopic, toTopic store.Topic,
	fromAgent, toAgent store.Agent,
	content string,
	isCrossTopic bool,
) (PeerDMResult, error) {
	dmMsg, outMsg, err := e.persistPeerDMMessages(ctx, fromTopic, toTopic, fromAgent, toAgent, content, isCrossTopic)
	if err != nil {
		return PeerDMResult{}, err
	}

	steerText := formatPeerDMSteerText(e.resolvedLocale(ctx), fromAgent, fromTopic, content, isCrossTopic)
	replyToTopicID := ""
	replyToTopicTitle := ""
	if isCrossTopic {
		replyToTopicID = fromTopic.ID
		replyToTopicTitle = fromTopic.Title
	}

	task := queuedTask{
		topicID:           toTopic.ID,
		agentID:           toAgent.ID,
		trigger:           dmMsg,
		replyChannel:      store.ChannelDM,
		replyToAgentID:    fromAgent.ID,
		replyToTopicID:    replyToTopicID,
		replyToTopicTitle: replyToTopicTitle,
	}
	delivered, err := e.dispatchPeerDMTask(task, steerText, dmMsg.ID)
	if err != nil {
		return PeerDMResult{}, err
	}
	if isCrossTopic && delivered == "steered" {
		e.publishTopicSnapshot(toTopic.ID)
	}
	return PeerDMResult{
		Message:    dmMsg,
		OutMessage: outMsg,
		Delivered:  delivered,
		ToAgentID:  toAgent.ID,
		CrossTopic: isCrossTopic,
	}, nil
}

func (e *Engine) persistPeerDMMessages(
	ctx context.Context,
	fromTopic, toTopic store.Topic,
	fromAgent, toAgent store.Agent,
	content string,
	isCrossTopic bool,
) (store.Message, *store.Message, error) {
	var outMsg *store.Message
	if isCrossTopic {
		createdOut, err := e.store.CreateMessage(ctx, store.Message{
			TopicID:          fromTopic.ID,
			Channel:          store.ChannelDM,
			SenderType:       store.SenderAgent,
			SenderName:       fromAgent.DisplayName,
			AgentID:          fromAgent.ID,
			RecipientAgentID: toAgent.ID,
			PeerTopicID:      toTopic.ID,
			PeerTopicTitle:   toTopic.Title,
			PeerDirection:    store.PeerDirOut,
			Content:          content,
			Status:           store.StatusComplete,
		})
		if err != nil {
			return store.Message{}, nil, err
		}
		e.broker.Publish(fromTopic.ID, SSEEvent{Type: "message_created", Data: createdOut})
		outMsg = &createdOut
	}

	inRecord := store.Message{
		TopicID:          toTopic.ID,
		Channel:          store.ChannelDM,
		SenderType:       store.SenderAgent,
		SenderName:       fromAgent.DisplayName,
		AgentID:          fromAgent.ID,
		RecipientAgentID: toAgent.ID,
		Content:          content,
		Status:           store.StatusComplete,
	}
	if isCrossTopic {
		inRecord.PeerTopicID = fromTopic.ID
		inRecord.PeerTopicTitle = fromTopic.Title
		inRecord.PeerDirection = store.PeerDirIn
	}
	dmMsg, err := e.store.CreateMessage(ctx, inRecord)
	if err != nil {
		return store.Message{}, nil, err
	}
	e.broker.Publish(toTopic.ID, SSEEvent{Type: "message_created", Data: dmMsg})
	return dmMsg, outMsg, nil
}

func (e *Engine) dispatchPeerDMTask(task queuedTask, steerText, dmMsgID string) (string, error) {
	if e.isAgentActive(task.topicID, task.agentID) {
		if ok, _ := e.steerActive(steerRequest{
			topicID:   task.topicID,
			agentID:   task.agentID,
			text:      steerText,
			seenMsgID: dmMsgID,
		}); ok {
			return "steered", nil
		}
		// Adapter does not support Steer or turn just closed -> enqueue quiet DM follow-up.
		if err := e.enqueue(task); err != nil {
			return "", err
		}
		return "queued", nil
	}

	if err := e.enqueue(task); err != nil {
		return "", err
	}
	return "woken", nil
}

func formatPeerDMSteerText(loc i18n.Locale, fromAgent store.Agent, fromTopic store.Topic, content string, isCrossTopic bool) string {
	if isCrossTopic {
		if i18n.IsEnglish(loc) {
			return fmt.Sprintf(
				"[Cross-topic DM · from %s (@%s) in topic \"%s\" (%s)]\n%s\n\n(To reply without cluttering either main chat, run: \"$CLOWDER_BIN\" peer send %s --topic %s \"your reply\")",
				fromAgent.DisplayName, fromAgent.ID, fromTopic.Title, fromTopic.ID, content, fromAgent.ID, fromTopic.ID,
			)
		}
		return fmt.Sprintf(
			"[跨话题私聊 · 来自话题「%s」(%s) 的 %s (@%s)]\n%s\n\n（如需回复且不刷屏两边主对话，请运行：\"$CLOWDER_BIN\" peer send %s --topic %s \"你的回复\"）",
			fromTopic.Title, fromTopic.ID, fromAgent.DisplayName, fromAgent.ID, content, fromAgent.ID, fromTopic.ID,
		)
	}
	if i18n.IsEnglish(loc) {
		return fmt.Sprintf(
			"[Peer DM · from %s (@%s)]\n%s\n\n(To reply briefly without cluttering main chat, run: \"$CLOWDER_BIN\" peer send %s \"your reply\")",
			fromAgent.DisplayName, fromAgent.ID, content, fromAgent.ID,
		)
	}
	return fmt.Sprintf(
		"[同伴私聊 · 来自 %s (@%s)]\n%s\n\n（如需简短回复且不刷屏主对话，请运行：\"$CLOWDER_BIN\" peer send %s \"你的回复\"）",
		fromAgent.DisplayName, fromAgent.ID, content, fromAgent.ID,
	)
}

func (e *Engine) isAgentInActiveDMTurn(topicID, agentID string) bool {
	if strings.TrimSpace(agentID) == "" {
		return false
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	s := e.slots[slotKey{topicID: topicID, agentID: strings.TrimSpace(agentID)}]
	return s != nil && s.busy && s.effectiveChannel() == store.ChannelDM
}

func (e *Engine) resumePlannedDM(ctx context.Context, turn PlannedRestartTurn, src *store.Message, name string, created map[string]bool) bool {
	// A second exit may precede creation of the private reply. Reuse only a
	// trigger addressed to this exact slot, preserving one-way reply semantics.
	if src == nil && turn.InterruptedMessageID == "" && turn.TriggerMessageID != "" {
		msg, err := e.store.GetMessage(ctx, turn.TriggerMessageID)
		if err != nil || msg.TopicID != turn.TopicID || msg.Channel != store.ChannelDM || msg.RecipientAgentID != turn.AgentID || msg.Status != store.StatusComplete {
			return false
		}
		task := queuedTask{topicID: turn.TopicID, agentID: turn.AgentID, trigger: msg, replyChannel: store.ChannelDM, hopDepth: turn.HopDepth, restartTurn: true}
		if msg.SenderType == store.SenderSystem && msg.TriggerMessageID != "" {
			original, err := e.store.GetMessage(ctx, msg.TriggerMessageID)
			if err != nil || original.TopicID != turn.TopicID || original.Channel != store.ChannelDM || original.AgentID != turn.AgentID || original.Status != store.StatusInterrupted {
				return false
			}
			task.replyToAgentID, task.resumedSourceMsgID = original.RecipientAgentID, original.ID
		} else if msg.SenderType == store.SenderAgent && turn.HopDepth == 0 {
			task.replyToAgentID = msg.AgentID
		}
		if task.replyToAgentID != "" {
			task.replyToTopicID, task.replyToTopicTitle = msg.PeerTopicID, msg.PeerTopicTitle
		}
		return e.enqueue(task) == nil
	}
	if src == nil || src.Status != store.StatusInterrupted || src.Channel != store.ChannelDM || src.AgentID != turn.AgentID {
		return false
	}
	loc := e.resolvedLocale(ctx)
	trigger := store.Message{
		TopicID: turn.TopicID, Channel: store.ChannelDM, RecipientAgentID: turn.AgentID,
		SenderType: store.SenderSystem, SenderName: i18n.Pick(loc, "系统", "System"), Status: store.StatusComplete,
		Content: plannedRestartContinuationContent(loc, name), TriggerMessageID: src.ID,
		RoutingNote: plannedRestartRoutingNote(loc), HopDepth: turn.HopDepth,
	}
	if src.PeerTopicID != "" {
		trigger.PeerTopicID, trigger.PeerTopicTitle, trigger.PeerDirection = src.PeerTopicID, src.PeerTopicTitle, store.PeerDirIn
	}
	msg, err := e.store.CreateMessage(ctx, trigger)
	if err != nil {
		applog.Warn("engine", "planned_restart.create_dm_failed", "agent", turn.AgentID, "err", err)
		return false
	}
	created[msg.ID] = true
	e.broker.Publish(turn.TopicID, SSEEvent{Type: "message_created", Data: msg})
	// A one-way reply deliberately has no recipient. Do not wake its sender again.
	if err := e.enqueue(queuedTask{
		topicID: turn.TopicID, agentID: turn.AgentID, trigger: msg,
		restartTurn: true, replyChannel: store.ChannelDM, replyToAgentID: src.RecipientAgentID,
		replyToTopicID: src.PeerTopicID, replyToTopicTitle: src.PeerTopicTitle,
		routingNote: msg.RoutingNote, hopDepth: turn.HopDepth, resumedSourceMsgID: src.ID,
	}); err != nil {
		applog.Warn("engine", "planned_restart.enqueue_dm_failed", "agent", turn.AgentID, "err", err)
		return false
	}
	return true
}

func isCrossTopicDMTask(task queuedTask) bool {
	return normalizeChannel(task.replyChannel) == store.ChannelDM &&
		((task.replyToTopicID != "" && task.replyToTopicID != task.topicID) ||
			task.trigger.PeerDirection == store.PeerDirIn)
}

func (s *agentSlot) isCrossTopicDM() bool {
	if s.active != nil {
		return s.activeCrossTopicDM
	}
	if len(s.queue) > 0 {
		return isCrossTopicDMTask(s.queue[0])
	}
	return s.lastCrossTopicDM
}

func (e *Engine) hasActiveCrossTopicDMLocked(topicID string) bool {
	for k, s := range e.slots {
		if k.topicID == topicID && s.busy && s.isCrossTopicDM() {
			return true
		}
	}
	return false
}

func applyTopicRuntimeProjection(tp *store.Topic, activePublic []string, hasCrossDM bool) {
	tp.ActiveAgentIDs = activePublic
	if !tp.Archived && tp.Status != store.TopicWorking && hasCrossDM {
		tp.Status = store.TopicWorking
		tp.CrossTopicDMWorking = true
	} else {
		tp.CrossTopicDMWorking = false
	}
}

// ProjectTopicView overlays live in-memory execution state onto a Topic snapshot
// without mutating persisted SQLite topic status.
func (e *Engine) ProjectTopicView(tp store.Topic) store.Topic {
	if e == nil {
		return tp
	}
	topics := []store.Topic{tp}
	e.ProjectTopicViews(topics)
	return topics[0]
}

// ProjectTopicViews overlays live in-memory execution state onto a slice of Topic
// snapshots under a single lock acquisition.
func (e *Engine) ProjectTopicViews(topics []store.Topic) {
	if e == nil || len(topics) == 0 {
		return
	}
	e.mu.Lock()
	publicByTopic := e.activeAgentsByTopicLocked(true)
	crossDMByTopic := map[string]bool{}
	for k, s := range e.slots {
		if s.busy && s.isCrossTopicDM() {
			crossDMByTopic[k.topicID] = true
		}
	}
	e.mu.Unlock()

	for i := range topics {
		tid := topics[i].ID
		applyTopicRuntimeProjection(&topics[i], publicByTopic[tid], crossDMByTopic[tid])
	}
}

func (e *Engine) publishTopicSnapshot(topicID string) {
	if e == nil || strings.TrimSpace(topicID) == "" {
		return
	}
	if tp, err := e.store.GetTopic(context.Background(), topicID); err == nil && !tp.Archived {
		e.publishTopicUpdated(tp)
	}
}
