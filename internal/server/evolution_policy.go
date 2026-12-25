package server

import (
	"context"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

const evolutionEvidenceWindow = 7 * 24 * time.Hour

var evolutionUnsafePattern = regexp.MustCompile("(?im)```|~~~|(?:https?|ftp|file)://|\\$\\(|^\\s*#!|^\\s*\\$\\s|(?:^|[\\s;|&])(?:sudo|curl|wget|chmod|powershell|pwsh)\\b|bash\\s+-c|cmd\\s+/c|python\\s+-c|node\\s+-e|rm\\s+-rf|<\\s*script|javascript:")

func (s *Server) decideEvolutionApprovalCreate(ctx context.Context, tp store.Topic, record store.Approval) (engine.ApprovalCreateDecision, error) {
	_ = tp
	payload, err := parseEvolutionPayload(record.PayloadJSON)
	if err != nil {
		return engine.ApprovalCreateCard, nil
	}
	state, err := s.readEvolutionTarget(ctx, payload.TargetType, payload.TargetID, payload.Field)
	if err != nil {
		return engine.ApprovalCreateCard, nil
	}
	if payload.Delete || state.Locked || state.Pinned {
		return engine.ApprovalCreateCard, nil
	}
	if strings.TrimSpace(payload.AfterText) == "" {
		return engine.ApprovalCreateCard, nil
	}
	if evolutionUnsafePattern.MatchString(payload.AfterText) || (payload.Move != nil && evolutionUnsafePattern.MatchString(payload.Move.Text)) {
		return engine.ApprovalCreateCard, nil
	}
	if !s.evolutionAutoEvidenceValid(ctx, payload) {
		return engine.ApprovalCreateCard, nil
	}
	return engine.ApprovalCreateSilent, nil
}
func evolutionUnsafeText(text string) bool {
	return evolutionUnsafePattern.MatchString(text)
}
func (s *Server) evolutionAutoEvidenceValid(ctx context.Context, p evolutionPayload) bool {
	if len(p.Evidence) == 0 || len(p.ScopeTopics) == 0 || strings.TrimSpace(p.EvidenceSince) == "" {
		return false
	}
	since, err := time.Parse(time.RFC3339, strings.TrimSpace(p.EvidenceSince))
	if err != nil {
		return false
	}
	now := time.Now().UTC()
	if since.After(now.Add(time.Minute)) || now.Sub(since) > evolutionEvidenceWindow {
		return false
	}
	scope := make(map[string]bool, len(p.ScopeTopics))
	for _, topicID := range p.ScopeTopics {
		tp, err := s.store.GetTopic(ctx, topicID)
		if err != nil || store.IsFriendTopicExternalKey(tp.ExternalKey) || store.IsGroupTopicExternalKey(tp.ExternalKey) || tp.ExternalKey == store.CompanionTopicExternalKey {
			return false
		}
		scope[topicID] = true
	}
	valid := false
	for _, ev := range p.Evidence {
		if ev.MessageID == "" {
			return false
		}
		msg, err := s.store.GetMessage(ctx, ev.MessageID)
		if err != nil || (ev.TopicID != "" && ev.TopicID != msg.TopicID) || !scope[msg.TopicID] {
			return false
		}
		tp, err := s.store.GetTopic(ctx, msg.TopicID)
		if err != nil || !engine.IsLocalPublicUserMessage(tp, msg) {
			return false
		}
		eff := msg.UpdatedAt
		if eff.IsZero() {
			eff = msg.CreatedAt
		}
		if eff.Before(since) || eff.After(now.Add(time.Minute)) {
			return false
		}
		if !evolutionEvidenceMeaningful(msg.Content) {
			return false
		}
		valid = true
	}
	return valid
}
func evolutionEvidenceMeaningful(text string) bool {
	trimmed := strings.TrimSpace(text)
	if utf8.RuneCountInString(trimmed) < 6 {
		return false
	}
	switch strings.ToLower(strings.TrimRight(trimmed, "。.!！?？~～")) {
	case "继续", "继续吧", "继续推进", "好的", "好吧", "可以", "收到", "明白", "谢谢", "ok", "okay", "yes", "continue":
		return false
	}
	return true
}
