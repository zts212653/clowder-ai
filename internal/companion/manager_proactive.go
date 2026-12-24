package companion

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

var (
	reProactiveLoopID      = regexp.MustCompile(`^loop_[0-9a-fA-F]{4,}$`)
	reProactiveMemID       = regexp.MustCompile(`^mem_[0-9a-fA-F]{4,}$`)
	reProactiveUUID        = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
	reProactiveMDLoopLink  = regexp.MustCompile(`^\[([^\]]*)\]\(clowder://loop/([^)\s]+)\)$`)
	reProactiveMDTopicLink = regexp.MustCompile(`^\[([^\]]*)\]\(clowder://topic/([^)\s]+)\)$`)
)

func isInternalProactiveID(s string) bool {
	s = strings.TrimSpace(s)
	if s == "" {
		return false
	}
	lower := strings.ToLower(s)
	if strings.HasPrefix(lower, "clowder://loop/") ||
		strings.HasPrefix(lower, "clowder://topic/") ||
		strings.HasPrefix(lower, "loop:") ||
		strings.HasPrefix(lower, "topic:") {
		return true
	}
	return reProactiveLoopID.MatchString(s) || reProactiveMemID.MatchString(s) || reProactiveUUID.MatchString(s)
}

func (m *Manager) resolveProactiveCue(ctx context.Context, rawCue string, loops []OpenLoop, mems []Memory) string {
	c := strings.TrimSpace(rawCue)
	if c == "" {
		return ""
	}
	lookupLoopTitle := func(id string) string {
		id = strings.TrimSpace(id)
		for _, lp := range loops {
			if lp.ID == id {
				return strings.TrimSpace(lp.Title)
			}
		}
		return ""
	}
	lookupTopicTitle := func(id string) string {
		id = strings.TrimSpace(id)
		if id == "" || m.store == nil {
			return ""
		}
		if tp, err := m.store.GetTopic(ctx, id); err == nil {
			return strings.TrimSpace(tp.Title)
		}
		return ""
	}

	if sub := reProactiveMDLoopLink.FindStringSubmatch(c); len(sub) == 3 {
		if title := lookupLoopTitle(sub[2]); title != "" {
			return title
		}
		label := strings.TrimSpace(sub[1])
		if label != "" && !isInternalProactiveID(label) {
			return label
		}
		return ""
	}
	if sub := reProactiveMDTopicLink.FindStringSubmatch(c); len(sub) == 3 {
		if title := lookupTopicTitle(sub[2]); title != "" {
			return title
		}
		label := strings.TrimSpace(sub[1])
		if label != "" && !isInternalProactiveID(label) {
			return label
		}
		return ""
	}

	lower := strings.ToLower(c)
	switch {
	case strings.HasPrefix(lower, "clowder://loop/"):
		return lookupLoopTitle(c[len("clowder://loop/"):])
	case strings.HasPrefix(lower, "loop:"):
		return lookupLoopTitle(c[len("loop:"):])
	case reProactiveLoopID.MatchString(c):
		return lookupLoopTitle(c)
	case strings.HasPrefix(lower, "clowder://topic/"):
		return lookupTopicTitle(c[len("clowder://topic/"):])
	case strings.HasPrefix(lower, "topic:"):
		return lookupTopicTitle(c[len("topic:"):])
	case reProactiveUUID.MatchString(c):
		return lookupTopicTitle(c)
	}

	for _, mem := range mems {
		if strings.EqualFold(mem.ID, c) {
			title, _ := LocalizedMemoryDisplay(mem, m.resolvedLocale(ctx))
			if title = strings.TrimSpace(title); title != "" {
				return title
			}
			return ""
		}
	}
	if reProactiveMemID.MatchString(c) {
		return ""
	}
	return c
}

type proactiveReservation struct {
	seq uint64
	at  string
	ts  time.Time
}

func (m *Manager) recomputeLastProactiveAtLocked() {
	bestAt := m.proactiveCommittedAt
	bestTS := m.proactiveCommittedTS
	for _, p := range m.proactivePending {
		if bestAt == "" || !p.ts.Before(bestTS) {
			bestAt = p.at
			bestTS = p.ts
		}
	}
	m.cfg.LastProactiveAt = bestAt
}

func (m *Manager) removeProactivePendingLocked(seq uint64) {
	for i, p := range m.proactivePending {
		if p.seq == seq {
			m.proactivePending = append(m.proactivePending[:i], m.proactivePending[i+1:]...)
			return
		}
	}
}

// PostProactiveMessage delivers a proactive short message from the main cat into the daily companion topic,
// enforcing daily cap and cooldown gates.
func (m *Manager) PostProactiveMessage(ctx context.Context, content, cue string) (SayResult, error) {
	content = strings.TrimSpace(content)
	if content == "" {
		return SayResult{}, errors.New("主动消息内容不能为空")
	}
	if err := store.CheckMaxBytes("content", content, store.MaxSchedulePromptBytes); err != nil {
		return SayResult{}, err
	}
	if err := store.CheckMaxRunes("cue", cue, store.MaxTitleRunes); err != nil {
		return SayResult{}, err
	}
	if _, err := m.EnsureReady(ctx); err != nil {
		return SayResult{}, err
	}

	m.mu.Lock()
	if err := m.loadLocked(); err != nil {
		m.mu.Unlock()
		return SayResult{}, err
	}
	topicID := m.cfg.TopicID
	mainID := m.cfg.MainAgentID
	if m.store == nil || topicID == "" {
		m.mu.Unlock()
		return SayResult{}, errors.New("companion topic is not ready")
	}

	now := m.nowFn()
	today := now.In(time.Local).Format("2006-01-02")
	prevDay := m.cfg.ProactiveDay
	prevSent := m.cfg.ProactiveSentToday
	prevLastAt := m.cfg.LastProactiveAt

	if len(m.proactivePending) == 0 {
		m.proactiveCommittedAt = m.cfg.LastProactiveAt
		if parsed, err := time.Parse(time.RFC3339, m.cfg.LastProactiveAt); err == nil {
			m.proactiveCommittedTS = parsed
		} else {
			m.proactiveCommittedTS = time.Time{}
		}
	}

	if m.cfg.ProactiveDay != today {
		m.cfg.ProactiveDay = today
		m.cfg.ProactiveSentToday = 0
	}
	if m.cfg.MaxProactivePerDay > 0 && m.cfg.ProactiveSentToday >= m.cfg.MaxProactivePerDay {
		reason := fmt.Sprintf("今日主动开口已达上限（%d/%d）", m.cfg.ProactiveSentToday, m.cfg.MaxProactivePerDay)
		m.mu.Unlock()
		return SayResult{Sent: false, Gated: true, GateReason: reason}, nil
	}
	if m.cfg.ProactiveCooldownHours > 0 && m.cfg.LastProactiveAt != "" {
		if prev, err := time.Parse(time.RFC3339, m.cfg.LastProactiveAt); err == nil {
			cooldown := time.Duration(m.cfg.ProactiveCooldownHours) * time.Hour
			if now.Sub(prev) < cooldown {
				rem := cooldown - now.Sub(prev)
				reason := fmt.Sprintf("距上次主动开口冷却中（剩余约 %d 分钟）", int(rem.Minutes())+1)
				m.mu.Unlock()
				return SayResult{Sent: false, Gated: true, GateReason: reason}, nil
			}
		}
	}

	// Atomically reserve daily quota and cooldown slot inside the same critical section
	// to prevent concurrent callers from bypassing the gate (TOCTOU).
	reservedTS := now.UTC().Truncate(time.Second)
	reservedAt := reservedTS.Format(time.RFC3339)
	m.proactiveSeq++
	reserveSeq := m.proactiveSeq
	m.proactivePending = append(m.proactivePending, proactiveReservation{
		seq: reserveSeq,
		at:  reservedAt,
		ts:  reservedTS,
	})
	m.cfg.ProactiveDay = today
	m.cfg.ProactiveSentToday++
	m.recomputeLastProactiveAtLocked()
	if err := m.saveConfigLocked(); err != nil {
		m.removeProactivePendingLocked(reserveSeq)
		m.cfg.ProactiveDay = prevDay
		m.cfg.ProactiveSentToday = prevSent
		m.cfg.LastProactiveAt = prevLastAt
		m.mu.Unlock()
		return SayResult{}, err
	}
	loopsSnap := append([]OpenLoop(nil), m.loops...)
	memsSnap := append([]Memory(nil), m.memories...)
	m.mu.Unlock()

	rollbackReservation := func() {
		m.mu.Lock()
		m.removeProactivePendingLocked(reserveSeq)
		if m.cfg.ProactiveDay == today && m.cfg.ProactiveSentToday > 0 {
			m.cfg.ProactiveSentToday--
		}
		m.recomputeLastProactiveAtLocked()
		if m.cfg.ProactiveDay == today && m.cfg.ProactiveSentToday == 0 && len(m.proactivePending) == 0 && prevDay != today {
			m.cfg.ProactiveDay = prevDay
			m.cfg.ProactiveSentToday = prevSent
		}
		_ = m.saveConfigLocked()
		m.mu.Unlock()
	}

	senderName := mainID
	if a, err := m.store.GetAgent(ctx, mainID); err == nil && a.DisplayName != "" {
		senderName = a.DisplayName
	}
	routingNote := "proactive"
	if c := m.resolveProactiveCue(ctx, cue, loopsSnap, memsSnap); c != "" {
		routingNote = "proactive:" + c
	}
	msg, err := m.store.CreateMessage(ctx, store.Message{
		TopicID:     topicID,
		SenderType:  store.SenderAgent,
		SenderName:  senderName,
		AgentID:     mainID,
		Content:     content,
		RoutingNote: routingNote,
		Status:      store.StatusComplete,
		Channel:     store.ChannelPublic,
	})
	if err != nil {
		rollbackReservation()
		return SayResult{}, err
	}
	tp, _ := m.store.TouchTopicActivity(ctx, topicID)

	m.mu.Lock()
	m.removeProactivePendingLocked(reserveSeq)
	if m.proactiveCommittedAt == "" || !reservedTS.Before(m.proactiveCommittedTS) {
		m.proactiveCommittedAt = reservedAt
		m.proactiveCommittedTS = reservedTS
	}
	if m.organizing {
		m.runSentSay = true
	}
	m.mu.Unlock()

	if m.engine != nil {
		m.engine.Broker().Publish(topicID, engine.SSEEvent{Type: "message_created", Data: msg})
		if tp.ID != "" {
			m.engine.Broker().Publish(topicID, engine.SSEEvent{Type: "topic_updated", Data: tp})
			m.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{Type: "topic_updated", Data: tp})
		}
	}
	m.publishUpdated(ctx)

	return SayResult{
		Sent:      true,
		TopicID:   topicID,
		MessageID: msg.ID,
	}, nil
}
