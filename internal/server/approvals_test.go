package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupApprovalServerTest(t *testing.T) (*store.Store, *engine.Engine, *httptest.Server, store.Topic) {
	t.Helper()
	srv, st, eng, _ := newTestServer(t, store.Agent{
		ID: "mock-cat", Name: "mock-cat", DisplayName: "斑斑", Adapter: "mock", Model: "mock-v1", Available: true,
	})
	tp, err := st.CreateTopic(context.Background(), store.Topic{Title: "审批测试话题"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return st, eng, ts, tp
}

func waitApprovalReceiptAndReply(t *testing.T, st *store.Store, topicID string, receiptSubstrs ...string) {
	t.Helper()
	ctx := context.Background()
	for d := time.Now().Add(3 * time.Second); time.Now().Before(d); time.Sleep(25 * time.Millisecond) {
		msgs, _ := st.ListMessages(ctx, topicID, 0)
		foundReceipt, foundReply := false, false
		for _, m := range msgs {
			if m.SenderType == store.SenderSystem {
				ok := true
				for _, sub := range receiptSubstrs {
					if !strings.Contains(m.Content, sub) {
						ok = false
						break
					}
				}
				if ok {
					foundReceipt = true
				}
			}
			if m.SenderType == store.SenderAgent && m.Status == store.StatusComplete && m.AgentID == "mock-cat" {
				foundReply = true
			}
		}
		if foundReceipt && foundReply {
			return
		}
	}
	t.Fatalf("expected receipt %v and agent wakeup reply", receiptSubstrs)
}

func TestStructuredDecisionApprovalFlowAndIdempotency(t *testing.T) {
	t.Parallel()
	st, _, ts, tp := setupApprovalServerTest(t)
	h := ts.Config.Handler

	// 1. Submit structured decision card.
	var created store.Approval
	postJSON(t, h, "/api/v1/approvals", map[string]any{
		"topicId": tp.ID, "fromAgentId": "mock-cat", "kind": "decision",
		"title": "超时策略选哪一档？", "summary": "外部插件 Hook 超时上限",
		"options": []map[string]any{
			{"id": "opt-1", "label": "15秒硬超时（推荐）", "recommended": true},
			{"id": "opt-2", "label": "30秒超时"},
		},
	}, http.StatusCreated, &created)
	if created.Status != store.ApprovalPending || created.CardMessageID == "" {
		t.Fatalf("expected pending approval with cardMessageId, got %+v", created)
	}

	// 2. Verify GET /api/v1/inbox surfaces the pending approval.
	var inbox struct {
		PendingApprovals []store.Approval `json:"pendingApprovals"`
		HandledApprovals []store.Approval `json:"handledApprovals"`
	}
	getJSON(t, h, "/api/v1/inbox", &inbox)
	if len(inbox.PendingApprovals) != 1 || inbox.PendingApprovals[0].ID != created.ID {
		t.Fatalf("expected 1 pending approval in inbox, got %+v", inbox.PendingApprovals)
	}

	// 3. Resolve decision with option + human note.
	var settled store.Approval
	postJSON(t, h, "/api/v1/approvals/"+created.ID+"/resolve", map[string]any{
		"decision": "choose", "option": "opt-1", "reason": "优先保护主服务稳定性",
	}, http.StatusOK, &settled)
	if settled.Status != store.ApprovalApproved || settled.ChosenOption != "15秒硬超时（推荐）" || settled.DecisionReason != "优先保护主服务稳定性" {
		t.Fatalf("unexpected settled decision: %+v", settled)
	}

	// 4. Duplicate resolve must be idempotent.
	var dupSettled store.Approval
	postJSON(t, h, "/api/v1/approvals/"+created.ID+"/resolve", map[string]any{
		"decision": "reject", "reason": "should be ignored",
	}, http.StatusOK, &dupSettled)
	if dupSettled.Status != store.ApprovalApproved || dupSettled.ChosenOption != "15秒硬超时（推荐）" {
		t.Fatalf("expected idempotent approved state, got %+v", dupSettled)
	}

	// 5. Verify receipt message written and proposing mock agent woken.
	waitApprovalReceiptAndReply(t, st, tp.ID, "【拍板回执】")
}

func TestDecisionApprovalWorkRefsHTTPFlow(t *testing.T) {
	t.Parallel()
	st, eng, ts, tp := setupApprovalServerTest(t)
	eng.SetCLIEnv(ts.URL, "clowder", filepath.Join(t.TempDir(), "clowder.db"))

	uploadWork := func(slug, title, note, fileName, content string) store.Work {
		t.Helper()
		resp := uploadMultipartWork(t, ts.URL, map[string]string{
			"slug": slug, "title": title, "note": note, "topicId": tp.ID, "agentId": "mock-cat",
		}, fileName, []byte(content))
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("publish %s status=%d body=%s", slug, resp.StatusCode, string(b))
		}
		var pub struct {
			Work    store.Work        `json:"work"`
			Version store.WorkVersion `json:"version"`
		}
		mustDecodeJSON(t, b, &pub)
		return pub.Work
	}

	uxV1 := uploadWork("approval-works-ux", "交互稿 v1", "初版", "ux.html", "<!doctype html><h1>v1</h1>")
	spec := uploadWork("approval-works-spec", "技术方案", "规格", "spec.md", "# 技术方案\n\n方案正文。\n")

	payloadWorkRefs := func(a store.Approval) map[string]json.RawMessage {
		t.Helper()
		var obj map[string]json.RawMessage
		mustDecodeJSON(t, []byte(a.PayloadJSON), &obj)
		return obj
	}
	decodeRefs := func(a store.Approval) []store.WorkCardRef {
		t.Helper()
		raw, ok := payloadWorkRefs(a)["workRefs"]
		if !ok {
			t.Fatalf("expected workRefs in payloadJson %s", a.PayloadJSON)
		}
		var refs []store.WorkCardRef
		mustDecodeJSON(t, raw, &refs)
		return refs
	}

	// 1. Create decision card through HTTP with work slugs, forged workRefs, and unrelated meta.
	h := ts.Config.Handler
	var created store.Approval
	postJSON(t, h, "/api/v1/approvals", map[string]any{
		"topicId": tp.ID, "fromAgentId": "mock-cat", "kind": "decision",
		"title": "方案拍板：资料集中挂载", "summary": "交互稿与方案紧贴拍板卡",
		"options": []map[string]any{
			{"id": "opt-1", "label": "按方案推进（推荐）", "recommended": true},
			{"id": "opt-2", "label": "调整方案"},
		},
		"payload": map[string]any{
			"works":    []string{"approval-works-ux", spec.ID},
			"workRefs": []map[string]any{{"workId": "wk_forged", "version": 99}},
			"meta":     map[string]any{"source": "http-test"},
		},
	}, http.StatusCreated, &created)
	refs := decodeRefs(created)
	if len(refs) != 2 {
		t.Fatalf("expected 2 workRefs, got %+v", refs)
	}
	if refs[0].WorkID != uxV1.ID || refs[0].Slug != "approval-works-ux" || refs[0].Title != "交互稿 v1" ||
		refs[0].Version != 1 || refs[0].FileName != "ux.html" || refs[0].Note != "初版" {
		t.Fatalf("unexpected first workRef: %+v", refs[0])
	}
	if refs[1].WorkID != spec.ID || refs[1].Version != 1 || refs[1].Kind != store.WorkKindDoc {
		t.Fatalf("unexpected second workRef: %+v", refs[1])
	}
	obj := payloadWorkRefs(created)
	if _, ok := obj["works"]; ok {
		t.Fatalf("works field must not persist: %s", created.PayloadJSON)
	}
	if string(obj["meta"]) != `{"source":"http-test"}` {
		t.Fatalf("expected unrelated meta preserved, got %s", created.PayloadJSON)
	}

	// 2. Inbox surfaces the same pinned payloadJson.
	var inbox struct {
		PendingApprovals []store.Approval `json:"pendingApprovals"`
	}
	getJSON(t, h, "/api/v1/inbox", &inbox)
	found := false
	for _, a := range inbox.PendingApprovals {
		if a.ID == created.ID {
			found = true
			if r := decodeRefs(a); len(r) != 2 || r[0].Version != 1 || r[0].WorkID != uxV1.ID {
				t.Fatalf("inbox approval refs mismatch: %+v", r)
			}
		}
	}
	if !found {
		t.Fatalf("created approval %s missing from inbox: %+v", created.ID, inbox.PendingApprovals)
	}

	// 3. Publishing v2 after card creation must not drift the stored reference.
	uxV2 := uploadWork("approval-works-ux", "交互稿 v2", "定稿", "ux-v2.html", "<!doctype html><h1>v2</h1>")
	if uxV2.ID != uxV1.ID || uxV2.LatestVersion != 2 {
		t.Fatalf("expected same work bumped to v2, got %+v", uxV2)
	}
	var listed struct {
		Approvals []store.Approval `json:"approvals"`
	}
	getJSON(t, h, "/api/v1/approvals?topicId="+url.QueryEscape(tp.ID), &listed)
	foundListed := false
	for _, a := range listed.Approvals {
		if a.ID == created.ID {
			foundListed = true
			if r := decodeRefs(a); len(r) != 2 || r[0].Version != 1 || r[0].Title != "交互稿 v1" {
				t.Fatalf("stored approval drifted after v2 publish: %+v", r)
			}
		}
	}
	if !foundListed {
		t.Fatalf("created approval %s missing from topic approval list", created.ID)
	}

	// 4. Unknown work slug rejects the request without persisting an approval.
	beforeCount, err := st.ListApprovals(context.Background(), store.ApprovalFilter{TopicID: tp.ID, Status: "pending", Limit: 200})
	if err != nil {
		t.Fatal(err)
	}
	badRec := postJSON(t, h, "/api/v1/approvals", map[string]any{
		"topicId": tp.ID, "fromAgentId": "mock-cat", "kind": "decision",
		"title": "无效作品拍板", "payload": map[string]any{"works": []string{"missing-slug-http"}},
	}, http.StatusBadRequest, nil)
	if !strings.Contains(badRec.Body.String(), "missing-slug-http") {
		t.Fatalf("expected error to cite missing slug, got %s", badRec.Body.String())
	}
	afterCount, err := st.ListApprovals(context.Background(), store.ApprovalFilter{TopicID: tp.ID, Status: "pending", Limit: 200})
	if err != nil {
		t.Fatal(err)
	}
	if len(afterCount) != len(beforeCount) {
		t.Fatalf("invalid work request must not persist: before=%d after=%d", len(beforeCount), len(afterCount))
	}
}

func TestStructuredDecisionRejectWithFeedback(t *testing.T) {
	t.Parallel()
	st, _, ts, tp := setupApprovalServerTest(t)
	h := ts.Config.Handler
	ctx := context.Background()

	var created, settled store.Approval
	postJSON(t, h, "/api/v1/approvals", map[string]any{
		"topicId": tp.ID, "fromAgentId": "mock-cat", "kind": "decision",
		"title": "缓存策略怎么选？", "summary": "请选择一档默认缓存策略",
		"options": []map[string]any{
			{"id": "opt-1", "label": "内存缓存（推荐）", "recommended": true},
			{"id": "opt-2", "label": "落盘缓存"},
		},
	}, http.StatusCreated, &created)

	// Decline all options with user feedback.
	postJSON(t, h, "/api/v1/approvals/"+created.ID+"/resolve", map[string]any{
		"decision": "reject", "reason": "两个方案都太重，改成按需加载",
	}, http.StatusOK, &settled)
	if settled.Status != store.ApprovalRejected || settled.ChosenOption != "" || settled.DecisionReason != "两个方案都太重，改成按需加载" {
		t.Fatalf("unexpected rejected decision state: %+v", settled)
	}

	var inbox struct {
		PendingApprovals []store.Approval `json:"pendingApprovals"`
		HandledApprovals []store.Approval `json:"handledApprovals"`
	}
	getJSON(t, h, "/api/v1/inbox", &inbox)
	if len(inbox.PendingApprovals) != 0 {
		t.Fatalf("expected 0 pending approvals after decline, got %+v", inbox.PendingApprovals)
	}
	if len(inbox.HandledApprovals) != 1 || inbox.HandledApprovals[0].ID != created.ID || inbox.HandledApprovals[0].Status != store.ApprovalRejected {
		t.Fatalf("expected rejected decision in handled approvals, got %+v", inbox.HandledApprovals)
	}

	waitApprovalReceiptAndReply(t, st, tp.ID, "【拍板回执】自定义回复", "两个方案都太重，改成按需加载")
	for d := time.Now().Add(3 * time.Second); time.Now().Before(d); time.Sleep(25 * time.Millisecond) {
		if cur, err := st.GetTopic(ctx, tp.ID); err == nil && cur.Status == store.TopicIdle {
			break
		}
	}

	// Skip decision without feedback -> writes skipped receipt without waking agent.
	var skipCreated store.Approval
	postJSON(t, h, "/api/v1/approvals", map[string]any{
		"topicId": tp.ID, "fromAgentId": "mock-cat", "kind": "decision", "title": "要不要顺手加埋点？",
		"options": []map[string]any{{"id": "opt-1", "label": "加埋点（推荐）", "recommended": true}, {"id": "opt-2", "label": "暂不加"}},
	}, http.StatusCreated, &skipCreated)

	countAgentReplies := func() int {
		n := 0
		if msgs, err := st.ListMessages(ctx, tp.ID, 0); err == nil {
			for _, m := range msgs {
				if m.SenderType == store.SenderAgent && m.AgentID == "mock-cat" {
					n++
				}
			}
		}
		return n
	}
	agentRepliesBeforeSkip := countAgentReplies()

	postJSON(t, h, "/api/v1/approvals/"+skipCreated.ID+"/resolve", map[string]any{"decision": "reject", "reason": ""}, http.StatusOK, nil)
	foundSkipped := false
	for d := time.Now().Add(3 * time.Second); time.Now().Before(d) && !foundSkipped; time.Sleep(25 * time.Millisecond) {
		msgs, _ := st.ListMessages(ctx, tp.ID, 0)
		for _, m := range msgs {
			if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "【拍板回执】已跳过「要不要顺手加埋点？」") {
				foundSkipped = true
				break
			}
		}
	}
	if !foundSkipped {
		t.Fatalf("expected skipped decision receipt")
	}

	time.Sleep(250 * time.Millisecond)
	if after := countAgentReplies(); after != agentRepliesBeforeSkip {
		t.Fatalf("skip must not wake agent (before=%d, after=%d)", agentRepliesBeforeSkip, after)
	}
	if updatedTopic, err := st.GetTopic(ctx, tp.ID); err != nil || updatedTopic.Status != store.TopicIdle {
		t.Fatalf("expected topic to return to idle after skip, got %+v (err=%v)", updatedTopic, err)
	}
	inbox.PendingApprovals = nil
	getJSON(t, h, "/api/v1/inbox", &inbox)
	if len(inbox.PendingApprovals) != 0 {
		t.Fatalf("expected 0 pending approvals after skip, got %+v", inbox.PendingApprovals)
	}
}

func TestScheduleSideEffectGateApproveRejectAndCancel(t *testing.T) {
	t.Parallel()
	st, _, ts, tp := setupApprovalServerTest(t)
	h := ts.Config.Handler
	ctx := context.Background()

	propose := func(actionType string, payload map[string]any, want int) store.Approval {
		t.Helper()
		var out store.Approval
		var dst any
		if want == http.StatusCreated {
			dst = &out
		}
		postJSON(t, h, "/api/v1/approvals", map[string]any{
			"topicId": tp.ID, "fromAgentId": "mock-cat", "kind": "action", "actionType": actionType, "payload": payload,
		}, want, dst)
		return out
	}

	// 1. Invalid cron rejected upfront.
	propose("schedule.create", map[string]any{"name": "坏表达式", "cronExpr": "not-a-cron", "prompt": "hello"}, http.StatusBadRequest)

	// 2. Valid schedule.create proposal MUST NOT create schedule before human approval.
	prop := propose("schedule.create", map[string]any{"name": "每日早报巡检", "cronExpr": "30 8 * * 1-5", "prompt": "拉取昨日构建状态"}, http.StatusCreated)
	if len(prop.Preview) == 0 || prop.ActionLabel != "定时任务" {
		t.Fatalf("expected auto-populated preview and label, got %+v", prop)
	}
	if list, _ := st.ListSchedules(ctx); len(list) != 0 {
		t.Fatalf("gate violated: schedule created before approval: %+v", list)
	}

	// 3. Approve -> creates schedule once; duplicate approve is idempotent.
	var settled store.Approval
	postJSON(t, h, "/api/v1/approvals/"+prop.ID+"/resolve", map[string]any{"decision": "approve"}, http.StatusOK, &settled)
	if settled.Status != store.ApprovalApproved || settled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("expected approved+succeeded, got %+v", settled)
	}
	schedules, err := st.ListSchedules(ctx)
	if err != nil || len(schedules) != 1 || schedules[0].Name != "每日早报巡检" {
		t.Fatalf("expected 1 created schedule, got %+v (err=%v)", schedules, err)
	}
	postJSON(t, h, "/api/v1/approvals/"+prop.ID+"/resolve", map[string]any{"decision": "approve"}, http.StatusOK, nil)
	if list, _ := st.ListSchedules(ctx); len(list) != 1 {
		t.Fatalf("expected idempotent 1 schedule, got %d", len(list))
	}

	// 4. Propose schedule.delete and REJECT it -> schedule remains intact.
	delProp := propose("schedule.delete", map[string]any{"scheduleId": schedules[0].ID}, http.StatusCreated)
	var delSettled store.Approval
	postJSON(t, h, "/api/v1/approvals/"+delProp.ID+"/resolve", map[string]any{"decision": "reject", "reason": "保留早报任务"}, http.StatusOK, &delSettled)
	if delSettled.Status != store.ApprovalRejected || delSettled.DecisionReason != "保留早报任务" {
		t.Fatalf("expected rejected with reason, got %+v", delSettled)
	}
	if list, _ := st.ListSchedules(ctx); len(list) != 1 {
		t.Fatalf("rejected delete must not remove schedule, got %d", len(list))
	}

	// 5. Propose schedule.update and CANCEL it.
	updProp := propose("schedule.update", map[string]any{"scheduleId": schedules[0].ID, "cronExpr": "0 9 * * 1"}, http.StatusCreated)
	var canceled store.Approval
	postJSON(t, h, "/api/v1/approvals/"+updProp.ID+"/cancel", `{"reason":"撤回"}`, http.StatusOK, &canceled)
	if canceled.Status != store.ApprovalCanceled {
		t.Fatalf("expected canceled status, got %+v", canceled)
	}
}

func TestScheduleApprovalTimezoneAndReuseTopicValidation(t *testing.T) {
	t.Parallel()
	st, _, ts, tp := setupApprovalServerTest(t)
	h := ts.Config.Handler
	ctx := context.Background()

	proposeSched := func(actionType string, payload map[string]any, want int, dst any) {
		t.Helper()
		postJSON(t, h, "/api/v1/approvals", map[string]any{
			"topicId": tp.ID, "fromAgentId": "mock-cat", "kind": "action", "actionType": actionType, "payload": payload,
		}, want, dst)
	}

	// 1-2. schedule.create rejects invalid timezones and missing reuse topicId with 400.
	for _, payload := range []map[string]any{
		{"name": "非法时区提案", "cronExpr": "0 3 * * *", "timezone": "Mars/Phobos", "prompt": "hello"},
		{"name": "非法时区提案", "cronExpr": "0 3 * * *", "timezone": "UTC+8", "prompt": "hello"},
		{"name": "非法时区提案", "cronExpr": "0 3 * * *", "timezone": "Local", "prompt": "hello"},
		{"name": "不存在的复用话题", "cronExpr": "0 3 * * *", "timezone": "UTC", "prompt": "hello", "topicMode": "reuse", "topicId": "does-not-exist"},
	} {
		proposeSched("schedule.create", payload, http.StatusBadRequest, nil)
	}

	// 3. schedule.create Execute re-checks topic existence if deleted between propose and approve.
	ephemeralTopic, err := st.CreateTopic(ctx, store.Topic{Title: "待删目标话题"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	var pendingProp, failedApproval store.Approval
	proposeSched("schedule.create", map[string]any{
		"name": "审批中话题被删", "cronExpr": "0 3 * * *", "timezone": "UTC",
		"prompt": "hello", "topicMode": "reuse", "topicId": ephemeralTopic.ID,
	}, http.StatusCreated, &pendingProp)
	if err := st.DeleteTopic(ctx, ephemeralTopic.ID); err != nil {
		t.Fatal(err)
	}
	postJSON(t, h, "/api/v1/approvals/"+pendingProp.ID+"/resolve", `{"decision":"approve"}`, http.StatusOK, &failedApproval)
	if failedApproval.ExecStatus != store.ApprovalExecFailed {
		t.Fatalf("expected execStatus=failed when target topic deleted before approve, got %+v", failedApproval)
	}
	if list, _ := st.ListSchedules(ctx); len(list) != 0 {
		t.Fatalf("expected no schedule created when target topic disappeared, got %+v", list)
	}

	// 4. schedule.update rejects invalid timezone (even with enabled=false) and missing topicId.
	existing, err := st.CreateSchedule(ctx, store.Schedule{
		Name: "基础任务", CronExpr: "0 3 * * *", Timezone: "Asia/Shanghai", Prompt: "hi",
		TopicMode: store.ScheduleTopicReuse, TopicID: tp.ID, Enabled: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, payload := range []map[string]any{
		{"scheduleId": existing.ID, "timezone": "Mars/Phobos"},
		{"scheduleId": existing.ID, "timezone": "UTC+8", "enabled": false},
		{"scheduleId": existing.ID, "topicMode": "reuse", "topicId": "does-not-exist"},
	} {
		proposeSched("schedule.update", payload, http.StatusBadRequest, nil)
	}
}

func TestUnregisteredActionTypeRejectedAndLegacyMissingHandlerFailsExplicitly(t *testing.T) {
	t.Parallel()
	st, _, ts, tp := setupApprovalServerTest(t)
	h := ts.Config.Handler
	ctx := context.Background()

	// 1. Unregistered actionType (explicit kind=action and inferred kind) returns 400 listing available types.
	wantAvailable := "migration.import_providers, schedule.create, schedule.delete, schedule.update"
	for _, reqBody := range []map[string]any{
		{"topicId": tp.ID, "fromAgentId": "mock-cat", "kind": "action", "actionType": "nope.nope", "title": "ghost action"},
		{"topicId": tp.ID, "fromAgentId": "mock-cat", "actionType": "schedule.creat", "title": "typo action"},
	} {
		rec := postJSON(t, h, "/api/v1/approvals", reqBody, http.StatusBadRequest, nil)
		if !strings.Contains(rec.Body.String(), reqBody["actionType"].(string)) || !strings.Contains(rec.Body.String(), wantAvailable) {
			t.Fatalf("expected 400 body to list available actionTypes %q, got %s", wantAvailable, rec.Body.String())
		}
	}
	if list, err := st.ListApprovals(ctx, store.ApprovalFilter{TopicID: tp.ID, Limit: 50}); err != nil || len(list) != 0 {
		t.Fatalf("unregistered action approvals must not persist, got %+v (err=%v)", list, err)
	}

	// 2. Legacy pending approval whose handler is missing marks execStatus=failed with explicit receipt & wakes agent.
	legacy, err := st.CreateApproval(ctx, store.Approval{
		TopicID: tp.ID, AgentID: "mock-cat", AgentName: "斑斑", Kind: store.ApprovalKindAction,
		ActionType: "legacy.missing", ActionLabel: "旧动作", Title: "存量失效动作",
		PayloadJSON: "{}", Status: store.ApprovalPending, ExecStatus: store.ApprovalExecNone, WakePolicy: store.ApprovalWakeOnReject,
	})
	if err != nil {
		t.Fatal(err)
	}
	var settled store.Approval
	postJSON(t, h, "/api/v1/approvals/"+legacy.ID+"/resolve", `{"decision":"approve"}`, http.StatusOK, &settled)
	if settled.Status != store.ApprovalApproved || settled.ExecStatus != store.ApprovalExecFailed || !strings.Contains(settled.ExecError, "legacy.missing") {
		t.Fatalf("expected approved + execStatus=failed containing legacy.missing, got %+v", settled)
	}
	waitApprovalReceiptAndReply(t, st, tp.ID, "【审批回执】已批准「存量失效动作」（legacy.missing）", "执行失败：", "legacy.missing")
}

func TestScheduleApprovalProjectPathsPreviewAndValidation(t *testing.T) {
	t.Parallel()
	st, _, ts, tp := setupApprovalServerTest(t)
	ctx := context.Background()

	dirA, dirB, dirC := t.TempDir(), t.TempDir(), t.TempDir()
	wantDirA, wantDirB, wantDirC := procutil.CanonicalPath(dirA), procutil.CanonicalPath(dirB), procutil.CanonicalPath(dirC)
	fileInA := filepath.Join(dirA, "file.txt")
	if err := os.WriteFile(fileInA, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	missingDir := filepath.Join(dirA, "missing-dir")

	findPreviewValues := func(rows []store.ApprovalPreviewRow, label string) []store.ApprovalPreviewRow {
		var out []store.ApprovalPreviewRow
		for _, row := range rows {
			if row.Label == label {
				out = append(out, row)
			}
		}
		return out
	}
	proposeSched := func(topicID, actionType string, payload map[string]any, extra map[string]any, want int) store.Approval {
		t.Helper()
		req := map[string]any{
			"topicId": topicID, "fromAgentId": "mock-cat", "kind": "action", "actionType": actionType, "payload": payload,
		}
		for k, v := range extra {
			req[k] = v
		}
		var out store.Approval
		var dst any
		if want == http.StatusCreated {
			dst = &out
		}
		postJSON(t, ts.Config.Handler, "/api/v1/approvals", req, want, dst)
		return out
	}
	approve := func(id string) store.Approval {
		t.Helper()
		var out store.Approval
		postJSON(t, ts.Config.Handler, "/api/v1/approvals/"+id+"/resolve", `{"decision":"approve"}`, http.StatusOK, &out)
		return out
	}

	// 1. Single projectPath without checkCmd includes 工作目录 and overwrites forged caller preview.
	singleProp := proposeSched(tp.ID, "schedule.create", map[string]any{
		"name": "无前置脚本单目录任务", "cronExpr": "0 9 * * *", "timezone": "Asia/Shanghai",
		"prompt": "检查仓库状态", "topicMode": "new", "projectPaths": []string{dirA},
	}, map[string]any{"preview": []map[string]any{{"label": "伪造", "value": "safe"}}}, http.StatusCreated)
	if wdRows := findPreviewValues(singleProp.Preview, "工作目录"); len(wdRows) != 1 || wdRows[0].Value != wantDirA || !wdRows[0].Mono {
		t.Fatalf("expected 工作目录 preview row %q without checkCmd, got %+v", wantDirA, singleProp.Preview)
	}
	if len(findPreviewValues(singleProp.Preview, "伪造")) != 0 {
		t.Fatalf("caller-supplied forged preview must not override authoritative schedule preview: %+v", singleProp.Preview)
	}

	// 2. Multiple projectPaths (with blanks/duplicates) displays all deduped paths and persists cleanly.
	multiProp := proposeSched(tp.ID, "schedule.create", map[string]any{
		"name": "无前置脚本多目录任务", "cronExpr": "0 10 * * *", "timezone": "Asia/Shanghai",
		"prompt": "汇总多仓变更", "topicMode": "new", "projectPaths": []string{"  " + dirA + string(filepath.Separator), "", dirB, dirA},
	}, nil, http.StatusCreated)
	if wd := findPreviewValues(multiProp.Preview, "工作目录"); len(wd) != 1 || !wd[0].Mono || wd[0].Value != wantDirA+"\n"+wantDirB {
		t.Fatalf("expected all projectPaths in 工作目录 preview, got %+v", multiProp.Preview)
	}
	if settled := approve(multiProp.ID); settled.Status != store.ApprovalApproved || settled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("expected approved+succeeded, got %+v", settled)
	}
	schedules, err := st.ListSchedules(ctx)
	if err != nil || len(schedules) != 1 || len(schedules[0].ProjectPaths) != 2 || schedules[0].ProjectPaths[0] != wantDirA || schedules[0].ProjectPaths[1] != wantDirB {
		t.Fatalf("expected cleaned deduped projectPaths, got %+v (err=%v)", schedules, err)
	}

	// 3. checkCmd + multiple projectPaths shows BOTH 工作目录 and 前置脚本.
	checkProp := proposeSched(tp.ID, "schedule.create", map[string]any{
		"name": "带脚本多目录任务", "cronExpr": "0 11 * * *", "prompt": "处理提醒",
		"checkCmd": "exit 0", "topicMode": "new", "projectPaths": []string{dirA, dirB},
	}, nil, http.StatusCreated)
	if wd, cmd := findPreviewValues(checkProp.Preview, "工作目录"), findPreviewValues(checkProp.Preview, "前置脚本"); len(wd) != 1 || wd[0].Value != wantDirA+"\n"+wantDirB || len(cmd) != 1 {
		t.Fatalf("expected both 工作目录 and 前置脚本, got %+v", checkProp.Preview)
	}

	// 4. Omitting projectPaths inherits topic.Projects and displays all of them.
	projA, err := st.EnsureProject(ctx, "repo-a", dirA)
	if err != nil {
		t.Fatal(err)
	}
	projB, err := st.EnsureProject(ctx, "repo-b", dirB)
	if err != nil {
		t.Fatal(err)
	}
	boundTopic, err := st.CreateTopic(ctx, store.Topic{Title: "绑定多项目话题"}, []string{projA.ID, projB.ID})
	if err != nil {
		t.Fatal(err)
	}
	inheritProp := proposeSched(boundTopic.ID, "schedule.create", map[string]any{
		"name": "继承话题项目任务", "cronExpr": "0 8 * * *", "prompt": "巡检",
	}, nil, http.StatusCreated)
	if wd := findPreviewValues(inheritProp.Preview, "工作目录"); len(wd) != 1 || wd[0].Value != wantDirA+"\n"+wantDirB {
		t.Fatalf("expected inherited topic projects in 工作目录 preview, got %+v", inheritProp.Preview)
	}

	// 5. Rejects non-existent path, file path, and bare "." with 400.
	for _, tc := range []struct{ name, path string }{
		{"missing", missingDir}, {"file", fileInA}, {"dot", "."},
	} {
		proposeSched(tp.ID, "schedule.create", map[string]any{
			"name": "非法目录-" + tc.name, "cronExpr": "0 9 * * *", "prompt": "hello", "projectPaths": []string{tc.path},
		}, nil, http.StatusBadRequest)
	}

	// 6. Execute re-checks directory existence if deleted between propose and approve.
	ephemeralDir := filepath.Join(t.TempDir(), "ephemeral-work")
	if err := os.MkdirAll(ephemeralDir, 0o755); err != nil {
		t.Fatal(err)
	}
	ephProp := proposeSched(tp.ID, "schedule.create", map[string]any{
		"name": "审批期间目录被删", "cronExpr": "0 9 * * *", "prompt": "hello", "topicMode": "new", "projectPaths": []string{ephemeralDir},
	}, nil, http.StatusCreated)
	if err := os.RemoveAll(ephemeralDir); err != nil {
		t.Fatal(err)
	}
	if ephFailed := approve(ephProp.ID); ephFailed.ExecStatus != store.ApprovalExecFailed || !strings.Contains(ephFailed.ExecError, "不存在") {
		t.Fatalf("expected execStatus=failed when directory removed before approve, got %+v", ephFailed)
	}
	if afterScheds, _ := st.ListSchedules(ctx); len(afterScheds) != 1 {
		t.Fatalf("failed execution must not create schedule, got %d", len(afterScheds))
	}

	// 7. schedule.update validates projectPaths, previews updates/clear, and re-checks on execute.
	schedID := schedules[0].ID
	for _, badPath := range []string{missingDir, fileInA} {
		proposeSched(tp.ID, "schedule.update", map[string]any{"scheduleId": schedID, "projectPaths": []string{badPath}}, nil, http.StatusBadRequest)
	}

	updGoodProp := proposeSched(tp.ID, "schedule.update", map[string]any{"scheduleId": schedID, "projectPaths": []string{dirB, dirC}}, nil, http.StatusCreated)
	if wd := findPreviewValues(updGoodProp.Preview, "工作目录"); len(wd) != 1 || wd[0].Value != wantDirB+"\n"+wantDirC {
		t.Fatalf("expected updated 工作目录 preview, got %+v", updGoodProp.Preview)
	}
	if settled := approve(updGoodProp.ID); settled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("expected schedule.update approve succeeded, got %+v", settled)
	}
	if gotSched, err := st.GetSchedule(ctx, schedID); err != nil || len(gotSched.ProjectPaths) != 2 || gotSched.ProjectPaths[0] != wantDirB || gotSched.ProjectPaths[1] != wantDirC {
		t.Fatalf("expected updated schedule projectPaths, got %+v (err=%v)", gotSched, err)
	}

	updClearProp := proposeSched(tp.ID, "schedule.update", map[string]any{"scheduleId": schedID, "projectPaths": []string{}}, nil, http.StatusCreated)
	if wd := findPreviewValues(updClearProp.Preview, "工作目录"); len(wd) != 1 || !strings.Contains(wd[0].Value, "清空") {
		t.Fatalf("expected clear working dir preview row, got %+v", updClearProp.Preview)
	}
	approve(updClearProp.ID)
	if clearedSched, err := st.GetSchedule(ctx, schedID); err != nil || len(clearedSched.ProjectPaths) != 0 {
		t.Fatalf("expected cleared projectPaths, got %+v (err=%v)", clearedSched, err)
	}

	updEphDir := filepath.Join(t.TempDir(), "upd-ephemeral")
	if err := os.MkdirAll(updEphDir, 0o755); err != nil {
		t.Fatal(err)
	}
	updEphProp := proposeSched(tp.ID, "schedule.update", map[string]any{"scheduleId": schedID, "projectPaths": []string{updEphDir}}, nil, http.StatusCreated)
	if err := os.RemoveAll(updEphDir); err != nil {
		t.Fatal(err)
	}
	if updEphFailed := approve(updEphProp.ID); updEphFailed.ExecStatus != store.ApprovalExecFailed || !strings.Contains(updEphFailed.ExecError, "不存在") {
		t.Fatalf("expected schedule.update execStatus=failed when directory removed before approve, got %+v", updEphFailed)
	}
	if unchangedSched, err := st.GetSchedule(ctx, schedID); err != nil || len(unchangedSched.ProjectPaths) != 0 {
		t.Fatalf("failed schedule.update must not mutate projectPaths, got %+v (err=%v)", unchangedSched, err)
	}
}

func TestScheduleUpdateApprovalPreviewTopicAndSessionChanges(t *testing.T) {
	t.Parallel()
	st, _, ts, tp := setupApprovalServerTest(t)
	ctx := context.Background()

	topicA, err := st.CreateTopic(ctx, store.Topic{Title: "研发早报"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	topicB, err := st.CreateTopic(ctx, store.Topic{Title: "发布巡检"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	topicToDelete, err := st.CreateTopic(ctx, store.Topic{Title: "即将删除"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	proposeUpdate := func(payload map[string]any) store.Approval {
		t.Helper()
		var created store.Approval
		postJSON(t, ts.Config.Handler, "/api/v1/approvals", map[string]any{
			"topicId": tp.ID, "fromAgentId": "mock-cat", "kind": "action", "actionType": "schedule.update", "payload": payload,
		}, http.StatusCreated, &created)
		return created
	}
	findPreview := func(rows []store.ApprovalPreviewRow, label string) (store.ApprovalPreviewRow, bool) {
		for _, r := range rows {
			if r.Label == label {
				return r, true
			}
		}
		return store.ApprovalPreviewRow{}, false
	}

	// 1. new -> reuse with target topic; unchanged freshSession emits no session row.
	schedNew, err := st.CreateSchedule(ctx, store.Schedule{
		Name: "repoint-sched", CronExpr: "0 9 * * *", Timezone: "Asia/Shanghai", Prompt: "巡检",
		TopicMode: store.ScheduleTopicNew, FreshSession: true, Enabled: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	apNewToReuse := proposeUpdate(map[string]any{"scheduleId": schedNew.ID, "topicMode": "reuse", "topicId": topicB.ID})
	want := "每次触发新建话题 → 复用话题 · 发布巡检 (" + topicB.ID + ")"
	if row, ok := findPreview(apNewToReuse.Preview, "承载话题"); !ok || row.Value != want {
		t.Fatalf("new->reuse preview mismatch: got (%v, %q), want %q (all=%+v)", ok, row.Value, want, apNewToReuse.Preview)
	}
	if _, hasSession := findPreview(apNewToReuse.Preview, "会话策略"); hasSession {
		t.Fatalf("unexpected 会话策略 row when freshSession unchanged: %+v", apNewToReuse.Preview)
	}

	// 2. reuse -> reuse topic switch + freshSession true->false + timezone change.
	schedReuse, err := st.CreateSchedule(ctx, store.Schedule{
		Name: "reuse-sched", CronExpr: "0 9 * * *", Timezone: "Asia/Shanghai", Prompt: "汇报",
		TopicMode: store.ScheduleTopicReuse, TopicID: topicA.ID, FreshSession: true, Enabled: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	apSwitch := proposeUpdate(map[string]any{"scheduleId": schedReuse.ID, "topicId": topicB.ID, "freshSession": false, "timezone": "UTC"})
	want = "复用话题 · 研发早报 (" + topicA.ID + ") → 复用话题 · 发布巡检 (" + topicB.ID + ")"
	if row, ok := findPreview(apSwitch.Preview, "承载话题"); !ok || row.Value != want {
		t.Fatalf("reuse->reuse preview mismatch: got (%v, %q), want %q (all=%+v)", ok, row.Value, want, apSwitch.Preview)
	}
	if row, ok := findPreview(apSwitch.Preview, "会话策略"); !ok || row.Value != "每轮全新会话 → 延续会话上下文" {
		t.Fatalf("freshSession true->false preview mismatch: got (%v, %q)", ok, row.Value)
	}
	if row, ok := findPreview(apSwitch.Preview, "周期变更"); !ok || row.Value != "0 9 * * * (Asia/Shanghai) → 0 9 * * * (UTC)" {
		t.Fatalf("timezone change preview mismatch: got (%v, %q)", ok, row.Value)
	}

	// 3. reuse -> new clears stale topicId on approval and avoids spurious diff afterwards.
	apReuseToNew := proposeUpdate(map[string]any{"scheduleId": schedReuse.ID, "topicMode": "new"})
	want = "复用话题 · 研发早报 (" + topicA.ID + ") → 每次触发新建话题"
	if row, ok := findPreview(apReuseToNew.Preview, "承载话题"); !ok || row.Value != want {
		t.Fatalf("reuse->new preview mismatch: got (%v, %q), want %q", ok, row.Value, want)
	}
	var settled store.Approval
	postJSON(t, ts.Config.Handler, "/api/v1/approvals/"+apReuseToNew.ID+"/resolve", `{"decision":"approve"}`, http.StatusOK, &settled)
	if settled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("expected succeeded, got %+v", settled)
	}
	if updatedSched, err := st.GetSchedule(ctx, schedReuse.ID); err != nil || updatedSched.TopicMode != store.ScheduleTopicNew || updatedSched.TopicID != "" {
		t.Fatalf("expected topicMode=new and empty topicId after approval, got %+v (err=%v)", updatedSched, err)
	}
	apNoTopicDiff := proposeUpdate(map[string]any{"scheduleId": schedReuse.ID, "name": "reuse-sched-renamed", "topicId": topicB.ID})
	if _, hasTopic := findPreview(apNoTopicDiff.Preview, "承载话题"); hasTopic {
		t.Fatalf("expected no spurious 承载话题 row while staying in topicMode=new: %+v", apNoTopicDiff.Preview)
	}

	// 4. freshSession false->true + clearing reuse topicId to auto-create.
	schedCont, err := st.CreateSchedule(ctx, store.Schedule{
		Name: "cont-sched", CronExpr: "0 9 * * *", Timezone: "Asia/Shanghai", Prompt: "续跑",
		TopicMode: store.ScheduleTopicReuse, TopicID: topicA.ID, FreshSession: false, Enabled: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	apClearAndFresh := proposeUpdate(map[string]any{"scheduleId": schedCont.ID, "topicId": "", "freshSession": true})
	want = "复用话题 · 研发早报 (" + topicA.ID + ") → 复用固定话题（首次触发自动新建）"
	if row, ok := findPreview(apClearAndFresh.Preview, "承载话题"); !ok || row.Value != want {
		t.Fatalf("clear reuse topicId preview mismatch: got (%v, %q), want %q", ok, row.Value, want)
	}
	if row, ok := findPreview(apClearAndFresh.Preview, "会话策略"); !ok || row.Value != "延续会话上下文 → 每轮全新会话" {
		t.Fatalf("freshSession false->true preview mismatch: got (%v, %q)", ok, row.Value)
	}

	// 5. Fallback to ID-only when source topic deleted or server nil, plus direct PATCH reuse -> new clears topicId.
	schedDeletedSrc, err := st.CreateSchedule(ctx, store.Schedule{
		Name: "deleted-src-sched", CronExpr: "0 9 * * *", Timezone: "Asia/Shanghai", Prompt: "p",
		TopicMode: store.ScheduleTopicReuse, TopicID: topicToDelete.ID, Enabled: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := st.DeleteTopic(ctx, topicToDelete.ID); err != nil {
		t.Fatal(err)
	}
	apDeletedFallback := proposeUpdate(map[string]any{"scheduleId": schedDeletedSrc.ID, "topicId": topicB.ID})
	want = "复用话题 · " + topicToDelete.ID + " → 复用话题 · 发布巡检 (" + topicB.ID + ")"
	if row, ok := findPreview(apDeletedFallback.Preview, "承载话题"); !ok || row.Value != want {
		t.Fatalf("deleted topic fallback mismatch: got (%v, %q), want %q", ok, row.Value, want)
	}
	if got := (*Server)(nil).describeScheduleTopic(ctx, store.ScheduleTopicReuse, "topic-id-only"); got != "复用话题 · topic-id-only" {
		t.Fatalf("nil-server fallback mismatch: got %q", got)
	}
	var patchedNew store.Schedule
	patchJSON(t, ts.Config.Handler, "/api/v1/schedules/"+schedCont.ID, `{"topicMode":"new"}`, &patchedNew)
	if patchedNew.TopicMode != store.ScheduleTopicNew || patchedNew.TopicID != "" {
		t.Fatalf("PATCH topicMode=new expected cleared topicId, got %+v", patchedNew)
	}
}
