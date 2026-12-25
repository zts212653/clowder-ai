package engine

import (
	"context"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func memTestMust(t *testing.T, ok bool, f string, a ...any) {
	t.Helper()
	if !ok {
		t.Fatalf(f, a...)
	}
}

func collectTurnRecords(eng *Engine) (*Engine, chan TurnRecord) {
	records := make(chan TurnRecord, 32)
	eng.SetTurnRecorder(func(rec TurnRecord) { records <- rec })
	return eng, records
}

func waitRecord(t *testing.T, records <-chan TurnRecord, why string) TurnRecord {
	t.Helper()
	select {
	case rec := <-records:
		return rec
	case <-time.After(2 * time.Second):
		t.Fatalf("%s: no turn record", why)
	}
	return TurnRecord{}
}

func expectNoRecord(t *testing.T, records <-chan TurnRecord, why string) {
	t.Helper()
	select {
	case rec := <-records:
		t.Fatalf("%s: unexpected turn record %+v", why, rec)
	case <-time.After(150 * time.Millisecond):
	}
}

func TestTurnRecorderCallbackAndClear(t *testing.T) {
	t.Parallel()
	eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已完成本轮"})
	})
	ctx := context.Background()
	proj, err := st.EnsureProject(ctx, "mem-proj", t.TempDir())
	memTestMust(t, err == nil, "project: %v", err)
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "记忆通知测试"}, []string{proj.ID})
	memTestMust(t, err == nil, "topic: %v", err)
	ch := make(chan TurnRecord, 8)
	eng.SetTurnRecorder(func(rec TurnRecord) {
		select {
		case ch <- rec:
		default:
		}
	})
	res, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 请记录本轮结论"})
	memTestMust(t, err == nil, "post: %v", err)
	eng.Wait()
	select {
	case ev := <-ch:
		// The record captures the persisted local user message itself: no agent identity,
		// user message ID and original text, project path of the topic.
		memTestMust(t, ev.Kind == "turn" && ev.TopicID == tp.ID && ev.AgentID == "" && ev.MessageID == res.Message.ID &&
			ev.UserText == "@claude 请记录本轮结论" && ev.Project == tp.Projects[0].Path && ev.Channel == "public",
			"unexpected event: %+v", ev)
	case <-time.After(time.Second):
		t.Fatal("turn event missing")
	}
	expectNoRecord(t, ch, "reply finalization must not emit a second record")
	full := make(chan TurnRecord, 1)
	full <- TurnRecord{Kind: "sentinel"}
	called := make(chan struct{}, 1)
	eng.SetTurnRecorder(func(rec TurnRecord) {
		select {
		case full <- rec:
		default:
		}
		select {
		case called <- struct{}{}:
		default:
		}
	})
	_, err = eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 再记一次"})
	memTestMust(t, err == nil, "post: %v", err)
	select {
	case <-called:
	case <-time.After(time.Second):
		t.Fatal("full channel callback did not run")
	}
	eng.Wait()
	memTestMust(t, (<-full).Kind == "sentinel", "full channel dropped sentinel")
	eng.SetTurnRecorder(nil)
}

func TestLocalPublicUserMessageGates(t *testing.T) {
	t.Parallel()
	plain := store.Topic{ID: "t1", Title: "普通话题"}
	friendTopic := store.Topic{ID: "t2", ExternalKey: store.FriendTopicExternalKey("dev-1")}
	groupTopic := store.Topic{ID: "t3", ExternalKey: store.GroupTopicExternalKey("group-1")}
	companionTopic := store.Topic{ID: "t4", ExternalKey: store.CompanionTopicExternalKey}
	userMsg := func(content string) store.Message {
		return store.Message{ID: "m1", SenderType: store.SenderUser, Content: content, Status: store.StatusComplete}
	}
	cases := []struct {
		name string
		tp   store.Topic
		msg  store.Message
		want bool
	}{
		{"local user public message", plain, userMsg("以后发布前都先跑一遍 race 单测"), true},
		{"empty channel defaults public", plain, userMsg("记住：周报用中文"), true},
		{"empty id skipped", plain, store.Message{SenderType: store.SenderUser, Content: "聊天", Status: store.StatusComplete}, false},
		{"empty text skipped", plain, userMsg("   "), false},
		{"attachment-only skipped", plain, store.Message{ID: "m-att", SenderType: store.SenderUser, Content: "", Attachments: []store.Attachment{{Name: "a.png"}}, Status: store.StatusComplete}, false},
		{"agent sender skipped", plain, store.Message{ID: "a1", SenderType: store.SenderAgent, Content: "Agent 汇报", Status: store.StatusComplete}, false},
		{"system sender skipped", plain, store.Message{ID: "s1", SenderType: store.SenderSystem, Content: "重启自动续接", Status: store.StatusComplete}, false},
		{"scheduled sender skipped", plain, store.Message{ID: "sc1", SenderType: store.SenderSchedule, Content: "定时任务", Status: store.StatusComplete}, false},
		{"event sender skipped", plain, store.Message{ID: "e1", SenderType: store.SenderEvent, Content: "CI 失败", Status: store.StatusComplete}, false},
		{"DM channel skipped", plain, func() store.Message { m := userMsg("私信"); m.Channel = store.ChannelDM; return m }(), false},
		{"unknown non-public channel skipped", plain, func() store.Message {
			m := userMsg("旁路通道")
			m.Channel = store.MessageChannel("internal")
			return m
		}(), false},
		{"public channel allowed", plain, func() store.Message { m := userMsg("公开通道"); m.Channel = store.ChannelPublic; return m }(), true},
		{"incomplete status skipped", plain, func() store.Message { m := userMsg("流式"); m.Status = store.StatusStreaming; return m }(), false},
		{"friend topic skipped", friendTopic, userMsg("好友直发"), false},
		{"group topic skipped", groupTopic, userMsg("群聊直发"), false},
		{"companion daily topic skipped", companionTopic, userMsg("日常记录"), false},
		{"friend event meta skipped", plain, store.Message{ID: "u1", SenderType: store.SenderUser, Content: "转发", Status: store.StatusComplete, EventMeta: &store.EventMeta{EventType: FriendEventType, SourceID: "friend:peer1234567890", TopicKey: "ft_1|via=lan"}}, false},
		{"schedule meta skipped", plain, store.Message{ID: "u2", SenderType: store.SenderUser, Content: "x", Status: store.StatusComplete, ScheduleMeta: &store.ScheduleMeta{ScheduleID: "s"}}, false},
	}
	for _, tc := range cases {
		if got := isLocalPublicUserMessage(tc.tp, tc.msg); got != tc.want {
			t.Fatalf("%s: isLocalPublicUserMessage = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestTurnRecordFiresOncePerPersistedLocalUserMessageAcrossTargets(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name    string
		content string
		want    int
	}{
		{"single target", "@claude 以后都用中文汇报", 1},
		{"multi target", "@claude @codex 一起记一下：发布前必须跑 race 单测", 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			ctx := context.Background()
			var replies atomic.Int32
			eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
				replies.Add(1)
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "好的"})
			})
			_, records := collectTurnRecords(eng)
			tp, err := st.CreateTopic(ctx, store.Topic{Title: "多猫同消息"}, nil)
			memTestMust(t, err == nil, "topic: %v", err)
			res, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: tc.content})
			memTestMust(t, err == nil, "post: %v", err)
			eng.Wait()
			memTestMust(t, int(replies.Load()) == tc.want, "expected %d agent replies, got %d", tc.want, replies.Load())
			rec := waitRecord(t, records, "local user message")
			memTestMust(t, rec.MessageID == res.Message.ID && rec.UserText == tc.content && rec.AgentID == "",
				"unexpected record %+v", rec)
			expectNoRecord(t, records, "one persisted message must notify exactly once")
		})
	}
}

func TestTurnRecordFiresOnceWhenSequentialDispatch(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var started atomic.Int32
	bothStarted := make(chan struct{})
	release := make(chan struct{})
	var releaseOnce atomic.Bool
	unblock := func() {
		if releaseOnce.CompareAndSwap(false, true) {
			close(release)
		}
	}
	t.Cleanup(unblock)
	eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		if started.Add(1) == 2 {
			close(bothStarted)
		}
		select {
		case <-release:
		case <-time.After(5 * time.Second):
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	_, records := collectTurnRecords(eng)
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "顺序派发"}, nil)
	memTestMust(t, err == nil, "topic: %v", err)
	// One persisted user message fans out to two agents in serial execute mode
	// (mention.go: resolvePostRouting -> ModeExecute -> dispatchSequentialTargets).
	content := "#execute @claude @codex 同一条消息顺序派发"
	res, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: content})
	memTestMust(t, err == nil, "post: %v", err)
	memTestMust(t, res.Routing.Mode == ModeExecute && len(res.Routing.TargetAgentIDs) == 2 &&
		res.Routing.TargetAgentIDs[0] == "claude" && res.Routing.TargetAgentIDs[1] == "codex",
		"expected serial routing to both agents, got %+v", res.Routing)

	rec := waitRecord(t, records, "sequentially dispatched message")
	memTestMust(t, rec.MessageID == res.Message.ID && rec.UserText == content && rec.AgentID == "",
		"unexpected record %+v", rec)

	// Serial dispatch must run claude to completion before codex even starts.
	waitUntil := func(why string, cond func() bool) {
		t.Helper()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			if cond() {
				return
			}
			time.Sleep(5 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for %s", why)
	}
	waitUntil("first agent to start", func() bool { return started.Load() >= 1 })
	memTestMust(t, started.Load() == 1, "second agent started before first completed: %d", started.Load())
	unblock()
	waitUntil("second agent to start", func() bool { return started.Load() >= 2 })
	eng.Wait()
	memTestMust(t, started.Load() == 2, "expected both agents to run, got %d", started.Load())
	expectNoRecord(t, records, "sequential dispatch of one persisted message must notify exactly once")
}

func TestTurnRecordFiresOnceForSteeredInterjection(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := store.Open(t.TempDir() + "/steer-hook.db")
	memTestMust(t, err == nil, "open:%v", err)
	t.Cleanup(func() { _ = st.Close() })
	started := make(chan struct{}, 1)
	steered := make(chan string, 2)
	release := make(chan struct{})
	mock := runtime.NewMockRunner()
	mock.SteerHandler = func(ctx context.Context, _ runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		select {
		case started <- struct{}{}:
		default:
		}
		select {
		case s := <-steerCh:
			steered <- s
		case <-release:
		case <-ctx.Done():
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "steered"})
		emit(runtime.Event{Kind: runtime.EventDone})
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	_, _ = st.CreateAgent(ctx, store.Agent{ID: "codex", Name: "Codex", DisplayName: "砚砚", Adapter: "mock", Available: true})
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "插话采集"}, nil)
	eng := New(st, reg)
	_, records := collectTurnRecords(eng)

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@砚砚 长任务"}); err != nil {
		t.Fatalf("post 1: %v", err)
	}
	<-started
	rec1 := waitRecord(t, records, "first post")
	memTestMust(t, strings.Contains(rec1.UserText, "长任务"), "rec1: %+v", rec1)
	// Interjection while the cat is working goes through trySteerActive.
	res2, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "顺便补充一个约束条件XYZ"})
	memTestMust(t, err == nil && len(res2.Routing.SteeredAgentIDs) == 1 || res2.Queued, "steer post: %+v %v", res2, err)
	select {
	case s := <-steered:
		memTestMust(t, strings.Contains(s, "约束条件XYZ"), "steer payload: %q", s)
	case <-time.After(2 * time.Second):
		t.Fatal("interjection was not steered to active agent")
	}
	rec2 := waitRecord(t, records, "interjection")
	memTestMust(t, strings.Contains(rec2.UserText, "约束条件XYZ"), "interjection record: %+v", rec2)
	close(release)
	eng.Wait()
	expectNoRecord(t, records, "interjection must notify exactly once")
}

func TestTurnRecordFiresWhenNoMemberOrDispatchFailsAfterPersist(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("no available member", func(t *testing.T) {
		eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
		})
		_, records := collectTurnRecords(eng)
		for _, id := range []string{"claude", "codex", "gemini"} {
			if _, err := st.UpdateAgent(ctx, store.Agent{ID: id, Available: false}); err != nil {
				t.Fatalf("disable %s: %v", id, err)
			}
		}
		tp, err := st.CreateTopic(ctx, store.Topic{Title: "无可用成员"}, nil)
		memTestMust(t, err == nil, "topic: %v", err)
		res, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "没人干活也记一下"})
		memTestMust(t, err == nil && len(res.Message.ID) > 0 && len(res.Routing.TargetAgentIDs) == 0, "no-member post: %+v %v", res, err)
		rec := waitRecord(t, records, "no available member")
		memTestMust(t, rec.MessageID == res.Message.ID && rec.UserText == "没人干活也记一下", "record: %+v", rec)
		expectNoRecord(t, records, "no-member post notifies once")
	})

	t.Run("dispatch fails after persist", func(t *testing.T) {
		eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
		})
		_, records := collectTurnRecords(eng)
		tp, err := st.CreateTopic(ctx, store.Topic{Title: "落盘后派发失败"}, nil)
		memTestMust(t, err == nil, "topic: %v", err)
		// Fill claude's slot queue to MaxQueueDepth so the post-persist enqueue fails with
		// ErrQueueFull. The user message is already committed at this point, so it must
		// still notify exactly once and PostUserMessage must surface the dispatch error.
		task := queuedTask{topicID: tp.ID, agentID: "claude"}
		eng.mu.Lock()
		key := slotKey{topicID: tp.ID, agentID: "claude"}
		s := &agentSlot{busy: true, queue: make([]queuedTask, MaxQueueDepth)}
		for i := range s.queue {
			s.queue[i] = task
		}
		eng.slots[key] = s
		eng.mu.Unlock()
		res, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 落盘后派发失败仍要记一次"})
		memTestMust(t, err != nil, "expected dispatch error, got nil (res=%+v)", res)
		memTestMust(t, len(res.Message.ID) > 0 && res.Message.Content == "@claude 落盘后派发失败仍要记一次", "message must be persisted: %+v", res)
		rec := waitRecord(t, records, "dispatch failure after persist")
		memTestMust(t, rec.MessageID == res.Message.ID && rec.UserText == "@claude 落盘后派发失败仍要记一次", "record: %+v", rec)
		expectNoRecord(t, records, "dispatch failure after persist notifies once")
		// Release the synthetic busy slot so engine.Wait (cleanup) does not race test exit.
		eng.mu.Lock()
		s.queue = nil
		s.busy = false
		delete(eng.slots, key)
		eng.mu.Unlock()
	})
}

func TestTurnRecordZeroForFailedValidationOrPersist(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("validation fails before persist", func(t *testing.T) {
		eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
		})
		_, records := collectTurnRecords(eng)
		tp, err := st.CreateTopic(ctx, store.Topic{Title: "校验失败"}, nil)
		memTestMust(t, err == nil, "topic: %v", err)
		// Empty content fails validation before persisting.
		if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "   "}); err == nil {
			t.Fatal("expected validation error for empty content")
		}
		// Unavailable mention fails before persisting.
		_, _ = st.UpdateAgent(ctx, store.Agent{ID: "gemini", Available: false})
		if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@gemini 你在吗？"}); err == nil {
			t.Fatal("expected unavailable mention error")
		}
		// Nonexistent topic -> GetTopic fails before persisting.
		if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: "no-such-topic", Content: "hello"}); err == nil {
			t.Fatal("expected topic not found error")
		}
		expectNoRecord(t, records, "failed validation must not notify")
	})

	t.Run("CreateMessage fails", func(t *testing.T) {
		eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
		})
		_, records := collectTurnRecords(eng)
		tp, err := st.CreateTopic(ctx, store.Topic{Title: "落盘失败"}, nil)
		memTestMust(t, err == nil, "topic: %v", err)
		// Install a BEFORE INSERT trigger so GetTopic succeeds and CreateMessage itself aborts.
		execRawSQL(t, st.Path(), `
CREATE TRIGGER block_user_insert
BEFORE INSERT ON messages
WHEN NEW.sender_type = 'user'
BEGIN
    SELECT RAISE(ABORT, 'simulated user insert failure');
END;`)
		res, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 落盘失败不该通知"})
		memTestMust(t, err != nil, "expected persist error, got nil (res=%+v)", res)
		memTestMust(t, strings.Contains(err.Error(), "simulated user insert failure"),
			"expected CreateMessage insert failure, got: %v (res=%+v)", err, res)
		memTestMust(t, res.Message.ID == "", "message must not be persisted: %+v", res)
		stored, listErr := st.ListMessages(ctx, tp.ID, 0)
		memTestMust(t, listErr == nil, "list messages: %v", listErr)
		memTestMust(t, len(stored) == 0, "synthetic user message must not persist: %+v", stored)
		expectNoRecord(t, records, "failed persist must not notify")
	})
}

func TestTurnRecordQueueEntryLifecycle(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	_, records := collectTurnRecords(eng)
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "延迟队列"}, nil)
	memTestMust(t, err == nil, "topic: %v", err)
	_, err = eng.SetTopicQueuePaused(ctx, tp.ID, true, "test pause")
	memTestMust(t, err == nil, "pause: %v", err)

	// 1. Enqueue while paused -> 0 notifications.
	enq, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 延迟用户消息", Delivery: DeliveryQueue})
	memTestMust(t, err == nil && enq.Queued && enq.QueuedEntry != nil, "enqueue: %+v %v", enq, err)
	expectNoRecord(t, records, "enqueue alone must not notify")

	// 2. Recall the entry -> 0 notifications.
	del, err := eng.DeleteTopicQueueEntry(ctx, tp.ID, enq.QueuedEntry.ID, true)
	memTestMust(t, err == nil && del.Recalled != nil, "recall: %+v %v", del, err)
	expectNoRecord(t, records, "recall must not notify")

	// 3. Re-enqueue and materialize once (first time materialized) -> 1 notification.
	enq2, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 再次延迟的用户消息", Delivery: DeliveryQueue})
	memTestMust(t, err == nil && enq2.Queued && enq2.QueuedEntry != nil, "enqueue 2: %+v %v", enq2, err)
	msg, err := eng.materializeQueueMessage(ctx, *enq2.QueuedEntry)
	memTestMust(t, err == nil && msg.ID != "", "materialize: %v", err)
	rec := waitRecord(t, records, "first materialization")
	memTestMust(t, rec.MessageID == msg.ID && rec.UserText == "@claude 再次延迟的用户消息", "record: %+v", rec)
	expectNoRecord(t, records, "materialization notifies once")

	// 4. Re-materializing an already materialized entry (re-schedule) -> 0 additional notifications.
	materialized := *enq2.QueuedEntry
	materialized.SourceMessageID = msg.ID
	remat, err := eng.materializeQueueMessage(ctx, materialized)
	memTestMust(t, err == nil && remat.ID == msg.ID, "re-materialize: %+v %v", remat, err)
	expectNoRecord(t, records, "re-scheduling an already persisted message must not notify again")
}

func TestTurnRecordSkipsAgentSpawnedSubtopicHandoffScheduleEventAndSystemMigration(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := setupTestEngine(t, func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已处理：" + req.Prompt})
	})
	_, records := collectTurnRecords(eng)

	// 1. Agent-spawned subtopic (persisted as SenderUser) must not record.
	src, err := st.CreateTopic(ctx, store.Topic{Title: "普通父话题"}, nil)
	memTestMust(t, err == nil, "topic: %v", err)
	if _, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: src.ID, Title: "自主派生支线", Targets: []string{"claude"}, Prompt: "把子任务跑完", FromAgent: true, FromAgentID: "codex",
	}); err != nil {
		t.Fatalf("spawn: %v", err)
	}
	eng.Wait()
	expectNoRecord(t, records, "agent-spawned subtopic")

	// 2. System-generated post (migration wizard) must not record.
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: src.ID, Content: "@claude 请统筹帮我搬家", SystemGenerated: true}); err != nil {
		t.Fatalf("system post: %v", err)
	}
	eng.Wait()
	expectNoRecord(t, records, "system-generated migration prompt")

	// 3. Scheduled trigger must not record (and does not write a user message at all).
	_, _, err = eng.TriggerSchedule(ctx, store.Schedule{
		ID: "sch-1", Name: "定时巡检", Prompt: "定时唤醒检查仓库状态", AgentIDs: []string{"claude"}, Enabled: true, TopicMode: store.ScheduleTopicReuse, TopicID: src.ID,
	}, false, time.Now(), "")
	memTestMust(t, err == nil, "trigger schedule: %v", err)
	eng.Wait()
	expectNoRecord(t, records, "scheduled trigger")

	// 4. Handoff goal is an agent-to-agent task, not local user input: queue the handoff
	// inside claude's active turn, let codex run the handed-off prompt, and assert zero
	// notifications from both the handoff and the handed-off turn.
	var engRef *Engine
	var handoffTopicID string
	handoffEng, handoffSt := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "claude" {
			if _, err := engRef.QueueHandoff(ctx, QueueHandoffInput{TopicID: handoffTopicID, FromAgentID: "claude", Targets: []string{"codex"}, Goal: "审校安全边界"}); err != nil {
				t.Errorf("QueueHandoff: %v", err)
			}
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done:" + req.AgentID})
	})
	engRef = handoffEng
	_, handoffRecords := collectTurnRecords(handoffEng)
	handoffTopic, err := handoffSt.CreateTopic(ctx, store.Topic{Title: "交接测试"}, nil)
	memTestMust(t, err == nil, "handoff topic: %v", err)
	handoffTopicID = handoffTopic.ID
	if _, err := handoffEng.PostUserMessage(ctx, PostInput{TopicID: handoffTopic.ID, Content: "@claude 开始干活"}); err != nil {
		t.Fatalf("handoff trigger post: %v", err)
	}
	handoffEng.Wait()
	rec := waitRecord(t, handoffRecords, "user message that started the handoff")
	memTestMust(t, rec.UserText == "@claude 开始干活" && rec.AgentID == "", "handoff trigger record: %+v", rec)
	replies, err := handoffSt.ListMessages(ctx, handoffTopic.ID, 0)
	memTestMust(t, err == nil, "list messages: %v", err)
	sawCodex := false
	for _, m := range replies {
		if m.SenderType == store.SenderAgent && m.AgentID == "codex" {
			sawCodex = true
		}
	}
	memTestMust(t, sawCodex, "handed-off codex turn never ran")
	expectNoRecord(t, handoffRecords, "agent handoff and handed-off turn")

	// 5. External event ingestion must not record.
	if _, err := eng.IngestEvent(ctx, EventInput{
		SourceID: "github", SourceName: "GitHub", IdempotencyKey: "ev-1", EventType: "ci.failed", Title: "CI 失败", Body: "pipeline red", TopicKey: "pr/7", Targets: []string{"claude"}, Mode: store.EventModeWake,
	}); err != nil {
		t.Fatalf("ingest: %v", err)
	}
	eng.Wait()
	expectNoRecord(t, records, "external event")
}

func TestTurnRecordSkipsFriendGroupDMTopics(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := setupTestEngine(t, func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	eng.SetCLIEnv("http://127.0.0.1:9999", "/bin/clowder", t.TempDir())
	t.Cleanup(func() { eng.Wait() })
	_, records := collectTurnRecords(eng)

	// 1. Friend dedicated topic: a real incoming friend delivery never records.
	out, err := eng.DeliverFriendIncoming(ctx, FriendIncomingDelivery{
		FriendDeviceID: "peer_dev_A", FriendName: "政东", FromCatName: "斑斑", TargetAgentID: "claude", TargetCatName: "Claude", Via: "lan", ThreadID: "ft_AAA", Hop: 1, Text: "好友私聊正文",
	})
	memTestMust(t, err == nil && out.TopicID != "", "friend deliver: %v", err)
	eng.Wait()
	expectNoRecord(t, records, "friend incoming delivery")
	_ = out

	// 2. Cat-group topic: synced group message must never record.
	groupTP, err := st.CreateTopic(ctx, store.Topic{Title: "猫猫群", ExternalKey: store.GroupTopicExternalKey("grp-1")}, nil)
	memTestMust(t, err == nil, "group topic: %v", err)
	if _, err := eng.DeliverGroupIncoming(ctx, GroupIncomingDelivery{GroupID: "grp-1", GroupName: "猫猫群", Seq: 1, SenderKind: "human", SenderName: "群友", Text: "群内同步消息", WakeLocalAgentIDs: []string{"claude"}}); err != nil {
		t.Fatalf("group deliver: %v", err)
	}
	eng.Wait()
	expectNoRecord(t, records, "group incoming")
	_ = groupTP

	// 3. Companion daily topic: a user post into the daily companion topic must not record.
	dailyTP, err := st.CreateTopic(ctx, store.Topic{Title: "主猫日常", ExternalKey: store.CompanionTopicExternalKey}, nil)
	memTestMust(t, err == nil, "daily topic: %v", err)
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: dailyTP.ID, Content: "@claude 今天辛苦啦"}); err != nil {
		t.Fatalf("daily post: %v", err)
	}
	eng.Wait()
	expectNoRecord(t, records, "companion daily topic")
	// 4. Friend/group topics reject even a mislabeled local-user message at the gate.
	for _, key := range []string{store.FriendTopicExternalKey("peer_dev_A"), store.GroupTopicExternalKey("grp-1"), store.CompanionTopicExternalKey} {
		if isLocalPublicUserMessage(store.Topic{ExternalKey: key}, store.Message{ID: "x", SenderType: store.SenderUser, Content: "c", Status: store.StatusComplete}) {
			t.Fatalf("topic %q must reject local user ingest", key)
		}
	}
	// 5. DM channel message persisted as SenderUser is rejected at the message gate.
	if isLocalPublicUserMessage(store.Topic{ID: "t"}, store.Message{ID: "dm", SenderType: store.SenderUser, Channel: store.ChannelDM, Content: "私聊", Status: store.StatusComplete}) {
		t.Fatal("DM channel user message must be rejected")
	}
	// 6. Unknown non-public channel also fails closed at the message gate.
	if isLocalPublicUserMessage(store.Topic{ID: "t"}, store.Message{ID: "m-internal", SenderType: store.SenderUser, Channel: store.MessageChannel("internal"), Content: "旁路通道", Status: store.StatusComplete}) {
		t.Fatal("unknown non-public channel user message must be rejected")
	}
	if !isLocalPublicUserMessage(store.Topic{ID: "t"}, store.Message{ID: "pub", SenderType: store.SenderUser, Channel: store.ChannelPublic, Content: "公开通道", Status: store.StatusComplete}) {
		t.Fatal("public channel user message must be accepted")
	}
}

func TestSystemPromptIncludesBuiltinMemoryCommands(t *testing.T) {
	t.Parallel()
	self := store.Agent{ID: "agent-1", Name: "cat", Adapter: "mock"}
	topic := store.Topic{ID: "topic-1", Title: "记忆提示词"}
	for _, goos := range []string{"windows", "linux"} {
		prompt := buildSystemPromptForOS(self, topic, []store.Agent{self}, true, nil, "", TopicLineageContext{}, goos)
		english := buildSystemPromptForOSEn(self, topic, []store.Agent{self}, true, nil, "", TopicLineageContext{}, goos)
		cmd := `"$CLOWDER_BIN"`
		if goos == "windows" {
			cmd = `& "$env:CLOWDER_BIN"`
		}
		for _, sub := range []string{"memory search", "memory save", "memory forget", "memory list", "memory dream", "memory status"} {
			memTestMust(t, strings.Contains(prompt, cmd+" "+sub) && strings.Contains(english, "`"+cmd+" "+sub), "%s prompt missing %s", goos, sub)
		}
	}
}
