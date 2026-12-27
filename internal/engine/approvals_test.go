package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	_ "modernc.org/sqlite"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type stubApprovalActionHandler struct {
	actionType string
	label      string
	wakePolicy store.ApprovalWakePolicy
}

func (h stubApprovalActionHandler) ActionType() string { return h.actionType }
func (h stubApprovalActionHandler) ActionLabel() string {
	if h.label != "" {
		return h.label
	}
	return "测试动作"
}
func (h stubApprovalActionHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	if h.wakePolicy != "" {
		return h.wakePolicy
	}
	return store.ApprovalWakeOnReject
}
func (h stubApprovalActionHandler) Validate(_ context.Context, _ store.Topic, _ json.RawMessage) (ApprovalValidation, error) {
	return ApprovalValidation{}, nil
}
func (h stubApprovalActionHandler) Execute(_ context.Context, _ store.Approval) (any, string, error) {
	return map[string]any{"ok": true}, "stub executed", nil
}

func setupApprovalEngineTest(t *testing.T) (*Engine, *store.Store, store.Topic, string) {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "approvals-engine.db")
	st := openTestStore(t, dbPath)
	tp := mustTopicTitle(t, st, "拍板资料引擎测试")
	return New(st, runtime.NewDefaultRegistry()), st, tp, dbPath
}

func publishApprovalTestWork(t *testing.T, st *store.Store, p store.PublishWorkParams) store.Work {
	t.Helper()
	if p.Kind == "" {
		p.Kind = store.WorkKindHTML
	}
	if p.FileName == "" {
		p.FileName = "index.html"
	}
	if p.MimeType == "" {
		p.MimeType = "text/html; charset=utf-8"
	}
	fileName := p.FileName
	w, _, err := st.PublishWork(context.Background(), p, func(workID string, version int) (string, int64, error) {
		return fmt.Sprintf("%s/v%d/%s", workID, version, fileName), 42, nil
	})
	if err != nil {
		t.Fatalf("publish work %q: %v", p.Slug, err)
	}
	return w
}

func decodeApprovalPayload(t *testing.T, a store.Approval) map[string]json.RawMessage {
	t.Helper()
	var obj map[string]json.RawMessage
	if err := json.Unmarshal([]byte(a.PayloadJSON), &obj); err != nil {
		t.Fatalf("decode payloadJson %q: %v", a.PayloadJSON, err)
	}
	return obj
}

func approvalPayloadWorkRefs(t *testing.T, a store.Approval) []store.WorkCardRef {
	t.Helper()
	obj := decodeApprovalPayload(t, a)
	raw, ok := obj["workRefs"]
	if !ok {
		return nil
	}
	var refs []store.WorkCardRef
	if err := json.Unmarshal(raw, &refs); err != nil {
		t.Fatalf("decode workRefs %s: %v", string(raw), err)
	}
	return refs
}

func TestResolveApprovalSenderUsesActiveSegment(t *testing.T) {
	t.Parallel()
	eng, st, tp, _ := setupApprovalEngineTest(t)
	seedAgents(t, st, defaultTestAgents()...)
	eng.slots[slotKey{topicID: tp.ID, agentID: "codex"}] = &agentSlot{busy: true, activeMsgID: "active"}
	created, err := eng.CreateApproval(context.Background(), CreateApprovalInput{
		TopicID: tp.ID, Kind: store.ApprovalKindDecision, Title: "继续", FromAgentID: "codex", SourceMessageID: "stale",
	})
	if err != nil || created.SourceMessageID != "active" {
		t.Fatalf("approval source = %q, err=%v", created.SourceMessageID, err)
	}
}

func TestDecisionApprovalWorkRefsPinnedOrderAndDedup(t *testing.T) {
	t.Parallel()
	eng, st, tp, _ := setupApprovalEngineTest(t)
	ctx := context.Background()

	ux := publishApprovalTestWork(t, st, store.PublishWorkParams{Slug: "approval-works-ux", Title: "交互稿初版", Note: "v1"})
	if ux.LatestVersion != 1 {
		t.Fatalf("expected v1, got %+v", ux)
	}
	publishApprovalTestWork(t, st, store.PublishWorkParams{Slug: "approval-works-ux", Title: "交互稿定稿", FileName: "ux-v2.html", Note: "v2"})
	uxAfterV2, err := st.GetWork(ctx, "approval-works-ux")
	if err != nil || uxAfterV2.Latest == nil || uxAfterV2.Latest.Version != 2 {
		t.Fatalf("expected ux latest v2, got %+v err=%v", uxAfterV2, err)
	}
	spec := publishApprovalTestWork(t, st, store.PublishWorkParams{
		Slug: "approval-works-spec", Title: "技术方案", Kind: store.WorkKindDoc, FileName: "spec.md", MimeType: "text/markdown",
	})

	payload := fmt.Sprintf(`{"works":["approval-works-ux",%q,%q,"approval-works-ux"],"custom":{"phase":"final"},"unknownFlag":true}`, spec.ID, uxAfterV2.ID)
	created, err := eng.CreateApproval(ctx, CreateApprovalInput{
		TopicID: tp.ID, Kind: store.ApprovalKindDecision, Title: "方案拍板：资料挂载", Payload: json.RawMessage(payload),
	})
	if err != nil {
		t.Fatalf("create approval: %v", err)
	}

	refs := approvalPayloadWorkRefs(t, created)
	wantUX := store.NewWorkCardRef(uxAfterV2, *uxAfterV2.Latest)
	if len(refs) != 2 || refs[0] != wantUX || refs[1].WorkID != spec.ID || refs[1].Slug != "approval-works-spec" || refs[1].Version != 1 || refs[1].Kind != store.WorkKindDoc {
		t.Fatalf("unexpected workRefs: %+v", refs)
	}
	obj := decodeApprovalPayload(t, created)
	if _, ok := obj["works"]; ok || string(obj["custom"]) != `{"phase":"final"}` || string(obj["unknownFlag"]) != "true" {
		t.Fatalf("unexpected stored payload: %s", created.PayloadJSON)
	}

	// Publishing v3 after the card must not drift the stored reference.
	publishApprovalTestWork(t, st, store.PublishWorkParams{Slug: "approval-works-ux", Title: "交互稿三版", FileName: "ux-v3.html", Note: "v3"})
	stored, err := st.GetApproval(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if refsAfter := approvalPayloadWorkRefs(t, stored); len(refsAfter) != 2 || refsAfter[0].Version != 2 || refsAfter[0].FileName != "ux-v2.html" {
		t.Fatalf("expected stored ref to stay pinned to v2, got %+v", refsAfter)
	}

	// Deleting and republishing the same slug keeps existing approval bound to original work ID.
	reviveOld := publishApprovalTestWork(t, st, store.PublishWorkParams{Slug: "approval-revive", Title: "旧稿"})
	oldCard, err := eng.CreateApproval(ctx, CreateApprovalInput{
		TopicID: tp.ID, Kind: store.ApprovalKindDecision, Title: "旧稿拍板", Payload: json.RawMessage(`{"works":["approval-revive"]}`),
	})
	if err != nil {
		t.Fatalf("create old card: %v", err)
	}
	if _, err := st.DeleteWork(ctx, reviveOld.ID); err != nil {
		t.Fatalf("delete work: %v", err)
	}
	reviveNew := publishApprovalTestWork(t, st, store.PublishWorkParams{Slug: "approval-revive", Title: "新稿"})
	if reviveNew.ID == reviveOld.ID {
		t.Fatalf("expected republished slug to get a new work ID, both %s", reviveNew.ID)
	}
	reloadedOld, err := st.GetApproval(ctx, oldCard.ID)
	if err != nil {
		t.Fatal(err)
	}
	if oldRefs := approvalPayloadWorkRefs(t, reloadedOld); len(oldRefs) != 1 || oldRefs[0].WorkID != reviveOld.ID || oldRefs[0].Version != 1 {
		t.Fatalf("expected old card to keep old work ID, got %+v", oldRefs)
	}
	newCard, err := eng.CreateApproval(ctx, CreateApprovalInput{
		TopicID: tp.ID, Kind: store.ApprovalKindDecision, Title: "新稿拍板", Payload: json.RawMessage(`{"works":["approval-revive"]}`),
	})
	if err != nil {
		t.Fatalf("create new card: %v", err)
	}
	if newRefs := approvalPayloadWorkRefs(t, newCard); len(newRefs) != 1 || newRefs[0].WorkID != reviveNew.ID || newRefs[0].Version != 1 {
		t.Fatalf("expected new card to bind republished work ID, got %+v", newRefs)
	}
}

func TestDecisionApprovalWorkRefsValidationAndForgeryStrip(t *testing.T) {
	t.Parallel()
	eng, st, tp, dbPath := setupApprovalEngineTest(t)
	ctx := context.Background()

	known := publishApprovalTestWork(t, st, store.PublishWorkParams{Slug: "known-work", Title: "已知作品"})

	noWorks, err := eng.CreateApproval(ctx, CreateApprovalInput{
		TopicID: tp.ID, Kind: store.ApprovalKindDecision, Title: "无稿拍板",
		Payload: json.RawMessage(`{"workRefs":[{"workId":"wk_forged","version":9}],"keep":"yes"}`),
	})
	if err != nil {
		t.Fatalf("create no-works approval: %v", err)
	}
	noWorksObj := decodeApprovalPayload(t, noWorks)
	if _, ok := noWorksObj["workRefs"]; ok || string(noWorksObj["keep"]) != `"yes"` {
		t.Fatalf("unexpected no-works payload: %s", noWorks.PayloadJSON)
	}

	withWorks, err := eng.CreateApproval(ctx, CreateApprovalInput{
		TopicID: tp.ID, Kind: store.ApprovalKindDecision, Title: "真稿拍板",
		Payload: json.RawMessage(`{"works":["known-work"],"workRefs":[{"workId":"wk_forged","version":9}],"keep":1}`),
	})
	if err != nil {
		t.Fatalf("create with works: %v", err)
	}
	if withRefs := approvalPayloadWorkRefs(t, withWorks); len(withRefs) != 1 || withRefs[0].WorkID != known.ID || withRefs[0].Version != 1 {
		t.Fatalf("expected only server refs for known work, got %+v", withRefs)
	}

	for _, payload := range []string{"", "   ", " ", "{}"} {
		created, err := eng.CreateApproval(ctx, CreateApprovalInput{
			TopicID: tp.ID, Kind: store.ApprovalKindDecision, Title: "空载体", Payload: json.RawMessage(payload),
		})
		if err != nil || created.PayloadJSON != "{}" {
			t.Fatalf("empty payload %q: got %q err=%v", payload, created.PayloadJSON, err)
		}
	}

	orphan := publishApprovalTestWork(t, st, store.PublishWorkParams{Slug: "no-version-work", Title: "缺版本"})
	execRawSQL(t, dbPath, fmt.Sprintf(`DELETE FROM work_versions WHERE work_id = '%s'`, orphan.ID))

	before, err := st.ListApprovals(ctx, store.ApprovalFilter{TopicID: tp.ID, Status: "pending", Limit: 200})
	if err != nil {
		t.Fatal(err)
	}

	invalidCases := []struct {
		name, payload, errContains string
	}{
		{"array payload", `[1,2]`, "JSON 对象"},
		{"string payload", `"text"`, "JSON 对象"},
		{"null payload", `null`, "JSON 对象"},
		{"malformed JSON", `{bad`, "JSON 对象"},
		{"works not array", `{"works":"known-work"}`, "字符串数组"},
		{"works element wrong type", `{"works":[123]}`, "字符串数组"},
		{"works null", `{"works":null}`, "字符串数组"},
		{"empty work item", `{"works":["  "]}`, "不能为空"},
		{"mixed empty work item", `{"works":["known-work",""]}`, "不能为空"},
		{"unknown work slug", `{"works":["missing-slug"]}`, "missing-slug"},
		{"work without version", `{"works":["no-version-work"]}`, "no-version-work"},
	}
	for _, tc := range invalidCases {
		_, err := eng.CreateApproval(ctx, CreateApprovalInput{
			TopicID: tp.ID, Kind: store.ApprovalKindDecision, Title: "非法拍板-" + tc.name, Payload: json.RawMessage(tc.payload),
		})
		if err == nil || !strings.Contains(err.Error(), tc.errContains) {
			t.Fatalf("case %q: expected error containing %q, got %v", tc.name, tc.errContains, err)
		}
	}
	after, err := st.ListApprovals(ctx, store.ApprovalFilter{TopicID: tp.ID, Status: "pending", Limit: 200})
	if err != nil || len(after) != len(before) {
		t.Fatalf("invalid payloads must not persist approvals: before=%d after=%d err=%v", len(before), len(after), err)
	}

	eng.RegisterApprovalHandler(stubApprovalActionHandler{actionType: "test.action"})
	actionPayload := `{"workRefs":[{"workId":"wk_forged"}],"works":["missing-slug"],"custom":true}`
	action, err := eng.CreateApproval(ctx, CreateApprovalInput{
		TopicID: tp.ID, Kind: store.ApprovalKindAction, ActionType: "test.action", Title: "副作用动作", Payload: json.RawMessage(actionPayload),
	})
	if err != nil || action.PayloadJSON != actionPayload {
		t.Fatalf("action payload must stay untouched, got %s err=%v", action.PayloadJSON, err)
	}
}

func TestActionApprovalRejectsUnregisteredActionType(t *testing.T) {
	t.Parallel()
	eng, st, tp, _ := setupApprovalEngineTest(t)
	ctx := context.Background()

	if _, err := eng.CreateApproval(ctx, CreateApprovalInput{
		TopicID: tp.ID, Kind: store.ApprovalKindAction, ActionType: "nope.nope", Title: "ghost action",
	}); err == nil || !strings.Contains(err.Error(), "nope.nope") {
		t.Fatalf("expected error mentioning nope.nope, got %v", err)
	}

	for _, at := range []string{"zeta.run", "alpha.create", "mid.update"} {
		eng.RegisterApprovalHandler(stubApprovalActionHandler{actionType: at})
	}
	_, err := eng.CreateApproval(ctx, CreateApprovalInput{
		TopicID: tp.ID, Kind: store.ApprovalKindAction, ActionType: "nope.nope", Title: "ghost action",
	})
	wantList := "alpha.create, mid.update, zeta.run"
	if err == nil || !strings.Contains(err.Error(), "nope.nope") || !strings.Contains(err.Error(), wantList) {
		t.Fatalf("expected error listing sorted available actionTypes (%q), got %v", wantList, err)
	}
	if list, err := st.ListApprovals(ctx, store.ApprovalFilter{TopicID: tp.ID, Limit: 50}); err != nil || len(list) != 0 {
		t.Fatalf("unregistered actionType must not persist approval, got %+v err=%v", list, err)
	}
}

func TestApprovedActionMissingHandlerMarksFailedAndReceiptsBothLocales(t *testing.T) {
	t.Parallel()
	eng, st, tp, _ := setupApprovalEngineTest(t)
	ctx := context.Background()

	seedAgents(t, st, store.Agent{
		ID: "mock-cat", Name: "mock-cat", DisplayName: "斑斑", Adapter: "mock", Model: "mock-v1", Available: true,
	})

	legacyZh, err := st.CreateApproval(ctx, store.Approval{
		TopicID: tp.ID, AgentID: "mock-cat", AgentName: "斑斑", Kind: store.ApprovalKindAction,
		ActionType: "legacy.removed", ActionLabel: "旧动作", Title: "历史遗留提案", PayloadJSON: "{}",
		Status: store.ApprovalPending, ExecStatus: store.ApprovalExecNone, WakePolicy: store.ApprovalWakeOnReject,
	})
	if err != nil {
		t.Fatalf("seed legacy approval: %v", err)
	}
	settledZh, err := eng.ResolveApproval(ctx, ResolveApprovalInput{ApprovalID: legacyZh.ID, Decision: "approve"})
	if err != nil {
		t.Fatalf("ResolveApproval(zh): %v", err)
	}
	eng.Wait()

	if settledZh.Status != store.ApprovalApproved || settledZh.ExecStatus != store.ApprovalExecFailed || !strings.Contains(settledZh.ExecError, "legacy.removed") {
		t.Fatalf("unexpected settledZh: %+v", settledZh)
	}
	if reloadedZh, err := st.GetApproval(ctx, legacyZh.ID); err != nil || reloadedZh.ExecStatus != store.ApprovalExecFailed || reloadedZh.ExecError != settledZh.ExecError {
		t.Fatalf("expected persisted failed execution state, got %+v err=%v", reloadedZh, err)
	}

	foundZhReceipt, foundAgentWake := false, false
	for _, m := range mustMessages(t, st, tp.ID) {
		if m.SenderType == store.SenderSystem &&
			strings.Contains(m.Content, "【审批回执】已批准「历史遗留提案」（legacy.removed）") &&
			strings.Contains(m.Content, "执行失败：") && strings.Contains(m.Content, "legacy.removed") {
			foundZhReceipt = true
		}
		if m.SenderType == store.SenderAgent && m.AgentID == "mock-cat" && m.Status == store.StatusComplete {
			foundAgentWake = true
		}
	}
	if !foundZhReceipt || !foundAgentWake {
		t.Fatalf("expected Chinese failure receipt (%v) and agent wake (%v)", foundZhReceipt, foundAgentWake)
	}

	if err := st.SetLocalePref(ctx, i18n.PrefEn); err != nil {
		t.Fatalf("set locale en: %v", err)
	}
	legacyEn, err := st.CreateApproval(ctx, store.Approval{
		TopicID: tp.ID, AgentID: "mock-cat", AgentName: "斑斑", Kind: store.ApprovalKindAction,
		ActionType: "legacy.removed.en", ActionLabel: "Legacy", Title: "Legacy English Proposal", PayloadJSON: "{}",
		Status: store.ApprovalPending, ExecStatus: store.ApprovalExecNone, WakePolicy: store.ApprovalWakeNever,
	})
	if err != nil {
		t.Fatalf("seed legacy en approval: %v", err)
	}
	settledEn, err := eng.ResolveApproval(ctx, ResolveApprovalInput{ApprovalID: legacyEn.ID, Decision: "approve"})
	if err != nil {
		t.Fatalf("ResolveApproval(en): %v", err)
	}
	if settledEn.Status != store.ApprovalApproved || settledEn.ExecStatus != store.ApprovalExecFailed ||
		!strings.Contains(settledEn.ExecError, `unregistered actionType "legacy.removed.en"`) {
		t.Fatalf("unexpected settledEn: %+v", settledEn)
	}

	foundEnReceipt := false
	for _, m := range mustMessages(t, st, tp.ID) {
		if m.SenderType == store.SenderSystem &&
			strings.Contains(m.Content, `[Approval Receipt] Approved "Legacy English Proposal" (legacy.removed.en)`) &&
			strings.Contains(m.Content, `Execution failed: unregistered actionType "legacy.removed.en"`) {
			foundEnReceipt = true
			break
		}
	}
	if !foundEnReceipt {
		t.Fatalf("expected English failure receipt in topic messages")
	}
}

func TestApprovalAttentionWithPinnedWork(t *testing.T) {
	t.Parallel()
	eng, st, tp, _ := setupApprovalEngineTest(t)
	ctx := context.Background()
	publishApprovalTestWork(t, st, store.PublishWorkParams{Slug: "approval-attention", Title: "交互稿"})
	for _, opened := range []bool{true, false} {
		a, err := eng.CreateApproval(ctx, CreateApprovalInput{TopicID: tp.ID, Kind: store.ApprovalKindDecision, Title: "确认", Payload: json.RawMessage(`{"works":["approval-attention"]}`)})
		if err != nil {
			t.Fatal(err)
		}
		ms := int64(3000)
		if _, err := eng.ResolveApproval(ctx, ResolveApprovalInput{ApprovalID: a.ID, Decision: "skip", Attention: &store.ApprovalAttention{VisibleMS: &ms, WorkOpened: &opened}}); err != nil {
			t.Fatal(err)
		}
	}
	rows, err := st.SummarizeApprovalAttention(ctx, 14, 200)
	if err != nil || len(rows) != 1 || rows[0].Valid != 2 || rows[0].Short != 0 || rows[0].Unopened != 1 {
		t.Fatal(rows, err)
	}
}
