package server

import (
	"context"
	"encoding/json"
	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"net/http"
	"net/http/httptest"
	"testing"
)

// Change the target once, after the real preflight and before the real write.
type racingEvolutionHandler struct {
	*evolutionApplyHandler
	edit func()
}

func (h *racingEvolutionHandler) Execute(ctx context.Context, a store.Approval) (any, string, error) {
	if h.edit != nil {
		h.edit()
		h.edit = nil
	}
	return h.evolutionApplyHandler.Execute(ctx, a)
}

func checkPendingConflict(t *testing.T, env *evolutionEnv, card store.Approval, code string, version int64, text string) {
	t.Helper()
	events, cancel := env.eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer cancel()
	status, _, body := env.resolve(card.ID, map[string]any{"decision": "approve"}, nil)
	var fields map[string]any
	if status != http.StatusConflict || json.Unmarshal(body, &fields) != nil || fields["code"] != code || fields["currentVersion"] != float64(version) || fields["currentContent"] != text {
		t.Fatalf("expected conflict with latest content: %d %s", status, body)
	}
	cur, err := env.st.GetApproval(env.ctx, card.ID)
	if err != nil || cur.Status != store.ApprovalPending || cur.ExecStatus != store.ApprovalExecNone || cur.DecidedAt != nil || cur.DecidedBy != "" {
		t.Fatalf("decision not released: %+v, %v", cur, err)
	}
	assertNoStrings(t, "conflict SSE", waitApprovalSSE(t, events, card.ID, "pending"), text)
	var inbox struct {
		Pending []store.Approval `json:"pendingApprovals"`
	}
	getJSON(t, env.srv.Handler(), "/api/v1/inbox", &inbox)
	if len(inbox.Pending) != 1 || inbox.Pending[0].ID != card.ID || inbox.Pending[0].CardMessageID != card.CardMessageID {
		t.Fatal("inbox lost the original card anchor")
	}
	msgs, err := env.st.ListMessages(env.ctx, card.TopicID, 50)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range msgs {
		if m.SenderType == store.SenderSystem && m.TriggerMessageID == card.CardMessageID {
			t.Fatal("premature approval receipt")
		}
	}
	if status, _, _ := env.resolve(card.ID, map[string]any{"decision": "approve"}, nil); status != http.StatusConflict {
		t.Fatal("stale retry bypassed preflight")
	}
}

func TestEvolutionProfileWriteRace(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	msg := autoTestMessage(t, env, env.topic.ID, "调整画像", store.ChannelPublic, store.SenderUser, nil)
	const id = "member-pe"
	base := env.setProfileField(id, "summary", "初始", nil).Profile.Version
	_, card, body := env.proposeInTopicFrom(env.topic.ID, msg.ID, autoApprovalPayload(base, "profile", id, "summary", "建议", msg))
	if card.ID == "" {
		t.Fatal(string(body))
	}
	env.eng.RegisterApprovalHandler(&racingEvolutionHandler{&evolutionApplyHandler{server: env.srv}, func() { env.setProfileField(id, "summary", "人工修改", nil) }})
	checkPendingConflict(t, env, card, "profile_version_conflict", base+1, "人工修改")
	if code, _, body := env.resolve(card.ID, map[string]any{"decision": "approve", "expectedVersion": base + 1}, nil); code != 200 {
		t.Fatalf("confirm: %d %s", code, body)
	}
	after, err := env.st.GetAgent(env.ctx, id)
	if err != nil || after.Profile.Summary != "建议" || after.Profile.Version != base+2 {
		t.Fatalf("profile not applied once: %+v %v", after.Profile, err)
	}
	if _, err := env.st.RevertApprovalToPendingCAS(env.ctx, card.ID); err == nil {
		t.Fatal("completed write must not be reverted")
	}
}

func TestEvolutionDeleteRace(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	msg := autoTestMessage(t, env, env.topic.ID, "删除记忆", store.ChannelPublic, store.SenderUser, nil)
	auto := true
	mem, err := env.mgr.CreateMemory(env.ctx, companion.CreateMemoryInput{Title: "待删记忆", Prompt: "p", MaxChars: 200, VisibleAgents: []string{"*"}, AutoUpdate: &auto, Content: "初始"})
	if err != nil {
		t.Fatal(err)
	}
	_, card, body := env.proposeInTopicFrom(env.topic.ID, msg.ID, map[string]any{"targetType": "memory", "targetId": mem.ID, "baseVersion": mem.Version, "baseText": mem.Content, "delete": true, "afterText": "", "evidence": []map[string]any{{"topicId": msg.TopicID, "messageId": msg.ID}}})
	if card.ID == "" {
		t.Fatal(string(body))
	}
	text := "人工修改"
	env.eng.RegisterApprovalHandler(&racingEvolutionHandler{&evolutionApplyHandler{server: env.srv}, func() {
		if _, err := env.mgr.UpdateMemory(env.ctx, mem.ID, companion.UpdateMemoryInput{Content: &text, ExpectedVersion: &mem.Version}); err != nil {
			t.Fatal(err)
		}
	}})
	checkPendingConflict(t, env, card, "memory_version_conflict", mem.Version+1, text)
	if got := findEvolutionMemory(t, env, mem.ID); got.Content != text {
		t.Fatal("conflicting delete removed current content")
	}
	confirm := map[string]any{"decision": "approve", "expectedVersion": mem.Version + 1}
	if code, _ := env.doRemote("POST", "/api/v1/approvals/"+card.ID+"/resolve", confirm); code != http.StatusForbidden {
		t.Fatal("remote delete permitted")
	}
	if code, _, body := env.resolve(card.ID, confirm, nil); code != 200 {
		t.Fatalf("confirm delete: %d %s", code, body)
	}
	snap, err := env.mgr.Snapshot(env.ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range snap.Memories {
		if m.ID == mem.ID {
			t.Fatal("confirmed delete did not apply")
		}
	}
}

func TestEvolutionConflictRefreshRequired(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	h := &evolutionApplyHandler{server: env.srv}
	conflict := h.executionConflict(env.ctx, evolutionPayload{TargetType: "profile", TargetID: "missing", Field: "summary"}, 3)
	rec := httptest.NewRecorder()
	writeApprovalPreflightError(rec, conflict, true)
	var fields map[string]any
	if rec.Code != 409 || json.Unmarshal(rec.Body.Bytes(), &fields) != nil || fields["refreshRequired"] != true || fields["currentVersion"] != nil || fields["currentContent"] != nil {
		t.Fatalf("unknown latest state: %s", rec.Body.String())
	}
}
