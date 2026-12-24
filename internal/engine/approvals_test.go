package engine

import (
	"context"
	"database/sql"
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
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	tp, err := st.CreateTopic(context.Background(), store.Topic{Title: "拍板资料引擎测试"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	eng := New(st, runtime.NewDefaultRegistry())
	return eng, st, tp, dbPath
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

func TestDecisionApprovalWorkRefsPinnedOrderAndDedup(t *testing.T) {
	t.Parallel()
	eng, st, tp, _ := setupApprovalEngineTest(t)
	ctx := context.Background()

	ux := publishApprovalTestWork(t, st, store.PublishWorkParams{
		Slug:  "approval-works-ux",
		Title: "交互稿初版",
		Note:  "v1",
	})
	if ux.LatestVersion != 1 {
		t.Fatalf("expected v1, got %+v", ux)
	}
	publishApprovalTestWork(t, st, store.PublishWorkParams{
		Slug:     "approval-works-ux",
		Title:    "交互稿定稿",
		FileName: "ux-v2.html",
		Note:     "v2",
	})
	uxAfterV2, err := st.GetWork(ctx, "approval-works-ux")
	if err != nil {
		t.Fatal(err)
	}
	if uxAfterV2.Latest == nil || uxAfterV2.Latest.Version != 2 {
		t.Fatalf("expected ux latest v2, got %+v", uxAfterV2)
	}
	spec := publishApprovalTestWork(t, st, store.PublishWorkParams{
		Slug:     "approval-works-spec",
		Title:    "技术方案",
		Kind:     store.WorkKindDoc,
		FileName: "spec.md",
		MimeType: "text/markdown",
	})

	payload := fmt.Sprintf(`{"works":["approval-works-ux",%q,%q,"approval-works-ux"],"custom":{"phase":"final"},"unknownFlag":true}`, spec.ID, uxAfterV2.ID)
	created, err := eng.CreateApproval(ctx, CreateApprovalInput{
		TopicID: tp.ID,
		Kind:    store.ApprovalKindDecision,
		Title:   "方案拍板：资料挂载",
		Payload: json.RawMessage(payload),
	})
	if err != nil {
		t.Fatalf("create approval: %v", err)
	}

	refs := approvalPayloadWorkRefs(t, created)
	wantUX := store.NewWorkCardRef(uxAfterV2, *uxAfterV2.Latest)
	if len(refs) != 2 {
		t.Fatalf("expected 2 deduped workRefs in order, got %+v", refs)
	}
	if refs[0] != wantUX {
		t.Fatalf("expected first ref pinned to ux v2 %+v, got %+v", wantUX, refs[0])
	}
	if refs[1].WorkID != spec.ID || refs[1].Slug != "approval-works-spec" || refs[1].Version != 1 || refs[1].Kind != store.WorkKindDoc {
		t.Fatalf("expected second ref spec v1, got %+v", refs[1])
	}
	obj := decodeApprovalPayload(t, created)
	if _, ok := obj["works"]; ok {
		t.Fatalf("works field must be removed from stored payload: %s", created.PayloadJSON)
	}
	if string(obj["custom"]) != `{"phase":"final"}` {
		t.Fatalf("expected unknown custom field preserved, got %s", string(obj["custom"]))
	}
	if string(obj["unknownFlag"]) != "true" {
		t.Fatalf("expected unknownFlag preserved, got %s", string(obj["unknownFlag"]))
	}

	// Publishing v3 after the card must not drift the stored reference.
	publishApprovalTestWork(t, st, store.PublishWorkParams{
		Slug:     "approval-works-ux",
		Title:    "交互稿三版",
		FileName: "ux-v3.html",
		Note:     "v3",
	})
	stored, err := st.GetApproval(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	refsAfter := approvalPayloadWorkRefs(t, stored)
	if len(refsAfter) != 2 || refsAfter[0].Version != 2 || refsAfter[0].FileName != "ux-v2.html" {
		t.Fatalf("expected stored ref to stay pinned to v2, got %+v", refsAfter)
	}

	// Deleting a work and republishing the same slug creates a new work ID; an
	// existing approval must still point to the original work ID and version.
	reviveOld := publishApprovalTestWork(t, st, store.PublishWorkParams{Slug: "approval-revive", Title: "旧稿"})
	oldCard, err := eng.CreateApproval(ctx, CreateApprovalInput{
		TopicID: tp.ID,
		Kind:    store.ApprovalKindDecision,
		Title:   "旧稿拍板",
		Payload: json.RawMessage(`{"works":["approval-revive"]}`),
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
	oldRefs := approvalPayloadWorkRefs(t, reloadedOld)
	if len(oldRefs) != 1 || oldRefs[0].WorkID != reviveOld.ID || oldRefs[0].Version != 1 {
		t.Fatalf("expected old card to keep old work ID, got %+v", oldRefs)
	}
	newCard, err := eng.CreateApproval(ctx, CreateApprovalInput{
		TopicID: tp.ID,
		Kind:    store.ApprovalKindDecision,
		Title:   "新稿拍板",
		Payload: json.RawMessage(`{"works":["approval-revive"]}`),
	})
	if err != nil {
		t.Fatalf("create new card: %v", err)
	}
	newRefs := approvalPayloadWorkRefs(t, newCard)
	if len(newRefs) != 1 || newRefs[0].WorkID != reviveNew.ID || newRefs[0].Version != 1 {
		t.Fatalf("expected new card to bind republished work ID, got %+v", newRefs)
	}
}

func TestDecisionApprovalWorkRefsValidationAndForgeryStrip(t *testing.T) {
	t.Parallel()
	eng, st, tp, dbPath := setupApprovalEngineTest(t)
	ctx := context.Background()

	known := publishApprovalTestWork(t, st, store.PublishWorkParams{Slug: "known-work", Title: "已知作品"})

	// No works but forged workRefs: forged field must be stripped and unknown fields preserved.
	noWorks, err := eng.CreateApproval(ctx, CreateApprovalInput{
		TopicID: tp.ID,
		Kind:    store.ApprovalKindDecision,
		Title:   "无稿拍板",
		Payload: json.RawMessage(`{"workRefs":[{"workId":"wk_forged","version":9}],"keep":"yes"}`),
	})
	if err != nil {
		t.Fatalf("create no-works approval: %v", err)
	}
	noWorksObj := decodeApprovalPayload(t, noWorks)
	if _, ok := noWorksObj["workRefs"]; ok {
		t.Fatalf("forged workRefs must be stripped, got %s", noWorks.PayloadJSON)
	}
	if string(noWorksObj["keep"]) != `"yes"` {
		t.Fatalf("expected unrelated field preserved, got %s", noWorks.PayloadJSON)
	}

	// Works + forged workRefs: only server-constructed refs remain.
	withWorks, err := eng.CreateApproval(ctx, CreateApprovalInput{
		TopicID: tp.ID,
		Kind:    store.ApprovalKindDecision,
		Title:   "真稿拍板",
		Payload: json.RawMessage(`{"works":["known-work"],"workRefs":[{"workId":"wk_forged","version":9}],"keep":1}`),
	})
	if err != nil {
		t.Fatalf("create with works: %v", err)
	}
	withRefs := approvalPayloadWorkRefs(t, withWorks)
	if len(withRefs) != 1 || withRefs[0].WorkID != known.ID || withRefs[0].Version != 1 {
		t.Fatalf("expected only server refs for known work, got %+v", withRefs)
	}

	// Empty / whitespace payload stays a valid empty object without workRefs.
	for _, payload := range []string{"", "   ", " ", "{}"} {
		created, err := eng.CreateApproval(ctx, CreateApprovalInput{
			TopicID: tp.ID,
			Kind:    store.ApprovalKindDecision,
			Title:   "空载体",
			Payload: json.RawMessage(payload),
		})
		if err != nil {
			t.Fatalf("empty payload %q should succeed: %v", payload, err)
		}
		if created.PayloadJSON != "{}" {
			t.Fatalf("payload %q should normalize to {}, got %q", payload, created.PayloadJSON)
		}
	}

	// A work with no published versions must reject card creation.
	orphan := publishApprovalTestWork(t, st, store.PublishWorkParams{Slug: "no-version-work", Title: "缺版本"})
	rawDB, err := sql.Open("sqlite", "file:"+dbPath+"?_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatalf("open raw sqlite: %v", err)
	}
	if _, err := rawDB.ExecContext(ctx, `DELETE FROM work_versions WHERE work_id = ?`, orphan.ID); err != nil {
		_ = rawDB.Close()
		t.Fatalf("delete work versions: %v", err)
	}
	_ = rawDB.Close()

	before, err := st.ListApprovals(ctx, store.ApprovalFilter{TopicID: tp.ID, Status: "pending", Limit: 200})
	if err != nil {
		t.Fatal(err)
	}

	invalidCases := []struct {
		name        string
		payload     string
		errContains string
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
			TopicID: tp.ID,
			Kind:    store.ApprovalKindDecision,
			Title:   "非法拍板-" + tc.name,
			Payload: json.RawMessage(tc.payload),
		})
		if err == nil {
			t.Fatalf("case %q: expected error, got nil", tc.name)
		}
		if !strings.Contains(err.Error(), tc.errContains) {
			t.Fatalf("case %q: expected error containing %q, got %q", tc.name, tc.errContains, err.Error())
		}
	}
	after, err := st.ListApprovals(ctx, store.ApprovalFilter{TopicID: tp.ID, Status: "pending", Limit: 200})
	if err != nil {
		t.Fatal(err)
	}
	if len(after) != len(before) {
		t.Fatalf("invalid payloads must not persist approvals: before=%d after=%d", len(before), len(after))
	}

	// Action approvals keep their payload untouched (no decision workRefs normalization).
	eng.RegisterApprovalHandler(stubApprovalActionHandler{actionType: "test.action"})
	actionPayload := `{"workRefs":[{"workId":"wk_forged"}],"works":["missing-slug"],"custom":true}`
	action, err := eng.CreateApproval(ctx, CreateApprovalInput{
		TopicID:    tp.ID,
		Kind:       store.ApprovalKindAction,
		ActionType: "test.action",
		Title:      "副作用动作",
		Payload:    json.RawMessage(actionPayload),
	})
	if err != nil {
		t.Fatalf("create action approval: %v", err)
	}
	if action.PayloadJSON != actionPayload {
		t.Fatalf("action payload must stay untouched, got %s", action.PayloadJSON)
	}
}

func TestActionApprovalRejectsUnregisteredActionType(t *testing.T) {
	t.Parallel()
	eng, st, tp, _ := setupApprovalEngineTest(t)
	ctx := context.Background()

	// No handlers registered yet.
	if _, err := eng.CreateApproval(ctx, CreateApprovalInput{
		TopicID:    tp.ID,
		Kind:       store.ApprovalKindAction,
		ActionType: "nope.nope",
		Title:      "ghost action",
	}); err == nil {
		t.Fatalf("expected error for unregistered actionType when registry is empty")
	} else if !strings.Contains(err.Error(), "nope.nope") {
		t.Fatalf("expected error mentioning nope.nope, got %q", err.Error())
	}

	// Register handlers out of order; error must list available types in sorted order.
	eng.RegisterApprovalHandler(stubApprovalActionHandler{actionType: "zeta.run"})
	eng.RegisterApprovalHandler(stubApprovalActionHandler{actionType: "alpha.create"})
	eng.RegisterApprovalHandler(stubApprovalActionHandler{actionType: "mid.update"})

	_, err := eng.CreateApproval(ctx, CreateApprovalInput{
		TopicID:    tp.ID,
		Kind:       store.ApprovalKindAction,
		ActionType: "nope.nope",
		Title:      "ghost action",
	})
	if err == nil {
		t.Fatalf("expected error for unregistered actionType")
	}
	wantList := "alpha.create, mid.update, zeta.run"
	if !strings.Contains(err.Error(), "nope.nope") || !strings.Contains(err.Error(), wantList) {
		t.Fatalf("expected error listing sorted available actionTypes (%q), got %q", wantList, err.Error())
	}

	// Verify nothing was persisted.
	list, err := st.ListApprovals(ctx, store.ApprovalFilter{TopicID: tp.ID, Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 0 {
		t.Fatalf("unregistered actionType must not persist approval, got %+v", list)
	}
}

func TestApprovedActionMissingHandlerMarksFailedAndReceiptsBothLocales(t *testing.T) {
	t.Parallel()
	eng, st, tp, _ := setupApprovalEngineTest(t)
	ctx := context.Background()

	if _, err := st.CreateAgent(ctx, store.Agent{
		ID:          "mock-cat",
		Name:        "mock-cat",
		DisplayName: "斑斑",
		Adapter:     "mock",
		Model:       "mock-v1",
		Available:   true,
	}); err != nil {
		t.Fatal(err)
	}

	// 1. Legacy/unregistered action approval resolved under Chinese locale.
	legacyZh, err := st.CreateApproval(ctx, store.Approval{
		TopicID:     tp.ID,
		AgentID:     "mock-cat",
		AgentName:   "斑斑",
		Kind:        store.ApprovalKindAction,
		ActionType:  "legacy.removed",
		ActionLabel: "旧动作",
		Title:       "历史遗留提案",
		PayloadJSON: "{}",
		Status:      store.ApprovalPending,
		ExecStatus:  store.ApprovalExecNone,
		WakePolicy:  store.ApprovalWakeOnReject,
	})
	if err != nil {
		t.Fatalf("seed legacy approval: %v", err)
	}

	settledZh, err := eng.ResolveApproval(ctx, ResolveApprovalInput{
		ApprovalID: legacyZh.ID,
		Decision:   "approve",
	})
	if err != nil {
		t.Fatalf("ResolveApproval(zh): %v", err)
	}
	eng.Wait()

	if settledZh.Status != store.ApprovalApproved || settledZh.ExecStatus != store.ApprovalExecFailed {
		t.Fatalf("expected approved + execStatus=failed, got %+v", settledZh)
	}
	if !strings.Contains(settledZh.ExecError, "legacy.removed") {
		t.Fatalf("expected execError mentioning legacy.removed, got %q", settledZh.ExecError)
	}
	reloadedZh, err := st.GetApproval(ctx, legacyZh.ID)
	if err != nil {
		t.Fatal(err)
	}
	if reloadedZh.ExecStatus != store.ApprovalExecFailed || reloadedZh.ExecError != settledZh.ExecError {
		t.Fatalf("expected persisted failed execution state, got %+v", reloadedZh)
	}

	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	foundZhReceipt, foundAgentWake := false, false
	for _, m := range msgs {
		if m.SenderType == store.SenderSystem &&
			strings.Contains(m.Content, "【审批回执】已批准「历史遗留提案」（legacy.removed）") &&
			strings.Contains(m.Content, "执行失败：") &&
			strings.Contains(m.Content, "legacy.removed") {
			foundZhReceipt = true
		}
		if m.SenderType == store.SenderAgent && m.AgentID == "mock-cat" && m.Status == store.StatusComplete {
			foundAgentWake = true
		}
	}
	if !foundZhReceipt {
		t.Fatalf("expected Chinese failure receipt in topic messages, got %+v", msgs)
	}
	if !foundAgentWake {
		t.Fatalf("expected wakePolicy=on_reject to wake agent when execStatus=failed")
	}

	// 2. Legacy/unregistered action approval resolved under English locale.
	if err := st.SetLocalePref(ctx, i18n.PrefEn); err != nil {
		t.Fatalf("set locale en: %v", err)
	}
	legacyEn, err := st.CreateApproval(ctx, store.Approval{
		TopicID:     tp.ID,
		AgentID:     "mock-cat",
		AgentName:   "斑斑",
		Kind:        store.ApprovalKindAction,
		ActionType:  "legacy.removed.en",
		ActionLabel: "Legacy",
		Title:       "Legacy English Proposal",
		PayloadJSON: "{}",
		Status:      store.ApprovalPending,
		ExecStatus:  store.ApprovalExecNone,
		WakePolicy:  store.ApprovalWakeNever,
	})
	if err != nil {
		t.Fatalf("seed legacy en approval: %v", err)
	}

	settledEn, err := eng.ResolveApproval(ctx, ResolveApprovalInput{
		ApprovalID: legacyEn.ID,
		Decision:   "approve",
	})
	if err != nil {
		t.Fatalf("ResolveApproval(en): %v", err)
	}
	if settledEn.Status != store.ApprovalApproved || settledEn.ExecStatus != store.ApprovalExecFailed {
		t.Fatalf("expected approved + execStatus=failed (en), got %+v", settledEn)
	}
	if !strings.Contains(settledEn.ExecError, `unregistered actionType "legacy.removed.en"`) {
		t.Fatalf("expected English execError mentioning unregistered actionType, got %q", settledEn.ExecError)
	}
	msgs, err = st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	foundEnReceipt := false
	for _, m := range msgs {
		if m.SenderType == store.SenderSystem &&
			strings.Contains(m.Content, `[Approval Receipt] Approved "Legacy English Proposal" (legacy.removed.en)`) &&
			strings.Contains(m.Content, `Execution failed: unregistered actionType "legacy.removed.en"`) {
			foundEnReceipt = true
			break
		}
	}
	if !foundEnReceipt {
		t.Fatalf("expected English failure receipt in topic messages, got %+v", msgs)
	}
}
