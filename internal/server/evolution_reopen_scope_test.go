package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/companion"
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
	if _, err := env.st.UpdateApprovalExecution(env.ctx, old.ID, store.ApprovalExecFailed, "", "", "起草基线已过期（期望 v1，当前 v2），请基于最新正文重新确认"); err != nil {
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
	if _, err := env.st.UpdateApprovalExecution(env.ctx, archivedCard.ID, store.ApprovalExecFailed, "", "", "起草基线已过期（期望 v1，当前 v2），请基于最新正文重新确认"); err != nil {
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

// Only version-conflict failures are reopenable. An evolution card that failed for an ordinary
// reason (e.g. a storage error) is not surfaced as pending, cannot be reopened, and keeps the
// legacy resolve behaviour. The structured exec_error_code decides for new rows; legacy rows
// without a code are classified by the known conflict error text.
func TestOnlyVersionConflictFailuresAreReopenable(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	msg := autoTestMessage(t, env, env.topic.ID, "调整画像", store.ChannelPublic, store.SenderUser, nil)
	const id = "member-pe"
	base := env.setProfileField(id, "summary", "v1", nil)

	mark := func(after string, code, errText string) store.Approval {
		_, card, body := env.propose(autoApprovalPayload(base.Profile.Version, "profile", id, "summary", after, msg))
		if card.ID == "" {
			t.Fatalf("propose: %s", body)
		}
		if _, _, err := env.st.ResolveApprovalCAS(env.ctx, card.ID, store.ApprovalApproved, "", "", "用户", ""); err != nil {
			t.Fatal(err)
		}
		a, err := env.st.UpdateApprovalExecutionWithCode(env.ctx, card.ID, store.ApprovalExecFailed, "", "", errText, code)
		if err != nil {
			t.Fatal(err)
		}
		return a
	}
	legacy := mark("旧版提案", "", "起草基线已过期（期望 v1，当前 v2），请基于最新正文重新确认")
	coded := mark("新代码提案", store.ExecErrorCodeVersionConflict, "起草基线已过期（期望 v1，当前 v2）")
	generic := mark("普通失败提案", "", "sql: database is locked")
	mislabelled := mark("错误码不符提案", "storage_error", "起草基线已过期（期望 v1，当前 v2）")

	for _, a := range []store.Approval{legacy, coded} {
		if !store.IsReopenableEvolutionApproval(a) {
			t.Fatalf("version-conflict card %s should be reopenable: code=%q err=%q", a.ID, a.ExecErrorCode, a.ExecError)
		}
	}
	for _, a := range []store.Approval{generic, mislabelled} {
		if store.IsReopenableEvolutionApproval(a) {
			t.Fatalf("non-version failure %s must not be reopenable: code=%q err=%q", a.ID, a.ExecErrorCode, a.ExecError)
		}
	}
	// The structured code wins over the error text when both are present.
	if store.IsReopenableEvolutionApproval(mislabelled) {
		t.Fatal("exec_error_code must take precedence over legacy text markers")
	}

	_, inboxBody := env.do(http.MethodGet, "/api/v1/inbox", nil, nil)
	var inbox struct {
		Pending []store.Approval `json:"pendingApprovals"`
		Handled []store.Approval `json:"handledApprovals"`
	}
	_ = json.Unmarshal(inboxBody, &inbox)
	for _, a := range []store.Approval{legacy, coded} {
		if !hasApproval(inbox.Pending, a.ID) {
			t.Fatalf("version-conflict card %s missing from pending", a.ID)
		}
	}
	for _, a := range []store.Approval{generic, mislabelled} {
		if hasApproval(inbox.Pending, a.ID) {
			t.Fatalf("non-version failure %s must not occupy pending", a.ID)
		}
		if !hasApproval(inbox.Handled, a.ID) {
			t.Fatalf("non-version failure %s should stay in history", a.ID)
		}
	}
	// Outbound cards carry the server-derived flag and never the raw error text/code.
	for _, a := range inbox.Handled {
		if a.ActionType == engine.ActionEvolutionApply && (a.ExecError != "" || a.ExecErrorCode != "" || a.Reopenable) {
			t.Fatalf("leaked internal failure fields or wrong flag: %+v", a)
		}
	}
	for _, a := range inbox.Pending {
		if a.ActionType == engine.ActionEvolutionApply && (a.ExecError != "" || a.ExecErrorCode != "") {
			t.Fatalf("leaked internal failure fields: %+v", a)
		}
	}

	if code, body := env.do(http.MethodPost, "/api/v1/approvals/"+generic.ID+"/reopen", nil, nil); code != http.StatusConflict {
		t.Fatalf("generic failure must not be reopenable: %d %s", code, body)
	}
	if _, changed, _ := env.st.ReopenFailedApprovalCAS(env.ctx, generic.ID); changed {
		t.Fatal("store CAS reopened a generic failure")
	}
	if code, _, body := env.resolve(generic.ID, map[string]any{"decision": "approve"}, nil); code != http.StatusOK {
		t.Fatalf("legacy resolve for generic failure: %d %s", code, body)
	}
	if code, _, body := env.resolve(legacy.ID, map[string]any{"decision": "approve"}, nil); code != http.StatusConflict {
		t.Fatalf("version-conflict card resolve should answer reopenable 409: %d %s", code, body)
	}
}

// A memory-delete approval whose target was edited between preflight and the delete must take
// the structured 409 path (never an opaque failure or a success receipt), keep the memory, and
// remain reopenable so the human can review the latest content and re-confirm.
func TestEvolutionDeleteRaceIsStructured409(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	msg := autoTestMessage(t, env, env.topic.ID, "删除记忆", store.ChannelPublic, store.SenderUser, nil)
	autoOn := true
	mem, err := env.mgr.CreateMemory(env.ctx, companion.CreateMemoryInput{
		Title: "待删记忆", Prompt: "p", MaxChars: 200, VisibleAgents: []string{"*"}, AutoUpdate: &autoOn, Content: "待删内容 v1",
	})
	if err != nil {
		t.Fatalf("CreateMemory: %v", err)
	}
	payload := map[string]any{
		"targetType": "memory", "targetId": mem.ID, "baseVersion": mem.Version, "baseText": mem.Content,
		"delete": true, "afterText": "", "evidence": []map[string]any{{"topicId": msg.TopicID, "messageId": msg.ID}},
	}
	_, card, body := env.propose(payload)
	if card.ID == "" {
		t.Fatalf("propose delete: %s", body)
	}
	events, cancel := env.eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer cancel()

	// Race: the memory is edited right before the delete executes.
	var edited companion.Memory
	env.eng.RegisterApprovalHandler(&racingEvolutionHandler{
		inner: &evolutionApplyHandler{server: env.srv},
		edit: func() {
			content := "别处改成了 v2"
			exp := findEvolutionMemory(t, env, mem.ID).Version
			updated, uErr := env.mgr.UpdateMemory(env.ctx, mem.ID, companion.UpdateMemoryInput{Content: &content, ExpectedVersion: &exp})
			if uErr != nil {
				t.Errorf("edit memory: %v", uErr)
				return
			}
			edited = updated
		},
	})

	code, _, body := env.resolve(card.ID, map[string]any{"decision": "approve"}, nil)
	if code != http.StatusConflict {
		t.Fatalf("delete race must be 409, got %d %s", code, body)
	}
	fields := decodeConflict(t, body)
	if fields["code"] != "memory_version_conflict" || fields["currentVersion"] != float64(edited.Version) ||
		fields["currentContent"] != "别处改成了 v2" || fields["reopenable"] != true {
		t.Fatalf("unexpected 409 body: %s", body)
	}
	if got := findEvolutionMemory(t, env, mem.ID); got.Content != "别处改成了 v2" {
		t.Fatalf("conflicting delete must not remove the edited memory: %+v", got)
	}
	cur, _ := env.st.GetApproval(env.ctx, card.ID)
	if cur.ExecErrorCode != store.ExecErrorCodeVersionConflict {
		t.Fatalf("failure should carry the structured code: %+v", cur)
	}
	msgs, _ := env.st.ListMessages(env.ctx, env.topic.ID, 50)
	for _, m := range msgs {
		if m.SenderType == store.SenderSystem && m.TriggerMessageID == card.CardMessageID {
			t.Fatalf("delete race published a receipt: %+v", m)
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
			if a, ok := ev.Data.(store.Approval); ok && ev.Type == "approval_updated" && a.ID == card.ID && a.ExecStatus == store.ApprovalExecFailed {
				seen = true
			}
		case <-deadline:
			t.Fatal("no approval_updated(exec=failed) SSE observed")
		}
	}
	// Reopen → re-confirm with the latest version deletes the (edited) memory.
	if code, body := env.do(http.MethodPost, "/api/v1/approvals/"+card.ID+"/reopen", nil, nil); code != http.StatusOK {
		t.Fatalf("reopen: %d %s", code, body)
	}
	if code, _, body := env.resolve(card.ID, map[string]any{"decision": "approve", "expectedVersion": edited.Version}, nil); code != http.StatusOK {
		t.Fatalf("re-confirm delete with latest version: %d %s", code, body)
	}
	snap, err := env.mgr.Snapshot(env.ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range snap.Memories {
		if m.ID == mem.ID {
			t.Fatalf("memory should be deleted after re-confirmation: %+v", m)
		}
	}
}

// Permission regression: deleting a memory stays local-human-only. A paired remote may view and
// reject but not approve; agents/CLI cannot resolve it at all.
func TestEvolutionDeletePermissionsUnchanged(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	msg := autoTestMessage(t, env, env.topic.ID, "删除记忆", store.ChannelPublic, store.SenderUser, nil)
	autoOn := true
	mem, err := env.mgr.CreateMemory(env.ctx, companion.CreateMemoryInput{
		Title: "权限记忆", Prompt: "p", MaxChars: 200, VisibleAgents: []string{"*"}, AutoUpdate: &autoOn, Content: "内容",
	})
	if err != nil {
		t.Fatal(err)
	}
	payload := map[string]any{
		"targetType": "memory", "targetId": mem.ID, "baseVersion": mem.Version, "baseText": mem.Content,
		"delete": true, "afterText": "", "evidence": []map[string]any{{"topicId": msg.TopicID, "messageId": msg.ID}},
	}
	_, card, body := env.propose(payload)
	if card.ID == "" {
		t.Fatalf("propose: %s", body)
	}
	if code, _ := env.doRemote("POST", "/api/v1/approvals/"+card.ID+"/resolve", map[string]any{"decision": "approve"}); code != http.StatusForbidden {
		t.Fatalf("remote approve delete must 403: %d", code)
	}
	if code, _ := env.do("POST", "/api/v1/approvals/"+card.ID+"/resolve", map[string]any{"decision": "approve"}, map[string]string{"X-Clowder-CLI": "1"}); code != http.StatusForbidden {
		t.Fatalf("CLI approve delete must 403: %d", code)
	}
	if got, _ := env.st.GetApproval(env.ctx, card.ID); got.Status != store.ApprovalPending {
		t.Fatalf("delete approval must stay pending: %+v", got)
	}
	if code, _ := env.doRemote("POST", "/api/v1/approvals/"+card.ID+"/resolve", map[string]any{"decision": "reject", "reason": "no"}); code != http.StatusOK {
		t.Fatalf("remote reject delete should be allowed: %d", code)
	}
}

// Legacy rows without exec_error_code are classified by the known conflict error text in both
// languages the stores produce, including the companion package's English sentinel.
func TestLegacyVersionConflictTextClassification(t *testing.T) {
	t.Parallel()
	base := store.Approval{Kind: store.ApprovalKindAction, ActionType: engine.ActionEvolutionApply, Status: store.ApprovalApproved, ExecStatus: store.ApprovalExecFailed}
	cases := map[string]bool{
		"起草基线已过期（期望 v3，当前 v5），请基于最新正文重新确认":            true,
		"成员画像已被更新，请重新加载后再保存: expected v3, current v5": true,
		"记忆已被更新（期望版本 v3，当前版本 v5），请刷新后再试":              true,
		"memory version conflict":                     true,
		"sql: database is locked":                     false,
		"unregistered actionType \"x\"; not executed": false,
		"": false,
	}
	for text, want := range cases {
		a := base
		a.ExecError = text
		if got := store.IsVersionConflictFailure(a); got != want {
			t.Fatalf("IsVersionConflictFailure(%q) = %v, want %v", text, got, want)
		}
	}
	// A structured code always wins over the text.
	coded := base
	coded.ExecErrorCode, coded.ExecError = "storage_error", "起草基线已过期"
	if store.IsVersionConflictFailure(coded) {
		t.Fatal("code must take precedence over text")
	}
}

// When the latest target state cannot be read back after a write conflict, the conflict report
// must not present the stale preflight state as "latest": it carries refreshRequired and no
// version/content, so the client refreshes before re-confirming. Verified on the handler's
// conflict builder directly, because the race window (write conflict, then target vanishing
// before the re-read) cannot be reproduced deterministically through the HTTP path.
func TestExecutionConflictWithoutFreshReadRequiresRefresh(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	msg := autoTestMessage(t, env, env.topic.ID, "调整画像", store.ChannelPublic, store.SenderUser, nil)
	const id = "member-pe"
	base := env.setProfileField(id, "summary", "v1", nil)
	payload := evolutionPayload{TargetType: "profile", TargetID: id, Field: "summary", BaseVersion: base.Profile.Version, AfterText: "v2 提案",
		Evidence: []evolutionEvidence{{TopicID: msg.TopicID, MessageID: msg.ID}}}
	h := &evolutionApplyHandler{server: env.srv}

	// Target readable: full conflict with the latest version and content.
	env.setProfileField(id, "summary", "人工抢先改", nil)
	full := h.executionConflict(env.ctx, payload, payload.BaseVersion)
	var pre *engine.ApprovalPreflightError
	if !errors.As(full, &pre) || pre.RefreshRequired || pre.CurrentVersion != base.Profile.Version+1 || pre.CurrentContent != "人工抢先改" {
		t.Fatalf("expected full conflict, got %+v", pre)
	}

	// Target gone: refresh-required conflict without stale version/content.
	if err := env.st.DeleteAgent(env.ctx, id); err != nil {
		t.Fatal(err)
	}
	stale := h.executionConflict(env.ctx, payload, payload.BaseVersion)
	if !errors.As(stale, &pre) || !pre.RefreshRequired || pre.CurrentVersion != 0 || pre.CurrentContent != "" {
		t.Fatalf("expected refresh-required conflict without stale state, got %+v", pre)
	}
	if pre.Code != "profile_version_conflict" || pre.ExpectedVersion != payload.BaseVersion {
		t.Fatalf("unexpected conflict fields: %+v", pre)
	}

	// The HTTP writer omits currentVersion/currentContent and flags refreshRequired.
	rec := httptest.NewRecorder()
	writeApprovalPreflightErrorWithReopenable(rec, pre, true, true)
	fields := decodeConflict(t, rec.Body.Bytes())
	if fields["refreshRequired"] != true {
		t.Fatalf("expected refreshRequired in response: %s", rec.Body.Bytes())
	}
	if _, has := fields["currentVersion"]; has {
		t.Fatalf("must not ship a stale currentVersion: %s", rec.Body.Bytes())
	}
	if _, has := fields["currentContent"]; has {
		t.Fatalf("must not ship a stale currentContent: %s", rec.Body.Bytes())
	}
}

// A version-conflict card whose draft is already applied (or whose target is gone) is not
// actionable: it stays in history, does not count as pending, and is not advertised as
// reopenable to clients even though its failure class is a version conflict.
func TestAppliedVersionConflictCardIsNotActionable(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	msg := autoTestMessage(t, env, env.topic.ID, "调整画像", store.ChannelPublic, store.SenderUser, nil)
	const id = "member-pe"
	base := env.setProfileField(id, "summary", "v1", nil)
	_, applied, body := env.propose(autoApprovalPayload(base.Profile.Version, "profile", id, "summary", "已是最终", msg))
	if applied.ID == "" {
		t.Fatalf("propose: %s", body)
	}
	other := env.setProfileField("agent-b", "cautions", "初始", nil)
	_, gone, body := env.propose(autoApprovalPayload(other.Profile.Version, "profile", "agent-b", "cautions", "目标将消失", msg))
	if gone.ID == "" {
		t.Fatalf("propose gone: %s", body)
	}
	env.setProfileField(id, "summary", "已是最终", nil)
	mark := func(a store.Approval) {
		if _, _, err := env.st.ResolveApprovalCAS(env.ctx, a.ID, store.ApprovalApproved, "", "", "用户", ""); err != nil {
			t.Fatal(err)
		}
		if _, err := env.st.UpdateApprovalExecutionWithCode(env.ctx, a.ID, store.ApprovalExecFailed, "", "", "起草基线已过期（期望 v1，当前 v2）", store.ExecErrorCodeVersionConflict); err != nil {
			t.Fatal(err)
		}
	}
	mark(applied)
	mark(gone)
	if code, _, data := env.resolve(applied.ID, map[string]any{"decision": "approve"}, nil); code != http.StatusConflict || decodeConflict(t, data)["reopenable"] == true {
		t.Fatalf("already applied card must not offer a dead-end action: %d %s", code, data)
	}
	if err := env.st.DeleteAgent(env.ctx, "agent-b"); err != nil {
		t.Fatal(err)
	}

	_, inboxBody := env.do(http.MethodGet, "/api/v1/inbox", nil, nil)
	var inbox struct {
		Pending []store.Approval `json:"pendingApprovals"`
		Handled []store.Approval `json:"handledApprovals"`
	}
	_ = json.Unmarshal(inboxBody, &inbox)
	for _, a := range []store.Approval{applied, gone} {
		if hasApproval(inbox.Pending, a.ID) {
			t.Fatalf("non-actionable card %s must not occupy pending", a.ID)
		}
		if !hasApproval(inbox.Handled, a.ID) {
			t.Fatalf("non-actionable card %s should stay in history", a.ID)
		}
	}
	for _, a := range inbox.Handled {
		if (a.ID == applied.ID || a.ID == gone.ID) && a.Reopenable {
			t.Fatalf("non-actionable card must not advertise reopenable: %+v", a)
		}
	}
	_, listBody := env.do(http.MethodGet, "/api/v1/approvals?topicId="+env.topic.ID, nil, nil)
	var list struct {
		Approvals []store.Approval `json:"approvals"`
	}
	_ = json.Unmarshal(listBody, &list)
	for _, a := range list.Approvals {
		if (a.ID == applied.ID || a.ID == gone.ID) && a.Reopenable {
			t.Fatalf("topic list must not advertise reopenable for non-actionable card: %+v", a)
		}
	}
	if code, body := env.do(http.MethodPost, "/api/v1/approvals/"+applied.ID+"/reopen", nil, nil); code != http.StatusConflict {
		t.Fatalf("applied card must not be reopenable: %d %s", code, body)
	}
}
