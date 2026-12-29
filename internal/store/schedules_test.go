package store

import (
	"context"
	"path/filepath"
	"testing"
	"time"
)

func TestListScheduleRunsIsolatesHistoryInReusedTopic(t *testing.T) {
	t.Parallel()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	sc, err := st.CreateSchedule(ctx, Schedule{
		Name:      "持续学习与自主生长",
		CronExpr:  "*/20 * * * *",
		Timezone:  "Asia/Shanghai",
		Prompt:    "继续推进实验",
		TopicMode: ScheduleTopicReuse,
		Enabled:   true,
	})
	if err != nil {
		t.Fatal(err)
	}

	tp, err := st.CreateTopic(ctx, Topic{
		Title:      sc.Name,
		ScheduleID: sc.ID,
		Status:     TopicWorking,
	}, nil)
	if err != nil {
		t.Fatal(err)
	}

	meta := &ScheduleMeta{
		ScheduleID:   sc.ID,
		ScheduleName: sc.Name,
		CronExpr:     sc.CronExpr,
	}

	// Run 1: completed normally (including an empty intermediate agent message + final reply)
	run1, err := st.CreateMessage(ctx, Message{
		TopicID:      tp.ID,
		Channel:      ChannelPublic,
		SenderType:   SenderSchedule,
		SenderName:   sc.Name,
		Content:      sc.Prompt,
		ScheduleMeta: meta,
		Status:       StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		AgentID:    "antigravity",
		SenderName: "斑斑",
		Content:    "",
		Status:     StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		AgentID:    "codex",
		SenderName: "砚砚",
		Content:    "第一轮验证通过，已入库",
		Status:     StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}

	// Run 2: failed with error
	run2, err := st.CreateMessage(ctx, Message{
		TopicID:      tp.ID,
		Channel:      ChannelPublic,
		SenderType:   SenderSchedule,
		SenderName:   sc.Name,
		Content:      sc.Prompt,
		ScheduleMeta: meta,
		Status:       StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		AgentID:    "codex",
		SenderName: "砚砚",
		Status:     StatusError,
		ErrorText:  "上游 API 超时",
	}); err != nil {
		t.Fatal(err)
	}

	// Run 3: had no reply before Run 4 arrived (must NOT borrow Run 4's reply or status)
	run3, err := st.CreateMessage(ctx, Message{
		TopicID:      tp.ID,
		Channel:      ChannelPublic,
		SenderType:   SenderSchedule,
		SenderName:   sc.Name,
		Content:      sc.Prompt,
		ScheduleMeta: meta,
		Status:       StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Run 4 (latest): agent 1 completed, agent 2 still streaming
	run4, err := st.CreateMessage(ctx, Message{
		TopicID:      tp.ID,
		Channel:      ChannelPublic,
		SenderType:   SenderSchedule,
		SenderName:   sc.Name,
		Content:      sc.Prompt,
		ScheduleMeta: meta,
		Status:       StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		AgentID:    "codex",
		SenderName: "砚砚",
		Content:    "已交接斑斑跑全量实验",
		Status:     StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	run4Stream, err := st.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		AgentID:    "antigravity",
		SenderName: "斑斑",
		Content:    "正在运行全量 6 格实验",
		Status:     StatusStreaming,
	})
	if err != nil {
		t.Fatal(err)
	}

	runs, err := st.ListScheduleRuns(ctx, sc.ID, 15)
	if err != nil {
		t.Fatal(err)
	}
	if len(runs) != 4 {
		t.Fatalf("expected 4 runs, got %d", len(runs))
	}

	// Ordered newest first: run4, run3, run2, run1
	if runs[0].MessageID != run4.ID || runs[0].Status != "running" || runs[0].Summary != "成员正在执行…" {
		t.Fatalf("expected run4 running, got %+v", runs[0])
	}
	if runs[1].MessageID != run3.ID || runs[1].Status != "ok" || runs[1].Summary != "已触发" {
		t.Fatalf("expected run3 ok/已触发 without borrowing run4, got %+v", runs[1])
	}
	if runs[2].MessageID != run2.ID || runs[2].Status != "error" || runs[2].Summary != "上游 API 超时" {
		t.Fatalf("expected run2 error, got %+v", runs[2])
	}
	if runs[3].MessageID != run1.ID || runs[3].Status != "ok" || runs[3].Summary != "第一轮验证通过，已入库" {
		t.Fatalf("expected run1 ok with final reply excerpt, got %+v", runs[3])
	}

	// Finish run4 streaming message and mark topic idle -> run4 becomes ok
	run4Stream.Status = StatusComplete
	run4Stream.Content = "全量 6 格实验通过"
	if err := st.UpdateMessage(ctx, run4Stream); err != nil {
		t.Fatal(err)
	}
	tp.Status = TopicIdle
	if _, err := st.UpdateTopic(ctx, tp); err != nil {
		t.Fatal(err)
	}

	runsAfterDone, err := st.ListScheduleRuns(ctx, sc.ID, 15)
	if err != nil {
		t.Fatal(err)
	}
	if runsAfterDone[0].Status != "ok" || runsAfterDone[0].Summary != "全量 6 格实验通过" {
		t.Fatalf("expected run4 ok after completion, got %+v", runsAfterDone[0])
	}

	// Run 5: newly triggered while topic is working (no reply message yet) -> only run5 is running
	tp.Status = TopicWorking
	if _, err := st.UpdateTopic(ctx, tp); err != nil {
		t.Fatal(err)
	}
	run5, err := st.CreateMessage(ctx, Message{
		TopicID:      tp.ID,
		Channel:      ChannelPublic,
		SenderType:   SenderSchedule,
		SenderName:   sc.Name,
		Content:      sc.Prompt,
		ScheduleMeta: meta,
		Status:       StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}

	runsWithRun5, err := st.ListScheduleRuns(ctx, sc.ID, 15)
	if err != nil {
		t.Fatal(err)
	}
	if len(runsWithRun5) != 5 {
		t.Fatalf("expected 5 runs, got %d", len(runsWithRun5))
	}
	if runsWithRun5[0].MessageID != run5.ID || runsWithRun5[0].Status != "running" {
		t.Fatalf("expected latest pending run5 running, got %+v", runsWithRun5[0])
	}
	if runsWithRun5[1].MessageID != run4.ID || runsWithRun5[1].Status != "ok" {
		t.Fatalf("expected previous run4 to remain ok, got %+v", runsWithRun5[1])
	}
}

func TestRFC3339NanoTrailingZeroOrdering(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "ts-order.db")
	st, err := Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}

	sc, err := st.CreateSchedule(ctx, Schedule{
		Name:     "秒级排序回归",
		CronExpr: "0 9 * * *",
		Prompt:   "check",
		Enabled:  true,
	})
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, Topic{Title: "时间戳测试", ScheduleID: sc.ID, Status: TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	meta := &ScheduleMeta{ScheduleID: sc.ID, ScheduleName: sc.Name}
	m0, err := st.CreateMessage(ctx, Message{TopicID: tp.ID, SenderType: SenderSchedule, ScheduleMeta: meta, Content: "t0", Status: StatusComplete})
	if err != nil {
		t.Fatal(err)
	}
	m1, err := st.CreateMessage(ctx, Message{TopicID: tp.ID, SenderType: SenderSchedule, ScheduleMeta: meta, Content: "t1", Status: StatusComplete})
	if err != nil {
		t.Fatal(err)
	}
	m2, err := st.CreateMessage(ctx, Message{TopicID: tp.ID, SenderType: SenderSchedule, ScheduleMeta: meta, Content: "t2", Status: StatusComplete})
	if err != nil {
		t.Fatal(err)
	}
	m3, err := st.CreateMessage(ctx, Message{TopicID: tp.ID, SenderType: SenderSchedule, ScheduleMeta: meta, Content: "t3", Status: StatusComplete})
	if err != nil {
		t.Fatal(err)
	}
	// Also test a public user message for incremental scan boundary comparison.
	u1, err := st.CreateMessage(ctx, Message{TopicID: tp.ID, SenderType: SenderUser, Content: "user-after-59", Status: StatusComplete})
	if err != nil {
		t.Fatal(err)
	}

	// Simulate legacy DB rows written with variable-width RFC3339Nano and non-UTC offset.
	for id, ts := range map[string]string{
		m0.ID: "2026-12-19T12:03:30Z",
		m1.ID: "2026-12-19T12:03:30.59Z",
		m2.ID: "2026-12-19T20:03:30.591+08:00", // UTC 12:03:30.591000000Z
		m3.ID: "2026-12-19T12:03:30.591234Z",
		u1.ID: "2026-12-19T12:03:30.591234Z",
	} {
		if _, err := st.db.ExecContext(ctx, `UPDATE messages SET created_at = ? WHERE id = ?`, ts, id); err != nil {
			t.Fatal(err)
		}
	}
	// Clear the marker written at first open so the reopen exercises the migration as a legacy DB.
	if err := st.DeleteSetting(ctx, settingSortableTimestampsMigrated); err != nil {
		t.Fatal(err)
	}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}

	// Re-open triggers idempotent migrateSortableTimestamps normalization.
	st, err = Open(dbPath)
	if err != nil {
		t.Fatalf("reopen store: %v", err)
	}
	defer st.Close()
	if got, err := st.GetSetting(ctx, settingSortableTimestampsMigrated); err != nil || got != "1" {
		t.Fatalf("expected migration marker '1', got %q err=%v", got, err)
	}

	wantStored := map[string]string{
		m0.ID: "2026-12-19T12:03:30.000000000Z",
		m1.ID: "2026-12-19T12:03:30.590000000Z",
		m2.ID: "2026-12-19T12:03:30.591000000Z",
		m3.ID: "2026-12-19T12:03:30.591234000Z",
	}
	for id, want := range wantStored {
		var got string
		if err := st.db.QueryRowContext(ctx, `SELECT created_at FROM messages WHERE id = ?`, id).Scan(&got); err != nil {
			t.Fatalf("query created_at(%s): %v", id, err)
		}
		if got != want {
			t.Fatalf("message %s created_at normalized to %q, want %q", id, got, want)
		}
	}

	runs, err := st.ListScheduleRuns(ctx, sc.ID, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(runs) != 4 || runs[0].MessageID != m3.ID || runs[1].MessageID != m2.ID || runs[2].MessageID != m1.ID || runs[3].MessageID != m0.ID {
		t.Fatalf("expected newest-first [m3, m2, m1, m0], got %+v", runs)
	}

	// Native SQL > comparison against trimmed-zero boundary (.59) must find u1 (.591234).
	since59, _ := time.Parse(time.RFC3339Nano, "2026-12-19T12:03:30.59Z")
	cnt, err := st.CountCompletedPublicMessagesSince(ctx, since59)
	if err != nil || cnt != 1 {
		t.Fatalf("expected 1 public message after .59Z, got cnt=%d err=%v", cnt, err)
	}
	gotMsgs, err := st.ListRecentPublicMessagesSince(ctx, since59, 10)
	if err != nil || len(gotMsgs) != 1 || gotMsgs[0].MessageID != u1.ID {
		t.Fatalf("expected [u1] after .59Z, got %+v err=%v", gotMsgs, err)
	}

	// A marked DB must skip normalization entirely on subsequent opens.
	const legacyShortTS = "2026-12-19T12:03:30Z"
	if _, err := st.db.ExecContext(ctx, `UPDATE messages SET created_at = ? WHERE id = ?`, legacyShortTS, m0.ID); err != nil {
		t.Fatal(err)
	}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	reopened, err := Open(dbPath)
	if err != nil {
		t.Fatalf("reopen marked store: %v", err)
	}
	defer reopened.Close()
	var kept string
	if err := reopened.db.QueryRowContext(ctx, `SELECT created_at FROM messages WHERE id = ?`, m0.ID).Scan(&kept); err != nil || kept != legacyShortTS {
		t.Fatalf("expected marker to skip normalization, got %q err=%v want %q", kept, err, legacyShortTS)
	}
}

func TestInterruptedScheduleRunSettlesNeutrally(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "sched-interrupted.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer st.Close()

	sc, err := st.CreateSchedule(ctx, Schedule{
		Name:       "巡检任务",
		CronExpr:   "*/15 * * * *",
		Prompt:     "巡检",
		TopicMode:  ScheduleTopicReuse,
		Enabled:    true,
		LastStatus: "running",
	})
	if err != nil {
		t.Fatalf("create schedule: %v", err)
	}
	tp, err := st.CreateTopic(ctx, Topic{
		Title:      "巡检话题",
		ScheduleID: sc.ID,
		Status:     TopicWorking,
	}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	now := time.Now().UTC()
	if err := st.UpdateScheduleRunState(ctx, sc.ID, &now, "running", "", tp.ID, tp.ID); err != nil {
		t.Fatalf("update schedule run state: %v", err)
	}

	meta := &ScheduleMeta{ScheduleID: sc.ID, ScheduleName: sc.Name}
	// Run 1: interrupted after producing partial text.
	run1, err := st.CreateMessage(ctx, Message{
		TopicID:      tp.ID,
		Channel:      ChannelPublic,
		SenderType:   SenderSchedule,
		SenderName:   sc.Name,
		Content:      sc.Prompt,
		ScheduleMeta: meta,
		Status:       StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = st.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		AgentID:    "claude",
		Content:    "已检查前半部分",
		Status:     StatusInterrupted,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Run 2 (latest): streaming when crash happened, with empty content.
	run2, err := st.CreateMessage(ctx, Message{
		TopicID:      tp.ID,
		Channel:      ChannelPublic,
		SenderType:   SenderSchedule,
		SenderName:   sc.Name,
		Content:      sc.Prompt,
		ScheduleMeta: meta,
		Status:       StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = st.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		AgentID:    "claude",
		Content:    "",
		Status:     StatusStreaming,
	})
	if err != nil {
		t.Fatal(err)
	}

	if _, err := st.MarkInterruptedStreamingMessages(ctx); err != nil {
		t.Fatalf("mark interrupted: %v", err)
	}
	gotTP, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotTP.Status != TopicIdle || gotTP.StatusNote != "" {
		t.Fatalf("expected scheduled topic idle after restart, got status=%s note=%q", gotTP.Status, gotTP.StatusNote)
	}

	settled, err := st.SettleRunningScheduleByTopic(ctx, tp.ID)
	if err != nil || settled != 1 {
		t.Fatalf("expected 1 settled schedule, got %d err=%v", settled, err)
	}
	gotSched, err := st.GetSchedule(ctx, sc.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotSched.LastStatus != "interrupted" || gotSched.LastError != "" {
		t.Fatalf("expected schedule lastStatus=interrupted with empty lastError, got status=%q err=%q", gotSched.LastStatus, gotSched.LastError)
	}

	runs, err := st.ListScheduleRuns(ctx, sc.ID, 10)
	if err != nil || len(runs) != 2 {
		t.Fatalf("expected 2 runs, got %+v err=%v", runs, err)
	}
	if runs[0].MessageID != run2.ID || runs[0].Status != "interrupted" || runs[0].Summary != "执行已中断" {
		t.Fatalf("expected run2 neutral interrupted summary, got %+v", runs[0])
	}
	if runs[1].MessageID != run1.ID || runs[1].Status != "interrupted" || runs[1].Summary != "已中断 · 已检查前半部分" {
		t.Fatalf("expected run1 neutral interrupted summary with excerpt, got %+v", runs[1])
	}
}
