package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// racingEvolutionHandler wraps the real evolution handler: Preflight is delegated unchanged,
// and Execute first applies a deterministic manual edit to the target so the write races with
// a newer version. This exercises the real ResolveApproval path end-to-end.
type racingEvolutionHandler struct {
	inner engine.ApprovalActionHandler
	edit  func()
}

func (h *racingEvolutionHandler) ActionType() string  { return h.inner.ActionType() }
func (h *racingEvolutionHandler) ActionLabel() string { return h.inner.ActionLabel() }
func (h *racingEvolutionHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return h.inner.DefaultWakePolicy()
}
func (h *racingEvolutionHandler) Validate(ctx context.Context, topic store.Topic, payload json.RawMessage) (engine.ApprovalValidation, error) {
	return h.inner.Validate(ctx, topic, payload)
}
func (h *racingEvolutionHandler) Preflight(ctx context.Context, approval store.Approval, req engine.ApprovalPreflightRequest) error {
	return h.inner.(engine.ApprovalPreflightHandler).Preflight(ctx, approval, req)
}
func (h *racingEvolutionHandler) Execute(ctx context.Context, approval store.Approval) (any, string, error) {
	h.edit()
	return h.inner.Execute(ctx, approval)
}

// A version conflict during execution (target changed after preflight passed) flows through
// the real Resolve path as HTTP 409 with structured fields: the card is recorded as
// approved+failed (reopenable), no receipt is published, the proposer is not woken, and an
// approval_updated SSE carries the failed state so live clients refresh.
func TestEvolutionExecutionConflictThroughResolveIs409WithoutReceipt(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	msg := autoTestMessage(t, env, env.topic.ID, "调整画像", store.ChannelPublic, store.SenderUser, nil)
	const id = "member-pe"
	base := env.setProfileField(id, "summary", "v1", nil)
	_, card, body := env.propose(autoApprovalPayload(base.Profile.Version, "profile", id, "summary", "v2 提案", msg))
	if card.ID == "" {
		t.Fatalf("propose: %s", body)
	}
	events, cancel := env.eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer cancel()

	var manual store.Agent
	env.eng.RegisterApprovalHandler(&racingEvolutionHandler{
		inner: &evolutionApplyHandler{server: env.srv},
		edit:  func() { manual = env.setProfileField(id, "summary", "人工抢先改", nil) },
	})

	code, _, body := env.resolve(card.ID, map[string]any{"decision": "approve"}, nil)
	if code != http.StatusConflict {
		t.Fatalf("expected 409, got %d %s", code, body)
	}
	fields := decodeConflict(t, body)
	if fields["code"] != "profile_version_conflict" || fields["currentVersion"] != float64(manual.Profile.Version) ||
		fields["currentContent"] != "人工抢先改" || fields["reopenable"] != true {
		t.Fatalf("unexpected 409 body: %s", body)
	}
	cur, _ := env.st.GetApproval(env.ctx, card.ID)
	if !store.IsReopenableEvolutionApproval(cur) {
		t.Fatalf("card should be approved+failed evolution (reopenable): %+v", cur)
	}
	after, _ := env.st.GetAgent(env.ctx, id)
	if after.Profile.Summary != "人工抢先改" {
		t.Fatalf("conflicting write must not be applied: %+v", after.Profile)
	}
	msgs, _ := env.st.ListMessages(env.ctx, env.topic.ID, 50)
	for _, m := range msgs {
		if m.SenderType == store.SenderSystem && m.TriggerMessageID == card.CardMessageID {
			t.Fatalf("execution conflict published a receipt: %+v", m)
		}
	}
	seen := false
	deadline := time.After(3 * time.Second)
	for !seen {
		select {
		case ev, ok := <-events:
			if !ok {
				t.Fatal("SSE channel closed")
			}
			if ev.Type != "approval_updated" {
				continue
			}
			if a, ok := ev.Data.(store.Approval); ok && a.ID == card.ID && a.ExecStatus == store.ApprovalExecFailed {
				seen = true
			}
		case <-deadline:
			t.Fatal("no approval_updated(exec=failed) SSE observed")
		}
	}

	// Reopen → re-confirm. Re-approval without acknowledging the latest is still protected;
	// with the latest version it applies the draft, keeping the manual edit in history.
	if code, body := env.do(http.MethodPost, "/api/v1/approvals/"+card.ID+"/reopen", nil, nil); code != http.StatusOK {
		t.Fatalf("reopen: %d %s", code, body)
	}
	if code, _, body := env.resolve(card.ID, map[string]any{"decision": "approve"}, nil); code != http.StatusConflict {
		t.Fatalf("re-approve without acknowledging latest must 409: %d %s", code, body)
	}
	if code, _, body := env.resolve(card.ID, map[string]any{"decision": "approve", "expectedVersion": manual.Profile.Version}, nil); code != http.StatusOK {
		t.Fatalf("re-confirm with latest version: %d %s", code, body)
	}
	after, _ = env.st.GetAgent(env.ctx, id)
	if after.Profile.Summary != "v2 提案" {
		t.Fatalf("re-confirm did not apply the draft: %+v", after.Profile)
	}
}

// Only evolution.apply cards are reopenable. Other failed action approvals (which may have
// side effects) keep the legacy behaviour: no reopen endpoint, resolve returns the card.
func TestReopenRestrictedToEvolutionCards(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	msg := autoTestMessage(t, env, env.topic.ID, "建定时", store.ChannelPublic, store.SenderUser, nil)
	code, body := env.do(http.MethodPost, "/api/v1/approvals", map[string]any{
		"topicId": env.topic.ID, "sourceMessageId": msg.ID, "fromAgentId": "proposer", "kind": store.ApprovalKindAction,
		"actionType": "schedule.create", "payload": map[string]any{"name": "x", "cronExpr": "0 9 * * *", "prompt": "y"},
	}, nil)
	var created store.Approval
	_ = json.Unmarshal(body, &created)
	if code != http.StatusCreated || created.ID == "" {
		t.Fatalf("create schedule approval: %d %s", code, body)
	}
	if _, _, err := env.st.ResolveApprovalCAS(env.ctx, created.ID, store.ApprovalApproved, "", "", "用户", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := env.st.UpdateApprovalExecution(env.ctx, created.ID, store.ApprovalExecFailed, "", "", "boom"); err != nil {
		t.Fatal(err)
	}
	if code, body := env.do(http.MethodPost, "/api/v1/approvals/"+created.ID+"/reopen", nil, nil); code != http.StatusConflict {
		t.Fatalf("non-evolution failed card must not be reopenable: %d %s", code, body)
	}
	if _, changed, _ := env.st.ReopenFailedApprovalCAS(env.ctx, created.ID); changed {
		t.Fatal("store CAS reopened a non-evolution card")
	}
	if code, _, body := env.resolve(created.ID, map[string]any{"decision": "approve"}, nil); code != http.StatusOK {
		t.Fatalf("legacy resolve for non-evolution failed card: %d %s", code, body)
	}
	_, inboxBody := env.do(http.MethodGet, "/api/v1/inbox", nil, nil)
	var inbox struct {
		Pending []store.Approval `json:"pendingApprovals"`
	}
	_ = json.Unmarshal(inboxBody, &inbox)
	if hasApproval(inbox.Pending, created.ID) {
		t.Fatal("non-evolution failed card surfaced as pending")
	}
}

// Evolution cards whose draft is already applied are not version conflicts: reopen refuses
// them with a clear reason and leaves the card untouched.
func TestReopenExcludesAlreadyAppliedEvolutionCard(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	msg := autoTestMessage(t, env, env.topic.ID, "调整画像", store.ChannelPublic, store.SenderUser, nil)
	const id = "member-pe"
	base := env.setProfileField(id, "summary", "v1", nil)
	_, card, body := env.propose(autoApprovalPayload(base.Profile.Version, "profile", id, "summary", "已是最终", msg))
	if card.ID == "" {
		t.Fatalf("propose: %s", body)
	}
	env.setProfileField(id, "summary", "已是最终", nil)
	if _, _, err := env.st.ResolveApprovalCAS(env.ctx, card.ID, store.ApprovalApproved, "", "", "用户", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := env.st.UpdateApprovalExecution(env.ctx, card.ID, store.ApprovalExecFailed, "", "", "x"); err != nil {
		t.Fatal(err)
	}
	if code, body := env.do(http.MethodPost, "/api/v1/approvals/"+card.ID+"/reopen", nil, nil); code != http.StatusConflict {
		t.Fatalf("already-applied draft must not be reopenable: %d %s", code, body)
	}
	if cur, _ := env.st.GetApproval(env.ctx, card.ID); cur.Status != store.ApprovalApproved {
		t.Fatalf("card must stay untouched: %+v", cur)
	}
}

// The user's original scenario: draft at v3, other profile fields updated to v5, then approve.
// Unrelated field changes must not block approval (upstream behaviour preserved).
func TestEvolutionUnrelatedFieldEditDoesNotBlockApprove(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	msg := autoTestMessage(t, env, env.topic.ID, "调整画像", store.ChannelPublic, store.SenderUser, nil)
	const id = "member-pe"
	base := env.setProfileField(id, "summary", "v3 分工", nil)
	_, card, body := env.propose(autoApprovalPayload(base.Profile.Version, "profile", id, "summary", "v4 分工", msg))
	if card.ID == "" {
		t.Fatalf("propose: %s", body)
	}
	env.setProfileField(id, "cautions", "其它字段 v4", nil)
	env.setProfileField(id, "strengths", "其它字段 v5", nil)
	code, settled, body := env.resolve(card.ID, map[string]any{"decision": "approve"}, nil)
	if code != http.StatusOK || settled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("unrelated edits must not block: %d %s", code, body)
	}
	after, _ := env.st.GetAgent(env.ctx, id)
	if after.Profile.Summary != "v4 分工" || after.Profile.Cautions != "其它字段 v4" || after.Profile.Strengths != "其它字段 v5" {
		t.Fatalf("profile: %+v", after.Profile)
	}
}

// Reopen surfaces every approved+failed evolution card regardless of how much newer history
// exists (the recent-history LIMIT must not hide old cards), and skips archived topics.
func TestInboxSurfacesOldReopenableCardsBeyondHistoryLimit(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	msg := autoTestMessage(t, env, env.topic.ID, "调整画像", store.ChannelPublic, store.SenderUser, nil)
	const id = "member-pe"
	base := env.setProfileField(id, "summary", "v1", nil)

	_, old, body := env.propose(autoApprovalPayload(base.Profile.Version, "profile", id, "summary", "旧提案", msg))
	if old.ID == "" {
		t.Fatalf("propose: %s", body)
	}
	if _, _, err := env.st.ResolveApprovalCAS(env.ctx, old.ID, store.ApprovalApproved, "", "", "用户", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := env.st.UpdateApprovalExecution(env.ctx, old.ID, store.ApprovalExecFailed, "", "", "stale"); err != nil {
		t.Fatal(err)
	}

	archived, err := env.st.CreateTopic(env.ctx, store.Topic{Title: "已归档"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	aMsg := autoTestMessage(t, env, archived.ID, "调整画像", store.ChannelPublic, store.SenderUser, nil)
	code, aBody := env.do(http.MethodPost, "/api/v1/approvals", map[string]any{
		"topicId": archived.ID, "sourceMessageId": aMsg.ID, "fromAgentId": "proposer", "kind": store.ApprovalKindAction, "actionType": engine.ActionEvolutionApply,
		"payload": map[string]any{
			"targetType": "profile", "targetId": id, "baseVersion": base.Profile.Version, "field": "summary", "afterText": "归档话题提案",
			"evidence": []map[string]any{{"topicId": archived.ID, "messageId": aMsg.ID}},
		},
	}, nil)
	if code != http.StatusCreated {
		t.Fatalf("propose in to-be-archived topic: %d %s", code, aBody)
	}
	var archivedCard store.Approval
	_ = json.Unmarshal(aBody, &archivedCard)
	if _, _, err := env.st.ResolveApprovalCAS(env.ctx, archivedCard.ID, store.ApprovalApproved, "", "", "用户", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := env.st.UpdateApprovalExecution(env.ctx, archivedCard.ID, store.ApprovalExecFailed, "", "", "stale"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := env.st.ArchiveTopicTx(env.ctx, archived.ID, time.Now().UTC(), ""); err != nil {
		t.Fatal(err)
	}

	// 101 newer handled cards so the old one falls outside the history LIMIT of 100.
	for i := range 101 {
		_, c, b := env.propose(autoApprovalPayload(base.Profile.Version, "profile", id, "summary", fmt.Sprintf("填充 %d", i), msg))
		if c.ID == "" {
			t.Fatalf("filler %d: %s", i, b)
		}
		if _, _, err := env.st.ResolveApprovalCAS(env.ctx, c.ID, store.ApprovalRejected, "", "填充", "用户", ""); err != nil {
			t.Fatal(err)
		}
	}

	_, inboxBody := env.do(http.MethodGet, "/api/v1/inbox", nil, nil)
	var inbox struct {
		Pending []store.Approval `json:"pendingApprovals"`
		Handled []store.Approval `json:"handledApprovals"`
	}
	_ = json.Unmarshal(inboxBody, &inbox)
	if !hasApproval(inbox.Pending, old.ID) {
		t.Fatalf("old reopenable card lost behind newer history (pending=%d handled=%d)", len(inbox.Pending), len(inbox.Handled))
	}
	if hasApproval(inbox.Handled, old.ID) {
		t.Fatal("reopenable card duplicated in handled list")
	}
	if hasApproval(inbox.Pending, archivedCard.ID) {
		t.Fatal("archived-topic card surfaced as pending")
	}
}
