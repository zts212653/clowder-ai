package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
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
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "lead-cat", Name: "LeadCat", DisplayName: "LeadCat", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "backup-cat", Name: "BackupCat", DisplayName: "BackupCat", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	srv.SetCompanionManager(companion.NewManager(filepath.Join(dir, "companion"), st, eng, reg))
	srv.SetMemoryDir(filepath.Join(dir, "memory"))

	frMgr, err := friends.NewManager(filepath.Join(dir, "friends.json"), nil, func(ctx context.Context) ([]store.Agent, error) {
		return st.ListResolvedAgents(ctx)
	})
	if err != nil {
		t.Fatal(err)
	}
	defer frMgr.Close()
	srv.SetFriendsManager(frMgr)

	defaultCat := "lead-cat"
	exposed := []string{"lead-cat", "backup-cat"}
	if _, err := frMgr.UpdateProfile(ctx, nil, &defaultCat, &exposed, nil, nil, nil, nil); err != nil {
		t.Fatal(err)
	}

	if _, err := srv.memoryState.svc.SetConfig(ctx, memory.Config{
		Enabled:              true,
		DreamEnabled:         true,
		DreamIntervalMinutes: 60,
		AgentID:              "lead-cat",
	}); err != nil {
		t.Fatal(err)
	}

	// Initialize companion and bind lead-cat as main cat + specific visibility memory.
	if _, err := srv.companion.EnsureReady(ctx); err != nil {
		t.Fatal(err)
	}
	mainID := "lead-cat"
	if _, err := srv.companion.UpdateConfig(ctx, companion.UpdateConfigInput{MainAgentID: &mainID}); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.companion.CreateMemory(ctx, companion.CreateMemoryInput{
		Title:         "定向记忆",
		Prompt:        "p",
		VisibleAgents: []string{"lead-cat", "backup-cat"},
		Content:       "hello",
	}); err != nil {
		t.Fatal(err)
	}

	// Create two topics:
	// - tpEndless: references lead-cat as lead + endlessMode + preferred + agentEfforts.
	// - tpApprovals: non-endless topic carrying pending approvals proposed by lead-cat.
	tpEndless, err := st.CreateTopic(ctx, store.Topic{
		Title:             "Issue 242 Endless Topic",
		LeadAgentID:       "lead-cat",
		EndlessMode:       true,
		EndlessRounds:     2,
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
	tpApprovals, err := st.CreateTopic(ctx, store.Topic{
		Title:       "Issue 242 Approvals Topic",
		LeadAgentID: "lead-cat",
	}, nil)
	if err != nil {
		t.Fatal(err)
	}

	// Create schedules referencing lead-cat (solo & shared).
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

	// Create ingress source referencing lead-cat.
	if _, err := st.CreateIngressSource(ctx, store.IngressSourceSecret{
		IngressSource: store.IngressSource{
			ID:             "ing-242",
			Name:           "Webhook 242",
			DefaultTargets: []string{"lead-cat", "backup-cat"},
			DefaultMode:    store.EventModeWake,
			Enabled:        true,
		},
	}); err != nil {
		t.Fatal(err)
	}

	// Create approvals proposed by lead-cat:
	// - one historical settled (approved) decision that MUST remain preserved as audit history;
	// - two pending approvals (decision + schedule.create) that MUST be auto-canceled on delete.
	histApr, err := eng.CreateApproval(ctx, engine.CreateApprovalInput{
		TopicID:     tpApprovals.ID,
		FromAgentID: "lead-cat",
		Kind:        store.ApprovalKindDecision,
		ActionType:  "decision.choice",
		Title:       "Historical decision",
		Options:     []store.ApprovalOption{{ID: "opt-h", Label: "Hist A", Recommended: true}},
		WakePolicy:  store.ApprovalWakeNever,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := eng.ResolveApproval(ctx, engine.ResolveApprovalInput{
		ApprovalID: histApr.ID,
		Decision:   "choose",
		Option:     "opt-h",
	}); err != nil {
		t.Fatal(err)
	}

	decisionApr, err := eng.CreateApproval(ctx, engine.CreateApprovalInput{
		TopicID:     tpApprovals.ID,
		FromAgentID: "lead-cat",
		Kind:        store.ApprovalKindDecision,
		ActionType:  "decision.choice",
		Title:       "Choose path",
		Options:     []store.ApprovalOption{{ID: "opt-a", Label: "Path A", Recommended: true}},
	})
	if err != nil {
		t.Fatal(err)
	}
	schedPayload, _ := json.Marshal(map[string]any{
		"name":     "Pending Cron",
		"cronExpr": "0 12 * * *",
		"prompt":   "run pending",
		"agentIds": []string{"lead-cat", "backup-cat"},
	})
	schedApr, err := eng.CreateApproval(ctx, engine.CreateApprovalInput{
		TopicID:     tpApprovals.ID,
		FromAgentID: "lead-cat",
		Kind:        store.ApprovalKindAction,
		ActionType:  "schedule.create",
		Title:       "Create pending cron",
		Payload:     schedPayload,
	})
	if err != nil {
		t.Fatal(err)
	}
	tpBeforeDel, err := st.GetTopic(ctx, tpApprovals.ID)
	if err != nil {
		t.Fatal(err)
	}
	if tpBeforeDel.Status != store.TopicNeedsReply {
		t.Fatalf("expected tpApprovals in needs_reply before delete, got %q", tpBeforeDel.Status)
	}

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Subscribe to global SSE to assert live notifications.
	sseCh, unsub := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer unsub()

	// DELETE /api/v1/agents/lead-cat -> 204
	delReq, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/v1/agents/lead-cat", nil)
	delResp, err := http.DefaultClient.Do(delReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = delResp.Body.Close()
	if delResp.StatusCode != http.StatusNoContent {
		t.Fatalf("DELETE agent: want 204, got %d", delResp.StatusCode)
	}

	// Second delete -> 404
	delReq2, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/v1/agents/lead-cat", nil)
	delResp2, err := http.DefaultClient.Do(delReq2)
	if err != nil {
		t.Fatal(err)
	}
	_ = delResp2.Body.Close()
	if delResp2.StatusCode != http.StatusNotFound {
		t.Fatalf("second DELETE agent: want 404, got %d", delResp2.StatusCode)
	}

	// Verify SSE events emitted for live UI sync.
	wantEvents := map[string]bool{
		"topic_updated":     false,
		"approval_updated":  false,
		"schedules_changed": false,
		"companion_updated": false,
		"agents_changed":    false,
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
	topicsResp, err := http.Get(ts.URL + "/api/v1/topics")
	if err != nil {
		t.Fatal(err)
	}
	var topicsBody struct {
		Topics []store.Topic `json:"topics"`
	}
	if err := json.NewDecoder(topicsResp.Body).Decode(&topicsBody); err != nil {
		t.Fatal(err)
	}
	_ = topicsResp.Body.Close()
	var foundTopic *store.Topic
	for i := range topicsBody.Topics {
		if topicsBody.Topics[i].ID == tpEndless.ID {
			foundTopic = &topicsBody.Topics[i]
			break
		}
	}
	if foundTopic == nil {
		t.Fatalf("topic %s not found in GET /api/v1/topics", tpEndless.ID)
	}
	if foundTopic.LeadAgentID != "" || foundTopic.EndlessMode {
		t.Fatalf("expected cleaned lead & endlessMode=false, got lead=%q endless=%v", foundTopic.LeadAgentID, foundTopic.EndlessMode)
	}
	if !reflect.DeepEqual(foundTopic.PreferredAgentIDs, []string{"backup-cat"}) {
		t.Fatalf("expected preferredAgentIds=[backup-cat], got %v", foundTopic.PreferredAgentIDs)
	}
	if !reflect.DeepEqual(foundTopic.AgentEfforts, map[string]string{"backup-cat": "medium"}) {
		t.Fatalf("expected agentEfforts={backup-cat:medium}, got %v", foundTopic.AgentEfforts)
	}

	// 2. POST /api/v1/topics/{id}/routing/preview falls back cleanly to backup-cat.
	previewResp, err := http.Post(ts.URL+"/api/v1/topics/"+tpEndless.ID+"/routing/preview", "application/json", bytes.NewReader([]byte(`{"content":"hello"}`)))
	if err != nil {
		t.Fatal(err)
	}
	var preview engine.RoutingDecision
	if err := json.NewDecoder(previewResp.Body).Decode(&preview); err != nil {
		t.Fatal(err)
	}
	_ = previewResp.Body.Close()
	if !reflect.DeepEqual(preview.TargetAgentIDs, []string{"backup-cat"}) {
		t.Fatalf("expected routing preview targetAgentIds=[backup-cat], got %+v", preview)
	}

	// 3. GET /api/v1/schedules: no ghost agent IDs remain.
	schedResp, err := http.Get(ts.URL + "/api/v1/schedules")
	if err != nil {
		t.Fatal(err)
	}
	var schedBody struct {
		Schedules []store.Schedule `json:"schedules"`
	}
	if err := json.NewDecoder(schedResp.Body).Decode(&schedBody); err != nil {
		t.Fatal(err)
	}
	_ = schedResp.Body.Close()
	bySchedID := map[string]store.Schedule{}
	for _, sc := range schedBody.Schedules {
		bySchedID[sc.ID] = sc
	}
	if len(bySchedID[schedSolo.ID].AgentIDs) != 0 {
		t.Fatalf("expected solo schedule agentIds=[], got %v", bySchedID[schedSolo.ID].AgentIDs)
	}
	if !reflect.DeepEqual(bySchedID[schedShared.ID].AgentIDs, []string{"backup-cat"}) {
		t.Fatalf("expected shared schedule agentIds=[backup-cat], got %v", bySchedID[schedShared.ID].AgentIDs)
	}

	// 4. GET /api/v1/ingress/sources: defaultTargets cleaned.
	ingResp, err := http.Get(ts.URL + "/api/v1/ingress/sources")
	if err != nil {
		t.Fatal(err)
	}
	var ingBody struct {
		Sources []store.IngressSource `json:"sources"`
	}
	if err := json.NewDecoder(ingResp.Body).Decode(&ingBody); err != nil {
		t.Fatal(err)
	}
	_ = ingResp.Body.Close()
	if len(ingBody.Sources) != 1 || !reflect.DeepEqual(ingBody.Sources[0].DefaultTargets, []string{"backup-cat"}) {
		t.Fatalf("expected ingress defaultTargets=[backup-cat], got %+v", ingBody.Sources)
	}

	// 5. GET /api/v1/companion: mainAgentId reassigned to backup-cat & memory visibility cleaned.
	compResp, err := http.Get(ts.URL + "/api/v1/companion")
	if err != nil {
		t.Fatal(err)
	}
	var compSnap companion.Snapshot
	if err := json.NewDecoder(compResp.Body).Decode(&compSnap); err != nil {
		t.Fatal(err)
	}
	_ = compResp.Body.Close()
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
	memSt, err := srv.memoryState.svc.Status(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if memSt.Config.AgentID != "" || memSt.Config.Enabled || memSt.Config.DreamEnabled {
		t.Fatalf("expected memory config disabled & agentId cleared, got %+v", memSt.Config)
	}

	// 7. Pending approvals proposed by deleted lead-cat are auto-canceled on delete,
	//    disappear from pending/inbox, reconcile topic out of needs_reply, and cannot
	//    execute side effects; historical settled approval remains intact as audit record.
	pendingResp, err := http.Get(ts.URL + "/api/v1/approvals?status=pending")
	if err != nil {
		t.Fatal(err)
	}
	var pendingBody struct {
		Approvals []store.Approval `json:"approvals"`
	}
	if err := json.NewDecoder(pendingResp.Body).Decode(&pendingBody); err != nil {
		t.Fatal(err)
	}
	_ = pendingResp.Body.Close()
	if len(pendingBody.Approvals) != 0 {
		t.Fatalf("expected 0 pending approvals after agent delete, got %+v", pendingBody.Approvals)
	}

	inboxResp, err := http.Get(ts.URL + "/api/v1/inbox")
	if err != nil {
		t.Fatal(err)
	}
	var inboxBody struct {
		PendingApprovals []store.Approval `json:"pendingApprovals"`
		HandledApprovals []store.Approval `json:"handledApprovals"`
		AttentionTopics  []store.Topic    `json:"attentionTopics"`
	}
	if err := json.NewDecoder(inboxResp.Body).Decode(&inboxBody); err != nil {
		t.Fatal(err)
	}
	_ = inboxResp.Body.Close()
	if len(inboxBody.PendingApprovals) != 0 {
		t.Fatalf("expected inbox pendingApprovals empty after agent delete, got %+v", inboxBody.PendingApprovals)
	}
	if len(inboxBody.AttentionTopics) != 0 {
		t.Fatalf("expected inbox attentionTopics empty after pending approvals auto-canceled, got %+v", inboxBody.AttentionTopics)
	}

	gotHist, err := st.GetApproval(ctx, histApr.ID)
	if err != nil || gotHist.Status != store.ApprovalApproved || gotHist.AgentID != "lead-cat" {
		t.Fatalf("expected historical settled approval preserved, err=%v apr=%+v", err, gotHist)
	}
	gotDec, err := st.GetApproval(ctx, decisionApr.ID)
	if err != nil || gotDec.Status != store.ApprovalCanceled || gotDec.DecisionReason != store.ApprovalDeletedAgentCancelReason || gotDec.DecidedAt == nil {
		t.Fatalf("expected decision approval auto-canceled, err=%v apr=%+v", err, gotDec)
	}
	gotSchedApr, err := st.GetApproval(ctx, schedApr.ID)
	if err != nil || gotSchedApr.Status != store.ApprovalCanceled || gotSchedApr.DecisionReason != store.ApprovalDeletedAgentCancelReason || gotSchedApr.DecidedAt == nil {
		t.Fatalf("expected schedule approval auto-canceled, err=%v apr=%+v", err, gotSchedApr)
	}

	finalTopic, err := st.GetTopic(ctx, tpApprovals.ID)
	if err != nil {
		t.Fatal(err)
	}
	if finalTopic.Status != store.TopicIdle || finalTopic.NeedsReplyNote != "" {
		t.Fatalf("expected tpApprovals reconciled to idle after agent delete, got status=%q note=%q", finalTopic.Status, finalTopic.NeedsReplyNote)
	}

	// Attempting to resolve the auto-canceled schedule.create approval must NOT execute it or create a schedule.
	resSchedResp, err := http.Post(
		ts.URL+"/api/v1/approvals/"+schedApr.ID+"/resolve",
		"application/json",
		bytes.NewReader([]byte(`{"decision":"approve"}`)),
	)
	if err != nil {
		t.Fatal(err)
	}
	var resolvedSchedApr store.Approval
	if err := json.NewDecoder(resSchedResp.Body).Decode(&resolvedSchedApr); err != nil {
		t.Fatal(err)
	}
	_ = resSchedResp.Body.Close()
	if resSchedResp.StatusCode != http.StatusOK || resolvedSchedApr.Status != store.ApprovalCanceled || resolvedSchedApr.ExecStatus != store.ApprovalExecNone {
		t.Fatalf("resolving auto-canceled approval must remain canceled with no exec, got status=%d apr=%+v", resSchedResp.StatusCode, resolvedSchedApr)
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
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "guards.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	for _, ag := range []store.Agent{
		{ID: "proposer-cat", Name: "Proposer", DisplayName: "Proposer", Adapter: "mock", Available: true},
		{ID: "target-a", Name: "TargetA", DisplayName: "TargetA", Adapter: "mock", Available: true},
		{ID: "target-b", Name: "TargetB", DisplayName: "TargetB", Adapter: "mock", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, ag); err != nil {
			t.Fatal(err)
		}
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	tp, err := st.CreateTopic(ctx, store.Topic{
		Title:          "Issue 243 Guards Topic",
		Status:         store.TopicNeedsReply,
		NeedsReplyNote: "待审批",
	}, nil)
	if err != nil {
		t.Fatal(err)
	}

	// 1. Legacy/orphan pending approvals whose proposing agent no longer exists:
	//    - approve returns 409 Conflict, does not execute side effect, auto-cancels & reconciles topic.
	orphanSchedPayload, _ := json.Marshal(map[string]any{
		"name":     "Ghost Orphan Cron",
		"cronExpr": "0 9 * * *",
		"prompt":   "should never run",
		"agentIds": []string{"ghost-proposer"},
	})
	orphanAction, err := st.CreateApproval(ctx, store.Approval{
		TopicID:     tp.ID,
		AgentID:     "ghost-proposer",
		AgentName:   "GhostProposer",
		Kind:        store.ApprovalKindAction,
		ActionType:  "schedule.create",
		Title:       "Orphan schedule proposal",
		PayloadJSON: string(orphanSchedPayload),
		Status:      store.ApprovalPending,
	})
	if err != nil {
		t.Fatal(err)
	}
	orphanApproveResp, err := http.Post(
		ts.URL+"/api/v1/approvals/"+orphanAction.ID+"/resolve",
		"application/json",
		bytes.NewReader([]byte(`{"decision":"approve"}`)),
	)
	if err != nil {
		t.Fatal(err)
	}
	_ = orphanApproveResp.Body.Close()
	if orphanApproveResp.StatusCode != http.StatusConflict {
		t.Fatalf("resolve orphan pending action approval: want 409, got %d", orphanApproveResp.StatusCode)
	}
	gotOrphanAction, err := st.GetApproval(ctx, orphanAction.ID)
	if err != nil || gotOrphanAction.Status != store.ApprovalCanceled || gotOrphanAction.ExecStatus != store.ApprovalExecNone {
		t.Fatalf("expected orphan approval auto-canceled without exec, err=%v apr=%+v", err, gotOrphanAction)
	}
	reconciledTP, err := st.GetTopic(ctx, tp.ID)
	if err != nil || reconciledTP.Status != store.TopicIdle || reconciledTP.NeedsReplyNote != "" {
		t.Fatalf("expected topic reconciled to idle after orphan auto-cancel, err=%v tp=%+v", err, reconciledTP)
	}
	if list, _ := st.ListSchedules(ctx); len(list) != 0 {
		t.Fatalf("orphan approval must not create any schedule, got %+v", list)
	}

	//    - choose on an orphan decision approval also returns 409 Conflict.
	orphanDec, err := st.CreateApproval(ctx, store.Approval{
		TopicID:    tp.ID,
		AgentID:    "ghost-proposer",
		AgentName:  "GhostProposer",
		Kind:       store.ApprovalKindDecision,
		ActionType: "decision.choice",
		Title:      "Orphan decision",
		Options:    []store.ApprovalOption{{ID: "opt-1", Label: "Go"}},
		Status:     store.ApprovalPending,
	})
	if err != nil {
		t.Fatal(err)
	}
	orphanChooseResp, err := http.Post(
		ts.URL+"/api/v1/approvals/"+orphanDec.ID+"/resolve",
		"application/json",
		bytes.NewReader([]byte(`{"decision":"choose","option":"opt-1"}`)),
	)
	if err != nil {
		t.Fatal(err)
	}
	_ = orphanChooseResp.Body.Close()
	if orphanChooseResp.StatusCode != http.StatusConflict {
		t.Fatalf("choose orphan decision approval: want 409, got %d", orphanChooseResp.StatusCode)
	}

	//    - explicit reject on an orphan pending approval succeeds cleanly (no side effect, no wake).
	orphanRejectTarget, err := st.CreateApproval(ctx, store.Approval{
		TopicID:    tp.ID,
		AgentID:    "ghost-proposer",
		AgentName:  "GhostProposer",
		Kind:       store.ApprovalKindDecision,
		ActionType: "decision.choice",
		Title:      "Orphan rejectable",
		Options:    []store.ApprovalOption{{ID: "opt-1", Label: "Go"}},
		Status:     store.ApprovalPending,
	})
	if err != nil {
		t.Fatal(err)
	}
	orphanRejResp, err := http.Post(
		ts.URL+"/api/v1/approvals/"+orphanRejectTarget.ID+"/resolve",
		"application/json",
		bytes.NewReader([]byte(`{"decision":"reject","reason":"obsolete"}`)),
	)
	if err != nil {
		t.Fatal(err)
	}
	var rejSettled store.Approval
	if err := json.NewDecoder(orphanRejResp.Body).Decode(&rejSettled); err != nil {
		t.Fatal(err)
	}
	_ = orphanRejResp.Body.Close()
	if orphanRejResp.StatusCode != http.StatusOK || rejSettled.Status != store.ApprovalRejected {
		t.Fatalf("reject orphan approval: want 200 rejected, got %d %+v", orphanRejResp.StatusCode, rejSettled)
	}

	// 2. Validate rejects unknown agentIds consistently on schedule.create proposal, POST /schedules, and PATCH /schedules.
	badPropBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "proposer-cat",
		"kind":        "action",
		"actionType":  "schedule.create",
		"payload": map[string]any{
			"name":     "Invalid Agent Proposal",
			"cronExpr": "0 9 * * *",
			"prompt":   "p",
			"agentIds": []string{"non-existent-agent"},
		},
	})
	badPropResp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(badPropBody))
	if err != nil {
		t.Fatal(err)
	}
	_ = badPropResp.Body.Close()
	if badPropResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("schedule.create with unknown agentIds: want 400, got %d", badPropResp.StatusCode)
	}

	badSchedResp, err := http.Post(ts.URL+"/api/v1/schedules", "application/json", bytes.NewReader([]byte(`{"name":"bad-agent","cronExpr":"0 9 * * *","prompt":"p","agentIds":["non-existent-agent"]}`)))
	if err != nil {
		t.Fatal(err)
	}
	_ = badSchedResp.Body.Close()
	if badSchedResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("POST /schedules with unknown agentIds: want 400, got %d", badSchedResp.StatusCode)
	}

	// Omitted/empty agentIds on POST /schedules remains valid (default routing).
	defaultSchedResp, err := http.Post(ts.URL+"/api/v1/schedules", "application/json", bytes.NewReader([]byte(`{"name":"default-route","cronExpr":"0 9 * * *","prompt":"p"}`)))
	if err != nil {
		t.Fatal(err)
	}
	var defaultSched store.Schedule
	if err := json.NewDecoder(defaultSchedResp.Body).Decode(&defaultSched); err != nil {
		t.Fatal(err)
	}
	_ = defaultSchedResp.Body.Close()
	if defaultSchedResp.StatusCode != http.StatusCreated || len(defaultSched.AgentIDs) != 0 {
		t.Fatalf("POST /schedules without agentIds: want 201 empty agentIds, got %d %+v", defaultSchedResp.StatusCode, defaultSched)
	}

	badPatchReq, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/schedules/"+defaultSched.ID, bytes.NewReader([]byte(`{"agentIds":["non-existent-agent"]}`)))
	badPatchResp, err := http.DefaultClient.Do(badPatchReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = badPatchResp.Body.Close()
	if badPatchResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("PATCH /schedules with unknown agentIds: want 400, got %d", badPatchResp.StatusCode)
	}

	// 3. Surviving proposer's schedule.create approvals when target agents are deleted before approve:
	//    a) partial target deletion keeps surviving targets;
	//    b) full explicit target deletion FAILS execution instead of creating agentIds:[];
	//    c) omitted agentIds (default routing) still succeeds with agentIds:[].
	partialPayload, _ := json.Marshal(map[string]any{
		"name":     "Partial Target Cron",
		"cronExpr": "0 10 * * *",
		"prompt":   "run partial",
		"agentIds": []string{"target-a", "target-b"},
	})
	partialApr, err := eng.CreateApproval(ctx, engine.CreateApprovalInput{
		TopicID:     tp.ID,
		FromAgentID: "proposer-cat",
		Kind:        store.ApprovalKindAction,
		ActionType:  "schedule.create",
		Payload:     partialPayload,
		WakePolicy:  store.ApprovalWakeNever,
	})
	if err != nil {
		t.Fatal(err)
	}

	allDeletedPayload, _ := json.Marshal(map[string]any{
		"name":     "All Targets Deleted Cron",
		"cronExpr": "0 11 * * *",
		"prompt":   "run all deleted",
		"agentIds": []string{"target-a"},
	})
	allDeletedApr, err := eng.CreateApproval(ctx, engine.CreateApprovalInput{
		TopicID:     tp.ID,
		FromAgentID: "proposer-cat",
		Kind:        store.ApprovalKindAction,
		ActionType:  "schedule.create",
		Payload:     allDeletedPayload,
		WakePolicy:  store.ApprovalWakeNever,
	})
	if err != nil {
		t.Fatal(err)
	}

	defaultPayload, _ := json.Marshal(map[string]any{
		"name":     "Default Routing Proposal Cron",
		"cronExpr": "0 12 * * *",
		"prompt":   "run default",
	})
	defaultApr, err := eng.CreateApproval(ctx, engine.CreateApprovalInput{
		TopicID:     tp.ID,
		FromAgentID: "proposer-cat",
		Kind:        store.ApprovalKindAction,
		ActionType:  "schedule.create",
		Payload:     defaultPayload,
		WakePolicy:  store.ApprovalWakeNever,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Delete target-a (proposer-cat & target-b survive).
	delReq, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/v1/agents/target-a", nil)
	delResp, err := http.DefaultClient.Do(delReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = delResp.Body.Close()
	if delResp.StatusCode != http.StatusNoContent {
		t.Fatalf("DELETE target-a: want 204, got %d", delResp.StatusCode)
	}

	// (a) Partial target deletion -> succeeds with surviving [target-b].
	pResp, err := http.Post(ts.URL+"/api/v1/approvals/"+partialApr.ID+"/resolve", "application/json", bytes.NewReader([]byte(`{"decision":"approve"}`)))
	if err != nil {
		t.Fatal(err)
	}
	var pSettled store.Approval
	if err := json.NewDecoder(pResp.Body).Decode(&pSettled); err != nil {
		t.Fatal(err)
	}
	_ = pResp.Body.Close()
	if pResp.StatusCode != http.StatusOK || pSettled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("partial target schedule.create: want succeeded, got %d %+v", pResp.StatusCode, pSettled)
	}

	// (b) All explicit targets deleted -> exec_status=failed, NO schedule created.
	aResp, err := http.Post(ts.URL+"/api/v1/approvals/"+allDeletedApr.ID+"/resolve", "application/json", bytes.NewReader([]byte(`{"decision":"approve"}`)))
	if err != nil {
		t.Fatal(err)
	}
	var aSettled store.Approval
	if err := json.NewDecoder(aResp.Body).Decode(&aSettled); err != nil {
		t.Fatal(err)
	}
	_ = aResp.Body.Close()
	if aResp.StatusCode != http.StatusOK || aSettled.Status != store.ApprovalApproved || aSettled.ExecStatus != store.ApprovalExecFailed {
		t.Fatalf("all-deleted target schedule.create: want approved+failed, got %d %+v", aResp.StatusCode, aSettled)
	}

	// (c) Default routing (no explicit agentIds) -> succeeds with agentIds:[].
	dResp, err := http.Post(ts.URL+"/api/v1/approvals/"+defaultApr.ID+"/resolve", "application/json", bytes.NewReader([]byte(`{"decision":"approve"}`)))
	if err != nil {
		t.Fatal(err)
	}
	var dSettled store.Approval
	if err := json.NewDecoder(dResp.Body).Decode(&dSettled); err != nil {
		t.Fatal(err)
	}
	_ = dResp.Body.Close()
	if dResp.StatusCode != http.StatusOK || dSettled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("default-routing schedule.create: want succeeded, got %d %+v", dResp.StatusCode, dSettled)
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
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "running.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "runner-cat", Name: "Runner", DisplayName: "Runner", Adapter: "mock", Available: true,
	}); err != nil {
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

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	if _, err := eng.PostUserMessage(ctx, engine.PostInput{TopicID: tp.ID, Content: "start long job"}); err != nil {
		t.Fatal(err)
	}

	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for running turn to start")
	}

	delReq, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/v1/agents/runner-cat", nil)
	delResp, err := http.DefaultClient.Do(delReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = delResp.Body.Close()
	if delResp.StatusCode != http.StatusNoContent {
		t.Fatalf("DELETE running agent: want 204, got %d", delResp.StatusCode)
	}

	waitCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	if err := eng.WaitContext(waitCtx); err != nil {
		t.Fatalf("running turn did not cancel cleanly after agent delete: %v", err)
	}

	sess, err := st.GetAgentSession(ctx, tp.ID, "runner-cat")
	if err != nil {
		t.Fatal(err)
	}
	if sess.CLISessionID != "" || sess.LastSeenSeq != 0 {
		t.Fatalf("expected no ghost session written back after delete, got %+v", sess)
	}

	gotTopic, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotTopic.LeadAgentID != "" || gotTopic.Status == store.TopicWorking {
		t.Fatalf("expected topic lead cleared & not stuck working, got lead=%q status=%q", gotTopic.LeadAgentID, gotTopic.Status)
	}
}
