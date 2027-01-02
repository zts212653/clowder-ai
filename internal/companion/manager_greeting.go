package companion

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"
)

func activeGreetingAt(g *DraftGreeting, now time.Time) *DraftGreeting {
	if g == nil || strings.TrimSpace(g.Text) == "" {
		return nil
	}
	if expStr := strings.TrimSpace(g.ExpiresAt); expStr != "" {
		if exp, err := time.Parse(time.RFC3339, expStr); err == nil && !exp.After(now) {
			return nil
		}
	}
	cp := *g
	return &cp
}

func validateGreetingText(raw string) (string, error) {
	if strings.ContainsAny(raw, "\r\n") {
		return "", errors.New("问候语须为单行纯文本，不能包含换行")
	}
	text := strings.TrimSpace(raw)
	if text == "" {
		return "", errors.New("问候语不能为空")
	}
	if n := utf8.RuneCountInString(text); n > MaxGreetingRunes {
		return "", fmt.Errorf("问候语超出 %d 字上限（当前 %d 字），请精简后再写", MaxGreetingRunes, n)
	}
	return text, nil
}

func resolveGreetingExpiry(now time.Time, rawTTL string) (time.Time, error) {
	rawTTL = strings.TrimSpace(rawTTL)
	if rawTTL == "" {
		return now.Add(DefaultGreetingTTLHours * time.Hour), nil
	}
	exp, err := ParseDueAt(now, rawTTL)
	if err != nil {
		return time.Time{}, fmt.Errorf("无效的有效期 %q（支持如 6h、12h、1d 或 RFC3339 时间戳）", rawTTL)
	}
	if !exp.After(now) {
		return time.Time{}, errors.New("问候语有效期必须晚于当前时间")
	}
	maxExp := now.Add(MaxGreetingTTLHours * time.Hour)
	if exp.After(maxExp) {
		return time.Time{}, fmt.Errorf("问候语有效期最长不超过 %d 天", MaxGreetingTTLHours/24)
	}
	return exp, nil
}

// SetGreeting stores a custom single-line welcome greeting on the New Topic draft canvas
// with a bounded expiry (default 12h) and broadcasts companion_updated via SSE.
func (m *Manager) SetGreeting(ctx context.Context, in SetGreetingInput) (Snapshot, error) {
	text, err := validateGreetingText(in.Text)
	if err != nil {
		return Snapshot{}, err
	}
	now := m.nowFn()
	expiresAt, err := resolveGreetingExpiry(now, in.TTL)
	if err != nil {
		return Snapshot{}, err
	}

	if _, err := m.EnsureReady(ctx); err != nil {
		return Snapshot{}, err
	}

	agentID := strings.TrimSpace(in.AgentID)
	m.mu.Lock()
	if err := m.loadLocked(); err != nil {
		m.mu.Unlock()
		return Snapshot{}, err
	}
	if agentID == "" {
		_, mainID := m.topicAndMainAgentLocked()
		agentID = strings.TrimSpace(mainID)
	}
	m.mu.Unlock()

	agentName := ""
	if agentID != "" && m.store != nil {
		if a, gErr := m.store.GetResolvedAgent(ctx, agentID); gErr == nil {
			agentName = strings.TrimSpace(a.DisplayName)
			if agentName == "" {
				agentName = strings.TrimSpace(a.Name)
			}
		}
	}
	if agentName == "" {
		agentName = agentID
	}

	greeting := &DraftGreeting{
		Text:      text,
		AgentID:   agentID,
		AgentName: agentName,
		UpdatedAt: now.UTC().Truncate(time.Second).Format(time.RFC3339),
		ExpiresAt: expiresAt.UTC().Truncate(time.Second).Format(time.RFC3339),
	}

	m.mu.Lock()
	if err := m.loadLocked(); err != nil {
		m.mu.Unlock()
		return Snapshot{}, err
	}
	m.cfg.Greeting = greeting
	saveErr := m.saveConfigLocked()
	m.mu.Unlock()
	if saveErr != nil {
		return Snapshot{}, saveErr
	}

	m.publishUpdated(ctx)
	return m.Snapshot(ctx)
}

func (m *Manager) clearGreetingForAgentLocked(agentID string) bool {
	if m.cfg.Greeting != nil && m.cfg.Greeting.AgentID == agentID {
		m.cfg.Greeting.AgentID = ""
		return true
	}
	return false
}

// ClearGreeting removes any active custom New Topic draft greeting so the UI falls back
// to the default static heading, and broadcasts companion_updated via SSE.
func (m *Manager) ClearGreeting(ctx context.Context) (Snapshot, error) {
	if _, err := m.EnsureReady(ctx); err != nil {
		return Snapshot{}, err
	}
	m.mu.Lock()
	if err := m.loadLocked(); err != nil {
		m.mu.Unlock()
		return Snapshot{}, err
	}
	changed := m.cfg.Greeting != nil
	m.cfg.Greeting = nil
	var saveErr error
	if changed {
		saveErr = m.saveConfigLocked()
	}
	m.mu.Unlock()
	if saveErr != nil {
		return Snapshot{}, saveErr
	}
	if changed {
		m.publishUpdated(ctx)
	}
	return m.Snapshot(ctx)
}
