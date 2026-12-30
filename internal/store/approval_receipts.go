package store

import (
	"context"
	"strings"
	"time"
)

// approvalReceiptPrefixes matches the exact markers written by
// engine.formatApprovalReceiptForLocale for settled decision/action receipts.
var approvalReceiptPrefixes = []string{
	"【拍板回执】",
	"【审批回执】",
	"[Decision Receipt]",
	"[Approval Receipt]",
}

// IsApprovalReceiptMessage reports whether m is a settled local approval or
// decision receipt (the only SenderSystem messages allowed as evolution evidence).
func IsApprovalReceiptMessage(m Message) bool {
	if m.SenderType != SenderSystem {
		return false
	}
	trimmed := strings.TrimSpace(m.Content)
	for _, prefix := range approvalReceiptPrefixes {
		if strings.HasPrefix(trimmed, prefix) {
			return true
		}
	}
	return false
}

// IsProactiveCompanionMessage reports whether m is an unsolicited proactive check-in
// posted by the main cat (which may relay untrusted external materials before the user
// ever confirms or responds).
func IsProactiveCompanionMessage(m Message) bool {
	if m.SenderType != SenderAgent {
		return false
	}
	note := strings.ToLower(strings.TrimSpace(m.RoutingNote))
	return note == "proactive" || strings.HasPrefix(note, "proactive:")
}

// IsTrustedLocalCollaborationMessage reports whether m can serve as local public
// collaboration evidence for automatic evolution: complete, non-empty public
// user/agent messages or settled approval/decision receipts, excluding DM,
// incomplete, event, scheduled trigger, and unsolicited proactive messages.
func IsTrustedLocalCollaborationMessage(m Message) bool {
	if m.ID == "" || m.EventMeta != nil || m.ScheduleMeta != nil || m.Status != StatusComplete {
		return false
	}
	if m.Channel != "" && m.Channel != ChannelPublic {
		return false
	}
	if strings.TrimSpace(m.Content) == "" || IsProactiveCompanionMessage(m) {
		return false
	}
	switch m.SenderType {
	case SenderUser, SenderAgent:
		return true
	case SenderSystem:
		return IsApprovalReceiptMessage(m)
	default:
		return false
	}
}

// PublicEvidenceMessage is the lightweight projection used by evolution detail
// evidence enrichment. It carries only public-visible fields and no tool traces.
type PublicEvidenceMessage struct {
	ID         string
	TopicID    string
	TopicTitle string
	SenderType SenderType
	SenderName string
	AgentID    string
	Content    string
	CreatedAt  time.Time
}

// GetPublicMessagesByIDs batch-loads up to the requested local public completed
// messages (friend/group/DM/incomplete/empty messages are excluded) with titles.
func (s *Store) GetPublicMessagesByIDs(ctx context.Context, ids []string) (map[string]PublicEvidenceMessage, error) {
	out := map[string]PublicEvidenceMessage{}
	dedup := make([]string, 0, len(ids))
	seen := make(map[string]bool, len(ids))
	for _, raw := range ids {
		id := strings.TrimSpace(raw)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		dedup = append(dedup, id)
	}
	if len(dedup) == 0 {
		return out, nil
	}
	placeholders := strings.Repeat("?,", len(dedup))
	placeholders = placeholders[:len(placeholders)-1]
	args := make([]any, 0, len(dedup)+len(externalContextTopicKeyPrefixes)+1)
	for _, id := range dedup {
		args = append(args, id)
	}
	args = append(args, topicScopeFilterArgs()...)
	args = append(args, string(StatusComplete))
	// perf:allow small IN-clause batch query (max 10 evidence IDs per request)
	rows, err := s.db.QueryContext(ctx, `
		SELECT m.id, m.topic_id, COALESCE(t.title, ''), m.sender_type, m.sender_name, m.agent_id, m.content, m.created_at
		FROM messages m
		JOIN topics t ON t.id = m.topic_id
		WHERE m.id IN (`+placeholders+`)`+nonDMTopicScopeFilter+`
		  AND (m.channel = '' OR m.channel = 'public')
		  AND m.status = ?
		  AND TRIM(m.content) != ''`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var item PublicEvidenceMessage
		var senderRaw, createdRaw string
		if err := rows.Scan(&item.ID, &item.TopicID, &item.TopicTitle, &senderRaw,
			&item.SenderName, &item.AgentID, &item.Content, &createdRaw); err != nil {
			return nil, err
		}
		item.SenderType = SenderType(senderRaw)
		item.CreatedAt = parseStoredTime(createdRaw)
		out[item.ID] = item
	}
	return out, rows.Err()
}
