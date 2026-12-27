package engine

import (
	"context"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestDynamicContextSnapshot(t *testing.T) {
	t.Parallel()
	a := store.Agent{Name: "A"}
	tp := store.Topic{}
	build := func() contextSnapshot { return BuildDynamicContextSnapshot(a, tp, nil, "memory", "fallback") }
	old := build()
	tp.Title = "renamed"
	a.Profile.UpdatedAt = "later"
	if build().hash != old.hash {
		t.Fatal("volatile fields")
	}
	a.Profile.Personality = "new tone"
	next := build()
	if next.forTurn(old.hash, i18n.LocaleZhCN, runtime.SystemPromptNativeMutable) != "" {
		t.Fatal("duplicate native context")
	}
	d := next.forTurn(old.hash, i18n.LocaleZhCN, "")
	if !strings.Contains(d, "new tone") || strings.Contains(d, "fallback") || next.forTurn("", i18n.LocaleZhCN, "") != "" || next.forTurn(next.hash, i18n.LocaleZhCN, "") != "" {
		t.Fatal(d)
	}
	// Legacy v1 hash migrates silently without dumping unchanged sections.
	if got := next.forTurn("v1:self=deadbeef;lead=0;team=0;mem=0;lib=0", i18n.LocaleZhCN, ""); got != "" {
		t.Fatalf("expected silent v1 migration, got %q", got)
	}

	// Item-level team & memory diff + non-lead privacy parity + topic effort tracking.
	self := store.Agent{ID: "peer", Name: "peer", DisplayName: "小猫", Available: true}
	lead := store.Agent{ID: "lead", Name: "lead", DisplayName: "统筹猫", Adapter: "codex", Model: "m1", Available: true, Profile: store.AgentProfile{Summary: "统筹", Strengths: "LEAD_STR", Cautions: "LEAD_CAU"}}
	other := store.Agent{ID: "other", Name: "other", DisplayName: "队友猫", Adapter: "deepseek", Model: "v3", Available: true, Profile: store.AgentProfile{Summary: "助手", Strengths: "OTHER_STR", Cautions: "OTHER_CAU"}}
	nonLeadTopic := store.Topic{LeadAgentID: "lead", AgentEfforts: map[string]string{"other": "medium"}}
	memOld := "# 关于用户（活记忆）\n说明\n- **人物画像**：不变内容\n- **近期项目**：旧进度\n"
	memNew := "# 关于用户（活记忆）\n说明\n- **人物画像**：不变内容\n- **近期项目**：新进度\n"

	baseSnap := BuildDynamicContextSnapshot(self, nonLeadTopic, []store.Agent{self, lead, other}, memOld, "")
	// Non-lead must not see teammate strengths/cautions when only those change.
	other.Profile.Cautions = "UPDATED_PRIVATE_CAUTION"
	if got := BuildDynamicContextSnapshot(self, nonLeadTopic, []store.Agent{self, lead, other}, memOld, "").forTurn(baseSnap.hash, i18n.LocaleZhCN, ""); got != "" {
		t.Fatalf("non-lead must ignore teammate caution updates, got %q", got)
	}
	// Updating 1 teammate's effort and 1 memory item emits ONLY those changed items.
	nonLeadTopic.AgentEfforts = map[string]string{"other": "high"}
	changedSnap := BuildDynamicContextSnapshot(self, nonLeadTopic, []store.Agent{self, lead, other}, memNew, "")
	diff := changedSnap.forTurn(baseSnap.hash, i18n.LocaleZhCN, "")
	for _, want := range []string{"other | 队友猫", "(high)", "近期项目", "新进度"} {
		if !strings.Contains(diff, want) {
			t.Fatalf("expected %q in incremental diff:\n%s", want, diff)
		}
	}
	for _, omit := range []string{"lead | 统筹猫", "LEAD_STR", "UPDATED_PRIVATE_CAUTION", "人物画像", "不变内容"} {
		if strings.Contains(diff, omit) {
			t.Fatalf("unexpected unchanged/private content %q in diff:\n%s", omit, diff)
		}
	}
	// Removing a teammate emits only the removal note.
	removedDiff := BuildDynamicContextSnapshot(self, nonLeadTopic, []store.Agent{self, lead}, memNew, "").forTurn(changedSnap.hash, i18n.LocaleZhCN, "")
	if !strings.Contains(removedDiff, "other（已不可用/已移除）") || strings.Contains(removedDiff, "lead | 统筹猫") {
		t.Fatalf("unexpected removal diff:\n%s", removedDiff)
	}
}

func TestEngineContextRefresh(t *testing.T) {
	t.Parallel()
	for _, adapter := range []string{"claude", "pi"} {
		t.Run(adapter, func(t *testing.T) {
			ctx := context.Background()
			eng, st := setupTestEngine(t, nil)
			a, err := st.GetAgent(ctx, "claude")
			if err != nil {
				t.Fatal(err)
			}
			a.Adapter = adapter
			if _, err = st.UpdateAgent(ctx, a); err != nil {
				t.Fatal(err)
			}
			tp, err := st.CreateTopic(ctx, store.Topic{Title: "context"}, nil)
			if err != nil {
				t.Fatal(err)
			}
			if err = st.UpsertAgentSession(ctx, store.AgentSession{TopicID: tp.ID, AgentID: a.ID, CLISessionID: "existing"}); err != nil {
				t.Fatal(err)
			}
			eng.SetFallbackInstructionsResolver(func(string) string { return "LIBRARY_SENTINEL" })
			mock := runtime.NewMockRunner()
			eng.runners.Register(adapter, mock)
			var req runtime.RunRequest
			var fail bool
			mock.Handler = func(_ context.Context, r runtime.RunRequest, emit func(runtime.Event)) {
				req = r
				if fail {
					emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "ephemeral-failed"})
					emit(runtime.Event{Kind: runtime.EventError, Err: "invalid request"})
					return
				}
				emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "existing"})
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
			}
			turn := func(want bool) string {
				t.Helper()
				if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude hello"}); err != nil {
					t.Fatal(err)
				}
				eng.Wait()
				if req.SessionID != "existing" || strings.Contains(req.Prompt, "<context_update>") != want || strings.Contains(req.Prompt, "LIBRARY_SENTINEL") {
					t.Fatalf("unexpected prompt %s session %s", req.Prompt, req.SessionID)
				}
				sess, err := st.GetAgentSession(ctx, tp.ID, a.ID)
				if err != nil || sess.LastContextHash == "" {
					t.Fatalf("missing hash: %v", err)
				}
				return sess.LastContextHash
			}
			old := turn(false)
			turn(false)
			tone := "PROFILE_SENTINEL"
			if _, err := st.UpdateAgentProfile(ctx, a.ID, store.AgentProfilePatch{Personality: &tone}); err != nil {
				t.Fatal(err)
			}
			fail = true
			if turn(adapter == "claude") != old {
				t.Fatal("zero progress changed hash")
			}
			fail = false
			if turn(adapter == "claude") == old {
				t.Fatal("successful turn did not commit hash")
			}
			if adapter == "claude" && !strings.Contains(req.Prompt, tone) {
				t.Fatal("missing personality")
			}
			turn(false)
		})
	}
}
