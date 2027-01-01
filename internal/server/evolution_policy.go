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

// decideEvolutionApprovalCreate routes living-memory and member-profile writes:
// - Untrusted/polluted/out-of-scope sources are always rejected with 403 (never carded).
// - Open targets auto-apply silently with ledger + snapshot rollback.
// - Protected targets (locked, pinned/existing summary, or memory delete):
//   - background companion organize passes stay silent and skip with 423 (zero interruption);
//   - direct interactive chat turns create a single expected human authorization card.
func (s *Server) decideEvolutionApprovalCreate(ctx context.Context, tp store.Topic, record *store.Approval) (engine.ApprovalCreateDecision, error) {
	payload, err := parseEvolutionPayload(record.PayloadJSON)
	if err != nil {
		return engine.ApprovalCreateCard, evolutionReject(http.StatusBadRequest, "evolution_invalid_payload", "进化提案载荷格式无效")
	}
	var state evolutionTargetState
	if payload.Create {
		if _, err := s.companionMgr(); err != nil {
			if errors.Is(err, errCompanionNotConfigured) {
				return engine.ApprovalCreateCard, evolutionReject(http.StatusInternalServerError, "companion_unconfigured", err.Error())
			}
			return engine.ApprovalCreateCard, evolutionReject(http.StatusBadRequest, "evolution_target_invalid", err.Error())
		}
	} else {
		state, err = s.readEvolutionTarget(ctx, payload.TargetType, payload.TargetID, payload.Field)
		if err != nil {
			if errors.Is(err, store.ErrNotFound) {
				return engine.ApprovalCreateCard, evolutionReject(http.StatusConflict, "evolution_target_missing", "提案目标已不存在")
			}
			if errors.Is(err, errCompanionNotConfigured) {
				return engine.ApprovalCreateCard, evolutionReject(http.StatusInternalServerError, "companion_unconfigured", err.Error())
			}
			return engine.ApprovalCreateCard, evolutionReject(http.StatusBadRequest, "evolution_target_invalid", err.Error())
		}
	}
	if store.IsExternalContextTopicKey(tp.ExternalKey) {
		return engine.ApprovalCreateCard, evolutionReject(http.StatusForbidden, "evolution_evidence_untrusted", "好友或群聊话题不参与自动进化，已跳过")
	}
	organizeIDs, since, organizeActive := s.evolutionBackgroundOrganizeScope(tp, record)
	if err := s.evolutionCleanEvidence(ctx, tp, record, &payload, organizeActive, organizeIDs, since); err != nil {
		return engine.ApprovalCreateCard, err
	}
	for field := range payload.Changes {
		state.Pinned = state.Pinned || state.Profile.ProtectedField(field)
	}
	if payload.Create || payload.Delete || state.Locked || state.Pinned {
		// Explicit evidence cannot turn a receipt or a background pass into a user turn.
		source, trusted := s.evolutionTriggerEvidence(ctx, map[string]store.Topic{tp.ID: tp}, tp, record.SourceMessageID, organizeActive, organizeIDs, since, time.Now().UTC())
		if !organizeActive && trusted && source.SenderType == store.SenderUser {
			return engine.ApprovalCreateCard, nil
		}
		switch {
		case payload.Create:
			return engine.ApprovalCreateCard, evolutionReject(http.StatusLocked, "evolution_create_forbidden", "后台整理禁止新建活记忆，已跳过")
		case payload.Delete:
			return engine.ApprovalCreateCard, evolutionReject(http.StatusLocked, "evolution_delete_forbidden", "后台整理禁止删除活记忆，已跳过")
		case state.Locked:
			return engine.ApprovalCreateCard, evolutionReject(http.StatusLocked, "evolution_locked", "目标已锁定，后台整理已跳过")
		default:
			return engine.ApprovalCreateCard, evolutionReject(http.StatusLocked, "evolution_pinned", "目标已固定或已有分工，后台整理已跳过")
		}
	}
	return engine.ApprovalCreateSilent, nil
}

// evolutionBackgroundOrganizeScope distinguishes silent background organizer passes
// from interactive user chat in the companion topic (which carries a SourceMessageID).
func (s *Server) evolutionBackgroundOrganizeScope(tp store.Topic, record *store.Approval) (map[string]bool, time.Time, bool) {
	if tp.ExternalKey != store.CompanionTopicExternalKey || strings.TrimSpace(record.SourceMessageID) != "" {
		return nil, time.Time{}, false
	}
	if mgr := s.loadedCompanionMgr(); mgr != nil {
		if ids, wm, active := mgr.ActiveOrganizeScope(); active {
			return ids, wm, true
		}
	}
	return nil, time.Time{}, false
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

// evolutionCleanEvidence rejects the whole proposal when any evidence entry is
// untrusted, polluted, missing, or outside scope. It falls back to tracing
// sourceMessageId when the caller did not supply explicit evidence.
func (s *Server) evolutionCleanEvidence(ctx context.Context, tp store.Topic, record *store.Approval, p *evolutionPayload, organizeActive bool, organizeIDs map[string]bool, since time.Time) error {
	cache := map[string]store.Topic{tp.ID: tp}
	now := time.Now().UTC()
	if srcID := strings.TrimSpace(record.SourceMessageID); srcID != "" {
		if !s.evolutionSourceTurnClean(ctx, cache, tp, srcID) {
			return evolutionReject(http.StatusForbidden, "evolution_evidence_untrusted", "提案发起回合来源不可信，已跳过自动更新")
		}
	}
	if len(p.Evidence) > 0 {
		cleaned := make([]evolutionEvidence, 0, len(p.Evidence))
		seen := map[string]bool{}
		for _, ev := range p.Evidence {
			ev.TopicID, ev.MessageID = strings.TrimSpace(ev.TopicID), strings.TrimSpace(ev.MessageID)
			if ev.MessageID == "" {
				return evolutionReject(http.StatusForbidden, "evolution_evidence_untrusted", "证据条目缺少消息引用，已跳过自动更新")
			}
			if seen[ev.MessageID] {
				continue
			}
			msg, err := s.store.GetMessage(ctx, ev.MessageID)
			if err != nil {
				return evolutionReject(http.StatusForbidden, "evolution_evidence_untrusted", "证据消息不存在或不可读，已跳过自动更新")
			}
			if ev.TopicID != "" && ev.TopicID != msg.TopicID {
				return evolutionReject(http.StatusForbidden, "evolution_evidence_untrusted", "证据话题与消息不匹配，已跳过自动更新")
			}
			if organizeActive && !organizeIDs[msg.ID] {
				return evolutionReject(http.StatusForbidden, "evolution_evidence_untrusted", "证据不在本轮整理范围内，已跳过自动更新")
			}
			if !s.evolutionMessageTrusted(ctx, cache, msg, organizeActive, organizeIDs, since, now) {
				return evolutionReject(http.StatusForbidden, "evolution_evidence_untrusted", "证据包含不可信或外部污染来源，已跳过自动更新")
			}
			seen[msg.ID] = true
			cleaned = append(cleaned, evolutionEvidence{TopicID: msg.TopicID, MessageID: msg.ID})
		}
		p.Evidence = cleaned
		return rewriteEvolutionRecordPayload(record, p)
	}
	ev, ok := s.evolutionTriggerEvidence(ctx, cache, tp, record.SourceMessageID, organizeActive, organizeIDs, since, now)
	if !ok {
		return evolutionReject(http.StatusForbidden, "evolution_evidence_untrusted", "缺少本轮公开协作的有效依据，已跳过自动更新")
	}
	p.Evidence = []evolutionEvidence{{TopicID: ev.TopicID, MessageID: ev.ID}}
	return rewriteEvolutionRecordPayload(record, p)
}

// evolutionSourceTurnClean verifies the originating turn message of a proposal
// exists in the current topic and is free of event/schedule pollution.
func (s *Server) evolutionSourceTurnClean(ctx context.Context, cache map[string]store.Topic, tp store.Topic, sourceMsgID string) bool {
	msg, err := s.store.GetMessage(ctx, sourceMsgID)
	if err != nil || msg.TopicID != tp.ID {
		return false
	}
	if (msg.Channel != "" && msg.Channel != store.ChannelPublic) || msg.EventMeta != nil || msg.ScheduleMeta != nil ||
		msg.SenderType == store.SenderEvent || msg.SenderType == store.SenderSchedule ||
		store.IsProactiveCompanionMessage(msg) {
		return false
	}
	return s.evolutionTriggerChainClean(ctx, cache, msg)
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
	if !ok || store.IsExternalContextTopicKey(tp.ExternalKey) {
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
			return false
		}
		tp, ok := s.evolutionTopicCached(ctx, cache, anc.TopicID)
		if !ok {
			return false
		}
		if store.IsExternalContextTopicKey(tp.ExternalKey) {
			return false
		}
		if anc.EventMeta != nil || anc.ScheduleMeta != nil || anc.SenderType == store.SenderEvent || anc.SenderType == store.SenderSchedule ||
			store.IsProactiveCompanionMessage(anc) {
			return false
		}
		curID = strings.TrimSpace(anc.TriggerMessageID)
	}
	return true
}

func (s *Server) evolutionTriggerEvidence(ctx context.Context, cache map[string]store.Topic, tp store.Topic, sourceMsgID string, organizeActive bool, organizeIDs map[string]bool, since, now time.Time) (store.Message, bool) {
	curID := strings.TrimSpace(sourceMsgID)
	if curID == "" {
		return store.Message{}, false
	}
	seen := map[string]bool{}
	for hop := 0; hop <= evolutionTriggerChainMaxHops; hop++ {
		if curID == "" || seen[curID] {
			return store.Message{}, false
		}
		seen[curID] = true
		msg, err := s.store.GetMessage(ctx, curID)
		if err != nil || msg.TopicID != tp.ID {
			return store.Message{}, false
		}
		if !s.evolutionTriggerChainClean(ctx, cache, msg) {
			return store.Message{}, false
		}
		switch msg.SenderType {
		case store.SenderAgent:
			// Follow the agent chain until the originating user message or settled receipt.
		case store.SenderUser, store.SenderSystem:
			if s.evolutionMessageTrusted(ctx, cache, msg, organizeActive, organizeIDs, since, now) {
				return msg, true
			}
			return store.Message{}, false
		default:
			return store.Message{}, false
		}
		curID = strings.TrimSpace(msg.TriggerMessageID)
	}
	return store.Message{}, false
}
