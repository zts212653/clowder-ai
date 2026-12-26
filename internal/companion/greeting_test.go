package companion

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestDraftGreetingLifecycleAndExpiry(t *testing.T) {
	t.Parallel()
	tmp := t.TempDir()
	st, err := store.OpenTest(filepath.Join(tmp, "clowder.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "antigravity", Name: "banban", DisplayName: "斑斑", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatalf("create banban: %v", err)
	}
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "codex", Name: "yanyan", DisplayName: "砚砚", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatalf("create yanyan: %v", err)
	}

	now := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	mgr := NewManager(filepath.Join(tmp, "companion"), st, nil, nil)
	mgr.nowFn = func() time.Time { return now }

	// Rejects empty, multiline, over-limit, invalid TTL, and excessive TTL.
	badCases := []SetGreetingInput{
		{Text: "   "},
		{Text: "第一行\n第二行"},
		{Text: strings.Repeat("猫", MaxGreetingRunes+1)},
		{Text: "正常短句", TTL: "tomorrow"},
		{Text: "正常短句", TTL: "8d"},
		{Text: "正常短句", TTL: now.Add(-time.Hour).Format(time.RFC3339)},
	}
	for _, tc := range badCases {
		if _, err := mgr.SetGreeting(ctx, tc); err == nil {
			t.Errorf("SetGreeting(%+v) expected error, got nil", tc)
		}
	}

	// Default TTL (12h) and explicit agent attribution.
	snap, err := mgr.SetGreeting(ctx, SetGreetingInput{
		Text:    "回归门禁全绿了，接下来盘哪块？",
		AgentID: "codex",
	})
	if err != nil {
		t.Fatalf("SetGreeting valid: %v", err)
	}
	if snap.Config.Greeting == nil {
		t.Fatalf("expected active greeting in snapshot")
	}
	if snap.Config.Greeting.Text != "回归门禁全绿了，接下来盘哪块？" {
		t.Fatalf("unexpected greeting text: %q", snap.Config.Greeting.Text)
	}
	if snap.Config.Greeting.AgentID != "codex" || snap.Config.Greeting.AgentName != "砚砚" {
		t.Fatalf("unexpected attribution: %+v", snap.Config.Greeting)
	}
	wantExp := now.Add(DefaultGreetingTTLHours * time.Hour).Format(time.RFC3339)
	if snap.Config.Greeting.ExpiresAt != wantExp {
		t.Fatalf("expiresAt = %q, want %q", snap.Config.Greeting.ExpiresAt, wantExp)
	}

	// Organizer prompt includes current active greeting and CLI guidance.
	sysZh, usrZh := buildOrganizerPrompts(now.Add(2*time.Hour), i18n.LocaleZhCN, snap.Config, snap.Memories, snap.Loops, nil, nil, nil, store.CommonsLessonsSnapshot{})
	if !strings.Contains(sysZh, "companion greeting set") || !strings.Contains(usrZh, "回归门禁全绿了，接下来盘哪块？") {
		t.Fatalf("expected zh organizer prompt to include greeting command and active greeting")
	}
	sysEn, usrEn := buildOrganizerPrompts(now.Add(2*time.Hour), i18n.LocaleEn, snap.Config, snap.Memories, snap.Loops, nil, nil, nil, store.CommonsLessonsSnapshot{})
	if !strings.Contains(sysEn, "companion greeting set") || !strings.Contains(usrEn, "回归门禁全绿了，接下来盘哪块？") {
		t.Fatalf("expected en organizer prompt to include greeting command and active greeting")
	}

	// Deleting the authoring agent clears agentId while preserving agentName.
	if err := mgr.HandleAgentDeleted(ctx, "codex"); err != nil {
		t.Fatalf("HandleAgentDeleted: %v", err)
	}
	afterDel, err := mgr.Snapshot(ctx)
	if err != nil {
		t.Fatalf("Snapshot after delete: %v", err)
	}
	if afterDel.Config.Greeting == nil || afterDel.Config.Greeting.AgentID != "" || afterDel.Config.Greeting.AgentName != "砚砚" {
		t.Fatalf("expected agentId cleared & agentName preserved after delete, got %+v", afterDel.Config.Greeting)
	}

	// Custom shorter TTL expires cleanly in Snapshot without failing.
	if _, err := mgr.SetGreeting(ctx, SetGreetingInput{
		Text: "刚发完 beta.5，要不要把尾巴清了？",
		TTL:  "2h",
	}); err != nil {
		t.Fatalf("SetGreeting 2h: %v", err)
	}
	now = now.Add(2*time.Hour + time.Minute)
	expiredSnap, err := mgr.Snapshot(ctx)
	if err != nil {
		t.Fatalf("Snapshot after expiry: %v", err)
	}
	if expiredSnap.Config.Greeting != nil {
		t.Fatalf("expected expired greeting to be hidden in snapshot, got %+v", expiredSnap.Config.Greeting)
	}

	// Set again and explicitly clear.
	if _, err := mgr.SetGreeting(ctx, SetGreetingInput{Text: "先来杯咖啡再开一桌？"}); err != nil {
		t.Fatalf("SetGreeting before clear: %v", err)
	}
	cleared, err := mgr.ClearGreeting(ctx)
	if err != nil {
		t.Fatalf("ClearGreeting: %v", err)
	}
	if cleared.Config.Greeting != nil {
		t.Fatalf("expected nil greeting after ClearGreeting, got %+v", cleared.Config.Greeting)
	}
}

func TestDraftGreetingUsesResolvedStyleDisplayName(t *testing.T) {
	t.Parallel()
	tmp := t.TempDir()
	st, err := store.OpenTest(filepath.Join(tmp, "clowder.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "antigravity", Name: "antigravity", DisplayName: "Antigravity", Adapter: "antigravity", Available: true,
	}); err != nil {
		t.Fatalf("create antigravity: %v", err)
	}
	if err := st.SetUIStyle(ctx, store.UIStyleCatCafe); err != nil {
		t.Fatalf("set ui_style: %v", err)
	}
	if err := st.SetLocalePref(ctx, i18n.LocalePref(i18n.LocaleZhCN)); err != nil {
		t.Fatalf("set locale: %v", err)
	}

	mgr := NewManager(filepath.Join(tmp, "companion"), st, nil, nil)
	snap, err := mgr.SetGreeting(ctx, SetGreetingInput{
		Text:    "测试猫咖花名解析",
		AgentID: "antigravity",
	})
	if err != nil {
		t.Fatalf("SetGreeting: %v", err)
	}
	if snap.Config.Greeting == nil || snap.Config.Greeting.AgentName != "斑斑" {
		t.Fatalf("expected resolved catcafe name 斑斑, got %+v", snap.Config.Greeting)
	}
}
