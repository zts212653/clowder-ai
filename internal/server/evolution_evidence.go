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
	CreatedAt  string `json:"createdAt,omitempty"`
	Snippet    string `json:"snippet,omitempty"`
	Missing    bool   `json:"missing,omitempty"`
}

// evolutionEvidenceDetails enriches up to 10 evidence references with public,
// local-topic excerpts. Topic titles are batch-loaded (no N+1) and friend/group,
// DM, incomplete or missing messages are reported as missing without leaking text.
func (s *Server) evolutionEvidenceDetails(ctx context.Context, p evolutionPayload) []evolutionEvidenceDetail {
	out := make([]evolutionEvidenceDetail, 0, min(len(p.Evidence), evolutionEvidenceDetailLimit))
	if len(p.Evidence) == 0 {
		return out
	}
	type candidate struct {
		ev      evolutionEvidence
		message store.Message
		found   bool
	}
	limit := min(len(p.Evidence), evolutionEvidenceDetailLimit)
	cands := make([]candidate, 0, limit)
	topicIDs := make([]string, 0, limit)
	seenTopic := map[string]bool{}
	for _, ev := range p.Evidence[:limit] {
		item := candidate{ev: ev}
		msg, err := s.store.GetMessage(ctx, strings.TrimSpace(ev.MessageID))
		if err == nil && msg.ID != "" {
			item.message, item.found = msg, true
			if (msg.Channel == "" || msg.Channel == store.ChannelPublic) && msg.Status == store.StatusComplete && !seenTopic[msg.TopicID] {
				seenTopic[msg.TopicID] = true
				topicIDs = append(topicIDs, msg.TopicID)
			}
		}
		cands = append(cands, item)
	}
	titles, err := s.store.TopicTitlesByIDs(ctx, topicIDs)
	if err != nil {
		titles = map[string]string{}
	}
	for _, item := range cands {
		detail := evolutionEvidenceDetail{TopicID: strings.TrimSpace(item.ev.TopicID), MessageID: strings.TrimSpace(item.ev.MessageID)}
		msg := item.message
		title, local := titles[msg.TopicID]
		if !item.found || (title == "" && !local) || (msg.Channel != "" && msg.Channel != store.ChannelPublic) ||
			msg.Status != store.StatusComplete || strings.TrimSpace(msg.Content) == "" {
			detail.Missing = true
			out = append(out, detail)
			continue
		}
		detail.TopicID = msg.TopicID
		detail.TopicTitle = title
		detail.SenderType = string(msg.SenderType)
		detail.SenderName = strings.TrimSpace(msg.SenderName)
		if detail.SenderName == "" {
			detail.SenderName = strings.TrimSpace(msg.AgentID)
		}
		detail.CreatedAt = msg.CreatedAt.UTC().Format(time.RFC3339)
		snippet := strings.Join(strings.Fields(msg.Content), " ")
		snippet, _ = store.ClipRunes(snippet, evolutionEvidenceSnippetLen)
		detail.Snippet = snippet
		out = append(out, detail)
	}
	return out
}
