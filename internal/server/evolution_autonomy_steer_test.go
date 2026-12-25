package server

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func waitSteerSSE(t *testing.T, ch <-chan engine.SSEEvent, desc string, match func(engine.SSEEvent) bool) engine.SSEEvent {
	t.Helper()
	timeout := time.After(5 * time.Second)
	for {
		select {
		case ev := <-ch:
			if match(ev) {
				return ev
			}
		case <-timeout:
			t.Fatalf("timed out waiting for %s", desc)
		}
	}
}

func runMidTurnSteerEvolutionCase(t *testing.T, interjection, afterText string, wantSilent bool) (a1ID, a2ID, u1ID, u2ID string, stored store.Approval) {
	t.Helper()
	ctx := context.Background()
	srv, st, eng, mock, _ := newMockTestServer(t,
		store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Aliases: []string{"claude"}, Adapter: "mock", Available: true},
		store.Agent{ID: "member-pe", Name: "member-pe", DisplayName: "Member", Adapter: "mock", Available: true},
	)
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "中途插话证据测试"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	oldValue := "人工旧值"
	seed, err := st.UpdateAgentProfile(ctx, "member-pe", store.AgentProfilePatch{Cautions: &oldValue})
	if err != nil {
		t.Fatalf("seed profile: %v", err)
	}
	release := make(chan struct{})
	var releaseOnce sync.Once
	releaseRunner := func() { releaseOnce.Do(func() { close(release) }) }
	t.Cleanup(releaseRunner)
	mock.SteerHandler = func(runCtx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "steer-" + req.AgentID})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "首段进展"})
		select {
		case <-release:
		case <-runCtx.Done():
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "插话后收尾"})
	}
	evCh, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()

	u1Res, err := eng.PostUserMessage(ctx, engine.PostInput{
		TopicID: tp.ID, SenderName: "用户", Content: "@claude 请先处理发布检查清单并等待补充",
	})
	if err != nil {
		t.Fatalf("post U1: %v", err)
	}
	u1ID = u1Res.Message.ID
	createdA1 := waitSteerSSE(t, evCh, "initial agent message_created", func(ev engine.SSEEvent) bool {
		m, ok := ev.Data.(store.Message)
		return ev.Type == "message_created" && ok && m.TopicID == tp.ID &&
			m.SenderType == store.SenderAgent && m.AgentID == "claude"
	})
	a1ID = createdA1.Data.(store.Message).ID
	waitSteerSSE(t, evCh, "first progress delta for A1", func(ev engine.SSEEvent) bool {
		if ev.Type != "delta" {
			return false
		}
		data, ok := ev.Data.(map[string]any)
		return ok && data["messageId"] == a1ID && data["text"] == "首段进展"
	})
	steerRes, err := eng.PostUserMessage(ctx, engine.PostInput{
		TopicID: tp.ID, SenderName: "用户", Content: interjection,
	})
	if err != nil {
		t.Fatalf("post interjection: %v", err)
	}
	if steerRes.Queued {
		t.Fatalf("expected mid-turn steer, got queued")
	}
	u2ID = steerRes.Message.ID
	createdA2 := waitSteerSSE(t, evCh, "new segment message_created A2", func(ev engine.SSEEvent) bool {
		m, ok := ev.Data.(store.Message)
		return ev.Type == "message_created" && ok && m.TopicID == tp.ID &&
			m.SenderType == store.SenderAgent && m.AgentID == "claude" && m.ID != a1ID
	})
	a2ID = createdA2.Data.(store.Message).ID
	if a2ID == "" || a2ID == a1ID {
		t.Fatalf("new active segment must differ from A1: a1=%s a2=%s", a1ID, a2ID)
	}
	// The runner is still blocked, so the active slot remains busy on A2.
	// Submit with a stale A1 captured from process env to prove the server prefers A2.
	req := map[string]any{
		"topicId": tp.ID, "sourceMessageId": a1ID, "fromAgentId": "claude",
		"kind": store.ApprovalKindAction, "actionType": engine.ActionEvolutionApply,
		"payload": map[string]any{
			"targetType": "profile", "targetId": "member-pe", "field": "cautions",
			"baseVersion": seed.Profile.Version, "afterText": afterText,
		},
	}
	var resp struct {
		ID string `json:"id"`
	}
	doJSON(t, srv.Handler(), http.MethodPost, "/api/v1/approvals", req, http.StatusCreated, &resp, withLocal)
	if resp.ID == "" {
		t.Fatal("approval id missing")
	}
	stored, err = st.GetApproval(ctx, resp.ID)
	if err != nil {
		t.Fatalf("GetApproval: %v", err)
	}
	releaseRunner()
	eng.Wait()
	if stored.SourceMessageID != a2ID {
		t.Fatalf("approval must bind active segment A2=%s, got %s", a2ID, stored.SourceMessageID)
	}
	afterAgent, err := st.GetAgent(ctx, "member-pe")
	if err != nil {
		t.Fatalf("GetAgent: %v", err)
	}
	if wantSilent {
		if stored.Status != store.ApprovalApproved || stored.ExecStatus != store.ApprovalExecSucceeded {
			t.Fatalf("valid interjection should auto-apply: %+v", stored)
		}
		if afterAgent.Profile.Cautions != afterText {
			t.Fatalf("silent update did not apply: %+v", afterAgent.Profile)
		}
		var payload struct {
			Evidence []struct {
				MessageID string `json:"messageId"`
			} `json:"evidence"`
		}
		if err := json.Unmarshal([]byte(stored.PayloadJSON), &payload); err != nil {
			t.Fatalf("decode stored payload: %v", err)
		}
		if len(payload.Evidence) != 1 || payload.Evidence[0].MessageID != u2ID {
			t.Fatalf("persisted evidence must bind U2=%s: %s", u2ID, stored.PayloadJSON)
		}
		if strings.Contains(stored.PayloadJSON, u1ID) {
			t.Fatalf("persisted evidence must not reference old U1=%s: %s", u1ID, stored.PayloadJSON)
		}
	} else {
		if stored.Status != store.ApprovalPending || stored.CardMessageID == "" {
			t.Fatalf("trivial interjection must downgrade to a real approval card: %+v", stored)
		}
		if afterAgent.Profile.Cautions != oldValue {
			t.Fatalf("trivial interjection must not silently mutate profile: %+v", afterAgent.Profile)
		}
	}
	return a1ID, a2ID, u1ID, u2ID, stored
}

func TestEvolutionMidTurnSteerContinueDowngradesToCard(t *testing.T) {
	t.Parallel()
	// Active-agent implicit routing keeps the persisted user text exactly "继续".
	runMidTurnSteerEvolutionCase(t, "继续", "不应自动应用", false)
}

func TestEvolutionMidTurnSteerMentionContinueDowngradesToCard(t *testing.T) {
	t.Parallel()
	runMidTurnSteerEvolutionCase(t, "@claude 继续", "不应自动应用", false)
}

func TestEvolutionMidTurnSteerValidBindsNewInterjection(t *testing.T) {
	t.Parallel()
	interjection := "@claude 请把成员注意改成安全优先不要跳过审查"
	runMidTurnSteerEvolutionCase(t, interjection, "安全优先", true)
}

func TestEvolutionEvidenceMeaningfulMentions(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		text string
		want bool
	}{
		{"@claude 继续", false},
		{"@claude @codex 好的！", false},
		{"@claude 记一下", false},
		{"@claude", false},
		{"@claude ok", false},
		{"@scope/pkg", true},
		{"@types/node 升级到 22", true},
		{"@claude 请把注意改成安全优先", true},
	} {
		if got := evolutionEvidenceMeaningful(tc.text); got != tc.want {
			t.Fatalf("evolutionEvidenceMeaningful(%q) = %v, want %v", tc.text, got, tc.want)
		}
	}
}
