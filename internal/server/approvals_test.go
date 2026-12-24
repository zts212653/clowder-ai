package server

import (
	"bytes"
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
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupApprovalServerTest(t *testing.T) (*store.Store, *engine.Engine, *httptest.Server, store.Topic) {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "approvals.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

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
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "审批测试话题"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	t.Cleanup(func() { srv.Close() })
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return st, eng, ts, tp
}

func TestStructuredDecisionApprovalFlowAndIdempotency(t *testing.T) {
	t.Parallel()
	st, _, ts, tp := setupApprovalServerTest(t)
	ctx := context.Background()

	// 1. Submit structured decision card.
	createBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "decision",
		"title":       "超时策略选哪一档？",
		"summary":     "外部插件 Hook 超时上限",
		"options": []map[string]any{
			{"id": "opt-1", "label": "15秒硬超时（推荐）", "recommended": true},
			{"id": "opt-2", "label": "30秒超时"},
		},
	})
	resp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(createBody))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201, got %d", resp.StatusCode)
	}
	var created store.Approval
	if err := json.NewDecoder(resp.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}
	if created.Status != store.ApprovalPending || created.CardMessageID == "" {
		t.Fatalf("expected pending approval with cardMessageId, got %+v", created)
	}

	// 2. Verify GET /api/v1/inbox surfaces the pending approval.
	inboxResp, err := http.Get(ts.URL + "/api/v1/inbox")
	if err != nil {
		t.Fatal(err)
	}
	defer inboxResp.Body.Close()
	var inbox struct {
		PendingApprovals []store.Approval `json:"pendingApprovals"`
		HandledApprovals []store.Approval `json:"handledApprovals"`
	}
	if err := json.NewDecoder(inboxResp.Body).Decode(&inbox); err != nil {
		t.Fatal(err)
	}
	if len(inbox.PendingApprovals) != 1 || inbox.PendingApprovals[0].ID != created.ID {
		t.Fatalf("expected 1 pending approval in inbox, got %+v", inbox.PendingApprovals)
	}

	// 3. Resolve decision with option + human note.
	resBody, _ := json.Marshal(map[string]any{
		"decision": "choose",
		"option":   "opt-1",
		"reason":   "优先保护主服务稳定性",
	})
	resResp, err := http.Post(ts.URL+"/api/v1/approvals/"+created.ID+"/resolve", "application/json", bytes.NewReader(resBody))
	if err != nil {
		t.Fatal(err)
	}
	defer resResp.Body.Close()
	if resResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on resolve, got %d", resResp.StatusCode)
	}
	var settled store.Approval
	if err := json.NewDecoder(resResp.Body).Decode(&settled); err != nil {
		t.Fatal(err)
	}
	if settled.Status != store.ApprovalApproved || settled.ChosenOption != "15秒硬超时（推荐）" || settled.DecisionReason != "优先保护主服务稳定性" {
		t.Fatalf("unexpected settled decision: %+v", settled)
	}

	// 4. Duplicate resolve must be idempotent.
	dupBody, _ := json.Marshal(map[string]any{"decision": "reject", "reason": "should be ignored"})
	dupResp, err := http.Post(ts.URL+"/api/v1/approvals/"+created.ID+"/resolve", "application/json", bytes.NewReader(dupBody))
	if err != nil {
		t.Fatal(err)
	}
	defer dupResp.Body.Close()
	var dupSettled store.Approval
	_ = json.NewDecoder(dupResp.Body).Decode(&dupSettled)
	if dupSettled.Status != store.ApprovalApproved || dupSettled.ChosenOption != "15秒硬超时（推荐）" {
		t.Fatalf("expected idempotent approved state, got %+v", dupSettled)
	}

	// 5. Verify receipt message written and proposing mock agent woken.
	deadline := time.Now().Add(3 * time.Second)
	foundReceipt, foundReply := false, false
	for time.Now().Before(deadline) {
		msgs, _ := st.ListMessages(ctx, tp.ID, 0)
		for _, m := range msgs {
			if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "【拍板回执】") {
				foundReceipt = true
			}
			if m.SenderType == store.SenderAgent && m.Status == store.StatusComplete && m.AgentID == "mock-cat" {
				foundReply = true
			}
		}
		if foundReceipt && foundReply {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !foundReceipt || !foundReply {
		t.Fatalf("expected both receipt and agent wakeup reply (receipt=%v, reply=%v)", foundReceipt, foundReply)
	}
}

func TestDecisionApprovalWorkRefsHTTPFlow(t *testing.T) {
	t.Parallel()
	st, eng, ts, tp := setupApprovalServerTest(t)
	eng.SetCLIEnv(ts.URL, "clowder", filepath.Join(t.TempDir(), "clowder.db"))

	uploadWork := func(slug, title, note, fileName, content string) store.Work {
		t.Helper()
		resp := uploadMultipartWork(t, ts.URL, map[string]string{
			"slug":    slug,
			"title":   title,
			"note":    note,
			"topicId": tp.ID,
			"agentId": "mock-cat",
		}, fileName, []byte(content))
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusCreated {
			b, _ := io.ReadAll(resp.Body)
			t.Fatalf("publish %s status=%d body=%s", slug, resp.StatusCode, string(b))
		}
		var pub struct {
			Work    store.Work        `json:"work"`
			Version store.WorkVersion `json:"version"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&pub); err != nil {
			t.Fatalf("decode publish %s: %v", slug, err)
		}
		return pub.Work
	}

	uxV1 := uploadWork("approval-works-ux", "交互稿 v1", "初版", "ux.html", "<!doctype html><h1>v1</h1>")
	spec := uploadWork("approval-works-spec", "技术方案", "规格", "spec.md", "# 技术方案\n\n方案正文。\n")

	payloadWorkRefs := func(a store.Approval) map[string]json.RawMessage {
		t.Helper()
		var obj map[string]json.RawMessage
		if err := json.Unmarshal([]byte(a.PayloadJSON), &obj); err != nil {
			t.Fatalf("decode payloadJson %q: %v", a.PayloadJSON, err)
		}
		return obj
	}
	decodeRefs := func(a store.Approval) []store.WorkCardRef {
		t.Helper()
		obj := payloadWorkRefs(a)
		raw, ok := obj["workRefs"]
		if !ok {
			t.Fatalf("expected workRefs in payloadJson %s", a.PayloadJSON)
		}
		var refs []store.WorkCardRef
		if err := json.Unmarshal(raw, &refs); err != nil {
			t.Fatalf("decode workRefs: %v", err)
		}
		return refs
	}

	// 1. Create decision card through HTTP with work slugs, a forged workRefs field
	// and an unrelated field that must survive normalization.
	createBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "decision",
		"title":       "方案拍板：资料集中挂载",
		"summary":     "交互稿与方案紧贴拍板卡",
		"options": []map[string]any{
			{"id": "opt-1", "label": "按方案推进（推荐）", "recommended": true},
			{"id": "opt-2", "label": "调整方案"},
		},
		"payload": map[string]any{
			"works":    []string{"approval-works-ux", spec.ID},
			"workRefs": []map[string]any{{"workId": "wk_forged", "version": 99}},
			"meta":     map[string]any{"source": "http-test"},
		},
	})
	resp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(createBody))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("create approval status=%d body=%s", resp.StatusCode, string(b))
	}
	var created store.Approval
	if err := json.NewDecoder(resp.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}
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
	inboxResp, err := http.Get(ts.URL + "/api/v1/inbox")
	if err != nil {
		t.Fatal(err)
	}
	defer inboxResp.Body.Close()
	var inbox struct {
		PendingApprovals []store.Approval `json:"pendingApprovals"`
	}
	if err := json.NewDecoder(inboxResp.Body).Decode(&inbox); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, a := range inbox.PendingApprovals {
		if a.ID == created.ID {
			found = true
			inboxRefs := decodeRefs(a)
			if len(inboxRefs) != 2 || inboxRefs[0].Version != 1 || inboxRefs[0].WorkID != uxV1.ID {
				t.Fatalf("inbox approval refs mismatch: %+v", inboxRefs)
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
	listResp, err := http.Get(ts.URL + "/api/v1/approvals?topicId=" + url.QueryEscape(tp.ID))
	if err != nil {
		t.Fatal(err)
	}
	defer listResp.Body.Close()
	var listed struct {
		Approvals []store.Approval `json:"approvals"`
	}
	if err := json.NewDecoder(listResp.Body).Decode(&listed); err != nil {
		t.Fatal(err)
	}
	foundListed := false
	for _, a := range listed.Approvals {
		if a.ID != created.ID {
			continue
		}
		foundListed = true
		storedRefs := decodeRefs(a)
		if len(storedRefs) != 2 || storedRefs[0].Version != 1 || storedRefs[0].Title != "交互稿 v1" {
			t.Fatalf("stored approval drifted after v2 publish: %+v", storedRefs)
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
	badBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "decision",
		"title":       "无效作品拍板",
		"payload":     map[string]any{"works": []string{"missing-slug-http"}},
	})
	badResp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(badBody))
	if err != nil {
		t.Fatal(err)
	}
	defer badResp.Body.Close()
	badRaw, _ := io.ReadAll(badResp.Body)
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for missing work, got %d body=%s", badResp.StatusCode, string(badRaw))
	}
	if !strings.Contains(string(badRaw), "missing-slug-http") {
		t.Fatalf("expected error to cite missing slug, got %s", string(badRaw))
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
	ctx := context.Background()

	createBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "decision",
		"title":       "缓存策略怎么选？",
		"summary":     "请选择一档默认缓存策略",
		"options": []map[string]any{
			{"id": "opt-1", "label": "内存缓存（推荐）", "recommended": true},
			{"id": "opt-2", "label": "落盘缓存"},
		},
	})
	resp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(createBody))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201, got %d", resp.StatusCode)
	}
	var created store.Approval
	if err := json.NewDecoder(resp.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}

	// Decline all options with user feedback.
	resBody, _ := json.Marshal(map[string]any{
		"decision": "reject",
		"reason":   "两个方案都太重，改成按需加载",
	})
	resResp, err := http.Post(ts.URL+"/api/v1/approvals/"+created.ID+"/resolve", "application/json", bytes.NewReader(resBody))
	if err != nil {
		t.Fatal(err)
	}
	defer resResp.Body.Close()
	if resResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on reject, got %d", resResp.StatusCode)
	}
	var settled store.Approval
	if err := json.NewDecoder(resResp.Body).Decode(&settled); err != nil {
		t.Fatal(err)
	}
	if settled.Status != store.ApprovalRejected || settled.ChosenOption != "" || settled.DecisionReason != "两个方案都太重，改成按需加载" {
		t.Fatalf("unexpected rejected decision state: %+v", settled)
	}

	// Verify inbox clears pending and moves the decision into handled.
	inboxResp, err := http.Get(ts.URL + "/api/v1/inbox")
	if err != nil {
		t.Fatal(err)
	}
	defer inboxResp.Body.Close()
	var inbox struct {
		PendingApprovals []store.Approval `json:"pendingApprovals"`
		HandledApprovals []store.Approval `json:"handledApprovals"`
	}
	if err := json.NewDecoder(inboxResp.Body).Decode(&inbox); err != nil {
		t.Fatal(err)
	}
	if len(inbox.PendingApprovals) != 0 {
		t.Fatalf("expected 0 pending approvals after decline, got %+v", inbox.PendingApprovals)
	}
	if len(inbox.HandledApprovals) != 1 || inbox.HandledApprovals[0].ID != created.ID || inbox.HandledApprovals[0].Status != store.ApprovalRejected {
		t.Fatalf("expected rejected decision in handled approvals, got %+v", inbox.HandledApprovals)
	}

	// Verify custom response receipt is written and proposing agent is woken.
	deadline := time.Now().Add(3 * time.Second)
	foundReceipt, foundReply := false, false
	for time.Now().Before(deadline) {
		msgs, _ := st.ListMessages(ctx, tp.ID, 0)
		for _, m := range msgs {
			if m.SenderType == store.SenderSystem &&
				strings.Contains(m.Content, "【拍板回执】自定义回复") &&
				strings.Contains(m.Content, "两个方案都太重，改成按需加载") {
				foundReceipt = true
			}
			if m.SenderType == store.SenderAgent && m.Status == store.StatusComplete && m.AgentID == "mock-cat" {
				foundReply = true
			}
		}
		if foundReceipt && foundReply {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !foundReceipt || !foundReply {
		t.Fatalf("expected custom response receipt and agent wakeup reply (receipt=%v, reply=%v)", foundReceipt, foundReply)
	}
	// Wait for the first turn's slot to fully settle back to idle before creating the next card,
	// otherwise CreateApproval can observe the previous turn as still active.
	idleDeadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(idleDeadline) {
		if cur, err := st.GetTopic(ctx, tp.ID); err == nil && cur.Status == store.TopicIdle {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}

	// Skip decision without feedback -> writes skipped receipt.
	skipCreateBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "decision",
		"title":       "要不要顺手加埋点？",
		"options": []map[string]any{
			{"id": "opt-1", "label": "加埋点（推荐）", "recommended": true},
			{"id": "opt-2", "label": "暂不加"},
		},
	})
	skipCreateResp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(skipCreateBody))
	if err != nil {
		t.Fatal(err)
	}
	defer skipCreateResp.Body.Close()
	if skipCreateResp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for skip decision create, got %d", skipCreateResp.StatusCode)
	}
	var skipCreated store.Approval
	if err := json.NewDecoder(skipCreateResp.Body).Decode(&skipCreated); err != nil {
		t.Fatal(err)
	}

	agentRepliesBeforeSkip := 0
	if msgs, err := st.ListMessages(ctx, tp.ID, 0); err == nil {
		for _, m := range msgs {
			if m.SenderType == store.SenderAgent && m.AgentID == "mock-cat" {
				agentRepliesBeforeSkip++
			}
		}
	}

	skipBody, _ := json.Marshal(map[string]any{"decision": "reject", "reason": ""})
	skipResp, err := http.Post(ts.URL+"/api/v1/approvals/"+skipCreated.ID+"/resolve", "application/json", bytes.NewReader(skipBody))
	if err != nil {
		t.Fatal(err)
	}
	defer skipResp.Body.Close()
	if skipResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on skip resolve, got %d", skipResp.StatusCode)
	}
	foundSkipped := false
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		msgs, _ := st.ListMessages(ctx, tp.ID, 0)
		for _, m := range msgs {
			if m.SenderType == store.SenderSystem &&
				strings.Contains(m.Content, "【拍板回执】已跳过「要不要顺手加埋点？」") {
				foundSkipped = true
				break
			}
		}
		if foundSkipped {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !foundSkipped {
		t.Fatalf("expected skipped decision receipt")
	}

	// Verify skipping clears inbox and returns topic to idle without waking the agent.
	time.Sleep(250 * time.Millisecond)
	agentRepliesAfterSkip := 0
	msgsAfterSkip, _ := st.ListMessages(ctx, tp.ID, 0)
	for _, m := range msgsAfterSkip {
		if m.SenderType == store.SenderAgent && m.AgentID == "mock-cat" {
			agentRepliesAfterSkip++
		}
	}
	if agentRepliesAfterSkip != agentRepliesBeforeSkip {
		t.Fatalf("skip must not wake agent (before=%d, after=%d)", agentRepliesBeforeSkip, agentRepliesAfterSkip)
	}
	if updatedTopic, err := st.GetTopic(ctx, tp.ID); err != nil || updatedTopic.Status != store.TopicIdle {
		t.Fatalf("expected topic to return to idle after skip, got %+v (err=%v)", updatedTopic, err)
	}
	inboxAfterSkipResp, err := http.Get(ts.URL + "/api/v1/inbox")
	if err != nil {
		t.Fatal(err)
	}
	defer inboxAfterSkipResp.Body.Close()
	var inboxAfterSkip struct {
		PendingApprovals []store.Approval `json:"pendingApprovals"`
	}
	if err := json.NewDecoder(inboxAfterSkipResp.Body).Decode(&inboxAfterSkip); err != nil {
		t.Fatal(err)
	}
	if len(inboxAfterSkip.PendingApprovals) != 0 {
		t.Fatalf("expected 0 pending approvals after skip, got %+v", inboxAfterSkip.PendingApprovals)
	}
}

func TestScheduleSideEffectGateApproveRejectAndCancel(t *testing.T) {
	t.Parallel()
	st, _, ts, tp := setupApprovalServerTest(t)
	ctx := context.Background()

	// 1. Invalid cron must be rejected upfront before persisting an approval.
	badBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "action",
		"actionType":  "schedule.create",
		"payload": map[string]any{
			"name":     "坏表达式",
			"cronExpr": "not-a-cron",
			"prompt":   "hello",
		},
	})
	badResp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(badBody))
	if err != nil {
		t.Fatal(err)
	}
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid cron, got %d", badResp.StatusCode)
	}

	// 2. Valid schedule.create proposal MUST NOT create schedule before human approval.
	goodBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "action",
		"actionType":  "schedule.create",
		"payload": map[string]any{
			"name":     "每日早报巡检",
			"cronExpr": "30 8 * * 1-5",
			"prompt":   "拉取昨日构建状态",
		},
	})
	createResp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(goodBody))
	if err != nil {
		t.Fatal(err)
	}
	defer createResp.Body.Close()
	if createResp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201, got %d", createResp.StatusCode)
	}
	var prop store.Approval
	_ = json.NewDecoder(createResp.Body).Decode(&prop)
	if len(prop.Preview) == 0 || prop.ActionLabel != "定时任务" {
		t.Fatalf("expected auto-populated preview and label, got %+v", prop)
	}
	if list, _ := st.ListSchedules(ctx); len(list) != 0 {
		t.Fatalf("gate violated: schedule created before approval: %+v", list)
	}

	// 3. Approve -> server executes schedule creation exactly once.
	approveBody, _ := json.Marshal(map[string]any{"decision": "approve"})
	apResp, err := http.Post(ts.URL+"/api/v1/approvals/"+prop.ID+"/resolve", "application/json", bytes.NewReader(approveBody))
	if err != nil {
		t.Fatal(err)
	}
	defer apResp.Body.Close()
	var settled store.Approval
	_ = json.NewDecoder(apResp.Body).Decode(&settled)
	if settled.Status != store.ApprovalApproved || settled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("expected approved+succeeded, got %+v", settled)
	}
	schedules, err := st.ListSchedules(ctx)
	if err != nil || len(schedules) != 1 || schedules[0].Name != "每日早报巡检" {
		t.Fatalf("expected 1 created schedule, got %+v (err=%v)", schedules, err)
	}

	// Second approve call must NOT duplicate the schedule.
	apResp2, _ := http.Post(ts.URL+"/api/v1/approvals/"+prop.ID+"/resolve", "application/json", bytes.NewReader(approveBody))
	if apResp2 != nil {
		_ = apResp2.Body.Close()
	}
	if list, _ := st.ListSchedules(ctx); len(list) != 1 {
		t.Fatalf("expected idempotent 1 schedule, got %d", len(list))
	}

	// 4. Propose schedule.delete and REJECT it -> schedule remains intact.
	delBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "action",
		"actionType":  "schedule.delete",
		"payload":     map[string]any{"scheduleId": schedules[0].ID},
	})
	delCreateResp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(delBody))
	if err != nil {
		t.Fatal(err)
	}
	defer delCreateResp.Body.Close()
	var delProp store.Approval
	_ = json.NewDecoder(delCreateResp.Body).Decode(&delProp)

	rejBody, _ := json.Marshal(map[string]any{"decision": "reject", "reason": "保留早报任务"})
	rejResp, err := http.Post(ts.URL+"/api/v1/approvals/"+delProp.ID+"/resolve", "application/json", bytes.NewReader(rejBody))
	if err != nil {
		t.Fatal(err)
	}
	defer rejResp.Body.Close()
	var delSettled store.Approval
	_ = json.NewDecoder(rejResp.Body).Decode(&delSettled)
	if delSettled.Status != store.ApprovalRejected || delSettled.DecisionReason != "保留早报任务" {
		t.Fatalf("expected rejected with reason, got %+v", delSettled)
	}
	if list, _ := st.ListSchedules(ctx); len(list) != 1 {
		t.Fatalf("rejected delete must not remove schedule, got %d", len(list))
	}

	// 5. Propose schedule.update and CANCEL it -> status becomes canceled and topic returns to idle.
	updBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "action",
		"actionType":  "schedule.update",
		"payload":     map[string]any{"scheduleId": schedules[0].ID, "cronExpr": "0 9 * * 1"},
	})
	updCreateResp, _ := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(updBody))
	var updProp store.Approval
	_ = json.NewDecoder(updCreateResp.Body).Decode(&updProp)
	_ = updCreateResp.Body.Close()

	canResp, err := http.Post(ts.URL+"/api/v1/approvals/"+updProp.ID+"/cancel", "application/json", bytes.NewReader([]byte(`{"reason":"撤回"}`)))
	if err != nil {
		t.Fatal(err)
	}
	defer canResp.Body.Close()
	var canceled store.Approval
	_ = json.NewDecoder(canResp.Body).Decode(&canceled)
	if canceled.Status != store.ApprovalCanceled {
		t.Fatalf("expected canceled status, got %+v", canceled)
	}
}

func TestScheduleApprovalTimezoneAndReuseTopicValidation(t *testing.T) {
	t.Parallel()
	st, _, ts, tp := setupApprovalServerTest(t)
	ctx := context.Background()

	// 1. schedule.create rejects invalid timezones
	for _, tz := range []string{"Mars/Phobos", "UTC+8", "Local"} {
		body, _ := json.Marshal(map[string]any{
			"topicId":     tp.ID,
			"fromAgentId": "mock-cat",
			"kind":        "action",
			"actionType":  "schedule.create",
			"payload": map[string]any{
				"name":     "非法时区提案",
				"cronExpr": "0 3 * * *",
				"timezone": tz,
				"prompt":   "hello",
			},
		})
		resp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("schedule.create tz=%q: expected 400, got %d body=%s", tz, resp.StatusCode, string(raw))
		}
	}

	// 2. schedule.create rejects non-existent reuse topicId with 400 (not 404)
	badTopicBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "action",
		"actionType":  "schedule.create",
		"payload": map[string]any{
			"name":      "不存在的复用话题",
			"cronExpr":  "0 3 * * *",
			"timezone":  "UTC",
			"prompt":    "hello",
			"topicMode": "reuse",
			"topicId":   "does-not-exist",
		},
	})
	badTopicResp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(badTopicBody))
	if err != nil {
		t.Fatal(err)
	}
	badTopicRaw, _ := io.ReadAll(badTopicResp.Body)
	badTopicResp.Body.Close()
	if badTopicResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("schedule.create missing topicId: expected 400, got %d body=%s", badTopicResp.StatusCode, string(badTopicRaw))
	}

	// 3. schedule.create Execute re-checks topic existence if deleted between propose and approve
	ephemeralTopic, err := st.CreateTopic(ctx, store.Topic{Title: "待删目标话题"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	validPropBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "action",
		"actionType":  "schedule.create",
		"payload": map[string]any{
			"name":      "审批中话题被删",
			"cronExpr":  "0 3 * * *",
			"timezone":  "UTC",
			"prompt":    "hello",
			"topicMode": "reuse",
			"topicId":   ephemeralTopic.ID,
		},
	})
	validPropResp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(validPropBody))
	if err != nil {
		t.Fatal(err)
	}
	var pendingProp store.Approval
	_ = json.NewDecoder(validPropResp.Body).Decode(&pendingProp)
	validPropResp.Body.Close()
	if validPropResp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for valid proposal, got %d", validPropResp.StatusCode)
	}
	if err := st.DeleteTopic(ctx, ephemeralTopic.ID); err != nil {
		t.Fatal(err)
	}
	resolveResp, err := http.Post(ts.URL+"/api/v1/approvals/"+pendingProp.ID+"/resolve", "application/json", bytes.NewBufferString(`{"decision":"approve"}`))
	if err != nil {
		t.Fatal(err)
	}
	var failedApproval store.Approval
	_ = json.NewDecoder(resolveResp.Body).Decode(&failedApproval)
	resolveResp.Body.Close()
	if failedApproval.ExecStatus != store.ApprovalExecFailed {
		t.Fatalf("expected execStatus=failed when target topic deleted before approve, got %+v", failedApproval)
	}
	if list, _ := st.ListSchedules(ctx); len(list) != 0 {
		t.Fatalf("expected no schedule created when target topic disappeared, got %+v", list)
	}

	// 4. schedule.update rejects invalid timezone (even with enabled=false) and missing topicId
	existing, err := st.CreateSchedule(ctx, store.Schedule{
		Name:      "基础任务",
		CronExpr:  "0 3 * * *",
		Timezone:  "Asia/Shanghai",
		Prompt:    "hi",
		TopicMode: store.ScheduleTopicReuse,
		TopicID:   tp.ID,
		Enabled:   true,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, payload := range []map[string]any{
		{"scheduleId": existing.ID, "timezone": "Mars/Phobos"},
		{"scheduleId": existing.ID, "timezone": "UTC+8", "enabled": false},
		{"scheduleId": existing.ID, "topicMode": "reuse", "topicId": "does-not-exist"},
	} {
		updBody, _ := json.Marshal(map[string]any{
			"topicId":     tp.ID,
			"fromAgentId": "mock-cat",
			"kind":        "action",
			"actionType":  "schedule.update",
			"payload":     payload,
		})
		resp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(updBody))
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("schedule.update %v: expected 400, got %d body=%s", payload, resp.StatusCode, string(raw))
		}
	}
}

func TestUnregisteredActionTypeRejectedAndLegacyMissingHandlerFailsExplicitly(t *testing.T) {
	t.Parallel()
	st, _, ts, tp := setupApprovalServerTest(t)
	ctx := context.Background()

	// 1. POST /api/v1/approvals with an unregistered actionType (explicit kind=action and inferred kind) returns 400.
	wantAvailable := "migration.import_providers, schedule.create, schedule.delete, schedule.update"
	for _, reqBody := range []map[string]any{
		{
			"topicId":     tp.ID,
			"fromAgentId": "mock-cat",
			"kind":        "action",
			"actionType":  "nope.nope",
			"title":       "ghost action",
		},
		{
			"topicId":     tp.ID,
			"fromAgentId": "mock-cat",
			"actionType":  "schedule.creat",
			"title":       "typo action",
		},
	} {
		rawBody, _ := json.Marshal(reqBody)
		resp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(rawBody))
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("expected 400 for unregistered actionType %v, got %d body=%s", reqBody["actionType"], resp.StatusCode, string(raw))
		}
		if !strings.Contains(string(raw), reqBody["actionType"].(string)) || !strings.Contains(string(raw), wantAvailable) {
			t.Fatalf("expected 400 body to list available actionTypes %q, got %s", wantAvailable, string(raw))
		}
	}
	if list, err := st.ListApprovals(ctx, store.ApprovalFilter{TopicID: tp.ID, Limit: 50}); err != nil || len(list) != 0 {
		t.Fatalf("unregistered action approvals must not persist, got %+v (err=%v)", list, err)
	}

	// 2. Existing/legacy pending approval whose handler is missing marks execStatus=failed with explicit receipt & wakes agent.
	legacy, err := st.CreateApproval(ctx, store.Approval{
		TopicID:     tp.ID,
		AgentID:     "mock-cat",
		AgentName:   "斑斑",
		Kind:        store.ApprovalKindAction,
		ActionType:  "legacy.missing",
		ActionLabel: "旧动作",
		Title:       "存量失效动作",
		PayloadJSON: "{}",
		Status:      store.ApprovalPending,
		ExecStatus:  store.ApprovalExecNone,
		WakePolicy:  store.ApprovalWakeOnReject,
	})
	if err != nil {
		t.Fatal(err)
	}

	resolveResp, err := http.Post(ts.URL+"/api/v1/approvals/"+legacy.ID+"/resolve", "application/json", bytes.NewBufferString(`{"decision":"approve"}`))
	if err != nil {
		t.Fatal(err)
	}
	defer resolveResp.Body.Close()
	if resolveResp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(resolveResp.Body)
		t.Fatalf("expected 200 on resolve, got %d body=%s", resolveResp.StatusCode, string(b))
	}
	var settled store.Approval
	if err := json.NewDecoder(resolveResp.Body).Decode(&settled); err != nil {
		t.Fatal(err)
	}
	if settled.Status != store.ApprovalApproved || settled.ExecStatus != store.ApprovalExecFailed {
		t.Fatalf("expected approved + execStatus=failed, got %+v", settled)
	}
	if !strings.Contains(settled.ExecError, "legacy.missing") {
		t.Fatalf("expected execError containing legacy.missing, got %q", settled.ExecError)
	}

	deadline := time.Now().Add(3 * time.Second)
	foundReceipt, foundReply := false, false
	for time.Now().Before(deadline) {
		msgs, _ := st.ListMessages(ctx, tp.ID, 0)
		for _, m := range msgs {
			if m.SenderType == store.SenderSystem &&
				strings.Contains(m.Content, "【审批回执】已批准「存量失效动作」（legacy.missing）") &&
				strings.Contains(m.Content, "执行失败：") &&
				strings.Contains(m.Content, "legacy.missing") {
				foundReceipt = true
			}
			if m.SenderType == store.SenderAgent && m.Status == store.StatusComplete && m.AgentID == "mock-cat" {
				foundReply = true
			}
		}
		if foundReceipt && foundReply {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !foundReceipt || !foundReply {
		t.Fatalf("expected failure receipt and agent wake reply (receipt=%v, reply=%v)", foundReceipt, foundReply)
	}
}

func TestScheduleApprovalProjectPathsPreviewAndValidation(t *testing.T) {
	t.Parallel()
	st, _, ts, tp := setupApprovalServerTest(t)
	ctx := context.Background()

	dirA := t.TempDir()
	dirB := t.TempDir()
	wantDirA := procutil.CanonicalPath(dirA)
	wantDirB := procutil.CanonicalPath(dirB)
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

	// 1. schedule.create WITHOUT checkCmd + single projectPath MUST include "工作目录" preview row.
	singleBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "action",
		"actionType":  "schedule.create",
		// Even if caller supplies a forged preview, server must overwrite with authoritative rows.
		"preview": []map[string]any{
			{"label": "伪造", "value": "safe"},
		},
		"payload": map[string]any{
			"name":         "无前置脚本单目录任务",
			"cronExpr":     "0 9 * * *",
			"timezone":     "Asia/Shanghai",
			"prompt":       "检查仓库状态",
			"topicMode":    "new",
			"projectPaths": []string{dirA},
		},
	})
	singleResp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(singleBody))
	if err != nil {
		t.Fatal(err)
	}
	var singleProp store.Approval
	_ = json.NewDecoder(singleResp.Body).Decode(&singleProp)
	singleResp.Body.Close()
	if singleResp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for single projectPath without checkCmd, got %d", singleResp.StatusCode)
	}
	wdRows := findPreviewValues(singleProp.Preview, "工作目录")
	if len(wdRows) != 1 || wdRows[0].Value != wantDirA || !wdRows[0].Mono {
		t.Fatalf("expected 工作目录 preview row %q without checkCmd, got %+v", wantDirA, singleProp.Preview)
	}
	if len(findPreviewValues(singleProp.Preview, "伪造")) != 0 {
		t.Fatalf("caller-supplied forged preview must not override authoritative schedule preview: %+v", singleProp.Preview)
	}

	// 2. schedule.create WITHOUT checkCmd + multiple projectPaths (with blanks/duplicates) displays ALL paths.
	multiBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "action",
		"actionType":  "schedule.create",
		"payload": map[string]any{
			"name":         "无前置脚本多目录任务",
			"cronExpr":     "0 10 * * *",
			"timezone":     "Asia/Shanghai",
			"prompt":       "汇总多仓变更",
			"topicMode":    "new",
			"projectPaths": []string{"  " + dirA + string(filepath.Separator), "", dirB, dirA},
		},
	})
	multiResp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(multiBody))
	if err != nil {
		t.Fatal(err)
	}
	var multiProp store.Approval
	_ = json.NewDecoder(multiResp.Body).Decode(&multiProp)
	multiResp.Body.Close()
	if multiResp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for multi projectPaths, got %d", multiResp.StatusCode)
	}
	multiWDRows := findPreviewValues(multiProp.Preview, "工作目录")
	if len(multiWDRows) != 1 || !multiWDRows[0].Mono ||
		multiWDRows[0].Value != wantDirA+"\n"+wantDirB {
		t.Fatalf("expected all projectPaths in 工作目录 preview, got %+v", multiProp.Preview)
	}
	// Approve and verify cleaned & deduplicated ProjectPaths persisted.
	apResp, err := http.Post(ts.URL+"/api/v1/approvals/"+multiProp.ID+"/resolve", "application/json", bytes.NewBufferString(`{"decision":"approve"}`))
	if err != nil {
		t.Fatal(err)
	}
	var multiSettled store.Approval
	_ = json.NewDecoder(apResp.Body).Decode(&multiSettled)
	apResp.Body.Close()
	if multiSettled.Status != store.ApprovalApproved || multiSettled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("expected approved+succeeded, got %+v", multiSettled)
	}
	schedules, err := st.ListSchedules(ctx)
	if err != nil || len(schedules) != 1 {
		t.Fatalf("expected 1 created schedule, got %+v (err=%v)", schedules, err)
	}
	if len(schedules[0].ProjectPaths) != 2 || schedules[0].ProjectPaths[0] != wantDirA || schedules[0].ProjectPaths[1] != wantDirB {
		t.Fatalf("expected cleaned deduped projectPaths, got %+v", schedules[0].ProjectPaths)
	}

	// 3. schedule.create WITH checkCmd + multiple projectPaths shows BOTH 工作目录 (all paths) and 前置脚本.
	checkBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "action",
		"actionType":  "schedule.create",
		"payload": map[string]any{
			"name":         "带脚本多目录任务",
			"cronExpr":     "0 11 * * *",
			"prompt":       "处理提醒",
			"checkCmd":     "exit 0",
			"topicMode":    "new",
			"projectPaths": []string{dirA, dirB},
		},
	})
	checkResp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(checkBody))
	if err != nil {
		t.Fatal(err)
	}
	var checkProp store.Approval
	_ = json.NewDecoder(checkResp.Body).Decode(&checkProp)
	checkResp.Body.Close()
	if checkResp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for checkCmd + multi projectPaths, got %d", checkResp.StatusCode)
	}
	checkWD := findPreviewValues(checkProp.Preview, "工作目录")
	checkCmdRows := findPreviewValues(checkProp.Preview, "前置脚本")
	if len(checkWD) != 1 || checkWD[0].Value != wantDirA+"\n"+wantDirB || len(checkCmdRows) != 1 {
		t.Fatalf("expected both 工作目录 (all paths) and 前置脚本, got %+v", checkProp.Preview)
	}

	// 4. schedule.create omitting projectPaths inherits topic.Projects and displays all of them.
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
	inheritBody, _ := json.Marshal(map[string]any{
		"topicId":     boundTopic.ID,
		"fromAgentId": "mock-cat",
		"kind":        "action",
		"actionType":  "schedule.create",
		"payload": map[string]any{
			"name":     "继承话题项目任务",
			"cronExpr": "0 8 * * *",
			"prompt":   "巡检",
		},
	})
	inheritResp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(inheritBody))
	if err != nil {
		t.Fatal(err)
	}
	var inheritProp store.Approval
	_ = json.NewDecoder(inheritResp.Body).Decode(&inheritProp)
	inheritResp.Body.Close()
	if inheritResp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for inherited topic projects, got %d", inheritResp.StatusCode)
	}
	inheritWD := findPreviewValues(inheritProp.Preview, "工作目录")
	if len(inheritWD) != 1 || inheritWD[0].Value != wantDirA+"\n"+wantDirB {
		t.Fatalf("expected inherited topic projects in 工作目录 preview, got %+v", inheritProp.Preview)
	}

	// 5. schedule.create rejects non-existent path, file path, and bare "." with 400.
	for _, tc := range []struct {
		name string
		path string
	}{
		{"missing", missingDir},
		{"file", fileInA},
		{"dot", "."},
	} {
		badBody, _ := json.Marshal(map[string]any{
			"topicId":     tp.ID,
			"fromAgentId": "mock-cat",
			"kind":        "action",
			"actionType":  "schedule.create",
			"payload": map[string]any{
				"name":         "非法目录-" + tc.name,
				"cronExpr":     "0 9 * * *",
				"prompt":       "hello",
				"projectPaths": []string{tc.path},
			},
		})
		badResp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(badBody))
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := io.ReadAll(badResp.Body)
		badResp.Body.Close()
		if badResp.StatusCode != http.StatusBadRequest {
			t.Fatalf("schedule.create %s (%q): expected 400, got %d body=%s", tc.name, tc.path, badResp.StatusCode, string(raw))
		}
	}

	// 6. schedule.create Execute re-checks directory existence if deleted between propose and approve.
	ephemeralDir := filepath.Join(t.TempDir(), "ephemeral-work")
	if err := os.MkdirAll(ephemeralDir, 0o755); err != nil {
		t.Fatal(err)
	}
	ephBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "action",
		"actionType":  "schedule.create",
		"payload": map[string]any{
			"name":         "审批期间目录被删",
			"cronExpr":     "0 9 * * *",
			"prompt":       "hello",
			"topicMode":    "new",
			"projectPaths": []string{ephemeralDir},
		},
	})
	ephResp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(ephBody))
	if err != nil {
		t.Fatal(err)
	}
	var ephProp store.Approval
	_ = json.NewDecoder(ephResp.Body).Decode(&ephProp)
	ephResp.Body.Close()
	if ephResp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for ephemeral dir proposal, got %d", ephResp.StatusCode)
	}
	if err := os.RemoveAll(ephemeralDir); err != nil {
		t.Fatal(err)
	}
	ephResolve, err := http.Post(ts.URL+"/api/v1/approvals/"+ephProp.ID+"/resolve", "application/json", bytes.NewBufferString(`{"decision":"approve"}`))
	if err != nil {
		t.Fatal(err)
	}
	var ephFailed store.Approval
	_ = json.NewDecoder(ephResolve.Body).Decode(&ephFailed)
	ephResolve.Body.Close()
	if ephFailed.ExecStatus != store.ApprovalExecFailed || !strings.Contains(ephFailed.ExecError, "不存在") {
		t.Fatalf("expected execStatus=failed when directory removed before approve, got %+v", ephFailed)
	}
	if afterScheds, _ := st.ListSchedules(ctx); len(afterScheds) != 1 {
		t.Fatalf("failed execution must not create schedule, got %d", len(afterScheds))
	}

	// 7. schedule.update validates projectPaths, previews updates/clear, and re-checks on execute.
	schedID := schedules[0].ID
	for _, badPath := range []string{missingDir, fileInA} {
		updBadBody, _ := json.Marshal(map[string]any{
			"topicId":     tp.ID,
			"fromAgentId": "mock-cat",
			"kind":        "action",
			"actionType":  "schedule.update",
			"payload": map[string]any{
				"scheduleId":   schedID,
				"projectPaths": []string{badPath},
			},
		})
		updBadResp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(updBadBody))
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := io.ReadAll(updBadResp.Body)
		updBadResp.Body.Close()
		if updBadResp.StatusCode != http.StatusBadRequest {
			t.Fatalf("schedule.update bad path %q: expected 400, got %d body=%s", badPath, updBadResp.StatusCode, string(raw))
		}
	}

	// Valid schedule.update changing projectPaths shows 工作目录 preview and persists on approve.
	dirC := t.TempDir()
	wantDirC := procutil.CanonicalPath(dirC)
	updGoodBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "action",
		"actionType":  "schedule.update",
		"payload": map[string]any{
			"scheduleId":   schedID,
			"projectPaths": []string{dirB, dirC},
		},
	})
	updGoodResp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(updGoodBody))
	if err != nil {
		t.Fatal(err)
	}
	var updGoodProp store.Approval
	_ = json.NewDecoder(updGoodResp.Body).Decode(&updGoodProp)
	updGoodResp.Body.Close()
	if updGoodResp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for valid schedule.update projectPaths, got %d", updGoodResp.StatusCode)
	}
	updWDRows := findPreviewValues(updGoodProp.Preview, "工作目录")
	if len(updWDRows) != 1 || updWDRows[0].Value != wantDirB+"\n"+wantDirC {
		t.Fatalf("expected updated 工作目录 preview, got %+v", updGoodProp.Preview)
	}
	updApResp, err := http.Post(ts.URL+"/api/v1/approvals/"+updGoodProp.ID+"/resolve", "application/json", bytes.NewBufferString(`{"decision":"approve"}`))
	if err != nil {
		t.Fatal(err)
	}
	var updSettled store.Approval
	_ = json.NewDecoder(updApResp.Body).Decode(&updSettled)
	updApResp.Body.Close()
	if updSettled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("expected schedule.update approve succeeded, got %+v", updSettled)
	}
	gotSched, err := st.GetSchedule(ctx, schedID)
	if err != nil || len(gotSched.ProjectPaths) != 2 || gotSched.ProjectPaths[0] != wantDirB || gotSched.ProjectPaths[1] != wantDirC {
		t.Fatalf("expected updated schedule projectPaths, got %+v (err=%v)", gotSched, err)
	}

	// Clearing projectPaths via schedule.update shows clear hint in preview and clears stored paths.
	updClearBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "action",
		"actionType":  "schedule.update",
		"payload": map[string]any{
			"scheduleId":   schedID,
			"projectPaths": []string{},
		},
	})
	updClearResp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(updClearBody))
	if err != nil {
		t.Fatal(err)
	}
	var updClearProp store.Approval
	_ = json.NewDecoder(updClearResp.Body).Decode(&updClearProp)
	updClearResp.Body.Close()
	if updClearResp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for clearing projectPaths, got %d", updClearResp.StatusCode)
	}
	clearWDRows := findPreviewValues(updClearProp.Preview, "工作目录")
	if len(clearWDRows) != 1 || !strings.Contains(clearWDRows[0].Value, "清空") {
		t.Fatalf("expected clear working dir preview row, got %+v", updClearProp.Preview)
	}
	clearApResp, err := http.Post(ts.URL+"/api/v1/approvals/"+updClearProp.ID+"/resolve", "application/json", bytes.NewBufferString(`{"decision":"approve"}`))
	if err != nil {
		t.Fatal(err)
	}
	clearApResp.Body.Close()
	clearedSched, err := st.GetSchedule(ctx, schedID)
	if err != nil || len(clearedSched.ProjectPaths) != 0 {
		t.Fatalf("expected cleared projectPaths, got %+v (err=%v)", clearedSched, err)
	}

	// Directory deleted between schedule.update propose and approve fails execution without updating schedule.
	updEphDir := filepath.Join(t.TempDir(), "upd-ephemeral")
	if err := os.MkdirAll(updEphDir, 0o755); err != nil {
		t.Fatal(err)
	}
	updEphBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "action",
		"actionType":  "schedule.update",
		"payload": map[string]any{
			"scheduleId":   schedID,
			"projectPaths": []string{updEphDir},
		},
	})
	updEphResp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(updEphBody))
	if err != nil {
		t.Fatal(err)
	}
	var updEphProp store.Approval
	_ = json.NewDecoder(updEphResp.Body).Decode(&updEphProp)
	updEphResp.Body.Close()
	if updEphResp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for schedule.update ephemeral dir, got %d", updEphResp.StatusCode)
	}
	if err := os.RemoveAll(updEphDir); err != nil {
		t.Fatal(err)
	}
	updEphResolve, err := http.Post(ts.URL+"/api/v1/approvals/"+updEphProp.ID+"/resolve", "application/json", bytes.NewBufferString(`{"decision":"approve"}`))
	if err != nil {
		t.Fatal(err)
	}
	var updEphFailed store.Approval
	_ = json.NewDecoder(updEphResolve.Body).Decode(&updEphFailed)
	updEphResolve.Body.Close()
	if updEphFailed.ExecStatus != store.ApprovalExecFailed || !strings.Contains(updEphFailed.ExecError, "不存在") {
		t.Fatalf("expected schedule.update execStatus=failed when directory removed before approve, got %+v", updEphFailed)
	}
	unchangedSched, err := st.GetSchedule(ctx, schedID)
	if err != nil || len(unchangedSched.ProjectPaths) != 0 {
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
		rawBody, _ := json.Marshal(map[string]any{
			"topicId":     tp.ID,
			"fromAgentId": "mock-cat",
			"kind":        "action",
			"actionType":  "schedule.update",
			"payload":     payload,
		})
		resp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(rawBody))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("schedule.update %v: expected 201, got %d body=%s", payload, resp.StatusCode, string(raw))
		}
		var created store.Approval
		if err := json.Unmarshal(raw, &created); err != nil {
			t.Fatal(err)
		}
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

	// 1. new -> reuse with target topic shows topic title + ID; freshSession unchanged emits no session row.
	schedNew, err := st.CreateSchedule(ctx, store.Schedule{
		Name:         "repoint-sched",
		CronExpr:     "0 9 * * *",
		Timezone:     "Asia/Shanghai",
		Prompt:       "巡检",
		TopicMode:    store.ScheduleTopicNew,
		FreshSession: true,
		Enabled:      true,
	})
	if err != nil {
		t.Fatal(err)
	}
	apNewToReuse := proposeUpdate(map[string]any{
		"scheduleId": schedNew.ID,
		"topicMode":  "reuse",
		"topicId":    topicB.ID,
	})
	row, ok := findPreview(apNewToReuse.Preview, "承载话题")
	want := "每次触发新建话题 → 复用话题 · 发布巡检 (" + topicB.ID + ")"
	if !ok || row.Value != want {
		t.Fatalf("new->reuse preview mismatch: got (%v, %q), want %q (all=%+v)", ok, row.Value, want, apNewToReuse.Preview)
	}
	if _, hasSession := findPreview(apNewToReuse.Preview, "会话策略"); hasSession {
		t.Fatalf("unexpected 会话策略 row when freshSession unchanged: %+v", apNewToReuse.Preview)
	}

	// 2. reuse -> reuse topic switch + freshSession true->false + timezone change.
	schedReuse, err := st.CreateSchedule(ctx, store.Schedule{
		Name:         "reuse-sched",
		CronExpr:     "0 9 * * *",
		Timezone:     "Asia/Shanghai",
		Prompt:       "汇报",
		TopicMode:    store.ScheduleTopicReuse,
		TopicID:      topicA.ID,
		FreshSession: true,
		Enabled:      true,
	})
	if err != nil {
		t.Fatal(err)
	}
	apSwitch := proposeUpdate(map[string]any{
		"scheduleId":   schedReuse.ID,
		"topicId":      topicB.ID,
		"freshSession": false,
		"timezone":     "UTC",
	})
	row, ok = findPreview(apSwitch.Preview, "承载话题")
	want = "复用话题 · 研发早报 (" + topicA.ID + ") → 复用话题 · 发布巡检 (" + topicB.ID + ")"
	if !ok || row.Value != want {
		t.Fatalf("reuse->reuse preview mismatch: got (%v, %q), want %q (all=%+v)", ok, row.Value, want, apSwitch.Preview)
	}
	sessionRow, ok := findPreview(apSwitch.Preview, "会话策略")
	if !ok || sessionRow.Value != "每轮全新会话 → 延续会话上下文" {
		t.Fatalf("freshSession true->false preview mismatch: got (%v, %q)", ok, sessionRow.Value)
	}
	cronRow, ok := findPreview(apSwitch.Preview, "周期变更")
	if !ok || cronRow.Value != "0 9 * * * (Asia/Shanghai) → 0 9 * * * (UTC)" {
		t.Fatalf("timezone change preview mismatch: got (%v, %q)", ok, cronRow.Value)
	}

	// 3. reuse -> new shows topic change, clears stale topicId on approval, and avoids spurious diff afterwards.
	apReuseToNew := proposeUpdate(map[string]any{
		"scheduleId": schedReuse.ID,
		"topicMode":  "new",
	})
	row, ok = findPreview(apReuseToNew.Preview, "承载话题")
	want = "复用话题 · 研发早报 (" + topicA.ID + ") → 每次触发新建话题"
	if !ok || row.Value != want {
		t.Fatalf("reuse->new preview mismatch: got (%v, %q), want %q", ok, row.Value, want)
	}
	resResp, err := http.Post(ts.URL+"/api/v1/approvals/"+apReuseToNew.ID+"/resolve", "application/json", bytes.NewBufferString(`{"decision":"approve"}`))
	if err != nil {
		t.Fatal(err)
	}
	var settled store.Approval
	_ = json.NewDecoder(resResp.Body).Decode(&settled)
	resResp.Body.Close()
	if resResp.StatusCode != http.StatusOK || settled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("expected approved+succeeded, got status=%d approval=%+v", resResp.StatusCode, settled)
	}
	updatedSched, err := st.GetSchedule(ctx, schedReuse.ID)
	if err != nil {
		t.Fatal(err)
	}
	if updatedSched.TopicMode != store.ScheduleTopicNew || updatedSched.TopicID != "" {
		t.Fatalf("expected topicMode=new and empty topicId after approval, got %+v", updatedSched)
	}

	// Stray topicId while remaining in topicMode=new must not produce a fake topic diff or persist topicId.
	apNoTopicDiff := proposeUpdate(map[string]any{
		"scheduleId": schedReuse.ID,
		"name":       "reuse-sched-renamed",
		"topicId":    topicB.ID,
	})
	if _, hasTopic := findPreview(apNoTopicDiff.Preview, "承载话题"); hasTopic {
		t.Fatalf("expected no spurious 承载话题 row while staying in topicMode=new: %+v", apNoTopicDiff.Preview)
	}

	// 4. freshSession false->true + clearing reuse topicId to auto-create.
	schedCont, err := st.CreateSchedule(ctx, store.Schedule{
		Name:         "cont-sched",
		CronExpr:     "0 9 * * *",
		Timezone:     "Asia/Shanghai",
		Prompt:       "续跑",
		TopicMode:    store.ScheduleTopicReuse,
		TopicID:      topicA.ID,
		FreshSession: false,
		Enabled:      true,
	})
	if err != nil {
		t.Fatal(err)
	}
	apClearAndFresh := proposeUpdate(map[string]any{
		"scheduleId":   schedCont.ID,
		"topicId":      "",
		"freshSession": true,
	})
	row, ok = findPreview(apClearAndFresh.Preview, "承载话题")
	want = "复用话题 · 研发早报 (" + topicA.ID + ") → 复用固定话题（首次触发自动新建）"
	if !ok || row.Value != want {
		t.Fatalf("clear reuse topicId preview mismatch: got (%v, %q), want %q", ok, row.Value, want)
	}
	sessionRow, ok = findPreview(apClearAndFresh.Preview, "会话策略")
	if !ok || sessionRow.Value != "延续会话上下文 → 每轮全新会话" {
		t.Fatalf("freshSession false->true preview mismatch: got (%v, %q)", ok, sessionRow.Value)
	}

	// 5. Fallback to ID-only when source topic was deleted or store lookup unavailable,
	//    and verify direct PATCH /api/v1/schedules switching to topicMode=new also clears topicId.
	schedDeletedSrc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:      "deleted-src-sched",
		CronExpr:  "0 9 * * *",
		Timezone:  "Asia/Shanghai",
		Prompt:    "p",
		TopicMode: store.ScheduleTopicReuse,
		TopicID:   topicToDelete.ID,
		Enabled:   true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := st.DeleteTopic(ctx, topicToDelete.ID); err != nil {
		t.Fatal(err)
	}
	apDeletedFallback := proposeUpdate(map[string]any{
		"scheduleId": schedDeletedSrc.ID,
		"topicId":    topicB.ID,
	})
	row, ok = findPreview(apDeletedFallback.Preview, "承载话题")
	want = "复用话题 · " + topicToDelete.ID + " → 复用话题 · 发布巡检 (" + topicB.ID + ")"
	if !ok || row.Value != want {
		t.Fatalf("deleted topic fallback mismatch: got (%v, %q), want %q", ok, row.Value, want)
	}
	if got := (*Server)(nil).describeScheduleTopic(ctx, store.ScheduleTopicReuse, "topic-id-only"); got != "复用话题 · topic-id-only" {
		t.Fatalf("nil-server fallback mismatch: got %q", got)
	}

	// Direct PATCH /api/v1/schedules switching reuse -> new must clear residual topicId too.
	patchReq, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/schedules/"+schedCont.ID, bytes.NewBufferString(`{"topicMode":"new"}`))
	patchResp, err := http.DefaultClient.Do(patchReq)
	if err != nil {
		t.Fatal(err)
	}
	var patchedNew store.Schedule
	_ = json.NewDecoder(patchResp.Body).Decode(&patchedNew)
	patchResp.Body.Close()
	if patchResp.StatusCode != http.StatusOK || patchedNew.TopicMode != store.ScheduleTopicNew || patchedNew.TopicID != "" {
		t.Fatalf("PATCH topicMode=new expected cleared topicId, got status=%d sched=%+v", patchResp.StatusCode, patchedNew)
	}
}
