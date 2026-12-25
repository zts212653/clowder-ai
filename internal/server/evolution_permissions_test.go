package server

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/memory"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestEvolutionMoveMemoryDisabledAndScopeValidation(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	base := env.setProfileField("member-pe", "cautions", "旧条款", nil)
	code, approval, body := env.propose(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": base.Profile.Version, "afterText": "新条款",
		"move": map[string]any{"kind": "procedure", "text": "旧条款转存"},
	})
	if code != http.StatusCreated {
		t.Fatalf("propose move profile: %d %s", code, body)
	}
	env.setMemoryEnabled(false)
	svc := env.srv.memoryService()
	itemsBefore, listErr := svc.ListItems(env.ctx, "", "")
	if listErr != nil {
		t.Fatalf("ListItems before disabled check: %v", listErr)
	}
	code, _, body = env.propose(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": base.Profile.Version, "afterText": "暂停期间新建转存",
		"move": map[string]any{"kind": "fact", "text": "暂停时不能转存"},
	})
	if code != http.StatusConflict || !strings.Contains(string(body), `"memory_disabled"`) {
		t.Fatalf("propose move while memory disabled should 409 memory_disabled: %d %s", code, body)
	}
	code, _, body = env.resolve(approval.ID, map[string]any{"decision": "approve"}, nil)
	if code != http.StatusConflict || !strings.Contains(string(body), `"memory_disabled"`) {
		t.Fatalf("memory disabled should 409 memory_disabled: %d %s", code, body)
	}
	pending, _ := env.st.GetApproval(env.ctx, approval.ID)
	if pending.Status != store.ApprovalPending {
		t.Fatalf("memory_disabled must keep approval pending: %+v", pending)
	}
	agAfter, _ := env.st.GetAgent(env.ctx, "member-pe")
	if agAfter.Profile.Cautions != "旧条款" {
		t.Fatalf("memory_disabled must keep original content: %+v", agAfter.Profile)
	}
	itemsAfter, listErr := svc.ListItems(env.ctx, "", "")
	if listErr != nil || len(itemsBefore) != 0 || len(itemsAfter) != 0 {
		t.Fatalf("memory_disabled must leave long-term memory unchanged: before=%d after=%d err=%v", len(itemsBefore), len(itemsAfter), listErr)
	}
	env.setMemoryEnabled(true)
	code, settled, body := env.resolve(approval.ID, map[string]any{"decision": "approve"}, nil)
	if code != http.StatusOK || settled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("resolve after memory resumed: %d %s", code, body)
	}
	agAfter, _ = env.st.GetAgent(env.ctx, "member-pe")
	if agAfter.Profile.Cautions != "新条款" {
		t.Fatalf("profile not updated after resume: %+v", agAfter.Profile)
	}

	// Proposal without move still works while long-term memory is disabled in settings.
	env.setMemoryEnabled(false)
	_, noMove, body := env.propose(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": agAfter.Profile.Version, "afterText": "无转存也能采纳",
	})
	if noMove.ID == "" {
		t.Fatalf("propose without move during pause: %s", body)
	}
	code, _, body = env.resolve(noMove.ID, map[string]any{"decision": "approve"}, nil)
	if code != http.StatusOK {
		t.Fatalf("no-move proposal should work while memory paused: %d %s", code, body)
	}
	env.setMemoryEnabled(true)
	agAfter, _ = env.st.GetAgent(env.ctx, "member-pe")

	// Global-visible companion memory maps to global long-term memory.
	all := []string{"*"}
	globalMem, err := env.mgr.CreateMemory(env.ctx, companion.CreateMemoryInput{
		Title: "全局经验", Prompt: "p", MaxChars: 200, VisibleAgents: all, Content: "全局旧内容",
	})
	if err != nil {
		t.Fatalf("CreateMemory global: %v", err)
	}
	code, moveApproval, body := env.propose(map[string]any{
		"targetType": "memory", "targetId": globalMem.ID, "baseVersion": globalMem.Version,
		"afterText": "全局新内容",
		"move":      map[string]any{"scope": "global", "kind": "reference", "text": "全员适用细则"},
	})
	if code != http.StatusCreated {
		t.Fatalf("propose global memory move: %d %s", code, body)
	}
	code, settled, body = env.resolve(moveApproval.ID, map[string]any{"decision": "approve"}, nil)
	if code != http.StatusOK || settled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("resolve global memory move: %d %s", code, body)
	}
	execRes := decodeExecResult(t, settled)
	moved, err := svc.GetVisible(env.ctx, memory.Actor{}, execRes.MoveID)
	if err != nil || moved.Text != "全员适用细则" || moved.Scope != memory.ScopeGlobal || moved.Owner != "" {
		t.Fatalf("global move mismatch: %+v err=%v", moved, err)
	}

	// Restricted memory cannot be broadened to global; multi-agent cannot map to one scope.
	one := []string{"agent-a"}
	restricted, err := env.mgr.CreateMemory(env.ctx, companion.CreateMemoryInput{
		Title: "受限经验", Prompt: "p", MaxChars: 200, VisibleAgents: one, Content: "受限旧内容",
	})
	if err != nil {
		t.Fatalf("CreateMemory restricted: %v", err)
	}
	code, _, body = env.propose(map[string]any{
		"targetType": "memory", "targetId": restricted.ID, "baseVersion": restricted.Version,
		"afterText": "受限新内容", "move": map[string]any{"scope": "global", "kind": "fact", "text": "不能外扩"},
	})
	if code != http.StatusBadRequest || !strings.Contains(string(body), "受限活记忆") {
		t.Fatalf("restricted->global should be 400: %d %s", code, body)
	}
	two := []string{"agent-a", "agent-b"}
	multi, err := env.mgr.CreateMemory(env.ctx, companion.CreateMemoryInput{
		Title: "多猫经验", Prompt: "p", MaxChars: 200, VisibleAgents: two, Content: "多猫旧内容",
	})
	if err != nil {
		t.Fatalf("CreateMemory multi: %v", err)
	}
	code, _, body = env.propose(map[string]any{
		"targetType": "memory", "targetId": multi.ID, "baseVersion": multi.Version,
		"afterText": "多猫新内容", "move": map[string]any{"kind": "fact", "text": "多猫无法映射"},
	})
	if code != http.StatusBadRequest || !strings.Contains(string(body), "多成员") {
		t.Fatalf("multi-agent move should be 400: %d %s", code, body)
	}
	// Single-member visible memory changes visible member after drafting: destination must be re-confirmed.
	switchMem, err := env.mgr.CreateMemory(env.ctx, companion.CreateMemoryInput{
		Title: "换成员经验", Prompt: "p", MaxChars: 200, VisibleAgents: []string{"agent-a"}, Content: "换成员旧内容",
	})
	if err != nil {
		t.Fatalf("CreateMemory switch: %v", err)
	}
	code, switchApproval, body := env.propose(map[string]any{
		"targetType": "memory", "targetId": switchMem.ID, "baseVersion": switchMem.Version,
		"afterText": "换成员新内容", "move": map[string]any{"kind": "fact", "text": "原成员细则"},
	})
	if code != http.StatusCreated {
		t.Fatalf("propose switch visibility: %d %s", code, body)
	}
	visibleB := []string{"agent-b"}
	updatedSwitch, err := env.mgr.UpdateMemory(env.ctx, switchMem.ID, companion.UpdateMemoryInput{VisibleAgents: &visibleB, ExpectedVersion: &switchMem.Version})
	if err != nil {
		t.Fatalf("UpdateMemory visibility: %v", err)
	}
	itemsBeforeSwitch, _ := svc.ListItems(env.ctx, "", "")
	code, _, body = env.resolve(switchApproval.ID, map[string]any{
		"decision": "approve", "expectedVersion": updatedSwitch.Version, "backupCurrent": true,
	}, nil)
	if code != http.StatusConflict || !strings.Contains(string(body), "可见成员") {
		t.Fatalf("visibility change should 409 with re-confirm message: %d %s", code, body)
	}
	pendingSwitch, _ := env.st.GetApproval(env.ctx, switchApproval.ID)
	if pendingSwitch.Status != store.ApprovalPending {
		t.Fatalf("visibility conflict must keep approval pending: %+v", pendingSwitch)
	}
	itemsAfterSwitch, _ := svc.ListItems(env.ctx, "", "")
	if len(itemsAfterSwitch) != len(itemsBeforeSwitch) {
		t.Fatalf("visibility conflict must not move memory: before=%d after=%d", len(itemsBeforeSwitch), len(itemsAfterSwitch))
	}
	snap, _ := env.mgr.Snapshot(env.ctx)
	for _, m := range snap.Memories {
		if m.ID == switchMem.ID && m.Content != "换成员旧内容" {
			t.Fatalf("visibility conflict mutated memory content: %+v", m)
		}
	}

	// Static validation: project scope, skill target, samples, missing/stale baseVersion, no-op, oversized move.
	code, _, body = env.propose(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": agAfter.Profile.Version, "afterText": "项目范围",
		"move": map[string]any{"scope": "project", "kind": "fact", "text": "x"},
	})
	if code != http.StatusBadRequest {
		t.Fatalf("project scope move should be 400: %d %s", code, body)
	}
	code, _, body = env.propose(map[string]any{
		"targetType": "skill", "targetId": "cyber-ppt", "baseVersion": 1, "afterText": "x",
	})
	if code != http.StatusBadRequest || !strings.Contains(string(body), "targetType") {
		t.Fatalf("skill target should be 400: %d %s", code, body)
	}
	code, _, body = env.propose(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": agAfter.Profile.Version, "afterText": "带样张", "samples": []map[string]any{{"role": "positive"}},
	})
	if code != http.StatusBadRequest {
		t.Fatalf("samples should be 400: %d %s", code, body)
	}
	code, _, body = env.propose(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions", "afterText": "缺基线",
	})
	if code != http.StatusBadRequest {
		t.Fatalf("missing baseVersion should be 400: %d %s", code, body)
	}
	code, _, body = env.propose(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": agAfter.Profile.Version - 1, "afterText": "过期基线",
	})
	if code != http.StatusConflict || !strings.Contains(string(body), `"currentVersion"`) {
		t.Fatalf("stale create baseVersion should 409: %d %s", code, body)
	}
	code, _, body = env.propose(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": agAfter.Profile.Version, "afterText": "无转存也能采纳",
	})
	if code != http.StatusBadRequest {
		t.Fatalf("no-op proposal should be 400: %d %s", code, body)
	}
	code, _, body = env.propose(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": agAfter.Profile.Version,
	})
	if code != http.StatusBadRequest {
		t.Fatalf("missing afterText should be 400: %d %s", code, body)
	}
	code, _, body = env.propose(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": agAfter.Profile.Version, "afterText": nil,
	})
	if code != http.StatusBadRequest {
		t.Fatalf("null afterText should be 400: %d %s", code, body)
	}
	code, clearProposal, body := env.propose(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": agAfter.Profile.Version, "afterText": "",
	})
	if code != http.StatusCreated || clearProposal.ID == "" {
		t.Fatalf("explicit empty afterText should be accepted: %d %s", code, body)
	}
	code, _, body = env.propose(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": agAfter.Profile.Version, "afterText": "超长转存",
		"move": map[string]any{"kind": "fact", "text": strings.Repeat("长", 1400)},
	})
	if code != http.StatusBadRequest {
		t.Fatalf("oversized move should be 400: %d %s", code, body)
	}
}

func waitApprovalSSE(t *testing.T, ch <-chan engine.SSEEvent, id string, wantStatus string) string {
	t.Helper()
	timeout := time.After(3 * time.Second)
	for {
		select {
		case ev, ok := <-ch:
			if !ok {
				t.Fatal("SSE channel closed")
			}
			if ev.Type != "approval_updated" {
				continue
			}
			approval, ok := ev.Data.(store.Approval)
			if !ok || approval.ID != id {
				continue
			}
			if wantStatus != "" && string(approval.Status) != wantStatus {
				continue
			}
			raw, _ := json.Marshal(approval)
			return string(raw)
		case <-timeout:
			t.Fatalf("timed out waiting for approval_updated %s status=%s", id, wantStatus)
		}
	}
}

func TestEvolutionApprovalRedactionAndHumanGuards(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	base := env.setProfileField("member-pe", "cautions", "机密旧正文", nil)
	ch, unsub := env.eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer unsub()

	code, approval, body := env.propose(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": base.Profile.Version, "afterText": "机密新正文",
		"move": map[string]any{"kind": "procedure", "text": "机密转存细则"},
	})
	if code != http.StatusCreated {
		t.Fatalf("propose: %d %s", code, body)
	}
	for _, secret := range []string{"机密旧正文", "机密新正文", "机密转存细则", "baseText", "afterText"} {
		if strings.Contains(string(body), secret) {
			t.Fatalf("create response leaked %q: %s", secret, body)
		}
	}
	code, _, conflictBody := env.propose(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": 0, "afterText": "过期创建稿",
	})
	if code != http.StatusConflict || strings.Contains(string(conflictBody), "机密旧正文") ||
		strings.Contains(string(conflictBody), "currentContent") {
		t.Fatalf("create version conflict must omit target content: %d %s", code, conflictBody)
	}
	code, cancelProposal, createBody := env.propose(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": base.Profile.Version, "afterText": "取消稿",
		"move": map[string]any{"kind": "fact", "text": "取消秘密"},
	})
	if code != http.StatusCreated {
		t.Fatalf("propose cancel target: %d %s", code, createBody)
	}
	for i := 0; i < 2; i++ {
		code, cancelBody := env.do(http.MethodPost, "/api/v1/approvals/"+cancelProposal.ID+"/cancel", map[string]any{"reason": "测试取消"}, nil)
		if code != http.StatusOK {
			t.Fatalf("cancel #%d: %d %s", i+1, code, cancelBody)
		}
		for _, secret := range []string{"机密旧正文", "取消稿", "取消秘密", "baseText", "afterText"} {
			if strings.Contains(string(cancelBody), secret) {
				t.Fatalf("cancel #%d response leaked %q: %s", i+1, secret, cancelBody)
			}
		}
	}
	sseCreated := waitApprovalSSE(t, ch, approval.ID, "pending")
	for _, secret := range []string{"机密旧正文", "机密新正文", "机密转存细则", "baseText", "afterText"} {
		if strings.Contains(sseCreated, secret) {
			t.Fatalf("SSE created leaked %q: %s", secret, sseCreated)
		}
	}
	for _, path := range []string{"/api/v1/approvals", "/api/v1/inbox"} {
		code, listBody := env.do(http.MethodGet, path, nil, nil)
		if code != http.StatusOK {
			t.Fatalf("GET %s: %d %s", path, code, listBody)
		}
		if !strings.Contains(string(listBody), approval.ID) {
			t.Fatalf("GET %s missing approval: %s", path, listBody)
		}
		for _, secret := range []string{"机密旧正文", "机密新正文", "机密转存细则", "baseText", "afterText", "beforeText"} {
			if strings.Contains(string(listBody), secret) {
				t.Fatalf("GET %s leaked %q: %s", path, secret, listBody)
			}
		}
	}
	code, _, detailBody := env.evolutionDetail(approval.ID, nil)
	if code != http.StatusOK {
		t.Fatalf("local detail: %d %s", code, detailBody)
	}
	for _, secret := range []string{"机密旧正文", "机密新正文", "机密转存细则"} {
		if !strings.Contains(string(detailBody), secret) {
			t.Fatalf("local detail missing %q: %s", secret, detailBody)
		}
	}
	code, body = env.do(http.MethodPost, "/api/v1/approvals/"+approval.ID+"/undo", nil, nil)
	if code != http.StatusConflict || !strings.Contains(string(body), "approval_not_undoable") {
		t.Fatalf("pending approval must not be undoable: %d %s", code, body)
	}

	// Agent/CLI/remote cannot adopt evolution proposals.
	headersList := []map[string]string{
		{"X-Clowder-Actor": "agent"},
		{"X-Clowder-CLI": "1"},
		{"X-Clowder-Agent-Id": "agent-a"},
		{"X-Clowder-Topic-Id": env.topic.ID},
	}
	for _, headers := range headersList {
		code, _, body = env.resolve(approval.ID, map[string]any{"decision": "approve", "expectedVersion": base.Profile.Version}, headers)
		if code != http.StatusForbidden {
			t.Fatalf("resolve with %v should be 403: %d %s", headers, code, body)
		}
	}
	code, body = env.doRemote(http.MethodPost, "/api/v1/approvals/"+approval.ID+"/resolve", map[string]any{
		"decision": "approve", "expectedVersion": base.Profile.Version,
	})
	if code != http.StatusForbidden {
		t.Fatalf("remote resolve should be 403: %d %s", code, body)
	}
	pending, _ := env.st.GetApproval(env.ctx, approval.ID)
	if pending.Status != store.ApprovalPending {
		t.Fatalf("guarded resolve must leave approval pending: %+v", pending)
	}
	for _, headers := range headersList {
		code, _, _ = env.evolutionDetail(approval.ID, headers)
		if code != http.StatusForbidden {
			t.Fatalf("detail with %v should be 403, got %d", headers, code)
		}
		code, _ = env.do(http.MethodPost, "/api/v1/approvals/"+approval.ID+"/undo", nil, headers)
		if code != http.StatusForbidden {
			t.Fatalf("undo with %v should be 403, got %d", headers, code)
		}
	}
	code, _ = env.doRemote(http.MethodGet, "/api/v1/approvals/"+approval.ID+"/evolution", nil)
	if code != http.StatusForbidden {
		t.Fatalf("remote detail should be 403, got %d", code)
	}

	// Human resolves locally; updated SSE/list stay redacted.
	code, settled, body := env.resolve(approval.ID, map[string]any{
		"decision": "approve", "expectedVersion": base.Profile.Version,
	}, nil)
	if code != http.StatusOK || settled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("human resolve failed: %d %s", code, body)
	}
	for _, secret := range []string{"机密旧正文", "机密新正文", "机密转存细则"} {
		if strings.Contains(string(body), secret) {
			t.Fatalf("resolve response leaked %q: %s", secret, body)
		}
	}
	sseUpdated := waitApprovalSSE(t, ch, approval.ID, "approved")
	for _, secret := range []string{"机密旧正文", "机密新正文", "机密转存细则", "beforeText"} {
		if strings.Contains(sseUpdated, secret) {
			t.Fatalf("SSE updated leaked %q: %s", secret, sseUpdated)
		}
	}
	code, listBody := env.do(http.MethodGet, "/api/v1/approvals", nil, nil)
	if code != http.StatusOK {
		t.Fatalf("list after success: %d %s", code, listBody)
	}
	for _, secret := range []string{"机密旧正文", "机密新正文", "机密转存细则", "beforeText"} {
		if strings.Contains(string(listBody), secret) {
			t.Fatalf("list after success leaked %q: %s", secret, listBody)
		}
	}
	_, _, detailBody = env.evolutionDetail(approval.ID, nil)
	if !strings.Contains(string(detailBody), "机密旧正文") {
		t.Fatalf("local detail should retain beforeText: %s", detailBody)
	}

	// Undo refuses drift with 409 current state.
	current, _ := env.st.GetAgent(env.ctx, "member-pe")
	env.setProfileField("member-pe", "cautions", "随后又手改", &current.Profile.Version)
	_, driftDetail, _ := env.evolutionDetail(approval.ID, nil)
	if driftDetail["undoable"] == true {
		t.Fatalf("detail undoable must be false after target drift: %+v", driftDetail)
	}
	code, body = env.do(http.MethodPost, "/api/v1/approvals/"+approval.ID+"/undo", nil, nil)
	if code != http.StatusConflict || !strings.Contains(string(body), `"undo_version_conflict"`) ||
		!strings.Contains(string(body), "随后又手改") {
		t.Fatalf("undo drift should 409 with current content: %d %s", code, body)
	}
	still, _ := env.st.GetAgent(env.ctx, "member-pe")
	if still.Profile.Cautions != "随后又手改" {
		t.Fatalf("failed undo mutated target: %+v", still.Profile)
	}
	approvalAfter, _ := env.st.GetApproval(env.ctx, approval.ID)
	if decodeExecResult(t, approvalAfter).Undone {
		t.Fatal("failed undo must not mark approval undone")
	}
}
