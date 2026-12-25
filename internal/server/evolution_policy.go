package server

import (
	"context"
	"encoding/json"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/memory"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const evolutionEvidenceWindow = 7 * 24 * time.Hour

var evolutionUnsafePattern = regexp.MustCompile(`(?im)` +
	"```|~~~|(?:https?|ftp|file)://|\\$\\(|^\\s*#!|^\\s*\\$\\s|<\\s*script|javascript:|" +
	`\bbash\s+-c\b|\bcmd(?:\.exe)?\s+/c\b|\bpython(?:3)?\s+-c\b|\bnode\s+-e\b|\brm\s+-[a-z]*r[a-z]*f\b|` +
	`\|\s*(?:sh|bash|pwsh|powershell)\b|` +
	`(?:^|[;|&])\s*(?:sudo|curl|wget|chmod|powershell|pwsh)\s+[-./\w]`)

func (s *Server) decideEvolutionApprovalCreate(ctx context.Context, tp store.Topic, record *store.Approval) (engine.ApprovalCreateDecision, error) {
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
	if !s.evolutionEvidenceTrusted(ctx, tp, record, payload) {
		return engine.ApprovalCreateCard, nil
	}
	return engine.ApprovalCreateSilent, nil
}

func (s *Server) evolutionTopicCached(ctx context.Context, cache map[string]store.Topic, id string) (store.Topic, bool) {
	if tp, ok := cache[id]; ok {
		return tp, true
	}
	tp, err := s.store.GetTopic(ctx, id)
	if err != nil {
		return store.Topic{}, false
	}
	cache[id] = tp
	return tp, true
}

func evolutionTrustedLocalUserMessage(tp store.Topic, msg store.Message) bool {
	if msg.ID == "" || msg.SenderType != store.SenderUser {
		return false
	}
	if (msg.Channel != "" && msg.Channel != store.ChannelPublic) || msg.Status != store.StatusComplete {
		return false
	}
	if msg.EventMeta != nil || msg.ScheduleMeta != nil || strings.TrimSpace(msg.Content) == "" {
		return false
	}
	return !store.IsFriendTopicExternalKey(tp.ExternalKey) && !store.IsGroupTopicExternalKey(tp.ExternalKey)
}

func (s *Server) evolutionMessageEvidenceValid(ctx context.Context, cache map[string]store.Topic, msg store.Message, since, now time.Time) bool {
	tp, ok := s.evolutionTopicCached(ctx, cache, msg.TopicID)
	if !ok || !evolutionTrustedLocalUserMessage(tp, msg) {
		return false
	}
	eff := msg.UpdatedAt
	if eff.IsZero() {
		eff = msg.CreatedAt
	}
	if eff.After(now.Add(time.Minute)) || eff.Before(now.Add(-evolutionEvidenceWindow)) {
		return false
	}
	if !since.IsZero() && eff.Before(since) {
		return false
	}
	return evolutionEvidenceMeaningful(msg.Content)
}

func (s *Server) evolutionEvidenceItemsValid(ctx context.Context, cache map[string]store.Topic, items []evolutionEvidence, scope map[string]bool, since, now time.Time) bool {
	if len(items) == 0 {
		return false
	}
	for _, ev := range items {
		if strings.TrimSpace(ev.MessageID) == "" {
			return false
		}
		msg, err := s.store.GetMessage(ctx, ev.MessageID)
		if err != nil {
			return false
		}
		if ev.TopicID != "" && ev.TopicID != msg.TopicID {
			return false
		}
		if !scope[msg.TopicID] {
			return false
		}
		if !s.evolutionMessageEvidenceValid(ctx, cache, msg, since, now) {
			return false
		}
	}
	return true
}

func (s *Server) evolutionEvidenceTrusted(ctx context.Context, tp store.Topic, record *store.Approval, p evolutionPayload) bool {
	if store.IsFriendTopicExternalKey(tp.ExternalKey) || store.IsGroupTopicExternalKey(tp.ExternalKey) {
		return false
	}
	cache := map[string]store.Topic{tp.ID: tp}
	now := time.Now().UTC()
	if tp.ExternalKey == store.CompanionTopicExternalKey {
		if mgr := s.companionMgr(); mgr != nil {
			if msgIDs, since, active := mgr.ActiveOrganizeScope(); active {
				return len(msgIDs) > 0 && s.evolutionOrganizeEvidenceValid(ctx, cache, p.Evidence, msgIDs, since, now)
			}
		}
	}
	scope := map[string]bool{tp.ID: true}
	if len(p.Evidence) > 0 {
		return s.evolutionEvidenceItemsValid(ctx, cache, p.Evidence, scope, time.Time{}, now)
	}
	ev, ok := s.evolutionTriggerEvidence(ctx, cache, tp, record.SourceMessageID, now)
	if !ok {
		return false
	}
	payload := p
	payload.Evidence = []evolutionEvidence{ev}
	raw, err := json.Marshal(payload)
	if err != nil {
		return false
	}
	record.PayloadJSON = string(raw)
	return true
}

func (s *Server) evolutionOrganizeEvidenceValid(ctx context.Context, cache map[string]store.Topic, items []evolutionEvidence, msgIDs map[string]bool, since, now time.Time) bool {
	if len(items) == 0 || len(msgIDs) == 0 {
		return false
	}
	for _, ev := range items {
		id := strings.TrimSpace(ev.MessageID)
		if id == "" || !msgIDs[id] {
			return false
		}
		msg, err := s.store.GetMessage(ctx, id)
		if err != nil {
			return false
		}
		if ev.TopicID != "" && ev.TopicID != msg.TopicID {
			return false
		}
		if !s.evolutionMessageEvidenceValid(ctx, cache, msg, since, now) {
			return false
		}
	}
	return true
}

func (s *Server) evolutionTriggerEvidence(ctx context.Context, cache map[string]store.Topic, tp store.Topic, sourceMsgID string, now time.Time) (evolutionEvidence, bool) {
	curID := strings.TrimSpace(sourceMsgID)
	if curID == "" {
		return evolutionEvidence{}, false
	}
	seen := map[string]bool{}
	for hop := 0; hop <= 6; hop++ {
		if curID == "" || seen[curID] {
			return evolutionEvidence{}, false
		}
		seen[curID] = true
		msg, err := s.store.GetMessage(ctx, curID)
		if err != nil || msg.TopicID != tp.ID {
			return evolutionEvidence{}, false
		}
		if msg.SenderType != store.SenderAgent {
			if !s.evolutionMessageEvidenceValid(ctx, cache, msg, time.Time{}, now) {
				return evolutionEvidence{}, false
			}
			return evolutionEvidence{TopicID: msg.TopicID, MessageID: msg.ID}, true
		}
		curID = strings.TrimSpace(msg.TriggerMessageID)
	}
	return evolutionEvidence{}, false
}

func evolutionEvidenceMeaningful(text string) bool {
	trimmed := memory.StripLeadingMentions(text)
	if utf8.RuneCountInString(trimmed) < 4 {
		return false
	}
	switch strings.ToLower(strings.TrimRight(trimmed, "。.!！?？~～")) {
	case "继续", "继续吧", "继续推进", "好的", "好吧", "可以", "收到", "明白", "谢谢", "记一下", "ok", "okay", "yes", "continue":
		return false
	}
	return true
}
