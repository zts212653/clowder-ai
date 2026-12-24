package companion

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestMain(m *testing.M) {
	restore := i18n.SetHostLocaleForTest(i18n.LocaleZhCN)
	code := m.Run()
	restore()
	os.Exit(code)
}

func TestParseDueAtStructuredAndRejectsInvalid(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 19, 10, 0, 0, 0, time.UTC)

	// RFC3339 timestamp.
	wantISO := time.Date(2026, 12, 20, 15, 0, 0, 0, time.UTC)
	gotISO, err := ParseDueAt(now, "2026-12-20T15:00:00Z")
	if err != nil || !gotISO.Equal(wantISO) {
		t.Fatalf("ParseDueAt(RFC3339) = (%v, %v), want %v", gotISO, err, wantISO)
	}

	// Machine-readable relative offsets (exact, locale-independent).
	cases := []struct {
		raw  string
		want time.Time
	}{
		{"30m", now.Add(30 * time.Minute)},
		{"2h", now.Add(2 * time.Hour)},
		{"1d", now.Add(24 * time.Hour)},
		{"12d", now.Add(12 * 24 * time.Hour)},
		{"2w", now.Add(14 * 24 * time.Hour)},
	}
	for _, tc := range cases {
		got, err := ParseDueAt(now, tc.raw)
		if err != nil || !got.Equal(tc.want) {
			t.Errorf("ParseDueAt(%q) = (%v, %v), want %v", tc.raw, got, err, tc.want)
		}
	}

	// Natural-language phrases and malformed inputs must be strictly rejected.
	for _, bad := range []string{"", "tomorrow afternoon", "in 12 days", "明天上午", "0d", "-2h", "not-a-date"} {
		if _, err := ParseDueAt(now, bad); err == nil {
			t.Errorf("ParseDueAt(%q) expected error, got nil", bad)
		}
	}

	// CreateLoop and UpdateLoop must reject invalid dueAt rather than silently saving un-triggerable timestamps.
	ctx := context.Background()
	dir := t.TempDir()
	mgr := NewManager(filepath.Join(dir, "companion"), nil, nil, nil)
	mgr.nowFn = func() time.Time { return now }

	if _, err := mgr.CreateLoop(ctx, CreateLoopInput{Title: "bad", DueAt: "not-a-timestamp"}); err == nil {
		t.Fatal("expected CreateLoop to reject malformed dueAt")
	}
	lp, err := mgr.CreateLoop(ctx, CreateLoopInput{Title: "valid", DueAt: "12d"})
	if err != nil {
		t.Fatalf("CreateLoop(12d) failed: %v", err)
	}
	if lp.DueAt != now.Add(12*24*time.Hour).Format(time.RFC3339) {
		t.Fatalf("unexpected CreateLoop(12d) dueAt: %q", lp.DueAt)
	}
	badDue := "tomorrow afternoon"
	if _, err := mgr.UpdateLoop(ctx, lp.ID, UpdateLoopInput{DueAt: &badDue}); err == nil {
		t.Fatal("expected UpdateLoop to reject non-structured dueAt")
	}
	emptyDue := ""
	if _, err := mgr.UpdateLoop(ctx, lp.ID, UpdateLoopInput{DueAt: &emptyDue}); err == nil {
		t.Fatal("expected UpdateLoop to reject empty dueAt without clearing existing schedule")
	}
}

func TestCompanionLocaleSwitchPreservesHistoryAndLocalizesPresetsNonDestructively(t *testing.T) {
	restoreHost := i18n.SetHostLocaleForTest(i18n.LocaleZhCN)
	defer restoreHost()

	ctx := context.Background()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "companion-i18n.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "antigravity", Name: "Antigravity", DisplayName: "Antigravity", Adapter: "antigravity", Available: true,
	}); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(filepath.Join(dir, "companion"), st, nil, nil)
	snapZh, err := mgr.EnsureReady(ctx)
	if err != nil {
		t.Fatal(err)
	}
	origTopic, err := st.GetTopic(ctx, snapZh.Config.TopicID)
	if err != nil {
		t.Fatal(err)
	}
	if origTopic.Title != "伙伴" {
		t.Fatalf("expected initial zh companion topic title 伙伴, got %q", origTopic.Title)
	}

	// Edit one preset's title and content; leave another preset untouched.
	customTitle := "我的专属画像"
	customContent := "保留这段中文历史记忆"
	if _, err := mgr.UpdateMemory(ctx, "persona", UpdateMemoryInput{
		Title:   &customTitle,
		Content: &customContent,
	}); err != nil {
		t.Fatal(err)
	}

	// Switch instance locale to English.
	if err := st.SetLocalePref(ctx, i18n.PrefEn); err != nil {
		t.Fatal(err)
	}

	// EnsureReady MUST NOT overwrite the existing daily topic title in DB.
	snapEn, err := mgr.EnsureReady(ctx)
	if err != nil {
		t.Fatal(err)
	}
	afterTopic, err := st.GetTopic(ctx, snapEn.Config.TopicID)
	if err != nil {
		t.Fatal(err)
	}
	if afterTopic.Title != "伙伴" {
		t.Fatalf("switching locale must not rewrite existing companion topic title, got %q", afterTopic.Title)
	}

	// Snapshot localizes untouched preset titles ("projects" -> "Active Projects & Views")
	// while keeping user-edited title & content verbatim.
	byID := map[string]Memory{}
	for _, m := range snapEn.Memories {
		byID[m.ID] = m
	}
	if byID["projects"].Title != "Active Projects & Views" {
		t.Fatalf("expected untouched preset projects title localized to English, got %q", byID["projects"].Title)
	}
	if byID["persona"].Title != customTitle || byID["persona"].Content != customContent {
		t.Fatalf("expected user-edited memory title & content preserved, got %+v", byID["persona"])
	}
}

func TestNormalizeLegacyDailyTopicTitle(t *testing.T) {
	t.Parallel()
	cases := []struct {
		in      string
		want    string
		changed bool
	}{
		{in: "斑斑 · 日常", want: "伙伴", changed: true},
		{in: "DeepSeek RD opencode · 日常", want: "伙伴", changed: true},
		{in: "主猫 · 日常", want: "伙伴", changed: true},
		{in: "日常", want: "伙伴", changed: true},
		{in: "Banban · Daily", want: "Companion", changed: true},
		{in: "DeepSeek RD opencode · Daily", want: "Companion", changed: true},
		{in: "Main Cat · Daily", want: "Companion", changed: true},
		{in: "Daily", want: "Companion", changed: true},
		{in: "伙伴", want: "伙伴", changed: false},
		{in: "Companion", want: "Companion", changed: false},
		{in: " · 日常", want: " · 日常", changed: false},
		{in: " · Daily", want: " · Daily", changed: false},
		{in: "我的日常记录", want: "我的日常记录", changed: false},
		{in: "茶水间", want: "茶水间", changed: false},
		{in: "Daily Notes", want: "Daily Notes", changed: false},
	}
	for _, tc := range cases {
		got, changed := normalizeLegacyDailyTopicTitle(tc.in)
		if got != tc.want || changed != tc.changed {
			t.Fatalf("normalizeLegacyDailyTopicTitle(%q) = (%q, %v), want (%q, %v)", tc.in, got, changed, tc.want, tc.changed)
		}
	}
}

func TestEnsureDailyTopicNormalizesLegacyTitlesIdempotentlyAndPreservesCustom(t *testing.T) {
	ctx := context.Background()

	for _, tc := range []struct {
		name      string
		legacyTit string
		wantTit   string
		locale    i18n.Locale
		pref      i18n.LocalePref
		agentName string
	}{
		{
			name:      "legacy zh suffixed title normalizes to 伙伴 even under en locale",
			legacyTit: "DeepSeek RD opencode · 日常",
			wantTit:   "伙伴",
			locale:    i18n.LocaleEn,
			pref:      i18n.PrefEn,
			agentName: "DeepSeek RD opencode",
		},
		{
			name:      "v2.0.41 pure 日常 title normalizes to 伙伴 even under en locale",
			legacyTit: "日常",
			wantTit:   "伙伴",
			locale:    i18n.LocaleEn,
			pref:      i18n.PrefEn,
			agentName: "斑斑",
		},
		{
			name:      "legacy en suffixed title normalizes to Companion even under zh locale",
			legacyTit: "Codex · Daily",
			wantTit:   "Companion",
			locale:    i18n.LocaleZhCN,
			pref:      i18n.PrefZhCN,
			agentName: "Codex",
		},
		{
			name:      "v2.0.41 pure Daily title normalizes to Companion even under zh locale",
			legacyTit: "Daily",
			wantTit:   "Companion",
			locale:    i18n.LocaleZhCN,
			pref:      i18n.PrefZhCN,
			agentName: "Codex",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			restoreHost := i18n.SetHostLocaleForTest(tc.locale)
			defer restoreHost()

			dir := t.TempDir()
			st, err := store.Open(filepath.Join(dir, "legacy.db"))
			if err != nil {
				t.Fatal(err)
			}
			defer st.Close()
			if err := st.SetLocalePref(ctx, tc.pref); err != nil {
				t.Fatal(err)
			}
			if _, err := st.CreateAgent(ctx, store.Agent{
				ID: "antigravity", Name: "Antigravity", DisplayName: tc.agentName, Adapter: "antigravity", Available: true,
			}); err != nil {
				t.Fatal(err)
			}
			legacy, err := st.CreateTopic(ctx, store.Topic{
				Title:             tc.legacyTit,
				TitleSource:       "user",
				Status:            store.TopicIdle,
				Pinned:            true,
				LeadAgentID:       "antigravity",
				PreferredAgentIDs: []string{"antigravity"},
				ExternalKey:       store.CompanionTopicExternalKey,
			}, nil)
			if err != nil {
				t.Fatal(err)
			}

			mgr := NewManager(filepath.Join(dir, "companion"), st, nil, nil)
			snap1, err := mgr.EnsureReady(ctx)
			if err != nil {
				t.Fatal(err)
			}
			tp1, err := st.GetTopic(ctx, snap1.Config.TopicID)
			if err != nil {
				t.Fatal(err)
			}
			if tp1.ID != legacy.ID || tp1.Title != tc.wantTit {
				t.Fatalf("expected %q normalized to %q (preserving original language), got id=%q title=%q", tc.legacyTit, tc.wantTit, tp1.ID, tp1.Title)
			}

			// Idempotent on repeated EnsureReady calls.
			if _, err := mgr.EnsureReady(ctx); err != nil {
				t.Fatal(err)
			}
			tp2, err := st.GetTopic(ctx, legacy.ID)
			if err != nil {
				t.Fatal(err)
			}
			if tp2.Title != tc.wantTit {
				t.Fatalf("expected idempotent %q title on repeated EnsureReady, got %q", tc.wantTit, tp2.Title)
			}
		})
	}

	t.Run("manual titles including legacy-like values survive EnsureReady, main cat switch, and agent rename", func(t *testing.T) {
		for _, tc := range []struct {
			name  string
			title string
		}{
			{name: "custom plain title", title: "我的茶水间"},
			{name: "manual pure 日常 title", title: "日常"},
			{name: "manual pure Daily title", title: "Daily"},
			{name: "manual title with zh suffix", title: "项目 · 日常"},
			{name: "manual title with en suffix", title: "Family · Daily"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				restoreHost := i18n.SetHostLocaleForTest(i18n.LocaleZhCN)
				defer restoreHost()

				dir := t.TempDir()
				st, err := store.Open(filepath.Join(dir, "manual-title.db"))
				if err != nil {
					t.Fatal(err)
				}
				defer st.Close()
				for _, a := range []store.Agent{
					{ID: "antigravity", Name: "Antigravity", DisplayName: "斑斑", Adapter: "antigravity", Available: true},
					{ID: "codex", Name: "Codex", DisplayName: "砚砚", Adapter: "codex", Available: true},
				} {
					if _, err := st.CreateAgent(ctx, a); err != nil {
						t.Fatal(err)
					}
				}
				custom, err := st.CreateTopic(ctx, store.Topic{
					Title:             tc.title,
					TitleSource:       store.TitleSourceManual,
					Status:            store.TopicIdle,
					Pinned:            true,
					LeadAgentID:       "antigravity",
					PreferredAgentIDs: []string{"antigravity"},
					ExternalKey:       store.CompanionTopicExternalKey,
				}, nil)
				if err != nil {
					t.Fatal(err)
				}

				eng := engine.New(st, nil)
				mgr := NewManager(filepath.Join(dir, "companion"), st, eng, nil)
				for i := 0; i < 2; i++ {
					if _, err := mgr.EnsureReady(ctx); err != nil {
						t.Fatal(err)
					}
				}
				tp1, err := st.GetTopic(ctx, custom.ID)
				if err != nil {
					t.Fatal(err)
				}
				if tp1.Title != tc.title || tp1.TitleSource != store.TitleSourceManual {
					t.Fatalf("expected manual title %q preserved after EnsureReady, got title=%q source=%q", tc.title, tp1.Title, tp1.TitleSource)
				}

				nextMain := "codex"
				if _, err := mgr.UpdateConfig(ctx, UpdateConfigInput{MainAgentID: &nextMain}); err != nil {
					t.Fatal(err)
				}
				tp2, err := st.GetTopic(ctx, custom.ID)
				if err != nil {
					t.Fatal(err)
				}
				if tp2.Title != tc.title || tp2.TitleSource != store.TitleSourceManual || tp2.LeadAgentID != "codex" {
					t.Fatalf("expected manual title & source preserved on main cat switch, got title=%q source=%q lead=%q", tp2.Title, tp2.TitleSource, tp2.LeadAgentID)
				}

				// Manual title lock must still block agent rename requests after switching main cat.
				afterAgent, applied, err := eng.SetTopicTitle(ctx, custom.ID, "codex", "Agent 覆盖尝试")
				if err != nil {
					t.Fatalf("SetTopicTitle: %v", err)
				}
				if applied || afterAgent.Title != tc.title || afterAgent.TitleSource != store.TitleSourceManual {
					t.Fatalf("expected agent rename blocked for manual title, got applied=%v title=%q source=%q", applied, afterAgent.Title, afterAgent.TitleSource)
				}
			})
		}
	})

	t.Run("no agents creates pure localized companion title", func(t *testing.T) {
		restoreHost := i18n.SetHostLocaleForTest(i18n.LocaleEn)
		defer restoreHost()

		dir := t.TempDir()
		st, err := store.Open(filepath.Join(dir, "no-agents.db"))
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()
		if err := st.SetLocalePref(ctx, i18n.PrefAuto); err != nil {
			t.Fatal(err)
		}

		mgr := NewManager(filepath.Join(dir, "companion"), st, nil, nil)
		snap, err := mgr.EnsureReady(ctx)
		if err != nil {
			t.Fatal(err)
		}
		tp, err := st.GetTopic(ctx, snap.Config.TopicID)
		if err != nil {
			t.Fatal(err)
		}
		if tp.Title != "Companion" || tp.LeadAgentID != "" {
			t.Fatalf("expected pure Companion title with empty lead when no agents exist, got title=%q lead=%q", tp.Title, tp.LeadAgentID)
		}
	})
}
