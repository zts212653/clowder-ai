package server

import (
	"context"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	evolutionEvidenceDetailLimit = 10
	evolutionEvidenceSnippetLen  = 160
)

type evolutionEvidenceDetail struct {
	TopicID    string `json:"topicId,omitempty"`
	TopicTitle string `json:"topicTitle,omitempty"`
	MessageID  string `json:"messageId"`
	SenderType string `json:"senderType,omitempty"`
	SenderName string `json:"senderName,omitempty"`
	AgentID    string `json:"agentId,omitempty"`
	CreatedAt  string `json:"createdAt,omitempty"`
	Snippet    string `json:"snippet,omitempty"`
	Missing    bool   `json:"missing,omitempty"`
}

// evolutionEvidenceDetails enriches up to 10 evidence references with public,
// local-topic excerpts in one batched query. Friend/group, DM, incomplete or
// missing messages are reported as missing without leaking text.
func (s *Server) evolutionEvidenceDetails(ctx context.Context, p evolutionPayload) []evolutionEvidenceDetail {
	limit := min(len(p.Evidence), evolutionEvidenceDetailLimit)
	out := make([]evolutionEvidenceDetail, 0, limit)
	if limit == 0 {
		return out
	}
	ids := make([]string, 0, limit)
	for _, ev := range p.Evidence[:limit] {
		ids = append(ids, strings.TrimSpace(ev.MessageID))
	}
	msgs, err := s.store.GetPublicMessagesByIDs(ctx, ids)
	if err != nil {
		msgs = map[string]store.PublicEvidenceMessage{}
	}
	for _, ev := range p.Evidence[:limit] {
		id := strings.TrimSpace(ev.MessageID)
		detail := evolutionEvidenceDetail{TopicID: strings.TrimSpace(ev.TopicID), MessageID: id}
		msg, ok := msgs[id]
		if !ok {
			detail.Missing = true
			out = append(out, detail)
			continue
		}
		detail.TopicID, detail.TopicTitle = msg.TopicID, msg.TopicTitle
		detail.SenderType = string(msg.SenderType)
		detail.SenderName = strings.TrimSpace(msg.SenderName)
		if detail.SenderName == "" {
			detail.SenderName = strings.TrimSpace(msg.AgentID)
		}
		detail.AgentID = strings.TrimSpace(msg.AgentID)
		detail.CreatedAt = msg.CreatedAt.UTC().Format(time.RFC3339)
		snippet := strings.Join(strings.Fields(msg.Content), " ")
		snippet, _ = store.ClipRunes(snippet, evolutionEvidenceSnippetLen)
		detail.Snippet = snippet
		out = append(out, detail)
	}
	return out
}
