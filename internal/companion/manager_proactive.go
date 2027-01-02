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
	reProactiveMDLoopLink  = regexp.MustCompile(`^\[([^\]]*)\]\(clowder://loop/([^)\s]+)\)$`)
	reProactiveMDTopicLink = regexp.MustCompile(`^\[([^\]]*)\]\(clowder://topic/([^)\s]+)\)$`)
)

func isRawProactiveTopicID(s string) bool {
	return store.IsGeneratedTopicID(strings.ToLower(strings.TrimSpace(s)))
}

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
	return reProactiveLoopID.MatchString(s) || reProactiveMemID.MatchString(s) || isRawProactiveTopicID(s)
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
		if resolved, err := m.store.ResolveTopicID(ctx, id); err == nil {
			id = resolved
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
	case isRawProactiveTopicID(c):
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

	var topicID string
	var msg store.Message
	var gated *SayResult
	if err := m.withLoadedLocked(func() error {
		var mainID string
		topicID, mainID = m.topicAndMainAgentLocked()
		if m.store == nil || topicID == "" {
			return errors.New("companion topic is not ready")
		}

		now := m.nowFn()
		today := now.In(time.Local).Format("2006-01-02")
		sentToday := m.cfg.ProactiveSentToday
		if m.cfg.ProactiveDay != today {
			sentToday = 0
		}
		if m.cfg.MaxProactivePerDay > 0 && sentToday >= m.cfg.MaxProactivePerDay {
			reason := fmt.Sprintf("今日主动开口已达上限（%d/%d）", sentToday, m.cfg.MaxProactivePerDay)
			gated = &SayResult{Sent: false, Gated: true, GateReason: reason}
			return nil
		}
		if m.cfg.ProactiveCooldownHours > 0 && m.cfg.LastProactiveAt != "" {
			if prev, err := time.Parse(time.RFC3339, m.cfg.LastProactiveAt); err == nil {
				cooldown := time.Duration(m.cfg.ProactiveCooldownHours) * time.Hour
				if now.Sub(prev) < cooldown {
					rem := cooldown - now.Sub(prev)
					reason := fmt.Sprintf("距上次主动开口冷却中（剩余约 %d 分钟）", int(rem.Minutes())+1)
					gated = &SayResult{Sent: false, Gated: true, GateReason: reason}
					return nil
				}
			}
		}

		senderName := mainID
		if a, err := m.store.GetResolvedAgent(ctx, mainID); err == nil && a.DisplayName != "" {
			senderName = a.DisplayName
		}
		routingNote := "proactive"
		if c := m.resolveProactiveCue(ctx, cue, m.cloneLoopsLocked(), m.cloneMemoriesLocked()); c != "" {
			routingNote = "proactive:" + c
		}
		created, err := m.store.CreateMessage(ctx, store.Message{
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
			return err
		}
		msg = created
		m.cfg.ProactiveDay = today
		m.cfg.ProactiveSentToday = sentToday + 1
		m.cfg.LastProactiveAt = now.UTC().Format(time.RFC3339)
		m.recordRunProactiveSentLocked()
		return m.saveConfigLocked()
	}); err != nil {
		return SayResult{}, err
	}
	if gated != nil {
		return *gated, nil
	}
	tp, _ := m.store.TouchTopicActivity(ctx, topicID)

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
