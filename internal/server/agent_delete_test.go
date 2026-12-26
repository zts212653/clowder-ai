package server

import (
	"context"
	"encoding/json"
	"net/http"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/memory"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestDeleteAgentCleansUpActiveReferencesEndToEnd(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, dbPath := newTestServer(t,
		store.Agent{ID: "lead-cat", Name: "LeadCat", DisplayName: "LeadCat", Adapter: "mock", Available: true},
		store.Agent{ID: "backup-cat", Name: "BackupCat", DisplayName: "BackupCat", Adapter: "mock", Available: true},
	)
	dir := filepath.Dir(dbPath)
	srv.SetCompanionManager(companion.NewManager(filepath.Join(dir, "companion"), st, eng, runtime.NewDefaultRegistry()))
	srv.SetMemoryDir(filepath.Join(dir, "memory"))

	frMgr, err := friends.NewManager(filepath.Join(dir, "friends.json"), nil, func(ctx context.Context) ([]store.Agent, error) {
		return st.ListResolvedAgents(ctx)
	})
	if err != nil {
		t.Fatal(err)
	}
	defer frMgr.Close()
	srv.SetFriendsManager(frMgr)

	defaultCat, exposed := "lead-cat", []string{"lead-cat", "backup-cat"}
	if _, err := frMgr.UpdateProfile(ctx, nil, &defaultCat, &exposed, nil, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.memoryState.svc.SetConfig(ctx, memory.Config{
		Enabled: true, DreamEnabled: true, DreamIntervalMinutes: 60, AgentID: "lead-cat",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.companion.EnsureReady(ctx); err != nil {
		t.Fatal(err)
	}
	mainID := "lead-cat"
	if _, err := srv.companion.UpdateConfig(ctx, companion.UpdateConfigInput{MainAgentID: &mainID}); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.companion.CreateMemory(ctx, companion.CreateMemoryInput{
		Title: "定向记忆", Prompt: "p", VisibleAgents: []string{"lead-cat", "backup-cat"}, Content: "hello",
	}); err != nil {
		t.Fatal(err)
	}

	tpEndless, err := st.CreateTopic(ctx, store.Topic{
		Title: "Issue 242 Endless Topic", LeadAgentID: "lead-cat", EndlessMode: true, EndlessRounds: 2,
		PreferredAgentIDs: []string{"lead-cat", "backup-cat"},
		AgentEfforts:      map[string]string{"lead-cat": "high", "backup-cat": "medium"},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertAgentSession(ctx, store.AgentSession{
		TopicID: tpEndless.ID, AgentID: "lead-cat", CLISessionID: "sess-lead", LastSeenSeq: 1,
	}); err != nil {
		t.Fatal(err)
	}
	tpApprovals, err := st.CreateTopic(ctx, store.Topic{Title: "Issue 242 Approvals Topic", LeadAgentID: "lead-cat"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	schedSolo, err := st.CreateSchedule(ctx, store.Schedule{
		Name: "Solo Cron", CronExpr: "0 9 * * *", Prompt: "check", AgentIDs: []string{"lead-cat"}, Enabled: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	schedShared, err := st.CreateSchedule(ctx, store.Schedule{
		Name: "Shared Cron", CronExpr: "0 10 * * *", Prompt: "check", AgentIDs: []string{"lead-cat", "backup-cat"}, Enabled: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateIngressSource(ctx, store.IngressSourceSecret{
		IngressSource: store.IngressSource{
			ID: "ing-242", Name: "Webhook 242", DefaultTargets: []string{"lead-cat", "backup-cat"}, DefaultMode: store.EventModeWake, Enabled: true,
		},
	}); err != nil {
		t.Fatal(err)
	}

	// Historical settled approval (must remain) + two pending approvals (must auto-cancel).
	histApr, err := eng.CreateApproval(ctx, engine.CreateApprovalInput{
		TopicID: tpApprovals.ID, FromAgentID: "lead-cat", Kind: store.ApprovalKindDecision, ActionType: "decision.choice",
		Title: "Historical decision", Options: []store.ApprovalOption{{ID: "opt-h", Label: "Hist A", Recommended: true}}, WakePolicy: store.ApprovalWakeNever,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := eng.ResolveApproval(ctx, engine.ResolveApprovalInput{ApprovalID: histApr.ID, Decision: "choose", Option: "opt-h"}); err != nil {
		t.Fatal(err)
	}
	decisionApr, err := eng.CreateApproval(ctx, engine.CreateApprovalInput{
		TopicID: tpApprovals.ID, FromAgentID: "lead-cat", Kind: store.ApprovalKindDecision, ActionType: "decision.choice",
		Title: "Choose path", Options: []store.ApprovalOption{{ID: "opt-a", Label: "Path A", Recommended: true}},
	})
	if err != nil {
		t.Fatal(err)
	}
	schedPayload, _ := json.Marshal(map[string]any{"name": "Pending Cron", "cronExpr": "0 12 * * *", "prompt": "run pending", "agentIds": []string{"lead-cat", "backup-cat"}})
	schedApr, err := eng.CreateApproval(ctx, engine.CreateApprovalInput{
		TopicID: tpApprovals.ID, FromAgentID: "lead-cat", Kind: store.ApprovalKindAction, ActionType: "schedule.create", Title: "Create pending cron", Payload: schedPayload,
	})
	if err != nil {
		t.Fatal(err)
	}
	if tpBeforeDel, err := st.GetTopic(ctx, tpApprovals.ID); err != nil || tpBeforeDel.Status != store.TopicNeedsReply {
		t.Fatalf("expected tpApprovals in needs_reply before delete, got %+v (err=%v)", tpBeforeDel, err)
	}

	h := srv.Handler()
	sseCh, unsub := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer unsub()

	// DELETE /api/v1/agents/lead-cat -> 204, second delete -> 404.
	delReq(t, h, "/api/v1/agents/lead-cat", http.StatusNoContent)
	delReq(t, h, "/api/v1/agents/lead-cat", http.StatusNotFound)

	// Verify SSE events emitted for live UI sync.
	wantEvents := map[string]bool{
		"topic_updated": false, "approval_updated": false, "schedules_changed": false,
		"companion_updated": false, "agents_changed": false,
	}
	deadline := time.After(2 * time.Second)
	for {
		allSeen := true
		for _, ok := range wantEvents {
			if !ok {
				allSeen = false
				break
			}
		}
		if allSeen {
			break
		}
		select {
		case ev := <-sseCh:
			if _, tracked := wantEvents[ev.Type]; tracked {
				wantEvents[ev.Type] = true
			}
		case <-deadline:
			t.Fatalf("missing expected SSE events after DELETE agent: %+v", wantEvents)
		}
	}

	// 1. GET /api/v1/topics: no ghost leadAgentId, endlessMode off, preferred & efforts cleaned.
	var topicsBody struct {
		Topics []store.Topic `json:"topics"`
	}
	getJSON(t, h, "/api/v1/topics", &topicsBody)
	var foundTopic *store.Topic
	for i := range topicsBody.Topics {
		if topicsBody.Topics[i].ID == tpEndless.ID {
			foundTopic = &topicsBody.Topics[i]
			break
		}
	}
	if foundTopic == nil || foundTopic.LeadAgentID != "" || foundTopic.EndlessMode || foundTopic.EndlessRounds != 2 ||
		!reflect.DeepEqual(foundTopic.PreferredAgentIDs, []string{"backup-cat"}) ||
		!reflect.DeepEqual(foundTopic.AgentEfforts, map[string]string{"backup-cat": "medium"}) {
		t.Fatalf("unexpected cleaned topic: %+v", foundTopic)
	}

	// 2. Routing preview falls back cleanly to backup-cat.
	var preview engine.RoutingDecision
	postJSON(t, h, "/api/v1/topics/"+tpEndless.ID+"/routing/preview", `{"content":"hello"}`, http.StatusOK, &preview)
	if !reflect.DeepEqual(preview.TargetAgentIDs, []string{"backup-cat"}) {
		t.Fatalf("expected routing preview targetAgentIds=[backup-cat], got %+v", preview)
	}

	// 3. GET /api/v1/schedules: no ghost agent IDs remain.
	var schedBody struct {
		Schedules []store.Schedule `json:"schedules"`
	}
	getJSON(t, h, "/api/v1/schedules", &schedBody)
	bySchedID := map[string]store.Schedule{}
	for _, sc := range schedBody.Schedules {
		bySchedID[sc.ID] = sc
	}
	if len(bySchedID[schedSolo.ID].AgentIDs) != 0 || !reflect.DeepEqual(bySchedID[schedShared.ID].AgentIDs, []string{"backup-cat"}) {
		t.Fatalf("unexpected cleaned schedules: solo=%v shared=%v", bySchedID[schedSolo.ID].AgentIDs, bySchedID[schedShared.ID].AgentIDs)
	}

	// 4. GET /api/v1/ingress/sources: defaultTargets cleaned.
	var ingBody struct {
		Sources []store.IngressSource `json:"sources"`
	}
	getJSON(t, h, "/api/v1/ingress/sources", &ingBody)
	if len(ingBody.Sources) != 1 || !reflect.DeepEqual(ingBody.Sources[0].DefaultTargets, []string{"backup-cat"}) {
		t.Fatalf("expected ingress defaultTargets=[backup-cat], got %+v", ingBody.Sources)
	}

	// 5. GET /api/v1/companion: mainAgentId reassigned to backup-cat & memory visibility cleaned.
	var compSnap companion.Snapshot
	getJSON(t, h, "/api/v1/companion", &compSnap)
	if compSnap.Config.MainAgentID != "backup-cat" {
		t.Fatalf("expected companion mainAgentId=backup-cat, got %q", compSnap.Config.MainAgentID)
	}
	for _, mem := range compSnap.Memories {
		for _, vid := range mem.VisibleAgents {
			if vid == "lead-cat" {
				t.Fatalf("found deleted lead-cat in companion memory %q visibility: %v", mem.Title, mem.VisibleAgents)
			}
		}
	}

	// 6. Friends & memory subsystem configs cleaned.
	frSnap := frMgr.Snapshot(ctx)
	if frSnap.Profile.DefaultCatID == "lead-cat" {
		t.Fatalf("expected friends defaultCatId not lead-cat, got %+v", frSnap.Profile)
	}
	for _, cid := range frSnap.Profile.ExposedCatIDs {
		if cid == "lead-cat" {
			t.Fatalf("expected lead-cat removed from friends exposedCatIds, got %v", frSnap.Profile.ExposedCatIDs)
		}
	}
	if memSt, err := srv.memoryState.svc.Status(ctx); err != nil || memSt.Config.AgentID != "" || memSt.Config.Enabled || memSt.Config.DreamEnabled {
		t.Fatalf("expected memory config disabled & agentId cleared, got %+v (err=%v)", memSt.Config, err)
	}

	// 7. Pending approvals auto-canceled, inbox/topic reconciled, historical preserved, resolving canceled does not exec.
	var pendingBody struct {
		Approvals []store.Approval `json:"approvals"`
	}
	getJSON(t, h, "/api/v1/approvals?status=pending", &pendingBody)
	if len(pendingBody.Approvals) != 0 {
		t.Fatalf("expected 0 pending approvals after agent delete, got %+v", pendingBody.Approvals)
	}
	var inboxBody struct {
		PendingApprovals []store.Approval `json:"pendingApprovals"`
		HandledApprovals []store.Approval `json:"handledApprovals"`
		AttentionTopics  []store.Topic    `json:"attentionTopics"`
	}
	getJSON(t, h, "/api/v1/inbox", &inboxBody)
	if len(inboxBody.PendingApprovals) != 0 || len(inboxBody.AttentionTopics) != 0 {
		t.Fatalf("expected empty inbox pending/attention after agent delete, got %+v", inboxBody)
	}

	if gotHist, err := st.GetApproval(ctx, histApr.ID); err != nil || gotHist.Status != store.ApprovalApproved || gotHist.AgentID != "lead-cat" {
		t.Fatalf("expected historical settled approval preserved, err=%v apr=%+v", err, gotHist)
	}
	for _, id := range []string{decisionApr.ID, schedApr.ID} {
		if got, err := st.GetApproval(ctx, id); err != nil || got.Status != store.ApprovalCanceled || got.DecisionReason != store.ApprovalDeletedAgentCancelReason || got.DecidedAt == nil {
			t.Fatalf("expected approval %s auto-canceled, err=%v apr=%+v", id, err, got)
		}
	}
	if finalTopic, err := st.GetTopic(ctx, tpApprovals.ID); err != nil || finalTopic.Status != store.TopicIdle || finalTopic.NeedsReplyNote != "" {
		t.Fatalf("expected tpApprovals reconciled to idle, got %+v (err=%v)", finalTopic, err)
	}

	var resolvedSchedApr store.Approval
	postJSON(t, h, "/api/v1/approvals/"+schedApr.ID+"/resolve", `{"decision":"approve"}`, http.StatusOK, &resolvedSchedApr)
	if resolvedSchedApr.Status != store.ApprovalCanceled || resolvedSchedApr.ExecStatus != store.ApprovalExecNone {
		t.Fatalf("resolving auto-canceled approval must remain canceled with no exec, got %+v", resolvedSchedApr)
	}
	allSchedules, err := st.ListSchedules(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, sc := range allSchedules {
		if sc.Name == "Pending Cron" {
			t.Fatalf("auto-canceled schedule.create approval must not create Pending Cron: %+v", sc)
		}
	}
}

func TestDeleteAgentApprovalGuardsAndScheduleAgentValidation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, _ := newTestServer(t,
		store.Agent{ID: "proposer-cat", Name: "Proposer", DisplayName: "Proposer", Adapter: "mock", Available: true},
		store.Agent{ID: "target-a", Name: "TargetA", DisplayName: "TargetA", Adapter: "mock", Available: true},
		store.Agent{ID: "target-b", Name: "TargetB", DisplayName: "TargetB", Adapter: "mock", Available: true},
	)
	h := srv.Handler()

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "Issue 243 Guards Topic", Status: store.TopicNeedsReply, NeedsReplyNote: "待审批"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	// 1. Orphan pending approvals (proposer deleted): approve/choose -> 409 & auto-cancel; explicit reject -> 200.
	orphanSchedPayload, _ := json.Marshal(map[string]any{"name": "Ghost Orphan Cron", "cronExpr": "0 9 * * *", "prompt": "should never run", "agentIds": []string{"ghost-proposer"}})
	orphanAction, err := st.CreateApproval(ctx, store.Approval{
		TopicID: tp.ID, AgentID: "ghost-proposer", AgentName: "GhostProposer", Kind: store.ApprovalKindAction,
		ActionType: "schedule.create", Title: "Orphan schedule proposal", PayloadJSON: string(orphanSchedPayload), Status: store.ApprovalPending,
	})
	if err != nil {
		t.Fatal(err)
	}
	postJSON(t, h, "/api/v1/approvals/"+orphanAction.ID+"/resolve", `{"decision":"approve"}`, http.StatusConflict, nil)
	if got, err := st.GetApproval(ctx, orphanAction.ID); err != nil || got.Status != store.ApprovalCanceled || got.ExecStatus != store.ApprovalExecNone {
		t.Fatalf("expected orphan approval auto-canceled without exec, err=%v apr=%+v", err, got)
	}
	if reconciledTP, err := st.GetTopic(ctx, tp.ID); err != nil || reconciledTP.Status != store.TopicIdle || reconciledTP.NeedsReplyNote != "" {
		t.Fatalf("expected topic reconciled to idle, err=%v tp=%+v", err, reconciledTP)
	}
	if list, _ := st.ListSchedules(ctx); len(list) != 0 {
		t.Fatalf("orphan approval must not create any schedule, got %+v", list)
	}

	orphanDec, err := st.CreateApproval(ctx, store.Approval{
		TopicID: tp.ID, AgentID: "ghost-proposer", AgentName: "GhostProposer", Kind: store.ApprovalKindDecision,
		ActionType: "decision.choice", Title: "Orphan decision", Options: []store.ApprovalOption{{ID: "opt-1", Label: "Go"}}, Status: store.ApprovalPending,
	})
	if err != nil {
		t.Fatal(err)
	}
	postJSON(t, h, "/api/v1/approvals/"+orphanDec.ID+"/resolve", `{"decision":"choose","option":"opt-1"}`, http.StatusConflict, nil)

	orphanRejectTarget, err := st.CreateApproval(ctx, store.Approval{
		TopicID: tp.ID, AgentID: "ghost-proposer", AgentName: "GhostProposer", Kind: store.ApprovalKindDecision,
		ActionType: "decision.choice", Title: "Orphan rejectable", Options: []store.ApprovalOption{{ID: "opt-1", Label: "Go"}}, Status: store.ApprovalPending,
	})
	if err != nil {
		t.Fatal(err)
	}
	var rejSettled store.Approval
	postJSON(t, h, "/api/v1/approvals/"+orphanRejectTarget.ID+"/resolve", `{"decision":"reject","reason":"obsolete"}`, http.StatusOK, &rejSettled)
	if rejSettled.Status != store.ApprovalRejected {
		t.Fatalf("reject orphan approval: want rejected, got %+v", rejSettled)
	}

	// 2. Unknown agentIds rejected consistently across schedule.create proposal, POST /schedules, and PATCH /schedules.
	postJSON(t, h, "/api/v1/approvals", map[string]any{
		"topicId": tp.ID, "fromAgentId": "proposer-cat", "kind": "action", "actionType": "schedule.create",
		"payload": map[string]any{"name": "Invalid Agent Proposal", "cronExpr": "0 9 * * *", "prompt": "p", "agentIds": []string{"non-existent-agent"}},
	}, http.StatusBadRequest, nil)
	postJSON(t, h, "/api/v1/schedules", `{"name":"bad-agent","cronExpr":"0 9 * * *","prompt":"p","agentIds":["non-existent-agent"]}`, http.StatusBadRequest, nil)

	var defaultSched store.Schedule
	postJSON(t, h, "/api/v1/schedules", `{"name":"default-route","cronExpr":"0 9 * * *","prompt":"p"}`, http.StatusCreated, &defaultSched)
	if len(defaultSched.AgentIDs) != 0 {
		t.Fatalf("POST /schedules without agentIds: want empty agentIds, got %+v", defaultSched)
	}
	doJSON(t, h, http.MethodPatch, "/api/v1/schedules/"+defaultSched.ID, `{"agentIds":["non-existent-agent"]}`, http.StatusBadRequest, nil)

	// 3. Surviving proposer's schedule.create approvals when target-a is deleted before approve.
	createSchedApr := func(payload map[string]any) store.Approval {
		raw, _ := json.Marshal(payload)
		apr, err := eng.CreateApproval(ctx, engine.CreateApprovalInput{
			TopicID: tp.ID, FromAgentID: "proposer-cat", Kind: store.ApprovalKindAction,
			ActionType: "schedule.create", Payload: raw, WakePolicy: store.ApprovalWakeNever,
		})
		if err != nil {
			t.Fatal(err)
		}
		return apr
	}
	partialApr := createSchedApr(map[string]any{"name": "Partial Target Cron", "cronExpr": "0 10 * * *", "prompt": "run partial", "agentIds": []string{"target-a", "target-b"}})
	allDeletedApr := createSchedApr(map[string]any{"name": "All Targets Deleted Cron", "cronExpr": "0 11 * * *", "prompt": "run all deleted", "agentIds": []string{"target-a"}})
	defaultApr := createSchedApr(map[string]any{"name": "Default Routing Proposal Cron", "cronExpr": "0 12 * * *", "prompt": "run default"})

	delReq(t, h, "/api/v1/agents/target-a", http.StatusNoContent)

	var pSettled, aSettled, dSettled store.Approval
	postJSON(t, h, "/api/v1/approvals/"+partialApr.ID+"/resolve", `{"decision":"approve"}`, http.StatusOK, &pSettled)
	if pSettled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("partial target schedule.create: want succeeded, got %+v", pSettled)
	}
	postJSON(t, h, "/api/v1/approvals/"+allDeletedApr.ID+"/resolve", `{"decision":"approve"}`, http.StatusOK, &aSettled)
	if aSettled.Status != store.ApprovalApproved || aSettled.ExecStatus != store.ApprovalExecFailed {
		t.Fatalf("all-deleted target schedule.create: want approved+failed, got %+v", aSettled)
	}
	postJSON(t, h, "/api/v1/approvals/"+defaultApr.ID+"/resolve", `{"decision":"approve"}`, http.StatusOK, &dSettled)
	if dSettled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("default-routing schedule.create: want succeeded, got %+v", dSettled)
	}

	schedules, err := st.ListSchedules(ctx)
	if err != nil {
		t.Fatal(err)
	}
	byName := map[string]store.Schedule{}
	for _, sc := range schedules {
		byName[sc.Name] = sc
	}
	if _, leaked := byName["All Targets Deleted Cron"]; leaked {
		t.Fatalf("failed schedule.create must not persist ghost schedule: %+v", byName["All Targets Deleted Cron"])
	}
	if partialSc, ok := byName["Partial Target Cron"]; !ok || !reflect.DeepEqual(partialSc.AgentIDs, []string{"target-b"}) {
		t.Fatalf("expected Partial Target Cron with agentIds=[target-b], got ok=%v sc=%+v", ok, partialSc)
	}
	if defSc, ok := byName["Default Routing Proposal Cron"]; !ok || len(defSc.AgentIDs) != 0 {
		t.Fatalf("expected Default Routing Proposal Cron with empty agentIds, got ok=%v sc=%+v", ok, defSc)
	}
}

func TestDeleteRunningAgentCancelsTurnAndAvoidsGhostSessionWriteback(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "running.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if _, err := st.CreateAgent(ctx, store.Agent{ID: "runner-cat", Name: "Runner", DisplayName: "Runner", Adapter: "mock", Available: true}); err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "Active Turn", LeadAgentID: "runner-cat"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	started := make(chan struct{})
	mock := runtime.NewMockRunner()
	mock.Handler = func(runCtx context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-inflight"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "working..."})
		close(started)
		<-runCtx.Done()
		emit(runtime.Event{Kind: runtime.EventError, Err: runCtx.Err().Error()})
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	if _, err := eng.PostUserMessage(ctx, engine.PostInput{TopicID: tp.ID, Content: "start long job"}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for running turn to start")
	}

	delReq(t, srv.Handler(), "/api/v1/agents/runner-cat", http.StatusNoContent)

	waitCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	if err := eng.WaitContext(waitCtx); err != nil {
		t.Fatalf("running turn did not cancel cleanly after agent delete: %v", err)
	}
	if sess, err := st.GetAgentSession(ctx, tp.ID, "runner-cat"); err != nil || sess.CLISessionID != "" || sess.LastSeenSeq != 0 {
		t.Fatalf("expected no ghost session written back after delete, got %+v (err=%v)", sess, err)
	}
	if gotTopic, err := st.GetTopic(ctx, tp.ID); err != nil || gotTopic.LeadAgentID != "" || gotTopic.Status == store.TopicWorking {
		t.Fatalf("expected topic lead cleared & not stuck working, got %+v (err=%v)", gotTopic, err)
	}
}
