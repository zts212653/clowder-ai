package scheduler

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupSchedulerTest(t *testing.T) (*store.Store, *engine.Engine, *Scheduler) {
	t.Helper()
	st, err := store.OpenTest(filepath.Join(t.TempDir(), "scheduler.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID:          "mock",
		Name:        "mock",
		DisplayName: "MockCat",
		Adapter:     "mock",
		Available:   true,
	}); err != nil {
		t.Fatal(err)
	}
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	sched := New(st, eng)
	return st, eng, sched
}

func TestSchedulerMissedRunSkippedAndDueRunFires(t *testing.T) {
	t.Parallel()
	st, eng, sched := setupSchedulerTest(t)
	ctx := context.Background()

	now := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)
	sched.setNowFn(func() time.Time { return now })

	// 1. Stale schedule due 3 hours ago (> 2m grace) -> MUST skip & advance nextRunAt
	staleDue := now.Add(-3 * time.Hour)
	stale, err := st.CreateSchedule(ctx, store.Schedule{
		Name:         "missed-nightly",
		CronExpr:     "0 7 * * *",
		Timezone:     "UTC",
		Prompt:       "should be skipped",
		AgentIDs:     []string{"mock"},
		TopicMode:    store.ScheduleTopicReuse,
		FreshSession: true,
		Enabled:      true,
		NextRunAt:    &staleDue,
	})
	if err != nil {
		t.Fatal(err)
	}

	// 2. Due 30 seconds ago (<= 2m grace) -> MUST fire!
	freshDue := now.Add(-30 * time.Second)
	fresh, err := st.CreateSchedule(ctx, store.Schedule{
		Name:         "due-now",
		CronExpr:     "0 10 * * *",
		Timezone:     "UTC",
		Prompt:       "run this prompt",
		AgentIDs:     []string{"mock"},
		TopicMode:    store.ScheduleTopicReuse,
		FreshSession: true,
		Enabled:      true,
		NextRunAt:    &freshDue,
	})
	if err != nil {
		t.Fatal(err)
	}

	evCh, unsub := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer unsub()

	sched.tick(ctx)
	sched.waitPendingFires()
	eng.Wait()

	// Verify stale was skipped (LastRunAt still nil, NextRunAt advanced to tomorrow 07:00)
	gotStale, err := st.GetSchedule(ctx, stale.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotStale.LastRunAt != nil {
		t.Fatalf("expected stale schedule to be skipped, got LastRunAt=%v", gotStale.LastRunAt)
	}
	wantStaleNext := time.Date(2026, 12, 16, 7, 0, 0, 0, time.UTC)
	if gotStale.NextRunAt == nil || !gotStale.NextRunAt.Equal(wantStaleNext) {
		t.Fatalf("expected stale nextRunAt=%v, got %v", wantStaleNext, gotStale.NextRunAt)
	}

	// Verify fresh fired into a bound topic and produced a SenderSchedule message + agent reply
	gotFresh := waitForScheduleStatus(t, ctx, st, evCh, fresh.ID, "ok", 3*time.Second)
	if gotFresh.LastTopicID == "" || gotFresh.TopicID == "" {
		t.Fatalf("expected fresh schedule to bind a topic, got %+v", gotFresh)
	}
	if gotFresh.LastStatus != "ok" {
		t.Fatalf("expected last_status=ok after agent completion, got %q (err=%q)", gotFresh.LastStatus, gotFresh.LastError)
	}
	msgs, err := st.ListMessages(ctx, gotFresh.TopicID, 0)
	if err != nil || len(msgs) < 2 {
		t.Fatalf("expected schedule trigger + agent reply messages, got %d (err=%v)", len(msgs), err)
	}
	if msgs[0].SenderType != store.SenderSchedule || msgs[0].ScheduleMeta == nil || msgs[0].ScheduleMeta.ScheduleID != fresh.ID {
		t.Fatalf("unexpected trigger message: %+v", msgs[0])
	}

	runs, err := st.ListScheduleRuns(ctx, fresh.ID, 10)
	if err != nil || len(runs) != 1 || runs[0].TopicID != gotFresh.TopicID {
		t.Fatalf("unexpected ListScheduleRuns: %+v err=%v", runs, err)
	}
}

func TestPaseoImportAndFreshSession(t *testing.T) {
	t.Parallel()
	st, eng, sched := setupSchedulerTest(t)
	ctx := context.Background()

	dir := t.TempDir()
	raw := map[string]any{
		"id":     "abc123",
		"name":   "每日巡检",
		"prompt": "检查测试",
		"status": "active",
		"cadence": map[string]any{
			"type":       "cron",
			"expression": "0 3 * * *",
			"timezone":   "Asia/Shanghai",
		},
		"target": map[string]any{
			"type": "new-agent",
			"config": map[string]any{
				"provider": "mock",
				"cwd":      t.TempDir(),
			},
		},
	}
	b, _ := json.Marshal(raw)
	if err := os.WriteFile(filepath.Join(dir, "abc123.json"), b, 0o644); err != nil {
		t.Fatal(err)
	}

	imported, skipped, err := ImportPaseoSchedules(ctx, st, dir)
	if err != nil || len(imported) != 1 || skipped != 0 {
		t.Fatalf("ImportPaseoSchedules: imported=%d skipped=%d err=%v", len(imported), skipped, err)
	}
	// Re-import deduplicates by name
	imported2, skipped2, err := ImportPaseoSchedules(ctx, st, dir)
	if err != nil || len(imported2) != 0 || skipped2 != 1 {
		t.Fatalf("second ImportPaseoSchedules: imported=%d skipped=%d err=%v", len(imported2), skipped2, err)
	}

	// Verify RunNow works and creates/reuses topic
	sc := imported[0]
	tp1, _, err := sched.RunNow(ctx, sc.ID)
	if err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	// Seed a fake cli_session_id and verify freshSession clears it on second run
	if err := st.UpsertAgentSession(ctx, store.AgentSession{
		TopicID:      tp1.ID,
		AgentID:      "mock",
		CLISessionID: "stale-cli-sess",
	}); err != nil {
		t.Fatal(err)
	}
	tp2, _, err := sched.RunNow(ctx, sc.ID)
	if err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if tp2.ID != tp1.ID {
		t.Fatalf("expected reuse topic %s, got %s", tp1.ID, tp2.ID)
	}
	sess, err := st.GetAgentSession(ctx, tp1.ID, "mock")
	if err == nil && sess.CLISessionID == "stale-cli-sess" {
		t.Fatalf("expected stale CLI session to be cleared by freshSession")
	}
}

func TestSchedulerTickReconcilesStaleRunningStatus(t *testing.T) {
	t.Parallel()
	st, _, sched := setupSchedulerTest(t)
	ctx := context.Background()

	tp, err := st.CreateTopic(ctx, store.Topic{
		Title:  "已结束的话题",
		Status: store.TopicIdle,
	}, nil)
	if err != nil {
		t.Fatal(err)
	}

	future := time.Now().UTC().Add(time.Hour)
	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:        "陈旧状态校准",
		CronExpr:    "0 3 * * *",
		Timezone:    "Asia/Shanghai",
		Prompt:      "检查状态",
		AgentIDs:    []string{"mock"},
		TopicMode:   store.ScheduleTopicReuse,
		TopicID:     tp.ID,
		LastTopicID: tp.ID,
		LastStatus:  "running",
		Enabled:     false, // Even paused schedules should reconcile stale running state
		NextRunAt:   &future,
	})
	if err != nil {
		t.Fatal(err)
	}

	sched.tick(ctx)

	got, err := st.GetSchedule(ctx, sc.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.LastStatus != "ok" {
		t.Fatalf("expected stale running schedule to reconcile to ok on tick, got %q", got.LastStatus)
	}
}

func TestSchedulerObserveTopicUpdateIgnoresStaleIdleSnapshotWhileWorking(t *testing.T) {
	t.Parallel()
	st, _, sched := setupSchedulerTest(t)
	ctx := context.Background()

	tp, err := st.CreateTopic(ctx, store.Topic{
		Title:  "执行中的定时任务话题",
		Status: store.TopicWorking,
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	future := time.Now().UTC().Add(time.Hour)
	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:        "防陈旧快照误判完成",
		CronExpr:    "0 3 * * *",
		Timezone:    "UTC",
		Prompt:      "巡检",
		AgentIDs:    []string{"mock"},
		TopicMode:   store.ScheduleTopicReuse,
		TopicID:     tp.ID,
		LastTopicID: tp.ID,
		LastStatus:  "running",
		Enabled:     true,
		NextRunAt:   &future,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Simulate an out-of-order pre-dispatch TopicIdle snapshot arriving while the topic is working.
	staleIdle := tp
	staleIdle.Status = store.TopicIdle
	sched.ObserveTopicUpdate(staleIdle)

	got, err := st.GetSchedule(ctx, sc.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.LastStatus != "running" {
		t.Fatalf("expected running schedule to ignore stale idle snapshot, got %q", got.LastStatus)
	}

	// Once the persisted topic actually settles to error, ObserveTopicUpdate must record error.
	updated, err := st.UpdateTopicStatus(ctx, tp.ID, store.TopicError, "执行失败", "")
	if err != nil {
		t.Fatal(err)
	}
	sched.ObserveTopicUpdate(updated)

	got, err = st.GetSchedule(ctx, sc.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.LastStatus != "error" || got.LastError != "执行失败" {
		t.Fatalf("expected settled error state, got status=%q err=%q", got.LastStatus, got.LastError)
	}
}

func TestSchedulerTickStaysRunningWhileTurnBlockedAndSettlesAfterCompletion(t *testing.T) {
	t.Parallel()
	st, _, _ := setupSchedulerTest(t)
	ctx := context.Background()

	started := make(chan struct{})
	release := make(chan struct{})
	mock := runtime.NewMockRunner()
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		close(started)
		<-release
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "blocked turn finished"})
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	eng := engine.New(st, reg)
	sched := New(st, eng)

	evCh, unsub := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer unsub()

	now := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)
	sched.setNowFn(func() time.Time { return now })
	due := now.Add(-10 * time.Second)
	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:         "blocked-turn-check",
		CronExpr:     "0 10 * * *",
		Timezone:     "UTC",
		Prompt:       "run blocked check",
		AgentIDs:     []string{"mock"},
		TopicMode:    store.ScheduleTopicReuse,
		FreshSession: true,
		Enabled:      true,
		NextRunAt:    &due,
	})
	if err != nil {
		t.Fatal(err)
	}

	sched.tick(ctx)
	sched.waitPendingFires()
	<-started

	mid, err := st.GetSchedule(ctx, sc.ID)
	if err != nil {
		t.Fatal(err)
	}
	if mid.LastTopicID == "" || mid.LastStatus != "running" {
		close(release)
		eng.Wait()
		t.Fatalf("expected schedule to remain running while turn is active, got %+v", mid)
	}

	// Delivering a delayed pre-dispatch TopicIdle snapshot while the turn is active
	// must NOT flip the schedule to ok.
	sched.ObserveTopicUpdate(store.Topic{ID: mid.LastTopicID, Status: store.TopicIdle})
	afterStale, err := st.GetSchedule(ctx, sc.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterStale.LastStatus != "running" {
		close(release)
		eng.Wait()
		t.Fatalf("expected schedule to stay running after stale idle update, got %+v", afterStale)
	}

	close(release)
	eng.Wait()

	done := waitForScheduleStatus(t, ctx, st, evCh, sc.ID, "ok", 3*time.Second)
	msgs, err := st.ListMessages(ctx, done.LastTopicID, 0)
	if err != nil || len(msgs) < 2 {
		t.Fatalf("expected trigger + agent reply messages after completion, got %d (err=%v)", len(msgs), err)
	}
}

func TestSchedulerReconcileRunningListIgnoresStaleUnboundSnapshot(t *testing.T) {
	t.Parallel()
	st, _, sched := setupSchedulerTest(t)
	ctx := context.Background()

	tp, err := st.CreateTopic(ctx, store.Topic{
		Title:  "刚绑定执行中的话题",
		Status: store.TopicWorking,
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	future := time.Now().UTC().Add(time.Hour)
	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:        "防未绑定旧快照覆盖",
		CronExpr:    "0 3 * * *",
		Timezone:    "UTC",
		Prompt:      "巡检",
		AgentIDs:    []string{"mock"},
		TopicMode:   store.ScheduleTopicReuse,
		TopicID:     tp.ID,
		LastTopicID: tp.ID,
		LastStatus:  "running",
		Enabled:     true,
		NextRunAt:   &future,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Pass a stale pre-bind snapshot (LastTopicID == "") into reconcileRunningList
	// after the schedule in SQLite has already bound LastTopicID == tp.ID.
	stale := sc
	stale.LastTopicID = ""
	if changed := sched.reconcileRunningList(ctx, []store.Schedule{stale}); changed {
		t.Fatal("expected stale unbound snapshot not to modify already-bound running schedule")
	}

	got, err := st.GetSchedule(ctx, sc.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.LastStatus != "running" || got.LastTopicID != tp.ID {
		t.Fatalf("expected schedule to remain running on %s, got status=%q lastTopic=%q", tp.ID, got.LastStatus, got.LastTopicID)
	}
}

func TestSchedulerDeletedReuseTopicFailsWithoutCreatingTopic(t *testing.T) {
	t.Parallel()
	st, _, sched := setupSchedulerTest(t)
	ctx := context.Background()

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "将被删除的复用话题"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
	sched.setNowFn(func() time.Time { return now })
	due := now.Add(-15 * time.Second)
	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:         "复用已删话题",
		CronExpr:     "0 10 * * *",
		Timezone:     "UTC",
		Prompt:       "巡检",
		AgentIDs:     []string{"mock"},
		TopicMode:    store.ScheduleTopicReuse,
		TopicID:      tp.ID,
		FreshSession: true,
		Enabled:      true,
		NextRunAt:    &due,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := st.DeleteTopic(ctx, tp.ID); err != nil {
		t.Fatal(err)
	}

	// Manual RunNow must fail and MUST NOT silently create a new topic.
	if _, _, runErr := sched.RunNow(ctx, sc.ID); runErr == nil {
		t.Fatal("expected error when reusing deleted topic")
	} else if !strings.Contains(runErr.Error(), "不存在") {
		t.Fatalf("expected clear missing-topic error, got: %v", runErr)
	}
	topics, err := st.ListTopics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(topics) != 0 {
		t.Fatalf("expected 0 topics created on missing reuse topic, got %d: %+v", len(topics), topics)
	}
	got, err := st.GetSchedule(ctx, sc.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.LastStatus != "error" || !strings.Contains(got.LastError, "不存在") || got.TopicID != tp.ID {
		t.Fatalf("expected error status preserving bound topicId, got %+v", got)
	}

	// Background tick must also fail gracefully without creating a topic.
	sched.tick(ctx)
	sched.waitPendingFires()
	topicsAfterTick, err := st.ListTopics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(topicsAfterTick) != 0 {
		t.Fatalf("expected 0 topics after background tick, got %d", len(topicsAfterTick))
	}
	gotAfterTick, err := st.GetSchedule(ctx, sc.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotAfterTick.LastStatus != "error" || !strings.Contains(gotAfterTick.LastError, "不存在") {
		t.Fatalf("expected error state after background tick, got %+v", gotAfterTick)
	}
}

func TestSchedulerTickHandlesLegacyInvalidTimezoneGracefully(t *testing.T) {
	t.Parallel()
	st, _, sched := setupSchedulerTest(t)
	ctx := context.Background()

	now := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
	sched.setNowFn(func() time.Time { return now })
	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:      "历史脏时区任务",
		CronExpr:  "0 3 * * *",
		Timezone:  "Mars/Phobos",
		Prompt:    "巡检",
		AgentIDs:  []string{"mock"},
		TopicMode: store.ScheduleTopicReuse,
		Enabled:   true,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Should not panic and should compute a fallback nextRunAt.
	sched.tick(ctx)
	got, err := st.GetSchedule(ctx, sc.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.NextRunAt == nil || got.NextRunAt.IsZero() {
		t.Fatalf("expected legacy invalid timezone schedule to advance nextRunAt safely, got %+v", got)
	}
}

func TestSchedulerMissingProjectDirBlocksExecutionAndRecordsError(t *testing.T) {
	t.Parallel()
	st, eng, sched := setupSchedulerTest(t)
	ctx := context.Background()

	now := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
	sched.setNowFn(func() time.Time { return now })

	missingDir := filepath.Join(t.TempDir(), "vanished-project")
	due := now.Add(-10 * time.Second)

	// 1. Schedule WITH checkCmd and missing projectPath:
	//    - RunNowWithOptions(skipCheck=false) must NOT run check or wake agent; records both lastCheckStatus & lastStatus=error + lastError.
	//    - RunNowWithOptions(skipCheck=true) must ALSO fail without waking agent.
	withCheck, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "缺失目录-带前置检查",
		CronExpr:        "0 10 * * *",
		Timezone:        "UTC",
		Prompt:          "不要执行",
		CheckCmd:        shellEchoExit("should-not-run", 0),
		CheckTimeoutSec: 10,
		AgentIDs:        []string{"mock"},
		ProjectPaths:    []string{missingDir},
		TopicMode:       store.ScheduleTopicNew,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}

	outCheck, runErr := sched.RunNowWithOptions(ctx, withCheck.ID, false)
	if runErr == nil || !strings.Contains(runErr.Error(), "不存在") || !strings.Contains(runErr.Error(), missingDir) {
		t.Fatalf("expected missing dir error on check run, got err=%v outcome=%+v", runErr, outCheck)
	}
	if outCheck.Triggered || outCheck.CheckResult == nil || outCheck.CheckResult.Status != CheckStatusError || outCheck.CheckResult.WorkingDir != "" {
		t.Fatalf("expected CheckStatusError with triggered=false and empty workingDir, got %+v", outCheck)
	}
	gotCheck, err := st.GetSchedule(ctx, withCheck.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotCheck.LastStatus != "error" || !strings.Contains(gotCheck.LastError, missingDir) ||
		gotCheck.LastCheckStatus != CheckStatusError || !strings.Contains(gotCheck.LastCheckSummary, missingDir) {
		t.Fatalf("expected persisted error on both run and check state, got %+v", gotCheck)
	}

	outSkip, skipErr := sched.RunNowWithOptions(ctx, withCheck.ID, true)
	if skipErr == nil || !strings.Contains(skipErr.Error(), "不存在") || outSkip.Triggered {
		t.Fatalf("expected skipCheck=true to still block missing dir, got err=%v outcome=%+v", skipErr, outSkip)
	}

	// 2. Schedule WITHOUT checkCmd and missing projectPath:
	//    - Both manual RunNow and background tick must fail without creating any topic or project.
	noCheck, err := st.CreateSchedule(ctx, store.Schedule{
		Name:         "缺失目录-无前置检查",
		CronExpr:     "0 10 * * *",
		Timezone:     "UTC",
		Prompt:       "不要执行",
		AgentIDs:     []string{"mock"},
		ProjectPaths: []string{missingDir},
		TopicMode:    store.ScheduleTopicNew,
		Enabled:      true,
		NextRunAt:    &due,
	})
	if err != nil {
		t.Fatal(err)
	}

	if _, _, err := sched.RunNow(ctx, noCheck.ID); err == nil || !strings.Contains(err.Error(), "不存在") {
		t.Fatalf("expected RunNow error without checkCmd, got %v", err)
	}
	gotNoCheck, err := st.GetSchedule(ctx, noCheck.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotNoCheck.LastStatus != "error" || !strings.Contains(gotNoCheck.LastError, missingDir) {
		t.Fatalf("expected lastStatus=error and lastError citing %q, got %+v", missingDir, gotNoCheck)
	}

	sched.tick(ctx)
	sched.waitPendingFires()
	eng.Wait()

	topics, err := st.ListTopics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(topics) != 0 {
		t.Fatalf("expected 0 topics created for missing project dir schedules, got %d: %+v", len(topics), topics)
	}
	projects, err := st.ListProjects(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(projects) != 0 {
		t.Fatalf("expected 0 projects registered for missing dir, got %+v", projects)
	}

	// 3. Direct Engine.TriggerSchedule defense-in-depth also blocks missing directory.
	if _, _, err := eng.TriggerSchedule(ctx, noCheck, true, now, ""); err == nil || !strings.Contains(err.Error(), "不存在") {
		t.Fatalf("expected TriggerSchedule defense-in-depth to reject missing dir, got %v", err)
	}
}

func waitForScheduleStatus(t *testing.T, ctx context.Context, st *store.Store, evCh <-chan engine.SSEEvent, scheduleID, wantStatus string, timeout time.Duration) store.Schedule {
	t.Helper()
	got, err := st.GetSchedule(ctx, scheduleID)
	if err != nil {
		t.Fatalf("GetSchedule(%s): %v", scheduleID, err)
	}
	if got.LastTopicID != "" && got.LastStatus == wantStatus {
		return got
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	for {
		select {
		case ev := <-evCh:
			if ev.Type != "schedules_changed" {
				continue
			}
			got, err = st.GetSchedule(ctx, scheduleID)
			if err != nil {
				t.Fatalf("GetSchedule(%s): %v", scheduleID, err)
			}
			if got.LastTopicID != "" && got.LastStatus == wantStatus {
				return got
			}
		case <-timer.C:
			got, _ = st.GetSchedule(ctx, scheduleID)
			t.Fatalf("timed out waiting for schedule %s status=%q, got %+v", scheduleID, wantStatus, got)
		}
	}
}
