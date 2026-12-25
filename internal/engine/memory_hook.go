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

// isLocalPublicUserMessage reports whether msg is a genuine local user public message:
// persisted SenderUser, public channel, complete, with text, no friend/schedule/external-event
// metadata. Attachments-only messages are skipped (their contents are never read here).
func isLocalPublicUserMessage(tp store.Topic, msg store.Message) bool {
	if msg.ID == "" || msg.SenderType != store.SenderUser {
		return false
	}
	// Whitelist the local public channels instead of blocklisting DM: any future
	// non-public channel must fail closed rather than silently feed the extractor.
	if (msg.Channel != "" && msg.Channel != store.ChannelPublic) || msg.Status != store.StatusComplete {
		return false
	}
	if msg.EventMeta != nil || msg.ScheduleMeta != nil {
		return false
	}
	if strings.TrimSpace(msg.Content) == "" {
		return false
	}
	if store.IsFriendTopicExternalKey(tp.ExternalKey) || store.IsGroupTopicExternalKey(tp.ExternalKey) {
		return false
	}
	if tp.ExternalKey == store.CompanionTopicExternalKey {
		return false
	}
	if fd, tid := extractFriendTriggerContext(msg); fd != "" || tid != "" {
		return false
	}
	return true
}

func IsLocalPublicUserMessage(tp store.Topic, msg store.Message) bool {
	return isLocalPublicUserMessage(tp, msg)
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
