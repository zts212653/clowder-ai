package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type lifecycleFixture struct {
	srv             *Server
	st              *store.Store
	eng             *engine.Engine
	homeDir         string
	projDir         string
	project         store.Project
	primaryAgent    store.Agent
	backupAgent     store.Agent
	topic           store.Topic
	schedule        store.Schedule
	ingress         store.IngressSource
	decisionApr     store.Approval
	scheduleApr     store.Approval
	initialTopics   int
	initialSchedule int
}

func newFullLifecycleFixture(t *testing.T, checkCmd string) *lifecycleFixture {
	t.Helper()
	homeDir := t.TempDir()
	projDir := filepath.Join(homeDir, "proj-main")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatal(err)
	}
	dbPath := filepath.Join(homeDir, "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	eng.SetCLIEnv("clowder", "http://127.0.0.1:3030", dbPath)
	srv := New(st, eng, reg)
	t.Cleanup(func() { srv.Close() })

	ctx := context.Background()
	proj, err := st.EnsureProject(ctx, "LifecycleRepo", projDir)
	if err != nil {
		t.Fatal(err)
	}
	primary, err := st.CreateAgent(ctx, store.Agent{
		ID:          "agent-primary",
		Name:        "primary",
		DisplayName: "Primary Cat",
		Adapter:     "mock",
		Available:   true,
	})
	if err != nil {
		t.Fatal(err)
	}
	backup, err := st.CreateAgent(ctx, store.Agent{
		ID:          "agent-backup",
		Name:        "backup",
		DisplayName: "Backup Cat",
		Adapter:     "mock",
		Available:   true,
	})
	if err != nil {
		t.Fatal(err)
	}

	tp, err := st.CreateTopic(ctx, store.Topic{
		Title:             "Full Lifecycle Topic",
		Status:            store.TopicIdle,
		LeadAgentID:       primary.ID,
		PreferredAgentIDs: []string{primary.ID, backup.ID},
		AgentEfforts: map[string]string{
			primary.ID: "high",
			backup.ID:  "medium",
		},
	}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID:    tp.ID,
		Channel:    store.ChannelPublic,
		SenderType: store.SenderUser,
		Content:    "seed message for retry",
		Status:     store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}

	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "Lifecycle Watch",
		CronExpr:        "0 9 * * *",
		Timezone:        "UTC",
		Prompt:          "check lifecycle",
		CheckCmd:        checkCmd,
		CheckTimeoutSec: 30,
		Enabled:         true,
		TopicMode:       store.ScheduleTopicReuse,
		TopicID:         tp.ID,
		LastTopicID:     tp.ID,
		ProjectPaths:    []string{projDir},
		AgentIDs:        []string{primary.ID},
	})
	if err != nil {
		t.Fatal(err)
	}

	src, err := st.CreateIngressSource(ctx, store.IngressSourceSecret{
		IngressSource: store.IngressSource{
			ID:               "lifecycle-hook",
			Name:             "Lifecycle Hook",
			Enabled:          true,
			DefaultMode:      store.EventModeWake,
			DefaultProjectID: proj.ID,
			DefaultTopicID:   tp.ID,
			DefaultTargets:   []string{primary.ID, backup.ID},
		},
		TokenHash: "sha256:dummy",
	})
	if err != nil {
		t.Fatal(err)
	}

	decApr, err := eng.CreateApproval(ctx, engine.CreateApprovalInput{
		TopicID:     tp.ID,
		FromAgentID: primary.ID,
		Kind:        store.ApprovalKindDecision,
		ActionType:  "decision.choice",
		Title:       "Lifecycle Decision",
		Options: []store.ApprovalOption{
			{ID: "go", Label: "Proceed"},
			{ID: "stop", Label: "Hold"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	schedPayload, _ := json.Marshal(map[string]any{
		"name":         "Proposed Schedule",
		"cronExpr":     "0 10 * * *",
		"timezone":     "UTC",
		"prompt":       "proposed run",
		"topicMode":    "reuse",
		"topicId":      tp.ID,
		"projectPaths": []string{projDir},
		"agentIds":     []string{primary.ID},
	})
	schedApr, err := eng.CreateApproval(ctx, engine.CreateApprovalInput{
		TopicID:     tp.ID,
		FromAgentID: primary.ID,
		Kind:        store.ApprovalKindAction,
		ActionType:  "schedule.create",
		Title:       "Create Proposed Schedule",
		Payload:     schedPayload,
	})
	if err != nil {
		t.Fatal(err)
	}

	allTopics, _ := st.ListTopics(ctx)
	allScheds, _ := st.ListSchedules(ctx)
	return &lifecycleFixture{
		srv:             srv,
		st:              st,
		eng:             eng,
		homeDir:         homeDir,
		projDir:         projDir,
		project:         proj,
		primaryAgent:    primary,
		backupAgent:     backup,
		topic:           tp,
		schedule:        sc,
		ingress:         src,
		decisionApr:     decApr,
		scheduleApr:     schedApr,
		initialTopics:   len(allTopics),
		initialSchedule: len(allScheds),
	}
}

func (f *lifecycleFixture) do(method, path, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Host = "127.0.0.1:3030"
	req.RemoteAddr = "127.0.0.1:54321"
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	f.srv.Handler().ServeHTTP(rec, req)
	return rec
}

func TestEntityLifecycleDeleteAgent(t *testing.T) {
	t.Parallel()
	fix := newFullLifecycleFixture(t, "")
	ctx := context.Background()

	rec := fix.do(http.MethodDelete, "/api/v1/agents/"+fix.primaryAgent.ID, "")
	if rec.Code != http.StatusNoContent {
		t.Fatalf("DELETE agent: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 1. Topic has zero ghost references to the deleted agent while preserving backup agent.
	tp, err := fix.st.GetTopic(ctx, fix.topic.ID)
	if err != nil {
		t.Fatal(err)
	}
	if tp.LeadAgentID != "" {
		t.Fatalf("expected leadAgentId cleared, got %q", tp.LeadAgentID)
	}
	for _, aid := range tp.PreferredAgentIDs {
		if aid == fix.primaryAgent.ID {
			t.Fatalf("deleted agent still in preferredAgentIds: %v", tp.PreferredAgentIDs)
		}
	}
	if _, exists := tp.AgentEfforts[fix.primaryAgent.ID]; exists {
		t.Fatalf("deleted agent still in agentEfforts: %v", tp.AgentEfforts)
	}
	if tp.AgentEfforts[fix.backupAgent.ID] != "medium" {
		t.Fatalf("backup agent effort unexpectedly altered: %v", tp.AgentEfforts)
	}

	// 2. Schedule and IngressSource no longer reference the deleted agent.
	sc, err := fix.st.GetSchedule(ctx, fix.schedule.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, aid := range sc.AgentIDs {
		if aid == fix.primaryAgent.ID {
			t.Fatalf("deleted agent still in schedule.agentIds: %v", sc.AgentIDs)
		}
	}
	src, err := fix.st.GetIngressSource(ctx, fix.ingress.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, aid := range src.DefaultTargets {
		if aid == fix.primaryAgent.ID {
			t.Fatalf("deleted agent still in ingress.defaultTargets: %v", src.DefaultTargets)
		}
	}

	// 3. Pending approvals proposed by the deleted agent are auto-canceled and never execute side effects.
	for _, aprID := range []string{fix.decisionApr.ID, fix.scheduleApr.ID} {
		apr, err := fix.st.GetApproval(ctx, aprID)
		if err != nil {
			t.Fatalf("get approval %s: %v", aprID, err)
		}
		if apr.Status != store.ApprovalCanceled {
			t.Fatalf("approval %s status=%q, want canceled", aprID, apr.Status)
		}
	}
	// Attempting to approve the canceled schedule proposal must not create any dirty schedule.
	_ = fix.do(http.MethodPost, "/api/v1/approvals/"+fix.scheduleApr.ID+"/resolve", `{"decision":"approve"}`)
	allScheds, err := fix.st.ListSchedules(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(allScheds) != fix.initialSchedule {
		t.Fatalf("expected schedule count %d after resolving canceled proposal, got %d", fix.initialSchedule, len(allScheds))
	}
}

func TestEntityLifecycleArchiveAndDeleteTopic(t *testing.T) {
	t.Parallel()
	fix := newFullLifecycleFixture(t, "")
	ctx := context.Background()

	// === Phase 0: Failed archive rolls back atomically (zero canceled approvals) ===
	{
		rawDB, err := sql.Open("sqlite", filepath.Join(fix.homeDir, "clowder.db"))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := rawDB.Exec(`CREATE TRIGGER block_archive_once BEFORE UPDATE OF archived_at ON topics WHEN new.archived_at <> '' BEGIN SELECT RAISE(ABORT, 'forced archive failure'); END`); err != nil {
			_ = rawDB.Close()
			t.Fatal(err)
		}
		recFail := fix.do(http.MethodPatch, "/api/v1/topics/"+fix.topic.ID, `{"archived":true}`)
		if recFail.Code != http.StatusInternalServerError {
			_ = rawDB.Close()
			t.Fatalf("forced archive failure: status=%d want 500 body=%s", recFail.Code, recFail.Body.String())
		}
		tpUnchanged, err := fix.st.GetTopic(ctx, fix.topic.ID)
		if err != nil {
			_ = rawDB.Close()
			t.Fatal(err)
		}
		if tpUnchanged.Archived {
			_ = rawDB.Close()
			t.Fatalf("topic unexpectedly archived after trigger failure")
		}
		for _, aprID := range []string{fix.decisionApr.ID, fix.scheduleApr.ID} {
			apr, err := fix.st.GetApproval(ctx, aprID)
			if err != nil {
				_ = rawDB.Close()
				t.Fatal(err)
			}
			if apr.Status != store.ApprovalPending {
				_ = rawDB.Close()
				t.Fatalf("approval %s mutated to %q on failed archive; expected rollback to pending", aprID, apr.Status)
			}
		}
		if _, err := rawDB.Exec(`DROP TRIGGER block_archive_once`); err != nil {
			_ = rawDB.Close()
			t.Fatal(err)
		}
		_ = rawDB.Close()
	}

	// Seed 199 extra pending approvals (201 total) to guarantee bulk cancellation has no 200-row cap.
	for i := 0; i < 199; i++ {
		if _, err := fix.st.CreateApproval(ctx, store.Approval{
			TopicID:     fix.topic.ID,
			AgentID:     fix.primaryAgent.ID,
			Kind:        store.ApprovalKindDecision,
			ActionType:  "decision.choice",
			Title:       "Bulk Pending",
			Status:      store.ApprovalPending,
			PayloadJSON: `{}`,
		}); err != nil {
			t.Fatal(err)
		}
	}

	// === Phase 1: ARCHIVE Topic ===
	rec := fix.do(http.MethodPatch, "/api/v1/topics/"+fix.topic.ID, `{"archived":true}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("archive topic: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 1. All 201 pending approvals on the archived topic are auto-canceled with zero remainder.
	remainingPending, err := fix.st.CountPendingApprovalsByTopic(ctx, fix.topic.ID)
	if err != nil {
		t.Fatal(err)
	}
	if remainingPending != 0 {
		t.Fatalf("expected 0 pending approvals after archive (had 201), got %d", remainingPending)
	}
	for _, aprID := range []string{fix.decisionApr.ID, fix.scheduleApr.ID} {
		apr, err := fix.st.GetApproval(ctx, aprID)
		if err != nil {
			t.Fatalf("get approval %s: %v", aprID, err)
		}
		if apr.Status != store.ApprovalCanceled {
			t.Fatalf("approval %s status=%q after archive, want canceled", aprID, apr.Status)
		}
	}

	// 2. Creating a new approval on an archived topic is rejected.
	recNewApr := fix.do(http.MethodPost, "/api/v1/approvals", `{"topicId":"`+fix.topic.ID+`","fromAgentId":"`+fix.primaryAgent.ID+`","kind":"decision","actionType":"decision.choice","title":"Should Fail","options":[{"id":"a","label":"A"}]}`)
	if recNewApr.Code != http.StatusBadRequest {
		t.Fatalf("create approval on archived topic: status=%d want 400 body=%s", recNewApr.Code, recNewApr.Body.String())
	}

	// 3. Even if a stale pending approval exists directly in store on an archived topic, approving it must fail (409) without side effects.
	staleApr, err := fix.st.CreateApproval(ctx, store.Approval{
		TopicID:     fix.topic.ID,
		AgentID:     fix.primaryAgent.ID,
		Kind:        store.ApprovalKindAction,
		ActionType:  "schedule.create",
		Title:       "Stale Archived Approval",
		PayloadJSON: fix.scheduleApr.PayloadJSON,
		Status:      store.ApprovalPending,
	})
	if err != nil {
		t.Fatal(err)
	}
	recResolve := fix.do(http.MethodPost, "/api/v1/approvals/"+staleApr.ID+"/resolve", `{"decision":"approve"}`)
	if recResolve.Code != http.StatusConflict {
		t.Fatalf("approve stale approval on archived topic: status=%d want 409 body=%s", recResolve.Code, recResolve.Body.String())
	}
	afterStale, err := fix.st.GetApproval(ctx, staleApr.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterStale.Status != store.ApprovalCanceled {
		t.Fatalf("stale approval status=%q, want canceled", afterStale.Status)
	}
	allScheds, _ := fix.st.ListSchedules(ctx)
	if len(allScheds) != fix.initialSchedule {
		t.Fatalf("stale archived approval created dirty schedule: got %d want %d", len(allScheds), fix.initialSchedule)
	}

	// 4. Retry, agent-wake actions (DM / handoff / ping), and external wake events on archived topic are explicitly rejected.
	// Note: intentional product contract (see TestTopicArchiveLifecycle in server_test.go) allows a direct human reply
	// via POST /topics/{id}/messages to auto-unarchive a topic, whereas automated/agent/event wakes must be rejected.
	wakeCalls := []struct {
		name string
		path string
		body string
	}{
		{"retry", "/api/v1/topics/" + fix.topic.ID + "/retry", `{"agentId":"` + fix.primaryAgent.ID + `"}`},
		{"handoff", "/api/v1/topics/" + fix.topic.ID + "/handoff", `{"fromAgentId":"` + fix.primaryAgent.ID + `","targets":["` + fix.backupAgent.ID + `"],"goal":"wake"}`},
		{"ping", "/api/v1/topics/" + fix.topic.ID + "/ping", `{"fromAgentId":"` + fix.primaryAgent.ID + `","reason":"need reply"}`},
		{"dm", "/api/v1/topics/" + fix.topic.ID + "/dm", `{"fromAgentId":"` + fix.primaryAgent.ID + `","toAgentId":"` + fix.backupAgent.ID + `","content":"hello"}`},
		{"external wake event valid target", "/api/v1/local/events", `{"topicId":"` + fix.topic.ID + `","title":"wake","mode":"wake","targets":["` + fix.backupAgent.ID + `"]}`},
		{"external wake event ghost target", "/api/v1/local/events", `{"topicId":"` + fix.topic.ID + `","title":"wake","mode":"wake","targets":["ghost-agent"]}`},
	}
	for _, call := range wakeCalls {
		recWake := fix.do(http.MethodPost, call.path, call.body)
		if recWake.Code != http.StatusBadRequest {
			t.Fatalf("%s on archived topic: status=%d want 400 body=%s", call.name, recWake.Code, recWake.Body.String())
		}
	}

	// 5. Reusing an archived topic in a new schedule OR triggering an existing schedule bound to it is rejected,
	// topic stays archived, and deleting the project beforehand must NOT recreate the project during rejected schedule run.
	recNewSched := fix.do(http.MethodPost, "/api/v1/schedules", `{"name":"Reuse Archived","cronExpr":"0 9 * * *","prompt":"hi","topicMode":"reuse","topicId":"`+fix.topic.ID+`","agentIds":["`+fix.primaryAgent.ID+`"]}`)
	if recNewSched.Code != http.StatusBadRequest {
		t.Fatalf("create schedule reusing archived topic: status=%d want 400 body=%s", recNewSched.Code, recNewSched.Body.String())
	}
	if recDelProj := fix.do(http.MethodDelete, "/api/v1/projects/"+fix.project.ID, ""); recDelProj.Code != http.StatusNoContent {
		t.Fatalf("delete project before archived schedule run: status=%d", recDelProj.Code)
	}
	recRun := fix.do(http.MethodPost, "/api/v1/schedules/"+fix.schedule.ID+"/run", `{}`)
	if recRun.Code < 400 {
		t.Fatalf("run schedule reusing archived topic should fail, got %d body=%s", recRun.Code, recRun.Body.String())
	}
	projectsAfterRejectedRun, err := fix.st.ListProjects(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(projectsAfterRejectedRun) != 0 {
		t.Fatalf("rejected schedule run recreated deleted project: got %d projects", len(projectsAfterRejectedRun))
	}
	tpAfter, err := fix.st.GetTopic(ctx, fix.topic.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !tpAfter.Archived {
		t.Fatalf("archived topic was unexpectedly unarchived by rejected operations")
	}

	// === Phase 2: DELETE Topic ===
	recDel := fix.do(http.MethodDelete, "/api/v1/topics/"+fix.topic.ID, "")
	if recDel.Code != http.StatusNoContent {
		t.Fatalf("DELETE topic: status=%d body=%s", recDel.Code, recDel.Body.String())
	}
	if _, err := fix.st.GetTopic(ctx, fix.topic.ID); err != store.ErrNotFound {
		t.Fatalf("expected topic ErrNotFound after delete, got %v", err)
	}
	// Schedule clears stale lastTopicId and keeps its explicit reuse topicId binding so triggering fails loudly instead of silently creating a new topic.
	scAfter, err := fix.st.GetSchedule(ctx, fix.schedule.ID)
	if err != nil {
		t.Fatal(err)
	}
	if scAfter.LastTopicID != "" {
		t.Fatalf("dangling lastTopicId in schedule after DELETE topic: %q", scAfter.LastTopicID)
	}
	topicsBeforeRun, _ := fix.st.ListTopics(ctx)
	if recRunDeleted := fix.do(http.MethodPost, "/api/v1/schedules/"+fix.schedule.ID+"/run", `{}`); recRunDeleted.Code != http.StatusBadRequest {
		t.Fatalf("running schedule bound to deleted topic should fail with 400, got %d body=%s", recRunDeleted.Code, recRunDeleted.Body.String())
	}
	topicsAfterRun, _ := fix.st.ListTopics(ctx)
	if len(topicsAfterRun) != len(topicsBeforeRun) {
		t.Fatalf("running schedule bound to deleted topic silently created a topic: before=%d after=%d", len(topicsBeforeRun), len(topicsAfterRun))
	}
	srcAfter, err := fix.st.GetIngressSource(ctx, fix.ingress.ID)
	if err != nil {
		t.Fatal(err)
	}
	if srcAfter.DefaultTopicID != "" {
		t.Fatalf("dangling defaultTopicId in ingress source after DELETE topic: %q", srcAfter.DefaultTopicID)
	}
	// Associated approvals are cascade-deleted.
	if recGetApr := fix.do(http.MethodPost, "/api/v1/approvals/"+fix.decisionApr.ID+"/resolve", `{"decision":"approve"}`); recGetApr.Code != http.StatusNotFound {
		t.Fatalf("expected 404 resolving approval of deleted topic, got %d body=%s", recGetApr.Code, recGetApr.Body.String())
	}
}

func TestEntityLifecycleDeleteProject(t *testing.T) {
	t.Parallel()
	fix := newFullLifecycleFixture(t, "")
	ctx := context.Background()

	rec := fix.do(http.MethodDelete, "/api/v1/projects/"+fix.project.ID, "")
	if rec.Code != http.StatusNoContent {
		t.Fatalf("DELETE project: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 1. Topic no longer carries the deleted project ID.
	tp, err := fix.st.GetTopic(ctx, fix.topic.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range tp.Projects {
		if p.ID == fix.project.ID {
			t.Fatalf("deleted project still attached to topic: %+v", tp.Projects)
		}
	}

	// 2. IngressSource defaultProjectId cleared (zero ghost project ID).
	src, err := fix.st.GetIngressSource(ctx, fix.ingress.ID)
	if err != nil {
		t.Fatal(err)
	}
	if src.DefaultProjectID != "" {
		t.Fatalf("dangling defaultProjectId in ingress source: %q", src.DefaultProjectID)
	}

	// 3. Even when the backing directory still exists on disk, approving a schedule proposal bound to the deleted registered project must fail cleanly with no dirty schedule created.
	recApprove := fix.do(http.MethodPost, "/api/v1/approvals/"+fix.scheduleApr.ID+"/resolve", `{"decision":"approve"}`)
	if recApprove.Code != http.StatusOK {
		t.Fatalf("resolve schedule approval: status=%d body=%s", recApprove.Code, recApprove.Body.String())
	}
	var resolved store.Approval
	if err := json.Unmarshal(recApprove.Body.Bytes(), &resolved); err != nil {
		t.Fatal(err)
	}
	if resolved.ExecStatus != store.ApprovalExecFailed {
		t.Fatalf("expected execStatus=failed when bound project was deleted (even with dir intact), got %+v", resolved)
	}
	allScheds, err := fix.st.ListSchedules(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(allScheds) != fix.initialSchedule {
		t.Fatalf("expected no dirty schedule created, got %d want %d", len(allScheds), fix.initialSchedule)
	}

	// 4. Independent valid disk directories (not registered as a deleted project) still succeed cleanly.
	standaloneDir := filepath.Join(fix.homeDir, "standalone-valid-dir")
	if err := os.MkdirAll(standaloneDir, 0o755); err != nil {
		t.Fatal(err)
	}
	standalonePayload, _ := json.Marshal(map[string]any{
		"name":         "Standalone Dir Schedule",
		"cronExpr":     "0 11 * * *",
		"timezone":     "UTC",
		"prompt":       "standalone run",
		"topicMode":    "new",
		"projectPaths": []string{standaloneDir},
		"agentIds":     []string{fix.primaryAgent.ID},
	})
	standaloneApr, err := fix.eng.CreateApproval(ctx, engine.CreateApprovalInput{
		TopicID:     fix.topic.ID,
		FromAgentID: fix.primaryAgent.ID,
		Kind:        store.ApprovalKindAction,
		ActionType:  "schedule.create",
		Title:       "Create Standalone Dir Schedule",
		Payload:     standalonePayload,
	})
	if err != nil {
		t.Fatalf("create standalone schedule approval: %v", err)
	}
	recStandalone := fix.do(http.MethodPost, "/api/v1/approvals/"+standaloneApr.ID+"/resolve", `{"decision":"approve"}`)
	if recStandalone.Code != http.StatusOK {
		t.Fatalf("resolve standalone schedule approval: status=%d body=%s", recStandalone.Code, recStandalone.Body.String())
	}
	var resolvedStandalone store.Approval
	if err := json.Unmarshal(recStandalone.Body.Bytes(), &resolvedStandalone); err != nil {
		t.Fatal(err)
	}
	if resolvedStandalone.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("expected standalone dir proposal to succeed, got %+v", resolvedStandalone)
	}
}

func TestEntityLifecycleDeleteScheduleClearsTopicScheduleID(t *testing.T) {
	t.Parallel()
	fix := newFullLifecycleFixture(t, "")
	defer fix.eng.Wait()
	ctx := context.Background()

	recRun := fix.do(http.MethodPost, "/api/v1/schedules/"+fix.schedule.ID+"/run", `{}`)
	if recRun.Code != http.StatusOK {
		t.Fatalf("run schedule: status=%d body=%s", recRun.Code, recRun.Body.String())
	}
	fix.eng.Wait()

	tpBefore, err := fix.st.GetTopic(ctx, fix.topic.ID)
	if err != nil {
		t.Fatal(err)
	}
	if tpBefore.ScheduleID != fix.schedule.ID {
		t.Fatalf("expected topic.scheduleId=%q after run, got %q", fix.schedule.ID, tpBefore.ScheduleID)
	}

	recDel := fix.do(http.MethodDelete, "/api/v1/schedules/"+fix.schedule.ID, "")
	if recDel.Code != http.StatusOK {
		t.Fatalf("delete schedule: status=%d body=%s", recDel.Code, recDel.Body.String())
	}
	tpAfter, err := fix.st.GetTopic(ctx, fix.topic.ID)
	if err != nil {
		t.Fatal(err)
	}
	if tpAfter.ScheduleID != "" {
		t.Fatalf("dangling topic.scheduleId=%q remained after deleting schedule", tpAfter.ScheduleID)
	}
}

func TestEntityLifecycleArchiveUnreadNotifyAndDisabledDefaultTarget(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("manual unread clears on archive and stays cleared after restore", func(t *testing.T) {
		t.Parallel()
		fix := newFullLifecycleFixture(t, "")
		defer fix.eng.Wait()
		topicURL := "/api/v1/topics/" + fix.topic.ID

		recUnread := fix.do(http.MethodPost, topicURL+"/unread", "")
		if recUnread.Code != http.StatusOK {
			t.Fatalf("mark unread: status=%d body=%s", recUnread.Code, recUnread.Body.String())
		}
		beforeArchive, err := fix.st.GetTopic(ctx, fix.topic.ID)
		if err != nil {
			t.Fatal(err)
		}
		if beforeArchive.UnreadCount != 1 {
			t.Fatalf("expected unreadCount=1 before archive, got %d", beforeArchive.UnreadCount)
		}

		recArchive := fix.do(http.MethodPatch, topicURL, `{"archived":true}`)
		if recArchive.Code != http.StatusOK {
			t.Fatalf("archive topic: status=%d body=%s", recArchive.Code, recArchive.Body.String())
		}
		archivedTopic, err := fix.st.GetTopic(ctx, fix.topic.ID)
		if err != nil {
			t.Fatal(err)
		}
		if archivedTopic.UnreadCount != 0 {
			t.Fatalf("expected unreadCount=0 when archived, got %d", archivedTopic.UnreadCount)
		}

		recRestore := fix.do(http.MethodPatch, topicURL, `{"archived":false}`)
		if recRestore.Code != http.StatusOK {
			t.Fatalf("restore topic: status=%d body=%s", recRestore.Code, recRestore.Body.String())
		}
		restoredTopic, err := fix.st.GetTopic(ctx, fix.topic.ID)
		if err != nil {
			t.Fatal(err)
		}
		if restoredTopic.UnreadCount != 0 {
			t.Fatalf("expected unreadCount=0 after restore, got %d", restoredTopic.UnreadCount)
		}
	})

	t.Run("notify event on archived topic unarchives and surfaces in inbox attentionTopics", func(t *testing.T) {
		t.Parallel()
		fix := newFullLifecycleFixture(t, "")
		defer fix.eng.Wait()

		if rec := fix.do(http.MethodPatch, "/api/v1/topics/"+fix.topic.ID, `{"archived":true}`); rec.Code != http.StatusOK {
			t.Fatalf("archive topic: status=%d body=%s", rec.Code, rec.Body.String())
		}
		recEv := fix.do(http.MethodPost, "/api/v1/local/events", `{"title":"urgent","mode":"notify","topicId":"`+fix.topic.ID+`"}`)
		if recEv.Code != http.StatusAccepted {
			t.Fatalf("notify event on archived topic: status=%d want 202 body=%s", recEv.Code, recEv.Body.String())
		}
		tp, err := fix.st.GetTopic(ctx, fix.topic.ID)
		if err != nil {
			t.Fatal(err)
		}
		if tp.Archived || tp.Status != store.TopicNeedsReply {
			t.Fatalf("expected unarchived needs_reply topic after notify, got archived=%v status=%q", tp.Archived, tp.Status)
		}
		recInbox := fix.do(http.MethodGet, "/api/v1/inbox", "")
		if recInbox.Code != http.StatusOK {
			t.Fatalf("GET inbox: status=%d body=%s", recInbox.Code, recInbox.Body.String())
		}
		var inbox struct {
			Attention []store.Topic `json:"attentionTopics"`
		}
		if err := json.Unmarshal(recInbox.Body.Bytes(), &inbox); err != nil {
			t.Fatal(err)
		}
		if len(inbox.Attention) != 1 || inbox.Attention[0].ID != fix.topic.ID {
			t.Fatalf("expected archived->notify topic in inbox attentionTopics, got %+v", inbox.Attention)
		}
	})

	t.Run("disabled default target rejects wake event with 400 instead of falling back to another agent", func(t *testing.T) {
		t.Parallel()
		fix := newFullLifecycleFixture(t, "")
		defer fix.eng.Wait()

		if rec := fix.do(http.MethodPatch, "/api/v1/ingress/sources/"+fix.ingress.ID, `{"defaultTargets":["agent-backup"]}`); rec.Code != http.StatusOK {
			t.Fatalf("patch ingress defaultTargets: status=%d body=%s", rec.Code, rec.Body.String())
		}
		ag := fix.backupAgent
		ag.Available = false
		if _, err := fix.st.UpdateAgent(ctx, ag); err != nil {
			t.Fatal(err)
		}
		beforeMsgs, err := fix.st.ListMessages(ctx, fix.topic.ID, 0)
		if err != nil {
			t.Fatal(err)
		}
		recEv := fix.do(http.MethodPost, "/api/v1/local/events", `{"source":"lifecycle-hook","title":"test default","mode":"wake"}`)
		fix.eng.Wait()
		afterMsgs, err := fix.st.ListMessages(ctx, fix.topic.ID, 0)
		if err != nil {
			t.Fatal(err)
		}
		if recEv.Code != http.StatusBadRequest {
			t.Fatalf("disabled default target wake: status=%d want 400 body=%s", recEv.Code, recEv.Body.String())
		}
		if len(afterMsgs) != len(beforeMsgs) {
			t.Fatalf("disabled default target wake unexpectedly wrote messages: before=%d after=%d", len(beforeMsgs), len(afterMsgs))
		}
	})
}

func TestEntityLifecyclePauseAndDeleteScheduleCancelsInflightCheck(t *testing.T) {
	t.Parallel()

	for _, action := range []string{"pause", "delete"} {
		t.Run(action, func(t *testing.T) {
			t.Parallel()
			markerDir := t.TempDir()
			marker := filepath.Join(markerDir, "check-started.flag")
			checkCmd := "touch '" + marker + "' && sleep 20"
			if goruntime.GOOS == "windows" {
				checkCmd = "New-Item -ItemType File -Path '" + marker + "' -Force | Out-Null; Start-Sleep -Seconds 20"
			}

			fix := newFullLifecycleFixture(t, checkCmd)
			ctx := context.Background()

			// Switch schedule to TopicNew so we can strictly assert zero new topics are created if canceled.
			recPatch := fix.do(http.MethodPatch, "/api/v1/schedules/"+fix.schedule.ID, `{"topicMode":"new"}`)
			if recPatch.Code != http.StatusOK {
				t.Fatalf("patch schedule topicMode=new: %d %s", recPatch.Code, recPatch.Body.String())
			}

			type runResult struct {
				triggered bool
				err       error
			}
			done := make(chan runResult, 1)
			go func() {
				out, err := fix.srv.scheduler.RunNowWithOptions(ctx, fix.schedule.ID, false)
				done <- runResult{triggered: out.Triggered, err: err}
			}()

			// Wait for the check subprocess to actually start.
			deadline := time.Now().Add(8 * time.Second)
			for {
				if _, err := os.Stat(marker); err == nil {
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("timed out waiting for in-flight check to start (%s)", marker)
				}
				time.Sleep(30 * time.Millisecond)
			}

			startCancel := time.Now()
			if action == "pause" {
				rec := fix.do(http.MethodPatch, "/api/v1/schedules/"+fix.schedule.ID, `{"enabled":false}`)
				if rec.Code != http.StatusOK {
					t.Fatalf("pause schedule: status=%d body=%s", rec.Code, rec.Body.String())
				}
			} else {
				rec := fix.do(http.MethodDelete, "/api/v1/schedules/"+fix.schedule.ID, "")
				if rec.Code != http.StatusOK {
					t.Fatalf("delete schedule: status=%d body=%s", rec.Code, rec.Body.String())
				}
			}

			select {
			case res := <-done:
				if res.triggered {
					t.Fatalf("expected canceled in-flight check not to trigger schedule")
				}
				if elapsed := time.Since(startCancel); elapsed > 6*time.Second {
					t.Fatalf("in-flight check cancellation took too long: %v", elapsed)
				}
			case <-time.After(8 * time.Second):
				t.Fatalf("timed out waiting for in-flight check to cancel after %s", action)
			}

			// Verify zero new topics were created.
			topicsAfter, err := fix.st.ListTopics(ctx)
			if err != nil {
				t.Fatal(err)
			}
			if len(topicsAfter) != fix.initialTopics {
				t.Fatalf("canceled schedule created unexpected topic(s): got %d want %d", len(topicsAfter), fix.initialTopics)
			}
		})
	}
}
