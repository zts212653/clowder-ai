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
	"github.com/meow-club/clowder-ai-air/internal/memory"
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
	dir := filepath.Dir(dbPath)
	srv.SetMemoryDir(filepath.Join(dir, "memory"))
	mgr := companion.NewManager(filepath.Join(dir, "companion"), st, eng, srv.runners)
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
	env := &evolutionEnv{t: t, st: st, eng: eng, srv: srv, ctx: ctx, mgr: mgr, topic: tp}
	env.setMemoryEnabled(true)
	return env
}

func (e *evolutionEnv) setMemoryEnabled(enabled bool) {
	e.t.Helper()
	svc := e.srv.memoryService()
	if svc == nil {
		e.t.Fatal("memory service unavailable")
	}
	if _, err := svc.SetConfig(e.ctx, memory.Config{Enabled: enabled, AgentID: "proposer"}); err != nil {
		e.t.Fatalf("SetConfig memory enabled=%v: %v", enabled, err)
	}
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

// seedPending writes a legacy pending evolution approval directly to storage so
// human resolve/undo compatibility can be verified after zero-approval creation.
func (e *evolutionEnv) seedPending(payload map[string]any) store.Approval {
	e.t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		e.t.Fatalf("marshal payload: %v", err)
	}
	val, err := (&evolutionApplyHandler{server: e.srv}).Validate(e.ctx, e.topic, raw)
	if err != nil {
		e.t.Fatalf("seed Validate: %v", err)
	}
	rec, err := e.st.CreateApproval(e.ctx, store.Approval{
		TopicID: e.topic.ID, Kind: store.ApprovalKindAction, ActionType: engine.ActionEvolutionApply,
		Title: val.Title, Summary: val.Summary, PayloadJSON: string(val.NormalizedPayload),
		Preview: val.Preview, Status: store.ApprovalPending,
		ExecStatus: store.ApprovalExecNone, WakePolicy: store.ApprovalWakeOnReject,
	})
	if err != nil {
		e.t.Fatalf("seed pending approval: %v", err)
	}
	return rec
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
	result           any
	summary          string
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
	return h.result, h.summary, h.err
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
	if detail["targetLabel"] != "活记忆 · 近期项目与看法" || detail["hasMove"] != false || detail["moveRetained"] != false {
		t.Fatalf("unexpected detail target/move metadata: %s", body)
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
	friendMsg, err := env.st.CreateMessage(env.ctx, store.Message{
		TopicID: friend.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser, SenderName: "好友",
		Content: "好友隐私正文不应出现在详情摘录", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatalf("create friend message: %v", err)
	}
	legacyAgent, _ := env.st.GetAgent(env.ctx, "member-pe")
	legacyPayload := map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": legacyAgent.Profile.Version, "afterText": "旧待审修改",
		"evidence": []map[string]any{
			{"messageId": "msg_missing_xyz"},
			{"topicId": friend.ID, "messageId": friendMsg.ID},
		},
	}
	legacy := env.seedPending(legacyPayload)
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

func TestEvolutionLegacyPendingResolveUndoRedactionAndGuards(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	base := env.setProfileField("member-pe", "cautions", "机密旧正文", nil)
	secrets := []string{"机密旧正文", "机密新正文", "机密转存细则", "baseText", "afterText"}
	approval := env.seedPending(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": base.Profile.Version, "afterText": "机密新正文",
		"move": map[string]any{"kind": "procedure", "text": "机密转存细则"},
	})
	for _, path := range []string{"/api/v1/approvals", "/api/v1/inbox"} {
		code, listBody := env.do(http.MethodGet, path, nil, nil)
		if code != http.StatusOK || !strings.Contains(string(listBody), approval.ID) {
			t.Fatalf("GET %s: %d %s", path, code, listBody)
		}
		assertNoStrings(t, "GET "+path, string(listBody), secrets...)
	}
	code, detail, detailBody := env.evolutionDetail(approval.ID, nil)
	if code != http.StatusOK {
		t.Fatalf("local detail: %d %s", code, detailBody)
	}
	for _, want := range []string{"机密旧正文", "机密新正文", "机密转存细则"} {
		if !strings.Contains(string(detailBody), want) {
			t.Fatalf("local detail missing %q: %s", want, detailBody)
		}
	}
	if detail["undoable"] == true {
		t.Fatalf("pending approval must not be undoable: %s", detailBody)
	}
	if detail["undoBlockedReason"] != "approval_not_undoable" || detail["hasMove"] != true || detail["moveRetained"] != false ||
		detail["targetLabel"] != "member-pe · 注意" {
		t.Fatalf("pending detail metadata mismatch: %s", detailBody)
	}

	// Agent/CLI/remote cannot view, adopt, or undo historical evolution cards.
	headersList := []map[string]string{
		{"X-Clowder-Actor": "agent"},
		{"X-Clowder-CLI": "1"},
		{"X-Clowder-Agent-Id": "agent-a"},
		{"X-Clowder-Topic-Id": env.topic.ID},
	}
	for _, headers := range headersList {
		if code, _, body := env.resolve(approval.ID, map[string]any{"decision": "approve"}, headers); code != http.StatusForbidden {
			t.Fatalf("resolve with %v should be 403: %d %s", headers, code, body)
		}
		if code, _, _ := env.evolutionDetail(approval.ID, headers); code != http.StatusForbidden {
			t.Fatalf("detail with %v should be 403, got %d", headers, code)
		}
		if code, _ := env.do(http.MethodPost, "/api/v1/approvals/"+approval.ID+"/undo", nil, headers); code != http.StatusForbidden {
			t.Fatalf("undo with %v should be 403, got %d", headers, code)
		}
	}
	if code, body := env.doRemote(http.MethodGet, "/api/v1/approvals/"+approval.ID+"/evolution", nil); code != http.StatusOK {
		t.Fatalf("remote detail should be 200: %d %s", code, body)
	}
	if pending, _ := env.st.GetApproval(env.ctx, approval.ID); pending.Status != store.ApprovalPending {
		t.Fatalf("guarded resolve must leave approval pending: %+v", pending)
	}

	ch, unsub := env.eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer unsub()
	code, settled, body := env.resolve(approval.ID, map[string]any{
		"decision": "approve", "expectedVersion": base.Profile.Version,
	}, nil)
	if code != http.StatusOK || settled.Status != store.ApprovalApproved || settled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("human resolve failed: %d %s", code, body)
	}
	assertNoStrings(t, "resolve response", string(body), "机密旧正文", "机密新正文", "机密转存细则")
	assertNoStrings(t, "SSE updated", waitApprovalSSE(t, ch, approval.ID, "approved"), "机密旧正文", "机密新正文", "机密转存细则", "beforeText")
	code, listBody := env.do(http.MethodGet, "/api/v1/approvals", nil, nil)
	if code != http.StatusOK {
		t.Fatalf("list after success: %d %s", code, listBody)
	}
	assertNoStrings(t, "list after success", string(listBody), "机密旧正文", "机密新正文", "机密转存细则", "beforeText")
	after, _ := env.st.GetAgent(env.ctx, "member-pe")
	if after.Profile.Cautions != "机密新正文" {
		t.Fatalf("legacy human resolve did not apply: %+v", after.Profile)
	}
	code, appliedDetail, appliedBody := env.evolutionDetail(approval.ID, nil)
	if code != http.StatusOK || appliedDetail["undoable"] != true || appliedDetail["undoBlockedReason"] != nil ||
		appliedDetail["targetLabel"] != "member-pe · 注意" || appliedDetail["hasMove"] != true || appliedDetail["moveRetained"] != false {
		t.Fatalf("applied detail undo metadata mismatch: %d %s", code, appliedBody)
	}
	code, body = env.do(http.MethodPost, "/api/v1/approvals/"+approval.ID+"/undo", nil, nil)
	if code != http.StatusOK {
		t.Fatalf("undo legacy update: %d %s", code, body)
	}
	afterUndo, _ := env.st.GetAgent(env.ctx, "member-pe")
	if afterUndo.Profile.Cautions != "机密旧正文" {
		t.Fatalf("undo did not restore manual content: %+v", afterUndo.Profile)
	}
	if res := decodeExecResult(t, settledAfter(t, env, approval.ID)); !res.Undone || !res.MoveRetained {
		t.Fatalf("undo result not recorded: %+v", res)
	}
	code, undoneDetail, undoneBody := env.evolutionDetail(approval.ID, nil)
	if code != http.StatusOK || undoneDetail["undoable"] != false || undoneDetail["undoBlockedReason"] != "already_undone" ||
		undoneDetail["hasMove"] != true || undoneDetail["moveRetained"] != true {
		t.Fatalf("undone detail metadata mismatch: %d %s", code, undoneBody)
	}

	// Historical pending delete still executes for a human approver.
	autoOn := true
	mem, err := env.mgr.CreateMemory(env.ctx, companion.CreateMemoryInput{
		Title: "历史待删记忆", Prompt: "p", MaxChars: 200, VisibleAgents: []string{"agent-a"}, AutoUpdate: &autoOn, Content: "待删正文",
	})
	if err != nil {
		t.Fatalf("CreateMemory: %v", err)
	}
	delPending := env.seedPending(map[string]any{
		"targetType": "memory", "targetId": mem.ID, "baseVersion": mem.Version, "delete": true,
	})
	code, settledDel, body := env.resolve(delPending.ID, map[string]any{"decision": "approve"}, nil)
	if code != http.StatusOK || settledDel.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("legacy human delete failed: %d %s", code, body)
	}
	code, delDetail, delBody := env.evolutionDetail(delPending.ID, nil)
	if code != http.StatusOK || delDetail["undoable"] != false || delDetail["undoBlockedReason"] != "delete_not_undoable" {
		t.Fatalf("deleted approval detail must block undo: %d %s", code, delBody)
	}
	snap, _ := env.mgr.Snapshot(env.ctx)
	for _, m := range snap.Memories {
		if m.ID == mem.ID {
			t.Fatalf("approved historical delete did not remove memory: %+v", m)
		}
	}
}

func settledAfter(t *testing.T, env *evolutionEnv, id string) store.Approval {
	t.Helper()
	rec, err := env.st.GetApproval(env.ctx, id)
	if err != nil {
		t.Fatalf("GetApproval: %v", err)
	}
	return rec
}

func TestEvolutionLegacyPendingPreflightAndFailureRedaction(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	base := env.setProfileField("member-pe", "cautions", "初版注意", nil)
	approval := env.seedPending(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": base.Profile.Version, "afterText": "提案注意",
	})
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
		"decision": "approve", "expectedVersion": exp, "backupCurrent": true,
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
		t.Fatalf("backupCurrent did not keep manual edit snapshot: %+v err=%v", hist, err)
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

func TestEvolutionMoveMemoryDisabledAndScopeValidation(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	msg, err := env.st.CreateMessage(env.ctx, store.Message{
		TopicID: env.topic.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser, SenderName: "用户",
		Content: "请把旧细则转存长期记忆并更新活记忆", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatalf("create evidence: %v", err)
	}
	base := env.setProfileField("member-pe", "cautions", "旧条款", nil)
	env.setMemoryEnabled(false)
	code, _, body := env.propose(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": base.Profile.Version, "afterText": "暂停期间新建转存",
		"move":     map[string]any{"kind": "fact", "text": "暂停时不能转存"},
		"evidence": []map[string]any{{"topicId": msg.TopicID, "messageId": msg.ID}},
	})
	if code != http.StatusConflict || !strings.Contains(string(body), `"memory_disabled"`) {
		t.Fatalf("propose move while memory disabled should 409: %d %s", code, body)
	}
	if pending, _ := env.st.ListApprovals(env.ctx, store.ApprovalFilter{Status: "pending"}); len(pending) != 0 {
		t.Fatalf("memory_disabled must not create approval cards: %+v", pending)
	}
	if agAfter, _ := env.st.GetAgent(env.ctx, "member-pe"); agAfter.Profile.Cautions != "旧条款" {
		t.Fatalf("memory_disabled must keep original content: %+v", agAfter.Profile)
	}

	env.setMemoryEnabled(true)
	code, created, body := env.propose(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": base.Profile.Version, "afterText": "转存后新条款",
		"move":     map[string]any{"kind": "procedure", "text": "旧条款转存细则"},
		"evidence": []map[string]any{{"topicId": msg.TopicID, "messageId": msg.ID}},
	})
	if code != http.StatusCreated {
		t.Fatalf("silent move propose: %d %s", code, body)
	}
	stored := assertAutoSilent(t, env, created)
	res := decodeExecResult(t, stored)
	if res.MoveID == "" {
		t.Fatalf("missing move result: %+v", res)
	}
	svc := env.srv.memoryService()
	if moved, err := svc.GetVisible(env.ctx, memory.Actor{Agent: "member-pe"}, res.MoveID); err != nil || moved.Text != "旧条款转存细则" {
		t.Fatalf("moved memory mismatch: %+v err=%v", moved, err)
	}

	// Global-visible companion memory maps to global long-term memory.
	globalMem, err := env.mgr.CreateMemory(env.ctx, companion.CreateMemoryInput{
		Title: "全局经验", Prompt: "p", MaxChars: 200, VisibleAgents: []string{"*"}, Content: "全局旧内容",
	})
	if err != nil {
		t.Fatalf("CreateMemory global: %v", err)
	}
	code, moveApproval, body := env.propose(map[string]any{
		"targetType": "memory", "targetId": globalMem.ID, "baseVersion": globalMem.Version,
		"afterText": "全局新内容",
		"move":      map[string]any{"scope": "global", "kind": "reference", "text": "全员适用细则"},
		"evidence":  []map[string]any{{"topicId": msg.TopicID, "messageId": msg.ID}},
	})
	if code != http.StatusCreated {
		t.Fatalf("propose global memory move: %d %s", code, body)
	}
	globalStored := assertAutoSilent(t, env, moveApproval)
	movedGlobal, err := svc.GetVisible(env.ctx, memory.Actor{}, decodeExecResult(t, globalStored).MoveID)
	if err != nil || movedGlobal.Text != "全员适用细则" || movedGlobal.Scope != memory.ScopeGlobal || movedGlobal.Owner != "" {
		t.Fatalf("global move mismatch: %+v err=%v", movedGlobal, err)
	}

	restricted, err := env.mgr.CreateMemory(env.ctx, companion.CreateMemoryInput{
		Title: "受限经验", Prompt: "p", MaxChars: 200, VisibleAgents: []string{"agent-a"}, Content: "受限旧内容",
	})
	if err != nil {
		t.Fatalf("CreateMemory restricted: %v", err)
	}
	multi, err := env.mgr.CreateMemory(env.ctx, companion.CreateMemoryInput{
		Title: "多猫经验", Prompt: "p", MaxChars: 200, VisibleAgents: []string{"agent-a", "agent-b"}, Content: "多猫旧内容",
	})
	if err != nil {
		t.Fatalf("CreateMemory multi: %v", err)
	}

	// Static validation matrix (all rejected before any mutation and without pending cards).
	agAfter, _ := env.st.GetAgent(env.ctx, "member-pe")
	v := agAfter.Profile.Version
	for _, tc := range []struct {
		name     string
		payload  map[string]any
		wantCode int
		wantSub  string
	}{
		{"restricted->global", map[string]any{"targetType": "memory", "targetId": restricted.ID, "baseVersion": restricted.Version, "afterText": "受限新内容", "move": map[string]any{"scope": "global", "kind": "fact", "text": "不能外扩"}}, http.StatusBadRequest, "受限活记忆"},
		{"multi-agent move", map[string]any{"targetType": "memory", "targetId": multi.ID, "baseVersion": multi.Version, "afterText": "多猫新内容", "move": map[string]any{"kind": "fact", "text": "多猫无法映射"}}, http.StatusBadRequest, "多成员"},
		{"project scope", map[string]any{"targetType": "profile", "targetId": "member-pe", "field": "cautions", "baseVersion": v, "afterText": "项目范围", "move": map[string]any{"scope": "project", "kind": "fact", "text": "x"}}, http.StatusBadRequest, ""},
		{"skill target", map[string]any{"targetType": "skill", "targetId": "cyber-ppt", "baseVersion": 1, "afterText": "x"}, http.StatusBadRequest, "targetType"},
		{"samples rejected", map[string]any{"targetType": "profile", "targetId": "member-pe", "field": "cautions", "baseVersion": v, "afterText": "带样张", "samples": []map[string]any{{"role": "positive"}}}, http.StatusBadRequest, ""},
		{"missing baseVersion", map[string]any{"targetType": "profile", "targetId": "member-pe", "field": "cautions", "afterText": "缺基线"}, http.StatusBadRequest, ""},
		{"no-op", map[string]any{"targetType": "profile", "targetId": "member-pe", "field": "cautions", "baseVersion": v, "afterText": "转存后新条款"}, http.StatusBadRequest, ""},
		{"missing afterText", map[string]any{"targetType": "profile", "targetId": "member-pe", "field": "cautions", "baseVersion": v}, http.StatusBadRequest, ""},
		{"null afterText", map[string]any{"targetType": "profile", "targetId": "member-pe", "field": "cautions", "baseVersion": v, "afterText": nil}, http.StatusBadRequest, ""},
		{"oversized move", map[string]any{"targetType": "profile", "targetId": "member-pe", "field": "cautions", "baseVersion": v, "afterText": "超长转存", "move": map[string]any{"kind": "fact", "text": strings.Repeat("长", 1400)}}, http.StatusBadRequest, ""},
	} {
		code, created, body := env.propose(tc.payload)
		if code != tc.wantCode || created.ID != "" || (tc.wantSub != "" && !strings.Contains(string(body), tc.wantSub)) {
			t.Fatalf("%s: got %d %s (want %d sub=%q)", tc.name, code, body, tc.wantCode, tc.wantSub)
		}
	}
	if pending, _ := env.st.ListApprovals(env.ctx, store.ApprovalFilter{Status: "pending"}); len(pending) != 0 {
		t.Fatalf("validation rejects must not create pending cards: %+v", pending)
	}
}

func TestEvolutionNoChangeAfterManualEditRejectsWithoutCard(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	msg, err := env.st.CreateMessage(env.ctx, store.Message{
		TopicID: env.topic.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser, SenderName: "用户",
		Content: "把成员注意统一为目标内容", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatalf("create evidence: %v", err)
	}
	ag := env.setProfileField("member-pe", "cautions", "起始A", nil)
	manual := env.setProfileField("member-pe", "cautions", "目标B", nil)
	code, created, body := env.propose(autoApprovalPayload(manual.Profile.Version, "profile", "member-pe", "cautions", "目标B", msg))
	if code != http.StatusBadRequest || created.ID != "" || !strings.Contains(string(body), "无需修改") {
		t.Fatalf("no-change should 400 without card: %d %s", code, body)
	}
	if after, _ := env.st.GetAgent(env.ctx, "member-pe"); after.Profile.Cautions != "目标B" || after.Profile.Version != manual.Profile.Version {
		t.Fatalf("no-change mutated profile: %+v", after.Profile)
	}
	_ = ag
	if pending, _ := env.st.ListApprovals(env.ctx, store.ApprovalFilter{Status: "pending"}); len(pending) != 0 {
		t.Fatalf("no-change must not create pending cards: %+v", pending)
	}
}

func TestEvolutionPartialMoveFailureRetainsLedger(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	autoOn := true
	mem, err := env.mgr.CreateMemory(env.ctx, companion.CreateMemoryInput{
		Title: "部分转存记忆", Prompt: "p", MaxChars: 60, VisibleAgents: []string{"*"}, AutoUpdate: &autoOn, Content: "旧正文",
	})
	if err != nil {
		t.Fatalf("CreateMemory: %v", err)
	}
	payload := evolutionPayload{
		TargetType: "memory", TargetID: mem.ID, BaseVersion: mem.Version, BaseText: "旧正文",
		AfterText: strings.Repeat("超", 80),
		Move:      &evolutionMove{Scope: memory.ScopeGlobal, Kind: memory.KindFact, Text: "转存成功但正文失败"},
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}
	approval := store.Approval{
		ID: "apr_partial_move", TopicID: env.topic.ID, Kind: store.ApprovalKindAction,
		ActionType: engine.ActionEvolutionApply, PayloadJSON: string(raw), DecidedBy: engine.EvolutionAutoDecider,
	}
	res, summary, execErr := (&evolutionApplyHandler{server: env.srv}).Execute(env.ctx, approval)
	if execErr == nil {
		t.Fatal("expected正文 step to fail after successful move")
	}
	execRes, ok := res.(*evolutionExecResult)
	if !ok || execRes.MoveID == "" {
		t.Fatalf("partial move result lost MoveID: res=%#v summary=%q err=%v", res, summary, execErr)
	}
	if !strings.Contains(summary, execRes.MoveID) || !strings.Contains(summary, "转存") {
		t.Fatalf("partial summary must mention move ledger: %q", summary)
	}
	moved, err := env.srv.memoryService().GetVisible(env.ctx, memory.Actor{}, execRes.MoveID)
	if err != nil || moved.Text != "转存成功但正文失败" {
		t.Fatalf("moved memory missing: %+v err=%v", moved, err)
	}
	if got := findEvolutionMemory(t, env, mem.ID); got.Content != "旧正文" {
		t.Fatalf("failed body update must keep original content: %+v", got)
	}

	// The shared engine executor persists partial result + summary when a handler
	// returns both a result value and an execution error.
	env.eng.RegisterApprovalHandler(&evolutionTestFailHandler{
		actionType:       engine.ActionEvolutionApply,
		overrideMetadata: true,
		err:              errors.New("正文写入冲突"),
		result:           &evolutionExecResult{TargetType: "memory", TargetID: mem.ID, MoveID: "mem_cold_partial"},
		summary:          "长期记忆已转存（mem_cold_partial），但更新活记忆正文失败",
	})
	failApproval, err := env.st.CreateApproval(env.ctx, store.Approval{
		TopicID: env.topic.ID, Kind: store.ApprovalKindAction, ActionType: engine.ActionEvolutionApply,
		Title: "部分转存失败", PayloadJSON: `{"targetType":"memory","targetId":"mem_unknown","baseVersion":1,"afterText":"新正文"}`,
		Status: store.ApprovalPending, ExecStatus: store.ApprovalExecNone, WakePolicy: store.ApprovalWakeOnReject,
	})
	if err != nil {
		t.Fatalf("seed pending partial approval: %v", err)
	}
	code, settled, body := env.resolve(failApproval.ID, map[string]any{"decision": "approve"}, nil)
	if code != http.StatusOK || settled.Status != store.ApprovalApproved || settled.ExecStatus != store.ApprovalExecFailed {
		t.Fatalf("partial failure settlement mismatch: %d %s", code, body)
	}
	if !strings.Contains(settled.ExecResultJSON, "mem_cold_partial") || !strings.Contains(settled.ExecSummary, "长期记忆已转存") {
		t.Fatalf("engine lost partial move ledger: result=%q summary=%q", settled.ExecResultJSON, settled.ExecSummary)
	}
	storedPartial, err := env.st.GetApproval(env.ctx, failApproval.ID)
	if err != nil || !strings.Contains(storedPartial.ExecError, "正文写入冲突") {
		t.Fatalf("engine lost failure error: %+v err=%v", storedPartial, err)
	}
}

func TestEvolutionMoveReadbackMismatchKeepsMoveLedger(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	svc := env.srv.memoryService()
	existing, err := svc.Save(env.ctx, memory.Actor{}, memory.Input{
		Scope: memory.ScopeGlobal, Kind: memory.KindFact, Text: "项目已完成。",
	})
	if err != nil {
		t.Fatalf("seed cold memory: %v", err)
	}
	autoOn := true
	mem, err := env.mgr.CreateMemory(env.ctx, companion.CreateMemoryInput{
		Title: "转存读回失败记忆", Prompt: "p", MaxChars: 200, VisibleAgents: []string{"*"}, AutoUpdate: &autoOn, Content: "原正文",
	})
	if err != nil {
		t.Fatalf("CreateMemory: %v", err)
	}
	msg, err := env.st.CreateMessage(env.ctx, store.Message{
		TopicID: env.topic.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser, SenderName: "用户",
		Content: "整理旧进展并转存长期记忆", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatalf("create evidence: %v", err)
	}
	payload := autoApprovalPayload(mem.Version, "memory", mem.ID, "", "更新后的正文", msg)
	payload["move"] = map[string]any{"kind": string(memory.KindFact), "text": "项目已完成"}
	code, created, body := env.propose(payload)
	if code != http.StatusCreated {
		t.Fatalf("propose readback mismatch move: %d %s", code, body)
	}
	stored, err := env.st.GetApproval(env.ctx, created.ID)
	if err != nil || stored.Status != store.ApprovalApproved || stored.ExecStatus != store.ApprovalExecFailed ||
		stored.DecidedBy != engine.EvolutionAutoDecider || stored.CardMessageID != "" {
		t.Fatalf("expected approved+failed silent record, got %+v err=%v", stored, err)
	}
	if got := findEvolutionMemory(t, env, mem.ID); got.Content != "原正文" {
		t.Fatalf("readback mismatch must keep hot memory unchanged: %q", got.Content)
	}
	var res evolutionExecResult
	if err := json.Unmarshal([]byte(stored.ExecResultJSON), &res); err != nil || res.MoveID != existing.ID {
		t.Fatalf("failed readback must keep moveId=%s: result=%q err=%v", existing.ID, stored.ExecResultJSON, err)
	}
	if !strings.Contains(stored.ExecSummary, existing.ID) || !strings.Contains(stored.ExecSummary, "读回校验未通过") {
		t.Fatalf("partial summary missing move ledger hint: %q", stored.ExecSummary)
	}
	if !strings.Contains(stored.ExecError, "读回校验不一致") {
		t.Fatalf("expected readback mismatch error, got %q", stored.ExecError)
	}
	if got, err := svc.GetVisible(env.ctx, memory.Actor{}, existing.ID); err != nil || got.Text != "项目已完成。" {
		t.Fatalf("cold memory existing record missing: %+v err=%v", got, err)
	}
}

func TestEvolutionRemotePermissionsAndDeleteGuard(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	autoOn := true
	mem, err := env.mgr.CreateMemory(env.ctx, companion.CreateMemoryInput{
		Title: "远程进化记忆", Prompt: "p", MaxChars: 200, VisibleAgents: []string{"*"}, AutoUpdate: &autoOn, Content: "旧正文",
	})
	if err != nil {
		t.Fatalf("CreateMemory: %v", err)
	}
	msg, err := env.st.CreateMessage(env.ctx, store.Message{
		TopicID: env.topic.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser, SenderName: "用户",
		Content: "任务完成后先汇报结果再附证据", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatalf("create evidence: %v", err)
	}

	// 1. Remote: pending normal evolution proposal supports GET / approve / undo.
	pending := env.seedPending(autoApprovalPayload(mem.Version, "memory", mem.ID, "", "远程批准正文", msg))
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
	latestMem := findEvolutionMemory(t, env, mem.ID)
	code, autoAp, body := env.propose(autoApprovalPayload(latestMem.Version, "memory", mem.ID, "", "自动更新正文", msg))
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
	delMem, err := env.mgr.CreateMemory(env.ctx, companion.CreateMemoryInput{
		Title: "待删记忆", Prompt: "p", MaxChars: 200, VisibleAgents: []string{"*"}, AutoUpdate: &autoOn, Content: "待删内容",
	})
	if err != nil {
		t.Fatalf("CreateMemory delMem: %v", err)
	}
	delPayload := map[string]any{
		"targetType": "memory", "targetId": delMem.ID, "baseVersion": delMem.Version, "baseText": "待删内容",
		"delete": true, "afterText": "", "evidence": []map[string]any{{"topicId": msg.TopicID, "messageId": msg.ID}},
	}
	delAp := env.seedPending(delPayload)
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
	delMem2, _ := env.mgr.CreateMemory(env.ctx, companion.CreateMemoryInput{
		Title: "隔离测试记忆", Prompt: "p", MaxChars: 200, VisibleAgents: []string{"*"}, AutoUpdate: &autoOn, Content: "原内容",
	})
	guardAp := env.seedPending(autoApprovalPayload(delMem2.Version, "memory", delMem2.ID, "", "新内容", msg))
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
