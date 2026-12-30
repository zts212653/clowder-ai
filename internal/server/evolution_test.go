package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type evolutionEnv struct {
	t     *testing.T
	st    *store.Store
	eng   *engine.Engine
	srv   *Server
	ctx   context.Context
	mgr   *companion.Manager
	topic store.Topic
}

func newEvolutionEnv(t *testing.T) *evolutionEnv {
	t.Helper()
	srv, st, eng, dbPath := newTestServer(t)
	mgr := companion.NewManager(filepath.Join(filepath.Dir(dbPath), "companion"), st, eng, srv.runners)
	srv.SetCompanionManager(mgr)
	ctx := context.Background()
	for _, id := range []string{"proposer", "member-pe", "agent-a", "agent-b"} {
		if _, err := st.CreateAgent(ctx, store.Agent{
			ID: id, Name: id, DisplayName: id, Adapter: "mock", Model: "mock-v1", Available: true,
		}); err != nil {
			t.Fatalf("CreateAgent %s: %v", id, err)
		}
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "进化提案测试话题"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	return &evolutionEnv{t: t, st: st, eng: eng, srv: srv, ctx: ctx, mgr: mgr, topic: tp}
}

func (e *evolutionEnv) do(method, path string, body any, headers map[string]string) (int, []byte) {
	e.t.Helper()
	opts := []func(*http.Request){withLocal}
	if len(headers) > 0 {
		opts = append(opts, func(r *http.Request) {
			for k, v := range headers {
				r.Header.Set(k, v)
			}
		})
	}
	rec := doReq(e.t, e.srv.Handler(), method, path, body, opts...)
	return rec.Code, rec.Body.Bytes()
}

func (e *evolutionEnv) doRemote(method, path string, body any) (int, []byte) {
	e.t.Helper()
	rec := doReq(e.t, e.srv.Handler(), method, path, body, withRemoteTunnel)
	return rec.Code, rec.Body.Bytes()
}

func (e *evolutionEnv) propose(payload map[string]any) (int, store.Approval, []byte) {
	e.t.Helper()
	code, body := e.do(http.MethodPost, "/api/v1/approvals", map[string]any{
		"topicId":     e.topic.ID,
		"fromAgentId": "proposer",
		"kind":        store.ApprovalKindAction,
		"actionType":  engine.ActionEvolutionApply,
		"payload":     payload,
	}, nil)
	var approval store.Approval
	if code == http.StatusCreated {
		_ = json.Unmarshal(body, &approval)
	}
	return code, approval, body
}

func (e *evolutionEnv) resolve(id string, payload map[string]any, headers map[string]string) (int, store.Approval, []byte) {
	e.t.Helper()
	code, body := e.do(http.MethodPost, "/api/v1/approvals/"+id+"/resolve", payload, headers)
	var approval store.Approval
	if code == http.StatusOK {
		_ = json.Unmarshal(body, &approval)
	}
	return code, approval, body
}

func (e *evolutionEnv) setProfileField(id, field, value string, expected *int64) store.Agent {
	e.t.Helper()
	patch := store.AgentProfilePatch{ExpectedVersion: expected}
	val := value
	switch field {
	case "summary":
		patch.Summary = &val
	case "strengths":
		patch.Strengths = &val
	case "cautions":
		patch.Cautions = &val
	case "personality":
		patch.Personality = &val
	case "moments":
		patch.Moments = &val
	}
	ag, err := e.st.UpdateAgentProfile(e.ctx, id, patch)
	if err != nil {
		e.t.Fatalf("UpdateAgentProfile %s/%s: %v", id, field, err)
	}
	return ag
}

func (e *evolutionEnv) evolutionDetail(id string, headers map[string]string) (int, map[string]any, []byte) {
	e.t.Helper()
	code, body := e.do(http.MethodGet, "/api/v1/approvals/"+id+"/evolution", nil, headers)
	var out map[string]any
	if code == http.StatusOK {
		_ = json.Unmarshal(body, &out)
	}
	return code, out, body
}

func decodeExecResult(t *testing.T, approval store.Approval) evolutionExecResult {
	t.Helper()
	var res evolutionExecResult
	if err := json.Unmarshal([]byte(approval.ExecResultJSON), &res); err != nil {
		t.Fatalf("decode exec result %q: %v", approval.ExecResultJSON, err)
	}
	return res
}

func assertNoStrings(t *testing.T, label, text string, forbidden ...string) {
	t.Helper()
	for _, s := range forbidden {
		if strings.Contains(text, s) {
			t.Fatalf("%s leaked %q: %s", label, s, text)
		}
	}
}

func waitApprovalSSE(t *testing.T, ch <-chan engine.SSEEvent, id, wantStatus string) string {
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
			if !ok || approval.ID != id || (wantStatus != "" && string(approval.Status) != wantStatus) {
				continue
			}
			raw, _ := json.Marshal(approval)
			return string(raw)
		case <-timeout:
			t.Fatalf("timed out waiting for approval_updated %s status=%s", id, wantStatus)
		}
	}
}

type evolutionTestFailHandler struct {
	actionType       string
	overrideMetadata bool
	err              error
	execs            *atomic.Int32
}

func (h *evolutionTestFailHandler) ActionType() string  { return h.actionType }
func (h *evolutionTestFailHandler) ActionLabel() string { return "失败提案" }
func (h *evolutionTestFailHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeNever
}
func (h *evolutionTestFailHandler) Validate(_ context.Context, _ store.Topic, raw json.RawMessage) (engine.ApprovalValidation, error) {
	return engine.ApprovalValidation{Title: "失败提案", Summary: "模拟失败", NormalizedPayload: raw, OverrideMetadata: h.overrideMetadata}, nil
}
func (h *evolutionTestFailHandler) Execute(_ context.Context, _ store.Approval) (any, string, error) {
	if h.execs != nil {
		h.execs.Add(1)
	}
	return nil, "", h.err
}

func TestEvolutionDetailEvidenceDetailsAndHumanTitle(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	msg, err := env.st.CreateMessage(env.ctx, store.Message{
		TopicID: env.topic.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser, SenderName: "丰哥",
		Content: "把近期项目进展更新为重构完成，并记录 PR 号与实测结果", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatalf("create evidence message: %v", err)
	}
	autoOn := true
	mem, err := env.mgr.CreateMemory(env.ctx, companion.CreateMemoryInput{
		Title: "近期项目与看法", Prompt: "p", MaxChars: 300, VisibleAgents: []string{"*"}, AutoUpdate: &autoOn, Content: "旧进展",
	})
	if err != nil {
		t.Fatalf("CreateMemory: %v", err)
	}
	code, created, body := env.propose(autoApprovalPayload(mem.Version, "memory", mem.ID, "", "新进展：重构完成", msg))
	if code != http.StatusCreated {
		t.Fatalf("silent memory propose: %d %s", code, body)
	}
	assertNoStrings(t, "propose", string(body), "旧进展", "新进展：重构完成", "baseText", "afterText")
	stored := assertAutoSilent(t, env, created)
	if !strings.HasPrefix(stored.Title, "更新活记忆：近期项目与看法") || strings.Contains(stored.Title, mem.ID) {
		t.Fatalf("expected human-readable memory title, got %q", stored.Title)
	}
	code, detail, body := env.evolutionDetail(stored.ID, nil)
	if code != http.StatusOK {
		t.Fatalf("detail: %d %s", code, body)
	}
	payload, _ := detail["payload"].(map[string]any)
	if payload["targetId"] != mem.ID || detail["decision"] != nil {
		t.Fatalf("detail payload must keep targetId: %s", body)
	}
	if detail["undoable"] != true {
		t.Fatalf("auto update detail should be undoable: %s", body)
	}
	details, _ := detail["evidenceDetails"].([]any)
	if len(details) != 1 {
		t.Fatalf("expected 1 evidence detail, got %s", body)
	}
	ev, _ := details[0].(map[string]any)
	if ev["topicId"] != env.topic.ID || ev["topicTitle"] != env.topic.Title || ev["messageId"] != msg.ID ||
		ev["senderType"] != "user" || ev["senderName"] != "丰哥" || ev["snippet"] == "" || ev["createdAt"] == "" || ev["missing"] != nil {
		t.Fatalf("unexpected evidence detail: %#v", ev)
	}
	if detail["targetLabel"] != "活记忆 · 近期项目与看法" {
		t.Fatalf("unexpected detail targetLabel: %s", body)
	}

	// Agent report evidence exposes agentId for PR-B avatar rendering.
	agentReport, err := env.st.CreateMessage(env.ctx, store.Message{
		TopicID: env.topic.ID, Channel: store.ChannelPublic, SenderType: store.SenderAgent, SenderName: "提案猫",
		AgentID: "proposer", Content: "已完成实测并回报进展", Status: store.StatusComplete, TriggerMessageID: msg.ID,
	})
	if err != nil {
		t.Fatalf("create agent report: %v", err)
	}
	code, agentCreated, body := env.propose(autoApprovalPayload(0, "profile", "member-pe", "cautions", "成员画像证据写入", agentReport))
	if code != http.StatusCreated {
		t.Fatalf("agent evidence profile propose: %d %s", code, body)
	}
	agentStored := assertAutoSilent(t, env, agentCreated)
	code, agentDetail, agentBody := env.evolutionDetail(agentStored.ID, nil)
	if code != http.StatusOK {
		t.Fatalf("agent detail: %d %s", code, agentBody)
	}
	if agentDetail["targetLabel"] != "member-pe · 注意" {
		t.Fatalf("expected human profile targetLabel: %s", agentBody)
	}
	agentDetails, _ := agentDetail["evidenceDetails"].([]any)
	if len(agentDetails) != 1 {
		t.Fatalf("expected 1 agent evidence detail: %s", agentBody)
	}
	agentEv, _ := agentDetails[0].(map[string]any)
	if agentEv["agentId"] != "proposer" || agentEv["senderType"] != "agent" || agentEv["senderName"] != "提案猫" {
		t.Fatalf("agent evidence detail missing agentId: %#v", agentEv)
	}

	// Seed a legacy pending record whose evidence references a missing message and a friend message.
	friend, err := env.st.CreateTopic(env.ctx, store.Topic{Title: "好友隐私话题", ExternalKey: store.FriendTopicExternalKeyPrefix + "dev2"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic friend: %v", err)
	}
	friendMsg := autoTestMessage(t, env, friend.ID, "好友隐私正文", store.ChannelPublic, store.SenderUser, nil)
	legacyPayload := map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"afterText": "旧待审修改",
		"evidence": []map[string]any{
			{"messageId": "msg_missing_xyz"},
			{"topicId": friend.ID, "messageId": friendMsg.ID},
		},
	}
	raw, err := json.Marshal(legacyPayload)
	if err != nil {
		t.Fatal(err)
	}
	legacy, err := env.st.CreateApproval(env.ctx, store.Approval{TopicID: env.topic.ID, Kind: store.ApprovalKindAction, ActionType: engine.ActionEvolutionApply, Title: "历史证据", PayloadJSON: string(raw)})
	if err != nil {
		t.Fatal(err)
	}
	code, legacyDetail, legacyBody := env.evolutionDetail(legacy.ID, nil)
	if code != http.StatusOK {
		t.Fatalf("legacy detail: %d %s", code, legacyBody)
	}
	legacyDetails, _ := legacyDetail["evidenceDetails"].([]any)
	if len(legacyDetails) != 2 {
		t.Fatalf("expected 2 evidence details, got %s", legacyBody)
	}
	for i, raw := range legacyDetails {
		item, _ := raw.(map[string]any)
		if item["missing"] != true {
			t.Fatalf("evidence[%d] must be missing: %#v", i, item)
		}
	}
	assertNoStrings(t, "legacy detail", string(legacyBody), "好友隐私正文", "好友隐私话题")
}

func TestEvolutionLegacyMoveRowReadableAndUndoable(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	// Historical SQLite rows containing legacy move fields remain readable and undoable without error.
	legacyBefore := env.setProfileField("agent-a", "cautions", "旧Move前", nil)
	legacyAfter := env.setProfileField("agent-a", "cautions", "旧Move后", &legacyBefore.Profile.Version)
	legacyRes, _ := json.Marshal(map[string]any{
		"targetType": "profile", "targetId": "agent-a", "field": "cautions",
		"beforeSnapshotVersion": legacyBefore.Profile.Version, "afterVersion": legacyAfter.Profile.Version,
		"moveId": "mem_legacy_1", "moveRetained": false,
	})
	legacyRow, err := env.st.CreateApproval(env.ctx, store.Approval{
		TopicID: env.topic.ID, Kind: store.ApprovalKindAction, ActionType: engine.ActionEvolutionApply,
		Title: "历史含Move记录", Status: store.ApprovalApproved, ExecStatus: store.ApprovalExecSucceeded,
		WakePolicy:     store.ApprovalWakeNever,
		PayloadJSON:    `{"targetType":"profile","targetId":"agent-a","field":"cautions","baseVersion":1,"afterText":"旧Move后","move":{"kind":"fact","text":"旧转存"}}`,
		ExecResultJSON: string(legacyRes),
	})
	if err != nil {
		t.Fatalf("seed legacy move row: %v", err)
	}
	if code, _, detailBody := env.evolutionDetail(legacyRow.ID, nil); code != http.StatusOK {
		t.Fatalf("legacy move row detail failed: %d %s", code, detailBody)
	}
	if code, body := env.do(http.MethodPost, "/api/v1/approvals/"+legacyRow.ID+"/undo", nil, nil); code != http.StatusOK {
		t.Fatalf("legacy move row undo failed: %d %s", code, body)
	}
	if restored, _ := env.st.GetAgent(env.ctx, "agent-a"); restored.Profile.Cautions != "旧Move前" {
		t.Fatalf("legacy move row undo did not restore: %+v", restored.Profile)
	}
}

func TestEvolutionLegacyPendingPreflightAndFailureRedaction(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	base := env.setProfileField("member-pe", "cautions", "初版注意", nil)
	raw, err := json.Marshal(evolutionPayload{TargetType: "profile", TargetID: "member-pe", Field: "cautions", BaseVersion: base.Profile.Version, AfterText: "提案注意"})
	if err != nil {
		t.Fatal(err)
	}
	approval, err := env.st.CreateApproval(env.ctx, store.Approval{TopicID: env.topic.ID, Kind: store.ApprovalKindAction, ActionType: engine.ActionEvolutionApply, Title: "旧基线", PayloadJSON: string(raw)})
	if err != nil {
		t.Fatal(err)
	}
	manual := env.setProfileField("member-pe", "cautions", "手改注意", &base.Profile.Version)
	code, _, body := env.resolve(approval.ID, map[string]any{"decision": "approve"}, nil)
	if code != http.StatusConflict {
		t.Fatalf("stale baseline should 409: %d %s", code, body)
	}
	var conflict map[string]any
	_ = json.Unmarshal(body, &conflict)
	if conflict["code"] != "profile_version_conflict" || conflict["currentVersion"] != float64(manual.Profile.Version) ||
		conflict["currentContent"] != "手改注意" {
		t.Fatalf("unexpected conflict payload: %s", body)
	}
	if stored, _ := env.st.GetApproval(env.ctx, approval.ID); stored.Status != store.ApprovalPending {
		t.Fatalf("preflight conflict consumed approval: %+v", stored)
	}
	exp := manual.Profile.Version
	code, settled, body := env.resolve(approval.ID, map[string]any{
		"decision": "approve", "expectedVersion": exp,
	}, nil)
	if code != http.StatusOK || settled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("resolve with current baseline: %d %s", code, body)
	}
	after, _ := env.st.GetAgent(env.ctx, "member-pe")
	if after.Profile.Cautions != "提案注意" || after.Profile.Version != exp+1 {
		t.Fatalf("unexpected applied profile: %+v", after.Profile)
	}
	hist, err := env.st.GetAgentProfileHistory(env.ctx, "member-pe")
	if err != nil || len(hist.History) == 0 || hist.History[len(hist.History)-1].Cautions != "手改注意" {
		t.Fatalf("reconfirmation did not keep manual edit snapshot: %+v err=%v", hist, err)
	}

	// Execution failures settle as approved + failed, redact public channels, keep raw error locally, and never auto-retry.
	var failExecs atomic.Int32
	env.eng.RegisterApprovalHandler(&evolutionTestFailHandler{
		actionType:       engine.ActionEvolutionApply,
		overrideMetadata: true,
		err:              errors.New(`写入失败: open C:\Users\Administrator\AppData\Local\clowder\secret.txt: 私有正文泄露`),
		execs:            &failExecs,
	})
	failApproval, err := env.st.CreateApproval(env.ctx, store.Approval{
		TopicID: env.topic.ID, Kind: store.ApprovalKindAction, ActionType: engine.ActionEvolutionApply,
		Title: "失败提案", PayloadJSON: `{"targetType":"profile","targetId":"member-pe","field":"cautions","baseVersion":0,"afterText":"不会写入"}`,
		Status: store.ApprovalPending, ExecStatus: store.ApprovalExecNone, WakePolicy: store.ApprovalWakeOnReject,
	})
	if err != nil {
		t.Fatalf("seed failing approval: %v", err)
	}
	ch, unsub := env.eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer unsub()
	code, failSettled, body := env.resolve(failApproval.ID, map[string]any{"decision": "approve"}, nil)
	if code != http.StatusOK || failSettled.Status != store.ApprovalApproved || failSettled.ExecStatus != store.ApprovalExecFailed {
		t.Fatalf("expected approved+failed: %d %s", code, body)
	}
	if failExecs.Load() != 1 {
		t.Fatalf("execution failure must not retry, calls=%d", failExecs.Load())
	}
	secrets := []string{"Administrator", "secret.txt", "私有正文泄露"}
	assertNoStrings(t, "failed resolve response", string(body), secrets...)
	assertNoStrings(t, "failed SSE", waitApprovalSSE(t, ch, failApproval.ID, "approved"), secrets...)
	code, listBody := env.do(http.MethodGet, "/api/v1/approvals", nil, nil)
	if code != http.StatusOK {
		t.Fatalf("list approvals: %d %s", code, listBody)
	}
	assertNoStrings(t, "failed list", string(listBody), secrets...)
	msgs, _ := env.st.ListMessages(env.ctx, env.topic.ID, 0)
	receiptFound := false
	for _, msg := range msgs {
		if strings.Contains(msg.Content, "执行失败") {
			receiptFound = true
			assertNoStrings(t, "public receipt", msg.Content, secrets...)
		}
	}
	if !receiptFound {
		t.Fatal("expected public failure receipt in topic messages")
	}
	code, detail, detailBody := env.evolutionDetail(failApproval.ID, nil)
	if code != http.StatusOK || detail["undoable"] == true {
		t.Fatalf("failed approval detail must not be undoable: %d %s", code, detailBody)
	}
	if detail["undoBlockedReason"] != "approval_not_undoable" {
		t.Fatalf("failed approval detail reason mismatch: %d %s", code, detailBody)
	}
	if !strings.Contains(string(detailBody), "Administrator") || !strings.Contains(string(detailBody), "私有正文泄露") {
		t.Fatalf("local detail must retain raw execError: %d %s", code, detailBody)
	}
}

func TestEvolutionUndoSnapshotMissingAndBeforeEmpty(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)

	env.setProfileField("agent-a", "cautions", "当前不可清空正文", nil)
	cur, _ := env.st.GetAgent(env.ctx, "agent-a")
	resultJSON, _ := json.Marshal(evolutionExecResult{
		TargetType: "profile", TargetID: "agent-a", Field: "cautions",
		BeforeSnapshotVersion: 9999, AfterVersion: cur.Profile.Version, BeforeEmpty: false,
	})
	crafted, err := env.st.CreateApproval(env.ctx, store.Approval{
		ID: "apr_missing_snapshot", TopicID: env.topic.ID, Kind: store.ApprovalKindAction,
		ActionType: engine.ActionEvolutionApply, Title: "缺失快照", Status: store.ApprovalApproved,
		ExecStatus: store.ApprovalExecSucceeded, WakePolicy: store.ApprovalWakeNever,
		PayloadJSON:    `{"targetType":"profile","targetId":"agent-a","field":"cautions","baseVersion":1,"afterText":"提案新值"}`,
		ExecResultJSON: string(resultJSON),
	})
	if err != nil {
		t.Fatalf("CreateApproval: %v", err)
	}
	code, body := env.do(http.MethodPost, "/api/v1/approvals/"+crafted.ID+"/undo", nil, nil)
	if code != http.StatusConflict || !strings.Contains(string(body), "snapshot_missing") {
		t.Fatalf("missing snapshot with non-empty before must reject undo: %d %s", code, body)
	}
	code, missingDetail, missingBody := env.evolutionDetail(crafted.ID, nil)
	if code != http.StatusOK || missingDetail["undoable"] != false || missingDetail["undoBlockedReason"] != "snapshot_missing" {
		t.Fatalf("missing snapshot detail must block undo: %d %s", code, missingBody)
	}
	if afterRejected, _ := env.st.GetAgent(env.ctx, "agent-a"); afterRejected.Profile.Cautions != "当前不可清空正文" {
		t.Fatalf("rejected undo must retain current text: %+v", afterRejected.Profile)
	}

	msg, err := env.st.CreateMessage(env.ctx, store.Message{
		TopicID: env.topic.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser, SenderName: "用户",
		Content: "把空白成员注意补全为统一安全边界", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatalf("create evidence: %v", err)
	}
	code, created, body := env.propose(autoApprovalPayload(0, "profile", "agent-b", "cautions", "从空新增", msg))
	if code != http.StatusCreated {
		t.Fatalf("silent create from empty: %d %s", code, body)
	}
	stored := assertAutoSilent(t, env, created)
	if res := decodeExecResult(t, stored); !res.BeforeEmpty {
		t.Fatalf("expected beforeEmpty=true for empty baseline: %+v", res)
	}
	code, body = env.do(http.MethodPost, "/api/v1/approvals/"+stored.ID+"/undo", nil, nil)
	if code != http.StatusOK {
		t.Fatalf("undo empty baseline: %d %s", code, body)
	}
	if afterEmptyUndo, _ := env.st.GetAgent(env.ctx, "agent-b"); afterEmptyUndo.Profile.Cautions != "" {
		t.Fatalf("empty baseline undo should restore empty field: %+v", afterEmptyUndo.Profile)
	}
}

func TestEvolutionProfileRound(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	msg := autoTestMessage(t, env, env.topic.ID, "调整画像", store.ChannelPublic, store.SenderUser, nil)
	const id = "member-pe"
	locked := false
	ag, err := env.st.UpdateAgentProfile(env.ctx, id, store.AgentProfilePatch{AutoUpdate: &locked})
	if err != nil {
		t.Fatal(err)
	}
	v := ag.Profile.Version
	payload := autoApprovalPayload(v, "profile", id, "", "", msg)
	delete(payload, "afterText")
	payload["changes"] = map[string]string{"summary": "新分工", "strengths": "新擅长", "cautions": "新注意", "personality": "新性格", "moments": "新片段"}
	code, card, body := env.proposeInTopicFrom(env.topic.ID, msg.ID, payload)
	if code != 201 || card.Status != store.ApprovalPending || strings.Contains(string(body), "新擅长") {
		t.Fatalf("profile card: %d %s", code, body)
	}
	if code, _, _ := env.proposeInTopicFrom(env.topic.ID, msg.ID, autoApprovalPayload(v, "profile", id, "summary", "部分覆盖", msg)); code < 400 {
		t.Fatal("partial replacement accepted")
	}
	if old, _ := env.st.GetApproval(env.ctx, card.ID); old.Status != store.ApprovalPending {
		t.Fatal("lost original draft")
	}
	code, next, body := env.proposeInTopicFrom(env.topic.ID, msg.ID, payload)
	if old, _ := env.st.GetApproval(env.ctx, card.ID); code != 201 || old.Status != store.ApprovalCanceled {
		t.Fatalf("full replacement: %s", body)
	}
	approve := map[string]any{"decision": "approve"}
	code, applied, body := env.resolve(next.ID, approve, nil)
	after, _ := env.st.GetAgent(env.ctx, id)
	if code != 200 || applied.ExecStatus != store.ApprovalExecSucceeded || after.Profile.Version != v+1 || after.Profile.Moments != "新片段" || after.Profile.Summary != "新分工" {
		t.Fatalf("apply: %s %+v", body, after.Profile)
	}
	if code, body := env.doRemote("POST", "/api/v1/approvals/"+next.ID+"/undo", nil); code != 200 {
		t.Fatalf("undo: %s", body)
	}
	restored, _ := env.st.GetAgent(env.ctx, id)
	if restored.Profile.HasContent() || restored.Profile.Version != v+2 {
		t.Fatalf("restore empty: %+v", restored.Profile)
	}
	payload["baseVersion"] = restored.Profile.Version
	payload["changes"] = map[string]string{"strengths": "独立检查", "cautions": "复核"}
	_, card, _ = env.proposeInTopicFrom(env.topic.ID, msg.ID, payload)
	manual := env.setProfileField(id, "cautions", "人工修改", nil)
	if code, _, _ := env.resolve(card.ID, approve, nil); code != 409 {
		t.Fatalf("expected conflict: %d", code)
	}
	_, detail, body := env.evolutionDetail(card.ID, nil)
	if detail["profileConflict"] != true || !strings.Contains(string(body), "人工修改") {
		t.Fatalf("missing latest content: %s", body)
	}
	approve["expectedVersion"] = manual.Profile.Version
	if code, _, body := env.resolve(card.ID, approve, nil); code != 200 {
		t.Fatalf("confirm: %s", body)
	}
	hist, _ := env.st.GetAgentProfileHistory(env.ctx, id)
	if len(hist.History) == 0 || hist.History[len(hist.History)-1].Cautions != "人工修改" {
		t.Fatalf("history: %+v", hist)
	}
	_, other, _ := env.proposeInTopicFrom(env.topic.ID, msg.ID, autoApprovalPayload(manual.Profile.Version+1, "profile", id, "summary", "新角色", msg))
	env.setProfileField(id, "moments", "后续记录", nil)
	if code, _, body := env.resolve(other.ID, map[string]any{"decision": "approve"}, nil); code != 200 {
		t.Fatalf("unrelated edit: %s", body)
	}
	if code, _ := env.do("POST", "/api/v1/approvals/"+card.ID+"/undo", nil, nil); code != 409 {
		t.Fatal("undid a newer revision")
	}
}

func TestEvolutionInvalidPayloadsRejectWithoutCards(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	env.setProfileField("member-pe", "cautions", "起始A", nil)
	manual := env.setProfileField("member-pe", "cautions", "目标B", nil)
	v := manual.Profile.Version
	for _, tc := range []struct {
		name    string
		payload map[string]any
		wantSub string
	}{
		{"skill target", map[string]any{"targetType": "skill", "targetId": "cyber-ppt", "baseVersion": 1, "afterText": "x"}, "targetType"},

		{"missing baseVersion", map[string]any{"targetType": "profile", "targetId": "member-pe", "field": "cautions", "afterText": "缺基线"}, ""},
		{"no-op after manual edit", map[string]any{"targetType": "profile", "targetId": "member-pe", "field": "cautions", "baseVersion": v, "afterText": "目标B"}, "无需修改"},
		{"missing afterText", map[string]any{"targetType": "profile", "targetId": "member-pe", "field": "cautions", "baseVersion": v}, ""},
		{"null afterText", map[string]any{"targetType": "profile", "targetId": "member-pe", "field": "cautions", "baseVersion": v, "afterText": nil}, ""},
	} {
		code, created, body := env.propose(tc.payload)
		if code != http.StatusBadRequest || created.ID != "" || (tc.wantSub != "" && !strings.Contains(string(body), tc.wantSub)) {
			t.Fatalf("%s: got %d %s (want 400 sub=%q)", tc.name, code, body, tc.wantSub)
		}
	}
	if after, _ := env.st.GetAgent(env.ctx, "member-pe"); after.Profile.Cautions != "目标B" || after.Profile.Version != v {
		t.Fatalf("invalid payloads mutated profile: %+v", after.Profile)
	}
	if pending, _ := env.st.ListApprovals(env.ctx, store.ApprovalFilter{Status: "pending"}); len(pending) != 0 {
		t.Fatalf("validation rejects must not create pending cards: %+v", pending)
	}
}

func TestEvolutionRemotePermissionsAndDeleteGuard(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	locked, autoOn := false, true
	mem, err := env.mgr.CreateMemory(env.ctx, companion.CreateMemoryInput{
		Title: "远程进化记忆", Prompt: "p", MaxChars: 200, VisibleAgents: []string{"*"}, AutoUpdate: &locked, Content: "旧正文",
	})
	if err != nil {
		t.Fatalf("CreateMemory: %v", err)
	}
	msg := autoTestMessage(t, env, env.topic.ID, "任务完成后先汇报结果再附证据", store.ChannelPublic, store.SenderUser, nil)
	pendingCard := func(payload map[string]any) store.Approval {
		t.Helper()
		env.eng.Wait()
		code, card, body := env.proposeInTopicFrom(env.topic.ID, msg.ID, payload)
		if code != http.StatusCreated || card.Status != store.ApprovalPending {
			t.Fatalf("pending card: %d %s", code, body)
		}
		return card
	}
	pending := pendingCard(autoApprovalPayload(mem.Version, "memory", mem.ID, "", "远程批准正文", msg))
	for _, path := range []string{"/api/v1/approvals", "/api/v1/inbox"} {
		code, listBody := env.do(http.MethodGet, path, nil, nil)
		if code != http.StatusOK || !strings.Contains(string(listBody), pending.ID) {
			t.Fatalf("GET %s: %d %s", path, code, listBody)
		}
		assertNoStrings(t, "GET "+path, string(listBody), "旧正文", "远程批准正文", "baseText", "afterText")
	}
	if code, body := env.doRemote(http.MethodGet, "/api/v1/approvals/"+pending.ID+"/evolution", nil); code != http.StatusOK {
		t.Fatalf("remote GET pending evolution failed: %d %s", code, body)
	}
	if code, body := env.doRemote(http.MethodPost, "/api/v1/approvals/"+pending.ID+"/resolve", map[string]any{"decision": "approve"}); code != http.StatusOK {
		t.Fatalf("remote approve pending evolution failed: %d %s", code, body)
	}
	if got := findEvolutionMemory(t, env, mem.ID); got.Content != "远程批准正文" {
		t.Fatalf("remote approve did not apply: %+v", got)
	}
	if code, body := env.doRemote(http.MethodPost, "/api/v1/approvals/"+pending.ID+"/undo", nil); code != http.StatusOK {
		t.Fatalf("remote undo approved evolution failed: %d %s", code, body)
	}
	if got := findEvolutionMemory(t, env, mem.ID); got.Content != "旧正文" {
		t.Fatalf("remote undo did not restore: %+v", got)
	}

	// 1b. Remote: auto-applied evolution supports GET and undo.
	delMem, err := env.mgr.CreateMemory(env.ctx, companion.CreateMemoryInput{
		Title: "待删记忆", Prompt: "p", MaxChars: 200, VisibleAgents: []string{"*"}, AutoUpdate: &autoOn, Content: "待删内容",
	})
	if err != nil {
		t.Fatalf("CreateMemory delMem: %v", err)
	}
	code, autoAp, body := env.propose(autoApprovalPayload(delMem.Version, "memory", delMem.ID, "", "自动更新正文", msg))
	if code != http.StatusCreated {
		t.Fatalf("propose auto evolution failed: %d %s", code, body)
	}
	if code, body := env.doRemote(http.MethodGet, "/api/v1/approvals/"+autoAp.ID+"/evolution", nil); code != http.StatusOK {
		t.Fatalf("remote GET auto evolution failed: %d %s", code, body)
	}
	if code, body := env.doRemote(http.MethodPost, "/api/v1/approvals/"+autoAp.ID+"/undo", nil); code != http.StatusOK {
		t.Fatalf("remote undo auto evolution failed: %d %s", code, body)
	}

	// 2. Remote: delete:true can GET and reject, cannot approve (stays pending).
	delMem = findEvolutionMemory(t, env, delMem.ID)
	delPayload := map[string]any{
		"targetType": "memory", "targetId": delMem.ID, "baseVersion": delMem.Version, "baseText": "待删内容",
		"delete": true, "afterText": "", "evidence": []map[string]any{{"topicId": msg.TopicID, "messageId": msg.ID}},
	}
	delAp := pendingCard(delPayload)
	if code, body := env.doRemote(http.MethodGet, "/api/v1/approvals/"+delAp.ID+"/evolution", nil); code != http.StatusOK {
		t.Fatalf("remote GET delete evolution failed: %d %s", code, body)
	}
	if code, body := env.doRemote(http.MethodPost, "/api/v1/approvals/"+delAp.ID+"/resolve", map[string]any{"decision": "approve"}); code != http.StatusForbidden {
		t.Fatalf("remote approve delete must 403: %d %s", code, body)
	}
	if got, _ := env.st.GetApproval(env.ctx, delAp.ID); got.Status != store.ApprovalPending {
		t.Fatalf("delete approval must stay pending after 403: %+v", got)
	}
	if code, body := env.doRemote(http.MethodPost, "/api/v1/approvals/"+delAp.ID+"/resolve", map[string]any{"decision": "reject"}); code != http.StatusOK {
		t.Fatalf("remote reject delete failed: %d %s", code, body)
	}
	if got, _ := env.st.GetApproval(env.ctx, delAp.ID); got.Status != store.ApprovalRejected {
		t.Fatalf("delete approval should be rejected: %+v", got)
	}

	// 3. All four Agent/CLI headers must be blocked with 403 on both local and remote requests.
	agentHeaders := []map[string]string{
		{"X-Clowder-CLI": "1"},
		{"X-Clowder-Actor": "agent"},
		{"X-Clowder-Agent-Id": "proposer"},
		{"X-Clowder-Topic-Id": env.topic.ID},
	}
	mem = findEvolutionMemory(t, env, mem.ID)
	guardAp := pendingCard(autoApprovalPayload(mem.Version, "memory", mem.ID, "", "新内容", msg))
	for _, hdr := range agentHeaders {
		for _, remote := range []bool{false, true} {
			doReqFn := func(method, path string, reqBody any) int {
				opts := []func(*http.Request){func(r *http.Request) {
					for k, v := range hdr {
						r.Header.Set(k, v)
					}
				}}
				if remote {
					opts = append(opts, withRemoteTunnel)
				} else {
					opts = append(opts, withLocal)
				}
				return doReq(env.t, env.srv.Handler(), method, path, reqBody, opts...).Code
			}
			if c := doReqFn(http.MethodGet, "/api/v1/approvals/"+guardAp.ID+"/evolution", nil); c != http.StatusForbidden {
				t.Fatalf("hdr=%v remote=%v GET evolution expected 403 got %d", hdr, remote, c)
			}
			if c := doReqFn(http.MethodPost, "/api/v1/approvals/"+guardAp.ID+"/resolve", map[string]any{"decision": "approve"}); c != http.StatusForbidden {
				t.Fatalf("hdr=%v remote=%v resolve expected 403 got %d", hdr, remote, c)
			}
			if c := doReqFn(http.MethodPost, "/api/v1/approvals/"+autoAp.ID+"/undo", nil); c != http.StatusForbidden {
				t.Fatalf("hdr=%v remote=%v undo expected 403 got %d", hdr, remote, c)
			}
		}
	}

	// 4. feedback.draft must remain 403 over remote tunnel.
	fbAp, err := env.st.CreateApproval(env.ctx, store.Approval{
		TopicID: env.topic.ID, Kind: store.ApprovalKindAction, ActionType: store.ActionFeedbackDraft,
		Title: "问题反馈草稿", PayloadJSON: `{"type":"bug","title":"t","description":"d"}`,
		Status: store.ApprovalPending, ExecStatus: store.ApprovalExecNone, WakePolicy: store.ApprovalWakeOnReject,
	})
	if err != nil {
		t.Fatalf("seed feedback approval: %v", err)
	}
	if code, body := env.doRemote(http.MethodGet, "/api/v1/approvals/"+fbAp.ID+"/feedback-draft", nil); code != http.StatusForbidden {
		t.Fatalf("remote feedback-draft GET must 403: %d %s", code, body)
	}
	if code, body := env.doRemote(http.MethodPost, "/api/v1/approvals/"+fbAp.ID+"/resolve", map[string]any{"decision": "approve"}); code != http.StatusForbidden {
		t.Fatalf("remote feedback-draft resolve must 403: %d %s", code, body)
	}
}
