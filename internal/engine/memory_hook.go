package engine

import (
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

// TurnRecord captures a completed public agent turn for external observers (e.g. long-term memory).
type TurnRecord struct {
	Kind      string
	TopicID   string
	AgentID   string
	Project   string
	Channel   string
	MessageID string
	UserText  string
}

// isDirectHumanMessage reports whether msg is a genuine direct local human message.
// Agent-spawned prompts and migration-generated prompts carry a non-empty AgentID; webhook,
// schedule, friend and group messages carry event/schedule metadata or excluded topic keys.
func isDirectHumanMessage(tp store.Topic, msg store.Message) bool {
	if msg.SenderType != store.SenderUser {
		return false
	}
	if (msg.Channel != "" && msg.Channel != store.ChannelPublic) || (msg.Status != "" && msg.Status != store.StatusComplete) {
		return false
	}
	if strings.TrimSpace(msg.AgentID) != "" || msg.EventMeta != nil || msg.ScheduleMeta != nil {
		return false
	}
	if store.IsFriendTopicExternalKey(tp.ExternalKey) || store.IsGroupTopicExternalKey(tp.ExternalKey) || tp.ExternalKey == store.CompanionTopicExternalKey {
		return false
	}
	if fd, tid := extractFriendTriggerContext(msg); fd != "" || tid != "" {
		return false
	}
	// Read-only legacy fallback: pre-fix spawned prompts had empty AgentID and only a name suffix.
	if tp.SourceTopicID != "" && msg.Seq == 1 {
		for _, suffix := range []string{"（派生任务）", "（伙伴转派）", "（转派任务）", " (Spawned)", " (Companion handoff)", " (Delegated)"} {
			if strings.Contains(msg.SenderName, suffix) {
				return false
			}
		}
	}
	return true
}

// isLocalPublicUserMessage reports whether msg is a genuine local user public message with text.
func isLocalPublicUserMessage(tp store.Topic, msg store.Message) bool {
	if msg.ID == "" || strings.TrimSpace(msg.Content) == "" {
		return false
	}
	return isDirectHumanMessage(tp, msg)
}

func projectPathOfTopic(tp store.Topic) string {
	if len(tp.Projects) == 0 {
		return ""
	}
	return tp.Projects[0].Path
}

// recordPublicUserMessage is the single funnel that hands a freshly persisted local user
// public message to the long-term memory extractor. Callers are exactly the two places
// where a local user public message is written: PostUserMessage and first-time queue
// materialization. Never call it from dispatch, reply finalization, agent spawn, handoff,
// schedule or event paths.
func (e *Engine) recordPublicUserMessage(tp store.Topic, msg store.Message) {
	if !isLocalPublicUserMessage(tp, msg) {
		return
	}
	e.notifyTurnRecord(TurnRecord{
		Kind:      "turn",
		TopicID:   tp.ID,
		AgentID:   "",
		Project:   projectPathOfTopic(tp),
		Channel:   "public",
		MessageID: msg.ID,
		UserText:  msg.Content,
	})
}
