package server

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/elevate"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type testElevateLauncher struct {
	mu       sync.Mutex
	launches int
	err      error
	runner   elevate.CommandRunner
}

func (l *testElevateLauncher) Supported() bool { return true }

func (l *testElevateLauncher) Launch(_ context.Context, opts elevate.LaunchOptions) (*elevate.LaunchedHelper, error) {
	l.mu.Lock()
	l.launches++
	err := l.err
	runner := l.runner
	l.mu.Unlock()
	if err != nil {
		return nil, err
	}
	if runner == nil {
		runner = func(_ context.Context, req elevate.ExecRequest) (elevate.ExecResult, error) {
			return elevate.ExecResult{
				ExitCode:   0,
				Stdout:     "elevated:" + req.Command + " " + strings.Join(req.Args, " "),
				DurationMs: 25,
			}, nil
		}
	}
	sc, cc := net.Pipe()
	const tok = "test-elev-token"
	go func() {
		defer cc.Close()
		_ = elevate.ServeConn(context.Background(), cc, tok, 1001, true, opts.SingleShot, opts.MaxLifetime, runner)
	}()
	return &elevate.LaunchedHelper{Conn: sc, ExpectedToken: tok}, nil
}

func (l *testElevateLauncher) count() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.launches
}

func TestWindowsElevateLifecycleGuardsAndSessionReuse(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t, store.Agent{
		ID: "mock-cat", Name: "mock-cat", DisplayName: "斑斑", Adapter: "mock", Model: "mock-v1", Available: true,
	})
	launcher := &testElevateLauncher{}
	srv.SetElevateManager(elevate.NewManagerWithLauncher(launcher))
	t.Cleanup(func() { srv.Close() })

	workDir := t.TempDir()
	proj, err := st.EnsureProject(ctx, "win-proj", workDir)
	if err != nil {
		t.Fatal(err)
	}
	tp1, err := st.CreateTopic(ctx, store.Topic{Title: "提权话题一"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	tp2, err := st.CreateTopic(ctx, store.Topic{Title: "提权话题二"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	h := srv.Handler()

	// 1. Cold start via /api/v1/elevate/run creates a pending approval card (202).
	var runResp struct {
		Status   string         `json:"status"`
		Approval store.Approval `json:"approval"`
	}
	// Non-loopback client must be blocked with 403.
	if rec := doReq(t, h, http.MethodPost, "/api/v1/elevate/run", map[string]any{"topicId": tp1.ID, "command": "whoami"}); rec.Code != http.StatusForbidden {
		t.Fatalf("expected non-loopback elevate/run 403, got %d", rec.Code)
	}
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/elevate/run", map[string]any{
		"topicId":     tp1.ID,
		"fromAgentId": "mock-cat",
		"title":       "放行防火墙端口",
		"command":     "netsh",
		"args":        []string{"advfirewall", "show", "allprofiles"},
	}, withLocal), http.StatusAccepted, &runResp)
	if runResp.Status != "approval_pending" || runResp.Approval.ActionType != store.ActionWindowsElevate {
		t.Fatalf("unexpected cold elevate response: %+v", runResp)
	}
	aprID := runResp.Approval.ID

	// 2. Agent/CLI must NOT be able to resolve (approve or reject) windows.elevate.
	cliRec := doReq(t, h, http.MethodPost, "/api/v1/approvals/"+aprID+"/resolve", map[string]any{"decision": "approve"}, withLocal, withHeader("X-Clowder-CLI", "1"))
	if cliRec.Code != http.StatusForbidden {
		t.Fatalf("expected CLI resolve 403, got %d: %s", cliRec.Code, cliRec.Body.String())
	}

	// 3. Remote tunnel must NOT be able to approve windows.elevate, but CAN reject.
	remoteRec := doReq(t, h, http.MethodPost, "/api/v1/approvals/"+aprID+"/resolve", map[string]any{"decision": "approve"}, withLocal, withRemoteTunnel)
	if remoteRec.Code != http.StatusForbidden {
		t.Fatalf("expected remote approve 403, got %d: %s", remoteRec.Code, remoteRec.Body.String())
	}

	// 4. Local human approves with 5-minute session grant ("session_5m").
	var settled store.Approval
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/approvals/"+aprID+"/resolve", map[string]any{
		"decision": "approve",
		"option":   "session_5m",
	}, withLocal), http.StatusOK, &settled)
	if settled.Status != store.ApprovalApproved || settled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("expected approved+succeeded, got status=%s exec=%s err=%s", settled.Status, settled.ExecStatus, settled.ExecError)
	}
	if !strings.Contains(settled.ExecSummary, "elevated:netsh") {
		t.Fatalf("expected output in execSummary, got %q", settled.ExecSummary)
	}
	if launcher.count() != 1 {
		t.Fatalf("expected 1 helper launch, got %d", launcher.count())
	}

	// 5. GET /api/v1/elevate/session reports active session for tp1, inactive for tp2.
	var sess1 struct {
		Supported bool                 `json:"supported"`
		Active    bool                 `json:"active"`
		Session   *elevate.SessionInfo `json:"session"`
	}
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/elevate/session?topicId="+tp1.ID, nil, withLocal), http.StatusOK, &sess1)
	if !sess1.Supported || !sess1.Active || sess1.Session == nil || sess1.Session.CommandCount != 1 {
		t.Fatalf("expected active session for tp1, got %+v", sess1)
	}
	var sess2 struct {
		Active bool `json:"active"`
	}
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/elevate/session?topicId="+tp2.ID, nil, withLocal), http.StatusOK, &sess2)
	if sess2.Active {
		t.Fatal("tp2 must not see tp1 active elevated session")
	}

	// 6. Follow-up command on tp1 executes immediately (200 OK) without re-launching helper and writes silent audit.
	var fastResp struct {
		Status  string               `json:"status"`
		Result  elevate.ExecResult   `json:"result"`
		Session *elevate.SessionInfo `json:"session"`
	}
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/elevate/run", map[string]any{
		"topicId":     tp1.ID,
		"fromAgentId": "mock-cat",
		"command":     "sc",
		"args":        []string{"query", "demo"},
	}, withLocal), http.StatusOK, &fastResp)
	if fastResp.Status != "executed" || fastResp.Result.ExitCode != 0 || !strings.Contains(fastResp.Result.Stdout, "elevated:sc query demo") {
		t.Fatalf("unexpected fast-path result: %+v", fastResp)
	}
	if launcher.count() != 1 {
		t.Fatalf("expected helper reused (still 1 launch), got %d", launcher.count())
	}
	handled, err := st.ListApprovals(ctx, store.ApprovalFilter{TopicID: tp1.ID, Status: "handled", Limit: 20})
	if err != nil || len(handled) != 2 {
		t.Fatalf("expected 2 handled audit records (1 card + 1 silent reuse), got %d err=%v", len(handled), err)
	}

	// 7. Topic tp2 still requires its own approval card (202).
	var tp2Resp struct {
		Status   string         `json:"status"`
		Approval store.Approval `json:"approval"`
	}
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/elevate/run", map[string]any{
		"topicId":     tp2.ID,
		"fromAgentId": "mock-cat",
		"command":     "whoami",
	}, withLocal), http.StatusAccepted, &tp2Resp)
	if tp2Resp.Status != "approval_pending" {
		t.Fatalf("expected tp2 to require its own approval, got %+v", tp2Resp)
	}
	// Remote tunnel CAN reject tp2's pending card.
	remoteRejRec := doReq(t, h, http.MethodPost, "/api/v1/approvals/"+tp2Resp.Approval.ID+"/resolve", map[string]any{"decision": "reject", "reason": "先别跑"}, withLocal, withRemoteTunnel)
	if remoteRejRec.Code != http.StatusOK {
		t.Fatalf("expected remote reject 200, got %d: %s", remoteRejRec.Code, remoteRejRec.Body.String())
	}

	// 8. DELETE /api/v1/elevate/session?topicId=... immediately revokes tp1's session.
	delRec := doReq(t, h, http.MethodDelete, "/api/v1/elevate/session?topicId="+tp1.ID, nil, withLocal)
	if delRec.Code != http.StatusOK {
		t.Fatalf("expected revoke 200, got %d: %s", delRec.Code, delRec.Body.String())
	}
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/elevate/session?topicId="+tp1.ID, nil, withLocal), http.StatusOK, &sess1)
	if sess1.Active {
		t.Fatal("expected tp1 session inactive after revoke")
	}
}

func TestWindowsElevateNonZeroExitPreservesStructuredOutput(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t, store.Agent{
		ID: "mock-cat", Name: "mock-cat", DisplayName: "斑斑", Adapter: "mock", Model: "mock-v1", Available: true,
	})
	launcher := &testElevateLauncher{
		runner: func(_ context.Context, _ elevate.ExecRequest) (elevate.ExecResult, error) {
			return elevate.ExecResult{ExitCode: 5, Stdout: "partial out", Stderr: "access error detail", DurationMs: 40}, nil
		},
	}
	srv.SetElevateManager(elevate.NewManagerWithLauncher(launcher))
	t.Cleanup(func() { srv.Close() })

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "非零退出测试"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	h := srv.Handler()

	var runResp struct {
		Approval store.Approval `json:"approval"`
	}
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/elevate/run", map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"command":     "sc",
		"args":        []string{"start", "missing"},
	}, withLocal), http.StatusAccepted, &runResp)

	var settled store.Approval
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/approvals/"+runResp.Approval.ID+"/resolve", map[string]any{
		"decision": "approve",
		"option":   "once",
	}, withLocal), http.StatusOK, &settled)
	if settled.ExecStatus != store.ApprovalExecFailed {
		t.Fatalf("expected execStatus=failed on non-zero exit, got %s", settled.ExecStatus)
	}
	var res windowsElevateExecResult
	if err := json.Unmarshal([]byte(settled.ExecResultJSON), &res); err != nil {
		t.Fatalf("expected structured execResultJson preserved on non-zero exit, got %q err=%v", settled.ExecResultJSON, err)
	}
	if res.ExitCode != 5 || res.Stderr != "access error detail" || res.Stdout != "partial out" {
		t.Fatalf("unexpected execResultJson payload: %+v", res)
	}

	// Verify UAC denial surfaces cleanly.
	launcher.mu.Lock()
	launcher.err = elevate.ErrUACDenied
	launcher.mu.Unlock()
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/elevate/run", map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"command":     "whoami",
	}, withLocal), http.StatusAccepted, &runResp)
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/approvals/"+runResp.Approval.ID+"/resolve", map[string]any{
		"decision": "approve",
	}, withLocal), http.StatusOK, &settled)
	if settled.ExecStatus != store.ApprovalExecFailed || !strings.Contains(settled.ExecError, "UAC") {
		t.Fatalf("expected UAC denial recorded cleanly, got status=%s err=%q", settled.ExecStatus, settled.ExecError)
	}
}

func TestWindowsElevatePreviewIntegrityRSIPreflightAuditAndRevokeHTTP(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t, store.Agent{
		ID: "mock-cat", Name: "mock-cat", DisplayName: "斑斑", Adapter: "mock", Model: "mock-v1", Available: true,
	})
	start := make(chan struct{})
	launcher := &testElevateLauncher{
		runner: func(c context.Context, r elevate.ExecRequest) (elevate.ExecResult, error) {
			if r.Command == "block" {
				close(start)
				<-c.Done()
				return elevate.ExecResult{ExitCode: -1}, c.Err()
			}
			return elevate.ExecResult{ExitCode: 0, Stdout: "ok:" + r.Command}, nil
		},
	}
	srv.SetElevateManager(elevate.NewManagerWithLauncher(launcher))
	t.Cleanup(func() { srv.Close() })

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "提权边界测试", LeadAgentID: "mock-cat"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	h := srv.Handler()

	// 1. Long commands within 2000 runes must show full tail in Preview (zero hidden tail);
	//    commands exceeding 2000 runes must be rejected instead of silently truncating.
	var longResp struct{ Approval store.Approval }
	tailMarker := "END_TAIL_MARKER"
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/elevate/run", map[string]any{
		"topicId": tp.ID, "fromAgentId": "mock-cat", "command": "noop",
		"args": []string{strings.Repeat("z", 600) + tailMarker},
	}, withLocal), http.StatusAccepted, &longResp)
	if !strings.Contains(longResp.Approval.Preview[1].Value, tailMarker) {
		t.Fatalf("preview must preserve full tail without truncation: %q", longResp.Approval.Preview[1].Value)
	}
	overRec := doReq(t, h, http.MethodPost, "/api/v1/elevate/run", map[string]any{
		"topicId": tp.ID, "fromAgentId": "mock-cat", "command": "noop",
		"args": []string{strings.Repeat("x", store.MaxSummaryRunes+50)},
	}, withLocal)
	if overRec.Code != http.StatusBadRequest {
		t.Fatalf("expected oversized command >2000 runes rejected with 400, got %d: %s", overRec.Code, overRec.Body.String())
	}

	// 2. Switching topic to RSI mode must block resolving an older pending windows.elevate card.
	mustJSON(t, doReq(t, h, http.MethodPatch, "/api/v1/topics/"+tp.ID, map[string]any{"endlessMode": true}, withLocal), http.StatusOK, nil)
	rsiRec := doReq(t, h, http.MethodPost, "/api/v1/approvals/"+longResp.Approval.ID+"/resolve", map[string]any{
		"decision": "approve", "option": "session_5m",
	}, withLocal)
	if rsiRec.Code != http.StatusBadRequest {
		t.Fatalf("expected old approval resolve rejected in RSI mode (400), got %d: %s", rsiRec.Code, rsiRec.Body.String())
	}
	if launcher.count() != 0 {
		t.Fatalf("must not launch helper when resolving old card in RSI mode, got %d", launcher.count())
	}
	if _, err := st.SetTopicEndlessMode(ctx, tp.ID, false); err != nil {
		t.Fatal(err)
	}
	// Switching to Fresh Loop mode must also block both resolving pending cards and new elevate requests.
	mustJSON(t, doReq(t, h, http.MethodPatch, "/api/v1/topics/"+tp.ID, map[string]any{"freshLoopMode": true}, withLocal), http.StatusOK, nil)
	for _, tc := range []struct {
		name, path string
		body       map[string]any
	}{
		{"resolve pending", "/api/v1/approvals/" + longResp.Approval.ID + "/resolve", map[string]any{"decision": "approve", "option": "session_5m"}},
		{"elevate run", "/api/v1/elevate/run", map[string]any{"topicId": tp.ID, "fromAgentId": "codex", "command": "whoami"}},
		{"propose approval", "/api/v1/approvals", map[string]any{"topicId": tp.ID, "fromAgentId": "codex", "kind": "action", "actionType": store.ActionWindowsElevate, "payload": map[string]any{"command": "whoami"}}},
	} {
		rec := doReq(t, h, http.MethodPost, tc.path, tc.body, withLocal)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("Fresh Loop %s: want 400, got %d: %s", tc.name, rec.Code, rec.Body.String())
		}
	}
	if _, err := st.SetTopicFreshLoopMode(ctx, tp.ID, false); err != nil {
		t.Fatal(err)
	}

	// 3. Grant session, then verify deleted/unknown sender is rejected BEFORE executing (zero un-audited runs).
	if _, err := srv.elevate.RunOrGrant(ctx, tp.ID, "human", time.Minute, elevate.ExecRequest{Command: "init"}); err != nil {
		t.Fatal(err)
	}
	beforeLaunches := launcher.count()
	unknownRec := doReq(t, h, http.MethodPost, "/api/v1/elevate/run", map[string]any{
		"topicId": tp.ID, "fromAgentId": "deleted-agent", "command": "whoami",
	}, withLocal)
	if unknownRec.Code != http.StatusBadRequest {
		t.Fatalf("expected unknown sender rejected with 400 before execution, got %d: %s", unknownRec.Code, unknownRec.Body.String())
	}
	if launcher.count() != beforeLaunches {
		t.Fatal("unknown sender must not execute")
	}

	// 4. Revoking mid-run over HTTP returns 409 and MUST NOT create a new pending approval card.
	pendingBefore, err := st.ListApprovals(ctx, store.ApprovalFilter{TopicID: tp.ID, Status: "pending", Limit: 20})
	if err != nil {
		t.Fatal(err)
	}
	go func() { <-start; srv.elevate.RevokeTopic(tp.ID) }()
	revokedRec := doReq(t, h, http.MethodPost, "/api/v1/elevate/run", map[string]any{
		"topicId": tp.ID, "fromAgentId": "mock-cat", "command": "block",
	}, withLocal)
	if revokedRec.Code != http.StatusConflict {
		t.Fatalf("expected 409 Conflict when revoked mid-run, got %d: %s", revokedRec.Code, revokedRec.Body.String())
	}
	pendingAfter, err := st.ListApprovals(ctx, store.ApprovalFilter{TopicID: tp.ID, Status: "pending", Limit: 20})
	if err != nil {
		t.Fatal(err)
	}
	if len(pendingAfter) != len(pendingBefore) {
		t.Fatalf("revoked mid-run must not re-propose pending card: before=%d after=%d", len(pendingBefore), len(pendingAfter))
	}

	// 5. Client disconnect during initial session_5m approval must still settle execStatus=failed
	//    in SQLite and must not leave an orphaned active elevated session.
	srv.elevate.RevokeAll()
	blockStart := make(chan struct{})
	launcher.mu.Lock()
	launcher.runner = func(c context.Context, _ elevate.ExecRequest) (elevate.ExecResult, error) {
		close(blockStart)
		<-c.Done()
		return elevate.ExecResult{ExitCode: -1}, c.Err()
	}
	launcher.mu.Unlock()

	var discResp struct{ Approval store.Approval }
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/elevate/run", map[string]any{
		"topicId": tp.ID, "fromAgentId": "mock-cat", "command": "slow-first",
	}, withLocal), http.StatusAccepted, &discResp)

	reqCtx, cancelReq := context.WithCancel(context.Background())
	doneResolve := make(chan struct{})
	go func() {
		defer close(doneResolve)
		_ = doReq(t, h, http.MethodPost, "/api/v1/approvals/"+discResp.Approval.ID+"/resolve", map[string]any{
			"decision": "approve", "option": "session_5m",
		}, withLocal, func(r *http.Request) { *r = *r.WithContext(reqCtx) })
	}()
	<-blockStart
	cancelReq()
	<-doneResolve

	stored, err := st.GetApproval(ctx, discResp.Approval.ID)
	if err != nil {
		t.Fatal(err)
	}
	if stored.Status != store.ApprovalApproved || stored.ExecStatus != store.ApprovalExecFailed {
		t.Fatalf("expected disconnected approval settled as approved+failed in store, got status=%s exec=%s err=%q", stored.Status, stored.ExecStatus, stored.ExecError)
	}
	if _, active := srv.elevate.SessionForTopic(tp.ID); active {
		t.Fatal("disconnected initial grant must not leave an active elevated session")
	}
}
