package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// legacyFailedEvolutionCard simulates a v2.1.2-era card: approved without preflight, then
// execution failed because the profile had moved on.
func legacyFailedEvolutionCard(t *testing.T, env *evolutionEnv) (store.Approval, int64) {
	t.Helper()
	msg := autoTestMessage(t, env, env.topic.ID, "调整画像", store.ChannelPublic, store.SenderUser, nil)
	const id = "member-pe"
	env.setProfileField(id, "summary", "v1 分工", nil)
	base, _ := env.st.GetAgent(env.ctx, id)
	_, card, body := env.propose(autoApprovalPayload(base.Profile.Version, "profile", id, "summary", "v2 分工", msg))
	if card.ID == "" {
		t.Fatalf("propose: %s", body)
	}
	if _, _, err := env.st.ResolveApprovalCAS(env.ctx, card.ID, store.ApprovalApproved, "", "", "用户", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := env.st.UpdateApprovalExecution(env.ctx, card.ID, store.ApprovalExecFailed, "", "", "起草基线已过期（期望 v1，当前 v2），请基于最新正文重新确认"); err != nil {
		t.Fatal(err)
	}
	// Target moved on after the failed approval.
	manual := env.setProfileField(id, "summary", "人工改为 v3", nil)
	return card, manual.Profile.Version
}

func decodeConflict(t *testing.T, body []byte) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatalf("decode %s: %v", body, err)
	}
	return out
}

func hasApproval(list []store.Approval, id string) bool {
	for _, a := range list {
		if a.ID == id {
			return true
		}
	}
	return false
}

// The legacy approved+failed card must not look like a success when re-approved directly:
// respond 409 with a reopenable marker so the UI can offer "review latest & re-confirm".
func TestLegacyFailedEvolutionCardResolveReturnsReopenable409(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	card, current := legacyFailedEvolutionCard(t, env)

	code, _, body := env.resolve(card.ID, map[string]any{"decision": "approve", "expectedVersion": current}, nil)
	if code != http.StatusConflict {
		t.Fatalf("expected 409, got %d %s", code, body)
	}
	fields := decodeConflict(t, body)
	if fields["code"] != engine.ApprovalExecFailedNeedsReopenCode || fields["reopenable"] != true {
		t.Fatalf("unexpected 409 body: %s", body)
	}
	cur, _ := env.st.GetApproval(env.ctx, card.ID)
	if cur.Status != store.ApprovalApproved || cur.ExecStatus != store.ApprovalExecFailed {
		t.Fatalf("resolve must not mutate a failed card: %+v", cur)
	}
	// No receipt / wake side effects for the failed re-approve attempt.
	msgs, _ := env.st.ListMessages(env.ctx, env.topic.ID, 50)
	for _, m := range msgs {
		if m.SenderType == store.SenderSystem && m.TriggerMessageID == card.CardMessageID {
			t.Fatalf("failed re-approve published a receipt: %+v", m)
		}
	}
}

// Reopen moves the card back to pending, keeps version protection (reports the current
// conflict), and surfaces the card in the inbox pending list instead of history.
func TestLegacyFailedEvolutionCardReopenThenReconfirm(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	card, current := legacyFailedEvolutionCard(t, env)

	// Before reopen: the card must already show up in the inbox pending list (needs attention).
	_, inboxBody := env.do(http.MethodGet, "/api/v1/inbox", nil, nil)
	var inbox struct {
		Pending []store.Approval `json:"pendingApprovals"`
		Handled []store.Approval `json:"handledApprovals"`
	}
	_ = json.Unmarshal(inboxBody, &inbox)
	if !hasApproval(inbox.Pending, card.ID) || hasApproval(inbox.Handled, card.ID) {
		t.Fatalf("failed evolution card should be pending-attention, not history: pending=%v handled=%v",
			hasApproval(inbox.Pending, card.ID), hasApproval(inbox.Handled, card.ID))
	}

	code, body := env.do(http.MethodPost, "/api/v1/approvals/"+card.ID+"/reopen", nil, nil)
	if code != http.StatusOK {
		t.Fatalf("reopen: %d %s", code, body)
	}
	var resp struct {
		Approval store.Approval `json:"approval"`
		Conflict map[string]any `json:"conflict"`
	}
	_ = json.Unmarshal(body, &resp)
	if resp.Approval.Status != store.ApprovalPending || resp.Approval.ExecStatus != store.ApprovalExecNone {
		t.Fatalf("reopen did not reset card: %+v", resp.Approval)
	}
	if resp.Approval.DecidedBy != "" || resp.Approval.ExecError != "" {
		t.Fatalf("reopen left stale decision/exec fields: %+v", resp.Approval)
	}
	if resp.Conflict == nil || resp.Conflict["code"] != "profile_version_conflict" {
		t.Fatalf("reopen should report current conflict: %s", body)
	}
	if cv, ok := resp.Conflict["currentVersion"].(float64); !ok || int64(cv) != current {
		t.Fatalf("conflict currentVersion = %v, want %d", resp.Conflict["currentVersion"], current)
	}
	if resp.Conflict["currentContent"] != "人工改为 v3" {
		t.Fatalf("conflict currentContent = %v", resp.Conflict["currentContent"])
	}

	// Re-approve without acknowledging the latest version: still protected (409 version conflict).
	if code, _, body := env.resolve(card.ID, map[string]any{"decision": "approve"}, nil); code != http.StatusConflict {
		t.Fatalf("reopen must not relax version protection: %d %s", code, body)
	}
	// Re-approve with the latest version: applied.
	applied := map[string]any{"decision": "approve", "expectedVersion": current}
	code, settled, body := env.resolve(card.ID, applied, nil)
	if code != http.StatusOK || settled.Status != store.ApprovalApproved || settled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("re-confirm: %d %s", code, body)
	}
	after, _ := env.st.GetAgent(env.ctx, "member-pe")
	if after.Profile.Summary != "v2 分工" || after.Profile.Version != current+1 {
		t.Fatalf("profile not updated: %+v", after.Profile)
	}

	// Now the card is a normal applied card: in history, not pending.
	_, inboxBody = env.do(http.MethodGet, "/api/v1/inbox", nil, nil)
	inbox.Pending, inbox.Handled = nil, nil
	_ = json.Unmarshal(inboxBody, &inbox)
	if hasApproval(inbox.Pending, card.ID) || !hasApproval(inbox.Handled, card.ID) {
		t.Fatal("applied card should be back in history")
	}
}

// Reopen is rejected for cards that are not approved+failed, and for agent/CLI callers.
func TestReopenApprovalGuards(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	msg := autoTestMessage(t, env, env.topic.ID, "调整画像", store.ChannelPublic, store.SenderUser, nil)
	fresh, _ := env.st.GetAgent(env.ctx, "member-pe")
	_, pending, body := env.propose(autoApprovalPayload(fresh.Profile.Version, "profile", "member-pe", "summary", "x", msg))
	if pending.ID == "" {
		t.Fatalf("propose: %s", body)
	}
	if code, body := env.do(http.MethodPost, "/api/v1/approvals/"+pending.ID+"/reopen", nil, nil); code != http.StatusBadRequest {
		t.Fatalf("pending card should not be reopenable: %d %s", code, body)
	}
	if code, body := env.do(http.MethodPost, "/api/v1/approvals/apr_missing/reopen", nil, nil); code != http.StatusNotFound {
		t.Fatalf("missing card: %d %s", code, body)
	}

	card, _ := legacyFailedEvolutionCard(t, env)
	if code, body := env.do(http.MethodPost, "/api/v1/approvals/"+card.ID+"/reopen", nil, map[string]string{"X-Clowder-CLI": "1"}); code != http.StatusForbidden {
		t.Fatalf("CLI must not reopen: %d %s", code, body)
	}
	if code, body := env.do(http.MethodPost, "/api/v1/approvals/"+card.ID+"/reopen", nil, map[string]string{"X-Clowder-Actor": "agent"}); code != http.StatusForbidden {
		t.Fatalf("agent must not reopen: %d %s", code, body)
	}
	if cur, _ := env.st.GetApproval(env.ctx, card.ID); cur.Status != store.ApprovalApproved {
		t.Fatalf("guard must not mutate card: %+v", cur)
	}
	// A paired remote human (mobile) may reopen, mirroring the evolution.apply resolve guard.
	if code, body := env.doRemote("POST", "/api/v1/approvals/"+card.ID+"/reopen", nil); code != http.StatusOK {
		t.Fatalf("remote human should be allowed to reopen: %d %s", code, body)
	}
	if cur, _ := env.st.GetApproval(env.ctx, card.ID); cur.Status != store.ApprovalPending {
		t.Fatalf("remote reopen did not reset card: %+v", cur)
	}
}

// Concurrent reopen attempts: exactly one CAS wins; the other observes the pending card.
func TestReopenApprovalConcurrentCAS(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	card, _ := legacyFailedEvolutionCard(t, env)

	var wins atomic.Int32
	var wg sync.WaitGroup
	for range 6 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			reopened, changed, err := env.st.ReopenFailedApprovalCAS(env.ctx, card.ID)
			if err != nil {
				t.Error(err)
				return
			}
			if changed {
				wins.Add(1)
			}
			if reopened.Status != store.ApprovalPending {
				t.Errorf("loser should observe pending card, got %s", reopened.Status)
			}
		}()
	}
	wg.Wait()
	if wins.Load() != 1 {
		t.Fatalf("expected exactly one CAS winner, got %d", wins.Load())
	}
}

// A version conflict that happens during execution (target changed after preflight passed) is
// reported as a structured preflight conflict carrying the latest version, so the UI can show
// the latest diff and offer re-confirmation instead of an opaque "execution failed" card.
func TestEvolutionExecutionConflictIsStructured(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	msg := autoTestMessage(t, env, env.topic.ID, "调整画像", store.ChannelPublic, store.SenderUser, nil)
	const id = "member-pe"
	base := env.setProfileField(id, "summary", "v1", nil)
	_, card, body := env.propose(autoApprovalPayload(base.Profile.Version, "profile", id, "summary", "v2", msg))
	if card.ID == "" {
		t.Fatalf("propose: %s", body)
	}
	// The human edits the profile after the draft: the draft baseline is now stale.
	manual := env.setProfileField(id, "summary", "人工 v2", nil)

	h := &evolutionApplyHandler{server: env.srv}
	approved := card
	approved.Status, approved.ExecStatus = store.ApprovalApproved, store.ApprovalExecNone
	stale := base.Profile.Version
	ctx := engine.WithApprovalResolveOptions(env.ctx, engine.ApprovalPreflightRequest{ExpectedVersion: &stale})
	_, _, err := h.Execute(ctx, approved)
	if err == nil {
		t.Fatal("expected version conflict during execution")
	}
	var pre *engine.ApprovalPreflightError
	if !errors.As(err, &pre) {
		t.Fatalf("expected *ApprovalPreflightError, got %T: %v", err, err)
	}
	if pre.Code != "profile_version_conflict" || pre.CurrentVersion != manual.Profile.Version || pre.ExpectedVersion != stale {
		t.Fatalf("unexpected conflict: %+v", pre)
	}
	if pre.CurrentContent != "人工 v2" {
		t.Fatalf("conflict should carry latest content, got %q", pre.CurrentContent)
	}
	after, _ := env.st.GetAgent(env.ctx, id)
	if after.Profile.Summary != "人工 v2" {
		t.Fatalf("conflicting write must not be applied: %+v", after.Profile)
	}
}
