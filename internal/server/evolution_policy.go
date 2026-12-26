package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	evolutionEvidenceWindow      = 7 * 24 * time.Hour
	evolutionTriggerChainMaxHops = 6
)

func evolutionReject(status int, code, message string) error {
	return &engine.ApprovalCreateError{Status: status, Code: code, Message: message}
}

// decideEvolutionApprovalCreate is the zero-approval gate for living memory and
// member profile evolution: eligible changes auto-apply silently, while hard walls
// reject the write without creating a human approval card.
func (s *Server) decideEvolutionApprovalCreate(ctx context.Context, tp store.Topic, record *store.Approval) (engine.ApprovalCreateDecision, error) {
	payload, err := parseEvolutionPayload(record.PayloadJSON)
	if err != nil {
		return engine.ApprovalCreateCard, evolutionReject(http.StatusBadRequest, "evolution_invalid_payload", "进化提案载荷格式无效")
	}
	state, err := s.readEvolutionTarget(ctx, payload.TargetType, payload.TargetID, payload.Field)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return engine.ApprovalCreateCard, evolutionReject(http.StatusConflict, "evolution_target_missing", "提案目标已不存在")
		}
		return engine.ApprovalCreateCard, evolutionReject(http.StatusBadRequest, "evolution_target_invalid", err.Error())
	}
	if payload.Delete {
		return engine.ApprovalCreateCard, evolutionReject(http.StatusLocked, "evolution_delete_forbidden", "永久删除活记忆仅限人类在界面操作，已跳过")
	}
	if state.Locked {
		return engine.ApprovalCreateCard, evolutionReject(http.StatusLocked, "evolution_locked", "目标已锁定，已跳过自动更新")
	}
	if state.Pinned {
		return engine.ApprovalCreateCard, evolutionReject(http.StatusLocked, "evolution_pinned", "目标已固定或已有分工，已跳过自动更新")
	}
	if store.IsFriendTopicExternalKey(tp.ExternalKey) || store.IsGroupTopicExternalKey(tp.ExternalKey) {
		return engine.ApprovalCreateCard, evolutionReject(http.StatusForbidden, "evolution_evidence_untrusted", "好友或群聊话题不参与自动进化，已跳过")
	}
	if err := s.evolutionCleanEvidence(ctx, tp, record, &payload); err != nil {
		return engine.ApprovalCreateCard, err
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

// evolutionCleanEvidence drops untrusted evidence entries and persists the cleaned
// list back onto the pending record. It falls back to tracing sourceMessageId when
// the caller did not supply explicit evidence; no usable local evidence rejects.
func (s *Server) evolutionCleanEvidence(ctx context.Context, tp store.Topic, record *store.Approval, p *evolutionPayload) error {
	cache := map[string]store.Topic{tp.ID: tp}
	now := time.Now().UTC()
	var organizeIDs map[string]bool
	var since time.Time
	organizeActive := false
	if tp.ExternalKey == store.CompanionTopicExternalKey {
		if mgr := s.companionMgr(); mgr != nil {
			if ids, wm, active := mgr.ActiveOrganizeScope(); active {
				organizeIDs, since, organizeActive = ids, wm, true
			}
		}
	}
	if len(p.Evidence) > 0 {
		cleaned := make([]evolutionEvidence, 0, len(p.Evidence))
		seen := map[string]bool{}
		for _, ev := range p.Evidence {
			ev.TopicID, ev.MessageID = strings.TrimSpace(ev.TopicID), strings.TrimSpace(ev.MessageID)
			if ev.MessageID == "" || seen[ev.MessageID] {
				continue
			}
			msg, err := s.store.GetMessage(ctx, ev.MessageID)
			if err != nil {
				continue
			}
			if ev.TopicID != "" && ev.TopicID != msg.TopicID {
				continue
			}
			if organizeActive && !organizeIDs[msg.ID] {
				continue
			}
			if !s.evolutionMessageTrusted(ctx, cache, msg, organizeActive, organizeIDs, since, now) {
				continue
			}
			seen[msg.ID] = true
			cleaned = append(cleaned, evolutionEvidence{TopicID: msg.TopicID, MessageID: msg.ID})
		}
		if len(cleaned) == 0 {
			return evolutionReject(http.StatusForbidden, "evolution_evidence_untrusted", "缺少本机公开协作的有效依据，已跳过自动更新")
		}
		p.Evidence = cleaned
		return rewriteEvolutionRecordPayload(record, p)
	}
	ev, ok := s.evolutionTriggerEvidence(ctx, cache, tp, record.SourceMessageID, organizeActive, organizeIDs, since, now)
	if !ok {
		return evolutionReject(http.StatusForbidden, "evolution_evidence_untrusted", "缺少本轮公开协作的有效依据，已跳过自动更新")
	}
	p.Evidence = []evolutionEvidence{ev}
	return rewriteEvolutionRecordPayload(record, p)
}

func rewriteEvolutionRecordPayload(record *store.Approval, p *evolutionPayload) error {
	raw, err := json.Marshal(p)
	if err != nil {
		return evolutionReject(http.StatusBadRequest, "evolution_invalid_payload", "进化提案载荷格式无效")
	}
	record.PayloadJSON = string(raw)
	return nil
}

func (s *Server) evolutionMessageTrusted(ctx context.Context, cache map[string]store.Topic, msg store.Message, organizeActive bool, organizeIDs map[string]bool, since, now time.Time) bool {
	if !store.IsTrustedLocalCollaborationMessage(msg) {
		return false
	}
	tp, ok := s.evolutionTopicCached(ctx, cache, msg.TopicID)
	if !ok || store.IsFriendTopicExternalKey(tp.ExternalKey) || store.IsGroupTopicExternalKey(tp.ExternalKey) {
		return false
	}
	if organizeActive && !organizeIDs[msg.ID] {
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
	return s.evolutionTriggerChainClean(ctx, cache, msg)
}

// evolutionTriggerChainClean rejects evidence whose TriggerMessageID ancestry
// (up to 6 hops) touches a friend/group topic, external event, or scheduled trigger.
func (s *Server) evolutionTriggerChainClean(ctx context.Context, cache map[string]store.Topic, msg store.Message) bool {
	seen := map[string]bool{msg.ID: true}
	curID := strings.TrimSpace(msg.TriggerMessageID)
	for hop := 0; hop < evolutionTriggerChainMaxHops && curID != ""; hop++ {
		if seen[curID] {
			return false
		}
		seen[curID] = true
		anc, err := s.store.GetMessage(ctx, curID)
		if err != nil {
			return true
		}
		tp, ok := s.evolutionTopicCached(ctx, cache, anc.TopicID)
		if !ok {
			return true
		}
		if store.IsFriendTopicExternalKey(tp.ExternalKey) || store.IsGroupTopicExternalKey(tp.ExternalKey) {
			return false
		}
		if anc.EventMeta != nil || anc.ScheduleMeta != nil || anc.SenderType == store.SenderEvent || anc.SenderType == store.SenderSchedule {
			return false
		}
		curID = strings.TrimSpace(anc.TriggerMessageID)
	}
	return true
}

func (s *Server) evolutionTriggerEvidence(ctx context.Context, cache map[string]store.Topic, tp store.Topic, sourceMsgID string, organizeActive bool, organizeIDs map[string]bool, since, now time.Time) (evolutionEvidence, bool) {
	curID := strings.TrimSpace(sourceMsgID)
	if curID == "" {
		return evolutionEvidence{}, false
	}
	seen := map[string]bool{}
	for hop := 0; hop <= evolutionTriggerChainMaxHops; hop++ {
		if curID == "" || seen[curID] {
			return evolutionEvidence{}, false
		}
		seen[curID] = true
		msg, err := s.store.GetMessage(ctx, curID)
		if err != nil || msg.TopicID != tp.ID {
			return evolutionEvidence{}, false
		}
		if !s.evolutionTriggerChainClean(ctx, cache, msg) {
			return evolutionEvidence{}, false
		}
		switch msg.SenderType {
		case store.SenderAgent:
			// Follow the agent chain until the originating user message or settled receipt.
		case store.SenderUser, store.SenderSystem:
			if s.evolutionMessageTrusted(ctx, cache, msg, organizeActive, organizeIDs, since, now) {
				return evolutionEvidence{TopicID: msg.TopicID, MessageID: msg.ID}, true
			}
			return evolutionEvidence{}, false
		default:
			return evolutionEvidence{}, false
		}
		curID = strings.TrimSpace(msg.TriggerMessageID)
	}
	return evolutionEvidence{}, false
}
