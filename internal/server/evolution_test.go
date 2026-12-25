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

func TestEvolutionApplyProfileAndMemoryPreservesProtection(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)

	// Profile: locked + pinned fields survive human adoption.
	first := env.setProfileField("member-pe", "cautions", "旧注意条款", nil)
	pins := []string{"cautions"}
	pinned, err := env.st.UpdateAgentProfile(env.ctx, "member-pe", store.AgentProfilePatch{
		PinnedFields: &pins, ExpectedVersion: &first.Profile.Version,
	})
	if err != nil {
		t.Fatalf("pin profile field: %v", err)
	}
	locked := false
	lockedAg, err := env.st.UpdateAgentProfile(env.ctx, "member-pe", store.AgentProfilePatch{
		AutoUpdate: &locked, ExpectedVersion: &pinned.Profile.Version,
	})
	if err != nil {
		t.Fatalf("lock profile: %v", err)
	}
	code, approval, body := env.propose(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": lockedAg.Profile.Version, "afterText": "新注意条款",
		"baseText": "伪造旧正文", "evidence": []map[string]any{{"topicId": env.topic.ID}},
	})
	if code != http.StatusCreated {
		t.Fatalf("propose profile: %d %s", code, body)
	}
	code, settled, body := env.resolve(approval.ID, map[string]any{"decision": "approve"}, nil)
	if code != http.StatusOK || settled.Status != store.ApprovalApproved || settled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("resolve profile: %d %s", code, body)
	}
	after, err := env.st.GetAgent(env.ctx, "member-pe")
	if err != nil || after.Profile.Cautions != "新注意条款" || after.Profile.AutoUpdate ||
		len(after.Profile.PinnedFields) != 1 || after.Profile.PinnedFields[0] != "cautions" {
		t.Fatalf("profile apply broke lock/pin: %+v err=%v", after.Profile, err)
	}
	hist, err := env.st.GetAgentProfileHistory(env.ctx, "member-pe")
	if err != nil || len(hist.History) == 0 || hist.History[len(hist.History)-1].Cautions != "旧注意条款" {
		t.Fatalf("profile apply did not snapshot previous content: %+v err=%v", hist, err)
	}
	execRes := decodeExecResult(t, settled)
	if execRes.BeforeSnapshotVersion != lockedAg.Profile.Version || execRes.AfterVersion != after.Profile.Version {
		t.Fatalf("unexpected profile exec result: %+v", execRes)
	}
	code, detail, body := env.evolutionDetail(approval.ID, nil)
	if code != http.StatusOK {
		t.Fatalf("detail: %d %s", code, body)
	}
	payload := detail["payload"].(map[string]any)
	if payload["baseText"] != "旧注意条款" || payload["afterText"] != "新注意条款" || detail["currentText"] != "新注意条款" || detail["undoable"] != true {
		t.Fatalf("detail should use server-read baseline: %s", body)
	}
	undoCh, undoUnsub := env.eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer undoUnsub()
	code, body = env.do(http.MethodPost, "/api/v1/approvals/"+approval.ID+"/undo", nil, nil)
	if code != http.StatusOK {
		t.Fatalf("undo profile: %d %s", code, body)
	}
	sseUndo := waitApprovalSSE(t, undoCh, approval.ID, "approved")
	var sseApproval store.Approval
	if err := json.Unmarshal([]byte(sseUndo), &sseApproval); err != nil {
		t.Fatalf("decode undo SSE: %v", err)
	}
	if !decodeExecResult(t, sseApproval).Undone {
		t.Fatalf("undo should mark SSE approval undone: %s", sseUndo)
	}
	assertNoStrings(t, "undo SSE", sseUndo, "旧注意条款", "新注意条款")
	afterUndo, err := env.st.GetAgent(env.ctx, "member-pe")
	if err != nil || afterUndo.Profile.Cautions != "旧注意条款" || afterUndo.Profile.AutoUpdate ||
		len(afterUndo.Profile.PinnedFields) != 1 || afterUndo.Profile.PinnedFields[0] != "cautions" {
		t.Fatalf("undo profile mismatch: %+v err=%v", afterUndo.Profile, err)
	}

	// Memory target: locked/pinned/sync/visibility preserved; restricted move stays agent-scoped.
	autoOff, syncOn := false, true
	mem, err := env.mgr.CreateMemory(env.ctx, companion.CreateMemoryInput{
		Title: "决策经验", Prompt: "从讨论提炼", MaxChars: 200,
		VisibleAgents: []string{"agent-a"}, AutoUpdate: &autoOff, SyncCLI: &syncOn, Content: "活记忆旧正文",
	})
	if err != nil {
		t.Fatalf("CreateMemory: %v", err)
	}
	pinOn := true
	mem, err = env.mgr.UpdateMemory(env.ctx, mem.ID, companion.UpdateMemoryInput{Pinned: &pinOn, ExpectedVersion: &mem.Version})
	if err != nil {
		t.Fatalf("pin memory: %v", err)
	}
	code, approval, body = env.propose(map[string]any{
		"targetType": "memory", "targetId": mem.ID, "baseVersion": mem.Version,
		"afterText": "活记忆新正文",
		"move":      map[string]any{"kind": "procedure", "text": "需转存旧细则"},
	})
	if code != http.StatusCreated {
		t.Fatalf("propose memory: %d %s", code, body)
	}
	code, settled, body = env.resolve(approval.ID, map[string]any{"decision": "approve"}, nil)
	if code != http.StatusOK || settled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("resolve memory: %d %s", code, body)
	}
	findMem := func(id string) companion.Memory {
		snap, err := env.mgr.Snapshot(env.ctx)
		if err != nil {
			t.Fatalf("Snapshot: %v", err)
		}
		for _, m := range snap.Memories {
			if m.ID == id {
				return m
			}
		}
		return companion.Memory{}
	}
	updated := findMem(mem.ID)
	if updated.ID == "" || updated.Content != "活记忆新正文" || updated.AutoUpdate || !updated.SyncCLI ||
		!updated.Pinned || len(updated.VisibleAgents) != 1 || updated.VisibleAgents[0] != "agent-a" {
		t.Fatalf("memory apply broke protection: %+v", updated)
	}
	memHist, err := env.mgr.GetMemoryHistory(env.ctx, mem.ID)
	if err != nil || len(memHist.History) == 0 || memHist.History[len(memHist.History)-1].Content != "活记忆旧正文" {
		t.Fatalf("memory apply did not snapshot previous content: %+v err=%v", memHist, err)
	}
	execRes = decodeExecResult(t, settled)
	if execRes.MoveID == "" {
		t.Fatalf("unexpected memory exec result: %+v", execRes)
	}
	svc := env.srv.memoryService()
	moved, err := svc.GetVisible(env.ctx, memory.Actor{Agent: "agent-a"}, execRes.MoveID)
	if err != nil || moved.Text != "需转存旧细则" || moved.Scope != memory.ScopeAgent || moved.Owner != "agent-a" {
		t.Fatalf("moved memory mismatch: %+v err=%v", moved, err)
	}
	if _, err := svc.GetVisible(env.ctx, memory.Actor{Agent: "agent-b"}, execRes.MoveID); !errors.Is(err, memory.ErrNotFound) {
		t.Fatalf("restricted move broadened visibility, err=%v", err)
	}

	// Undo restores content but retains the moved long-term memory copy.
	code, body = env.do(http.MethodPost, "/api/v1/approvals/"+approval.ID+"/undo", nil, nil)
	if code != http.StatusOK {
		t.Fatalf("undo memory: %d %s", code, body)
	}
	updated = findMem(mem.ID)
	if updated.Content != "活记忆旧正文" || updated.AutoUpdate || !updated.SyncCLI || !updated.Pinned ||
		len(updated.VisibleAgents) != 1 || updated.VisibleAgents[0] != "agent-a" {
		t.Fatalf("undo memory broke protection: %+v", updated)
	}
	if kept, err := svc.GetVisible(env.ctx, memory.Actor{Agent: "agent-a"}, execRes.MoveID); err != nil || kept.Text != "需转存旧细则" {
		t.Fatalf("undo removed moved long-term memory: %+v err=%v", kept, err)
	}
	undone, err := env.st.GetApproval(env.ctx, approval.ID)
	if err != nil {
		t.Fatalf("GetApproval after undo: %v", err)
	}
	if res := decodeExecResult(t, undone); !res.Undone || !res.MoveRetained || res.UndoVersion == 0 {
		t.Fatalf("undo result not recorded: %+v", res)
	}
	code, body = env.do(http.MethodPost, "/api/v1/approvals/"+approval.ID+"/undo", nil, nil)
	if code != http.StatusConflict || !strings.Contains(string(body), "already_undone") {
		t.Fatalf("second undo should conflict: %d %s", code, body)
	}
}

func TestEvolutionApplyPreflightConflictDigestAndExecutionFailure(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)
	base := env.setProfileField("member-pe", "cautions", "初版注意", nil)
	_, proposal, body := env.propose(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": base.Profile.Version, "afterText": "提案注意",
	})
	if proposal.ID == "" {
		t.Fatalf("propose failed: %s", body)
	}
	manual := env.setProfileField("member-pe", "cautions", "手改注意", &base.Profile.Version)
	code, _, body := env.resolve(proposal.ID, map[string]any{"decision": "approve"}, nil)
	if code != http.StatusConflict {
		t.Fatalf("stale baseline should 409: %d %s", code, body)
	}
	var conflict map[string]any
	_ = json.Unmarshal(body, &conflict)
	if conflict["code"] != "profile_version_conflict" || conflict["currentVersion"] != float64(manual.Profile.Version) ||
		conflict["currentContent"] != "手改注意" {
		t.Fatalf("unexpected conflict payload: %s", body)
	}
	if stored, err := env.st.GetApproval(env.ctx, proposal.ID); err != nil || stored.Status != store.ApprovalPending || stored.ExecStatus != store.ApprovalExecNone {
		t.Fatalf("preflight conflict consumed approval: %+v err=%v", stored, err)
	}

	// Resubmit with the latest baseline + backupCurrent; manual edit is snapshotted.
	exp := manual.Profile.Version
	code, _, body = env.resolve(proposal.ID, map[string]any{"decision": "approve", "expectedVersion": exp}, nil)
	if code != http.StatusConflict {
		t.Fatalf("stale draft without backupCurrent must 409: %d %s", code, body)
	}
	if stillPending, err := env.st.GetApproval(env.ctx, proposal.ID); err != nil || stillPending.Status != store.ApprovalPending {
		t.Fatalf("backupCurrent conflict must keep approval pending: %+v err=%v", stillPending, err)
	}
	code, settled, body := env.resolve(proposal.ID, map[string]any{
		"decision": "approve", "expectedVersion": exp, "backupCurrent": true,
	}, nil)
	if code != http.StatusOK || settled.Status != store.ApprovalApproved || settled.ExecStatus != store.ApprovalExecSucceeded {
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

	// Reserved expectedDigest is accepted; normal baseline resolution succeeds.
	base2 := after.Profile.Version
	_, proposal2, _ := env.propose(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": base2, "afterText": "摘要版注意",
	})
	code, _, body = env.resolve(proposal2.ID, map[string]any{
		"decision": "approve", "expectedVersion": base2, "expectedDigest": "reserved",
	}, nil)
	if code != http.StatusOK {
		t.Fatalf("resolve with reserved digest failed: %d %s", code, body)
	}

	// Direct execution rechecks versions atomically after preflight.
	ag, _ := env.st.GetAgent(env.ctx, "member-pe")
	_, staleProposal, _ := env.propose(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": ag.Profile.Version, "afterText": "执行前新稿",
	})
	env.setProfileField("member-pe", "cautions", "执行前又手改", &ag.Profile.Version)
	handler := &evolutionApplyHandler{server: env.srv}
	if _, _, execErr := handler.Execute(env.ctx, staleProposal); execErr == nil {
		t.Fatal("Execute should reject stale target version")
	}

	// Execution failures settle as approved + failed, redact public channels, keep raw error locally, and never auto-retry.
	var failExecs atomic.Int32
	env.eng.RegisterApprovalHandler(&evolutionTestFailHandler{
		actionType:       engine.ActionEvolutionApply,
		overrideMetadata: true,
		err:              errors.New(`写入失败: open C:\Users\Administrator\AppData\Local\clowder\secret.txt: 私有正文泄露`),
		execs:            &failExecs,
	})
	code, failApproval, body := env.propose(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": 0, "afterText": "不会写入",
	})
	if code != http.StatusCreated {
		t.Fatalf("propose failing action: %d %s", code, body)
	}
	ch, unsub := env.eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer unsub()
	code, settled, body = env.resolve(failApproval.ID, map[string]any{"decision": "approve"}, nil)
	if code != http.StatusOK || settled.Status != store.ApprovalApproved || settled.ExecStatus != store.ApprovalExecFailed {
		t.Fatalf("expected approved+failed: %d %s", code, body)
	}
	if failExecs.Load() != 1 {
		t.Fatalf("execution failure must not retry, calls=%d", failExecs.Load())
	}
	secrets := []string{"Administrator", "secret.txt", "私有正文泄露"}
	assertNoStrings(t, "failed resolve response", string(body), secrets...)
	if stored, err := env.st.GetApproval(env.ctx, failApproval.ID); err != nil || !strings.Contains(stored.ExecError, "Administrator") || !strings.Contains(stored.ExecError, "私有正文泄露") {
		t.Fatalf("raw execError must remain in store: %+v err=%v", stored, err)
	}
	assertNoStrings(t, "failed SSE", waitApprovalSSE(t, ch, failApproval.ID, "approved"), secrets...)
	code, listBody := env.do(http.MethodGet, "/api/v1/approvals", nil, nil)
	if code != http.StatusOK {
		t.Fatalf("list approvals: %d %s", code, listBody)
	}
	assertNoStrings(t, "failed list", string(listBody), secrets...)
	msgs, err := env.st.ListMessages(env.ctx, env.topic.ID, 0)
	if err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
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
	code, _, detailBody := env.evolutionDetail(failApproval.ID, nil)
	if code != http.StatusOK || !strings.Contains(string(detailBody), "Administrator") || !strings.Contains(string(detailBody), "私有正文泄露") {
		t.Fatalf("local detail must retain raw execError: %d %s", code, detailBody)
	}
}

func TestEvolutionUndoSnapshotMissingAndBeforeEmpty(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)

	// Missing snapshot with non-empty previous content must reject undo and keep current text.
	env.setProfileField("agent-a", "cautions", "当前不可清空正文", nil)
	cur, err := env.st.GetAgent(env.ctx, "agent-a")
	if err != nil {
		t.Fatalf("GetAgent: %v", err)
	}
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
	if afterRejected, _ := env.st.GetAgent(env.ctx, "agent-a"); afterRejected.Profile.Cautions != "当前不可清空正文" {
		t.Fatalf("rejected undo must retain current text: %+v", afterRejected.Profile)
	}

	// Previously empty baseline is provably empty (beforeEmpty=true) and may be cleared back.
	_, emptyProposal, body := env.propose(map[string]any{
		"targetType": "profile", "targetId": "agent-b", "field": "cautions",
		"baseVersion": 0, "afterText": "从空新增",
	})
	if emptyProposal.ID == "" {
		t.Fatalf("propose empty baseline: %s", body)
	}
	code, settled, body := env.resolve(emptyProposal.ID, map[string]any{"decision": "approve"}, nil)
	if code != http.StatusOK || settled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("apply empty baseline: %d %s", code, body)
	}
	if res := decodeExecResult(t, settled); !res.BeforeEmpty {
		t.Fatalf("expected beforeEmpty=true for empty baseline: %+v", res)
	}
	code, body = env.do(http.MethodPost, "/api/v1/approvals/"+emptyProposal.ID+"/undo", nil, nil)
	if code != http.StatusOK {
		t.Fatalf("undo empty baseline: %d %s", code, body)
	}
	if afterEmptyUndo, _ := env.st.GetAgent(env.ctx, "agent-b"); afterEmptyUndo.Profile.Cautions != "" {
		t.Fatalf("empty baseline undo should restore empty field: %+v", afterEmptyUndo.Profile)
	}
}

func TestEvolutionRejectsNoChangeAfterManualEdit(t *testing.T) {
	t.Parallel()
	env := newEvolutionEnv(t)

	ag := env.setProfileField("member-pe", "cautions", "起始A", nil)
	code, profileProposal, body := env.propose(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": ag.Profile.Version, "afterText": "目标B",
	})
	if code != http.StatusCreated {
		t.Fatalf("propose profile: %d %s", code, body)
	}
	manualAg := env.setProfileField("member-pe", "cautions", "目标B", nil)
	code, _, body = env.resolve(profileProposal.ID, map[string]any{
		"decision": "approve", "expectedVersion": manualAg.Profile.Version, "backupCurrent": true,
	}, nil)
	if code != http.StatusConflict || !strings.Contains(string(body), `"evolution_no_change"`) {
		t.Fatalf("profile no-change must 409: %d %s", code, body)
	}
	if pendingProfile, _ := env.st.GetApproval(env.ctx, profileProposal.ID); pendingProfile.Status != store.ApprovalPending || pendingProfile.ExecStatus == store.ApprovalExecSucceeded {
		t.Fatalf("profile no-change must remain pending: %+v", pendingProfile)
	}
	afterProfile, _ := env.st.GetAgent(env.ctx, "member-pe")
	_, profileDetail, _ := env.evolutionDetail(profileProposal.ID, nil)
	if afterProfile.Profile.Cautions != "目标B" || profileDetail["undoable"] == true {
		t.Fatalf("profile no-change altered state or undoable: %+v detail=%+v", afterProfile.Profile, profileDetail)
	}

	mem, err := env.mgr.CreateMemory(env.ctx, companion.CreateMemoryInput{
		Title: "无变化经验", Prompt: "p", MaxChars: 200, VisibleAgents: []string{"agent-a"}, Content: "旧A",
	})
	if err != nil {
		t.Fatalf("CreateMemory: %v", err)
	}
	code, memProposal, body := env.propose(map[string]any{
		"targetType": "memory", "targetId": mem.ID, "baseVersion": mem.Version, "afterText": "新B",
	})
	if code != http.StatusCreated {
		t.Fatalf("propose memory: %d %s", code, body)
	}
	contentB := "新B"
	manualMem, err := env.mgr.UpdateMemory(env.ctx, mem.ID, companion.UpdateMemoryInput{Content: &contentB, ExpectedVersion: &mem.Version})
	if err != nil {
		t.Fatalf("manual memory update: %v", err)
	}
	code, _, body = env.resolve(memProposal.ID, map[string]any{
		"decision": "approve", "expectedVersion": manualMem.Version, "backupCurrent": true,
	}, nil)
	if code != http.StatusConflict || !strings.Contains(string(body), `"evolution_no_change"`) {
		t.Fatalf("memory no-change must 409: %d %s", code, body)
	}
	if pendingMem, _ := env.st.GetApproval(env.ctx, memProposal.ID); pendingMem.Status != store.ApprovalPending || pendingMem.ExecStatus == store.ApprovalExecSucceeded {
		t.Fatalf("memory no-change must remain pending: %+v", pendingMem)
	}
	snap, err := env.mgr.Snapshot(env.ctx)
	if err != nil {
		t.Fatalf("Snapshot: %v", err)
	}
	_, memDetail, _ := env.evolutionDetail(memProposal.ID, nil)
	for _, m := range snap.Memories {
		if m.ID == mem.ID && (m.Content != "新B" || memDetail["undoable"] == true) {
			t.Fatalf("memory no-change altered state or undoable: %+v detail=%+v", m, memDetail)
		}
	}
}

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
	code, _, body = env.propose(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": base.Profile.Version, "afterText": "暂停期间新建转存",
		"move": map[string]any{"kind": "fact", "text": "暂停时不能转存"},
	})
	if code != http.StatusConflict || !strings.Contains(string(body), `"memory_disabled"`) {
		t.Fatalf("propose move while memory disabled should 409: %d %s", code, body)
	}
	code, _, body = env.resolve(approval.ID, map[string]any{"decision": "approve"}, nil)
	if code != http.StatusConflict || !strings.Contains(string(body), `"memory_disabled"`) {
		t.Fatalf("memory disabled should 409: %d %s", code, body)
	}
	if pending, _ := env.st.GetApproval(env.ctx, approval.ID); pending.Status != store.ApprovalPending {
		t.Fatalf("memory_disabled must keep approval pending: %+v", pending)
	}
	if agAfter, _ := env.st.GetAgent(env.ctx, "member-pe"); agAfter.Profile.Cautions != "旧条款" {
		t.Fatalf("memory_disabled must keep original content: %+v", agAfter.Profile)
	}
	if itemsAfter, err := svc.ListItems(env.ctx, "", ""); err != nil || len(itemsAfter) != 0 {
		t.Fatalf("memory_disabled must leave long-term memory unchanged: after=%d err=%v", len(itemsAfter), err)
	}
	env.setMemoryEnabled(true)
	code, settled, body := env.resolve(approval.ID, map[string]any{"decision": "approve"}, nil)
	if code != http.StatusOK || settled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("resolve after memory resumed: %d %s", code, body)
	}
	agAfter, _ := env.st.GetAgent(env.ctx, "member-pe")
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
	if code, _, body = env.resolve(noMove.ID, map[string]any{"decision": "approve"}, nil); code != http.StatusOK {
		t.Fatalf("no-move proposal should work while memory paused: %d %s", code, body)
	}
	env.setMemoryEnabled(true)
	agAfter, _ = env.st.GetAgent(env.ctx, "member-pe")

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
	})
	if code != http.StatusCreated {
		t.Fatalf("propose global memory move: %d %s", code, body)
	}
	code, settled, body = env.resolve(moveApproval.ID, map[string]any{"decision": "approve"}, nil)
	if code != http.StatusOK || settled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("resolve global memory move: %d %s", code, body)
	}
	moved, err := svc.GetVisible(env.ctx, memory.Actor{}, decodeExecResult(t, settled).MoveID)
	if err != nil || moved.Text != "全员适用细则" || moved.Scope != memory.ScopeGlobal || moved.Owner != "" {
		t.Fatalf("global move mismatch: %+v err=%v", moved, err)
	}

	// Restricted memory cannot be broadened to global; multi-agent cannot map to one scope.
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
	if pendingSwitch, _ := env.st.GetApproval(env.ctx, switchApproval.ID); pendingSwitch.Status != store.ApprovalPending {
		t.Fatalf("visibility conflict must keep approval pending: %+v", pendingSwitch)
	}
	if itemsAfterSwitch, _ := svc.ListItems(env.ctx, "", ""); len(itemsAfterSwitch) != len(itemsBeforeSwitch) {
		t.Fatalf("visibility conflict must not move memory: before=%d after=%d", len(itemsBeforeSwitch), len(itemsAfterSwitch))
	}
	snap, _ := env.mgr.Snapshot(env.ctx)
	for _, m := range snap.Memories {
		if m.ID == switchMem.ID && m.Content != "换成员旧内容" {
			t.Fatalf("visibility conflict mutated memory content: %+v", m)
		}
	}

	// Static validation matrix.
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
		{"no-op", map[string]any{"targetType": "profile", "targetId": "member-pe", "field": "cautions", "baseVersion": v, "afterText": "无转存也能采纳"}, http.StatusBadRequest, ""},
		{"missing afterText", map[string]any{"targetType": "profile", "targetId": "member-pe", "field": "cautions", "baseVersion": v}, http.StatusBadRequest, ""},
		{"null afterText", map[string]any{"targetType": "profile", "targetId": "member-pe", "field": "cautions", "baseVersion": v, "afterText": nil}, http.StatusBadRequest, ""},
		{"oversized move", map[string]any{"targetType": "profile", "targetId": "member-pe", "field": "cautions", "baseVersion": v, "afterText": "超长转存", "move": map[string]any{"kind": "fact", "text": strings.Repeat("长", 1400)}}, http.StatusBadRequest, ""},
		{"explicit empty clears", map[string]any{"targetType": "profile", "targetId": "member-pe", "field": "cautions", "baseVersion": v, "afterText": ""}, http.StatusCreated, ""},
	} {
		code, _, body := env.propose(tc.payload)
		if code != tc.wantCode || (tc.wantSub != "" && !strings.Contains(string(body), tc.wantSub)) {
			t.Fatalf("%s: got %d %s (want %d sub=%q)", tc.name, code, body, tc.wantCode, tc.wantSub)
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
	secrets := []string{"机密旧正文", "机密新正文", "机密转存细则", "baseText", "afterText"}
	assertNoStrings(t, "create response", string(body), secrets...)

	code, _, conflictBody := env.propose(map[string]any{
		"targetType": "profile", "targetId": "member-pe", "field": "cautions",
		"baseVersion": 0, "afterText": "过期创建稿",
	})
	if code != http.StatusConflict || !strings.Contains(string(conflictBody), `"currentVersion"`) {
		t.Fatalf("stale create baseVersion should 409 with currentVersion: %d %s", code, conflictBody)
	}
	assertNoStrings(t, "create version conflict", string(conflictBody), "机密旧正文", "currentContent")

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
		assertNoStrings(t, "cancel response", string(cancelBody), "机密旧正文", "取消稿", "取消秘密", "baseText", "afterText")
	}

	assertNoStrings(t, "SSE created", waitApprovalSSE(t, ch, approval.ID, "pending"), secrets...)
	for _, path := range []string{"/api/v1/approvals", "/api/v1/inbox"} {
		code, listBody := env.do(http.MethodGet, path, nil, nil)
		if code != http.StatusOK || !strings.Contains(string(listBody), approval.ID) {
			t.Fatalf("GET %s: %d %s", path, code, listBody)
		}
		assertNoStrings(t, "GET "+path, string(listBody), append(secrets, "beforeText")...)
	}
	code, _, detailBody := env.evolutionDetail(approval.ID, nil)
	if code != http.StatusOK {
		t.Fatalf("local detail: %d %s", code, detailBody)
	}
	for _, want := range []string{"机密旧正文", "机密新正文", "机密转存细则"} {
		if !strings.Contains(string(detailBody), want) {
			t.Fatalf("local detail missing %q: %s", want, detailBody)
		}
	}
	code, body = env.do(http.MethodPost, "/api/v1/approvals/"+approval.ID+"/undo", nil, nil)
	if code != http.StatusConflict || !strings.Contains(string(body), "approval_not_undoable") {
		t.Fatalf("pending approval must not be undoable: %d %s", code, body)
	}

	// Agent/CLI/remote cannot view, adopt, or undo evolution proposals.
	headersList := []map[string]string{
		{"X-Clowder-Actor": "agent"},
		{"X-Clowder-CLI": "1"},
		{"X-Clowder-Agent-Id": "agent-a"},
		{"X-Clowder-Topic-Id": env.topic.ID},
	}
	for _, headers := range headersList {
		if code, _, body = env.resolve(approval.ID, map[string]any{"decision": "approve", "expectedVersion": base.Profile.Version}, headers); code != http.StatusForbidden {
			t.Fatalf("resolve with %v should be 403: %d %s", headers, code, body)
		}
		if code, _, _ = env.evolutionDetail(approval.ID, headers); code != http.StatusForbidden {
			t.Fatalf("detail with %v should be 403, got %d", headers, code)
		}
		if code, _ = env.do(http.MethodPost, "/api/v1/approvals/"+approval.ID+"/undo", nil, headers); code != http.StatusForbidden {
			t.Fatalf("undo with %v should be 403, got %d", headers, code)
		}
	}
	if code, body = env.doRemote(http.MethodPost, "/api/v1/approvals/"+approval.ID+"/resolve", map[string]any{"decision": "approve", "expectedVersion": base.Profile.Version}); code != http.StatusForbidden {
		t.Fatalf("remote resolve should be 403: %d %s", code, body)
	}
	if code, _ = env.doRemote(http.MethodGet, "/api/v1/approvals/"+approval.ID+"/evolution", nil); code != http.StatusForbidden {
		t.Fatalf("remote detail should be 403, got %d", code)
	}
	if pending, _ := env.st.GetApproval(env.ctx, approval.ID); pending.Status != store.ApprovalPending {
		t.Fatalf("guarded resolve must leave approval pending: %+v", pending)
	}

	// Human resolves locally; updated SSE/list stay redacted.
	code, settled, body := env.resolve(approval.ID, map[string]any{
		"decision": "approve", "expectedVersion": base.Profile.Version,
	}, nil)
	if code != http.StatusOK || settled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("human resolve failed: %d %s", code, body)
	}
	assertNoStrings(t, "resolve response", string(body), "机密旧正文", "机密新正文", "机密转存细则")
	assertNoStrings(t, "SSE updated", waitApprovalSSE(t, ch, approval.ID, "approved"), "机密旧正文", "机密新正文", "机密转存细则", "beforeText")
	code, listBody := env.do(http.MethodGet, "/api/v1/approvals", nil, nil)
	if code != http.StatusOK {
		t.Fatalf("list after success: %d %s", code, listBody)
	}
	assertNoStrings(t, "list after success", string(listBody), "机密旧正文", "机密新正文", "机密转存细则", "beforeText")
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
	if code != http.StatusConflict || !strings.Contains(string(body), `"undo_version_conflict"`) || !strings.Contains(string(body), "随后又手改") {
		t.Fatalf("undo drift should 409 with current content: %d %s", code, body)
	}
	if still, _ := env.st.GetAgent(env.ctx, "member-pe"); still.Profile.Cautions != "随后又手改" {
		t.Fatalf("failed undo mutated target: %+v", still.Profile)
	}
	if approvalAfter, _ := env.st.GetApproval(env.ctx, approval.ID); decodeExecResult(t, approvalAfter).Undone {
		t.Fatal("failed undo must not mark approval undone")
	}
}
