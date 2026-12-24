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
				emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "existing"})
				if fail {
					emit(runtime.Event{Kind: runtime.EventError, Err: "invalid request"})
					return
				}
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
