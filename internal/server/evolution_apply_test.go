package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/memory"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type evolutionEnv struct {
	t     *testing.T
	dir   string
	st    *store.Store
	eng   *engine.Engine
	srv   *Server
	ts    *httptest.Server
	ctx   context.Context
	mgr   *companion.Manager
	topic store.Topic
}

func newEvolutionEnv(t *testing.T) *evolutionEnv {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "main.db"))
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	srv.SetMemoryDir(filepath.Join(dir, "memory"))
	mgr := companion.NewManager(filepath.Join(dir, "companion"), st, eng, reg)
	srv.SetCompanionManager(mgr)
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(func() {
		ts.Close()
		srv.Close()
		_ = st.Close()
	})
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
	return &evolutionEnv{t: t, dir: dir, st: st, eng: eng, srv: srv, ts: ts, ctx: ctx, mgr: mgr, topic: tp}
}

func (e *evolutionEnv) do(method, path string, body any, headers map[string]string) (int, []byte) {
	e.t.Helper()
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			e.t.Fatalf("marshal body: %v", err)
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, e.ts.URL+path, reader)
	if err != nil {
		e.t.Fatalf("NewRequest: %v", err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, raw
}

func (e *evolutionEnv) doRemote(method, path string, body any) (int, []byte) {
	e.t.Helper()
	var raw []byte
	if body != nil {
		var err error
		raw, err = json.Marshal(body)
		if err != nil {
			e.t.Fatalf("marshal body: %v", err)
		}
	}
	req := httptest.NewRequest(method, path, bytes.NewReader(raw))
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	e.srv.Handler().ServeHTTP(rec, req.WithContext(relay.WithRemoteTunnel(req.Context())))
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
	if err != nil {
		t.Fatalf("GetAgent: %v", err)
	}
	if after.Profile.Cautions != "新注意条款" || after.Profile.AutoUpdate ||
		len(after.Profile.PinnedFields) != 1 || after.Profile.PinnedFields[0] != "cautions" {
		t.Fatalf("profile apply broke lock/pin: %+v", after.Profile)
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
	code, body = env.do(http.MethodPost, "/api/v1/approvals/"+approval.ID+"/undo", nil, nil)
	if code != http.StatusOK {
		t.Fatalf("undo profile: %d %s", code, body)
	}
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
	snap, err := env.mgr.Snapshot(env.ctx)
	if err != nil {
		t.Fatalf("Snapshot: %v", err)
	}
	var updated companion.Memory
	for _, m := range snap.Memories {
		if m.ID == mem.ID {
			updated = m
		}
	}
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
	if svc == nil {
		t.Fatal("memory service not available")
	}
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
	snap, err = env.mgr.Snapshot(env.ctx)
	if err != nil {
		t.Fatalf("Snapshot after undo: %v", err)
	}
	for _, m := range snap.Memories {
		if m.ID == mem.ID {
			updated = m
		}
	}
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
	result := decodeExecResult(t, undone)
	if !result.Undone || !result.MoveRetained || result.UndoVersion == 0 {
		t.Fatalf("undo result not recorded: %+v", result)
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
	stored, err := env.st.GetApproval(env.ctx, proposal.ID)
	if err != nil || stored.Status != store.ApprovalPending || stored.ExecStatus != store.ApprovalExecNone {
		t.Fatalf("preflight conflict consumed approval: %+v err=%v", stored, err)
	}
	// Resubmit with the latest baseline + backupCurrent; manual edit is snapshotted.
	exp := manual.Profile.Version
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
	// Execution failures settle as approved + failed and never auto-retry.
	var failExecs atomic.Int32
	env.eng.RegisterApprovalHandler(&evolutionFailHandler{execs: &failExecs})
	code, body = env.do(http.MethodPost, "/api/v1/approvals", map[string]any{
		"topicId": env.topic.ID, "fromAgentId": "proposer", "kind": store.ApprovalKindAction,
		"actionType": "test.evolution_fail", "payload": map[string]any{},
	}, nil)
	if code != http.StatusCreated {
		t.Fatalf("propose fail handler: %d %s", code, body)
	}
	var failApproval store.Approval
	_ = json.Unmarshal(body, &failApproval)
	code, settled, body = env.resolve(failApproval.ID, map[string]any{"decision": "approve"}, nil)
	if code != http.StatusOK || settled.Status != store.ApprovalApproved || settled.ExecStatus != store.ApprovalExecFailed {
		t.Fatalf("execution failure should yield approved+failed: %d %s", code, body)
	}
	if failExecs.Load() != 1 {
		t.Fatalf("execution failure must not retry, calls=%d", failExecs.Load())
	}
}

type evolutionFailHandler struct {
	execs *atomic.Int32
}

func (h *evolutionFailHandler) ActionType() string  { return "test.evolution_fail" }
func (h *evolutionFailHandler) ActionLabel() string { return "测试失败" }
func (h *evolutionFailHandler) DefaultWakePolicy() store.ApprovalWakePolicy {
	return store.ApprovalWakeNever
}
func (h *evolutionFailHandler) Validate(ctx context.Context, topic store.Topic, payload json.RawMessage) (engine.ApprovalValidation, error) {
	_ = ctx
	_ = topic
	_ = payload
	return engine.ApprovalValidation{Title: "测试失败动作", Summary: "执行失败测试", NormalizedPayload: json.RawMessage(`{}`)}, nil
}
func (h *evolutionFailHandler) Execute(ctx context.Context, approval store.Approval) (any, string, error) {
	_ = ctx
	_ = approval
	h.execs.Add(1)
	return nil, "", errors.New("模拟执行失败")
}
