package engine

import (
	"context"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func findSystemSummary(msgs []store.Message) string {
	for _, m := range msgs {
		if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "并行结果") {
			return m.Content
		}
	}
	return ""
}

func TestMentionAliasMatchesLongestAndPrefersAvailable(t *testing.T) {
	t.Parallel()
	agents := []store.Agent{
		{ID: "cat", Name: "猫", DisplayName: "猫", Aliases: []string{"离线"}, Adapter: "mock", Available: true},
		{ID: "offline", Name: "离线 猫猫", DisplayName: "离线 猫猫", Adapter: "mock", Available: false},
		{ID: "shadow", Name: "同名", DisplayName: "同名", Adapter: "mock", Available: false},
		{ID: "live", Name: "同名", DisplayName: "同名", Adapter: "mock", Available: true},
	}
	if got := ParseUserMentions("@离线 猫猫 你好", agents, nil); len(got) != 0 {
		t.Fatalf("longer unavailable alias must beat short available alias, got %v", got)
	}
	if blocked := findUnavailableMentions("@离线 猫猫 你好", agents); len(blocked) != 1 || blocked[0].ID != "offline" {
		t.Fatalf("expected offline mention blocked, got %+v", blocked)
	}
	if got := ParseUserMentions("@同名 你好", agents, nil); len(got) != 1 || got[0] != "live" {
		t.Fatalf("available same-name agent should win, got %v", got)
	}
	if blocked := findUnavailableMentions("@同名 你好", agents); len(blocked) != 0 {
		t.Fatalf("available same-name mention must not be blocked, got %+v", blocked)
	}
	if got := ParseUserMentions("@all", agents, nil); len(got) != 2 {
		t.Fatalf("group expansion should include only available members, got %v", got)
	}

	middotAgents := []store.Agent{
		{ID: "antigravity", Name: "斑斑", DisplayName: "斑斑", Adapter: "antigravity", Available: true},
		{ID: "fb14f044", Name: "斑斑·丰", DisplayName: "斑斑·丰", CustomName: true, Adapter: "antigravity", Available: true},
	}
	if got := ParseUserMentions("@斑斑·丰 看看这个", middotAgents, nil); len(got) != 1 || got[0] != "fb14f044" {
		t.Fatalf("expected only fb14f044 for @斑斑·丰, got %v", got)
	}
	if got := ParseUserMentions("@斑斑·丰 @斑斑 一起看", middotAgents, nil); len(got) != 2 || got[0] != "fb14f044" || got[1] != "antigravity" {
		t.Fatalf("expected [fb14f044 antigravity], got %v", got)
	}
}

func TestPostUserMessageRejectsUnavailableExplicitMentions(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	steered := make(chan string, 4)
	eng, st := setupSteerTestEngine(t, func(rctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		select {
		case started <- struct{}{}:
		default:
		}
		for {
			select {
			case s := <-steerCh:
				steered <- s
			case <-release:
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
				return
			case <-rctx.Done():
				return
			}
		}
	})
	seedAgents(t, st, store.Agent{
		ID: "offline", Name: "离线猫", DisplayName: "离线猫", Adapter: "mock", Aliases: []string{"老离"}, Available: false,
	})
	eng.SetAgentReadinessResolver(func(_ context.Context, agents []store.Agent) []store.Agent {
		for i := range agents {
			if agents[i].ID == "codex" {
				agents[i].RuntimeUnavailable = true
				agents[i].RuntimeUnavailableReason = "CLI 离线"
			}
		}
		return agents
	})
	tp := mustTopicTitle(t, st, "离线提及校验")

	first := "看 `@offline` 和 test@offline.com\n```\n@codex\n```\n@claude 长任务"
	res := mustPost(t, eng, tp.ID, first)
	if len(res.Routing.TargetAgentIDs) != 1 || res.Routing.TargetAgentIDs[0] != "claude" {
		t.Fatalf("expected routing to claude, got %+v", res.Routing)
	}
	waitSignal(t, started, "claude did not start")
	before := mustMessages(t, st, tp.ID)

	checks := []struct {
		content string
		want    []string
	}{
		{"@offline 看下", []string{"离线猫", "offline", "离线"}},
		{"@老离 看下", []string{"离线猫", "offline"}},
		{"@codex 看下", []string{"codex", "CLI 离线"}},
		{"@offline @claude 混合提及", []string{"离线猫", "offline"}},
	}
	for _, tc := range checks {
		_, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: tc.content})
		if err == nil {
			t.Fatalf("expected error for %q", tc.content)
		}
		for _, want := range tc.want {
			if !strings.Contains(err.Error(), want) {
				t.Fatalf("error for %q = %q, expected mention of %q", tc.content, err.Error(), want)
			}
		}
		if after := mustMessages(t, st, tp.ID); len(after) != len(before) {
			t.Fatalf("rejected mention %q should not create messages", tc.content)
		}
		select {
		case s := <-steered:
			t.Fatalf("rejected mention %q wrongly steered active agent: %q", tc.content, s)
		default:
		}
	}

	close(release)
	eng.Wait()
}

func TestParallelBarrierReportsPerTargetOutcomes(t *testing.T) {
	t.Parallel()
	startedCodex, startedExtra := make(chan struct{}, 1), make(chan struct{}, 1)
	releaseCodex := make(chan struct{})
	var mu sync.Mutex
	claudeCalls := 0
	var topicID string

	eng, st := setupEngineWithSelf(t, func(eng *Engine, rctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		switch req.AgentID {
		case "claude":
			mu.Lock()
			claudeCalls++
			call := claudeCalls
			mu.Unlock()
			if call == 1 {
				if _, err := eng.QueueHandoff(context.Background(), QueueHandoffInput{
					TopicID: topicID, FromAgentID: "claude", Targets: []string{"codex", "gemini", "extra"},
					Goal: "各自核验", ThenNotify: "claude", Parallel: true,
				}); err != nil {
					t.Errorf("QueueHandoff parallel failed: %v", err)
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "并行开始"})
				return
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "汇总完成"})
		case "codex":
			select {
			case startedCodex <- struct{}{}:
			default:
			}
			<-releaseCodex
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "codex ok"})
		case "gemini":
			emit(runtime.Event{Kind: runtime.EventError, Err: "gemini boom"})
		case "extra":
			select {
			case startedExtra <- struct{}{}:
			default:
			}
			<-rctx.Done()
		}
	})
	seedAgents(t, st, store.Agent{ID: "extra", Name: "extra", DisplayName: "Extra", Adapter: "mock", Available: true})
	tp := mustTopicTitle(t, st, "并行终态汇总")
	topicID = tp.ID

	mustPost(t, eng, tp.ID, "@claude 开始并行")
	waitSignal(t, startedCodex, "parallel target did not start")
	waitSignal(t, startedExtra, "parallel target did not start")
	eng.CancelRunningKeepQueue(tp.ID, "extra")
	close(releaseCodex)
	eng.Wait()

	summary := findSystemSummary(mustMessages(t, st, tp.ID))
	if summary == "" {
		t.Fatalf("expected system summary message")
	}
	for _, want := range []string{"@codex 成功", "@gemini 失败", "@extra 取消", "交由 @claude"} {
		if !strings.Contains(summary, want) {
			t.Fatalf("summary %q missing %q", summary, want)
		}
	}
	if strings.Contains(summary, "已全部完成") {
		t.Fatalf("summary must not claim all complete on failure/cancel: %q", summary)
	}
	mu.Lock()
	calls := claudeCalls
	mu.Unlock()
	if calls != 2 {
		t.Fatalf("expected claude to be notified once after barrier, calls=%d", calls)
	}
}

func TestParallelHumanSummaryAndStoppedTopicNoRedispatch(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	claudeCalls := 0
	var topicID string
	eng, st := setupEngineWithSelf(t, func(eng *Engine, rctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		switch req.AgentID {
		case "claude":
			mu.Lock()
			claudeCalls++
			mu.Unlock()
			if _, err := eng.QueueHandoff(context.Background(), QueueHandoffInput{
				TopicID: topicID, FromAgentID: "claude", Targets: []string{"codex", "gemini"},
				Goal: "检查", ThenNotify: "human", Parallel: true,
			}); err != nil {
				t.Errorf("QueueHandoff parallel failed: %v", err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "并行"})
		case "codex":
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "codex ok"})
		case "gemini":
			emit(runtime.Event{Kind: runtime.EventError, Err: "gemini boom"})
		}
	})
	tp := mustTopicTitle(t, st, "人类汇总")
	topicID = tp.ID
	mustPostWait(t, eng, tp.ID, "@claude 开始")

	summary := findSystemSummary(mustMessages(t, st, tp.ID))
	if !strings.Contains(summary, "@codex 成功") || !strings.Contains(summary, "@gemini 失败") || !strings.Contains(summary, "待人类查看") {
		t.Fatalf("human summary missing per-target outcomes or human notice: %q", summary)
	}
	if cur := mustGetTopic(t, st, tp.ID); cur.Status != store.TopicError {
		t.Fatalf("expected failure state preserved after human summary, got %q", cur.Status)
	}

	codexStarted, geminiStarted := make(chan struct{}, 1), make(chan struct{}, 1)
	var mu2 sync.Mutex
	claudeCalls2 := 0
	var topic2ID string
	eng2, st2 := setupEngineWithSelf(t, func(eng2 *Engine, rctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		switch req.AgentID {
		case "claude":
			mu2.Lock()
			claudeCalls2++
			mu2.Unlock()
			if _, err := eng2.QueueHandoff(context.Background(), QueueHandoffInput{
				TopicID: topic2ID, FromAgentID: "claude", Targets: []string{"codex", "gemini"},
				Goal: "检查", ThenNotify: "claude", Parallel: true,
			}); err != nil {
				t.Errorf("QueueHandoff parallel failed: %v", err)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "并行"})
		case "codex":
			select {
			case codexStarted <- struct{}{}:
			default:
			}
			<-rctx.Done()
		case "gemini":
			select {
			case geminiStarted <- struct{}{}:
			default:
			}
			<-rctx.Done()
		}
	})
	tp2 := mustTopicTitle(t, st2, "停止后不重派")
	topic2ID = tp2.ID
	mustPost(t, eng2, tp2.ID, "@claude 开始")
	waitSignal(t, codexStarted, "parallel target did not start")
	waitSignal(t, geminiStarted, "parallel target did not start")
	eng2.Cancel(tp2.ID, "")
	eng2.Wait()

	mu2.Lock()
	calls2 := claudeCalls2
	mu2.Unlock()
	if calls2 != 1 {
		t.Fatalf("stopped topic must not re-dispatch thenNotify, claude calls=%d", calls2)
	}
	for _, m := range mustMessages(t, st2, tp2.ID) {
		if strings.Contains(m.Content, "并行结果") {
			t.Fatalf("stopped topic must not publish summary: %+v", m)
		}
	}
}

func TestDispatchQueueSteerFailureKeepsQueueWithoutBubble(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	eng, st := setupTestEngine(t, func(rctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		select {
		case started <- struct{}{}:
		default:
		}
		select {
		case <-release:
		case <-rctx.Done():
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
	})
	tp := mustTopicTitle(t, st, "队列 steer 失败")

	mustPost(t, eng, tp.ID, "@claude 长任务")
	waitSignal(t, started, "claude did not start")
	queued := mustPostInput(t, eng, PostInput{TopicID: tp.ID, Content: "@claude 补充失败", Delivery: DeliveryQueue})
	if !queued.Queued || queued.QueuedEntry == nil {
		t.Fatalf("expected queued entry, got %+v", queued)
	}
	res, err := eng.DispatchTopicQueueEntry(ctx, tp.ID, queued.QueuedEntry.ID, DispatchQueueInput{
		Targets: []DispatchTargetAction{{AgentID: "claude", Mode: DispatchModeSteer}},
	})
	if err != nil {
		t.Fatalf("dispatch: %v", err)
	}
	if len(res.SteeredIDs) != 0 || len(res.SkippedIDs) != 1 || res.SkippedIDs[0] != "claude" || res.Message != nil {
		t.Fatalf("unexpected failed steer result: %+v", res)
	}
	for _, m := range mustMessages(t, st, tp.ID) {
		if strings.Contains(m.Content, "补充失败") {
			t.Fatalf("failed steer must not materialize a public message: %+v", m)
		}
	}
	if qs, _ := eng.GetTopicQueue(ctx, tp.ID); len(qs.Items) != 1 || qs.Items[0].ID != queued.QueuedEntry.ID {
		t.Fatalf("failed steer should remain queued: %+v", qs)
	}
	eng.Cancel(tp.ID, "")
	close(release)
	eng.Wait()
}

func TestDispatchQueueSteerSuccessMaterializesOnceAndMarksSeen(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	started := make(chan string, 2)
	eng, st := setupSteerTestEngine(t, func(rctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		started <- req.AgentID
		select {
		case <-steerCh:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "steered"})
		case <-rctx.Done():
		}
	})
	seedAgents(t, st,
		store.Agent{ID: "steerA", Name: "steerA", DisplayName: "steerA", Adapter: "mock", Available: true},
		store.Agent{ID: "steerB", Name: "steerB", DisplayName: "steerB", Adapter: "mock", Available: true},
	)
	tp := mustTopicTitle(t, st, "队列 steer 成功")

	mustPost(t, eng, tp.ID, "@steerA @steerB 长任务")
	for range 2 {
		waitSignal(t, started, "steerable agents did not start")
	}
	queued := mustPostInput(t, eng, PostInput{TopicID: tp.ID, Content: "@steerA @steerB 补充一次", Delivery: DeliveryQueue})
	if !queued.Queued || queued.QueuedEntry == nil {
		t.Fatalf("expected queued entry, got %+v", queued)
	}
	res, err := eng.DispatchTopicQueueEntry(ctx, tp.ID, queued.QueuedEntry.ID, DispatchQueueInput{
		Targets: []DispatchTargetAction{
			{AgentID: "steerA", Mode: DispatchModeSteer},
			{AgentID: "steerB", Mode: DispatchModeSteer},
		},
	})
	if err != nil || len(res.SteeredIDs) != 2 || res.Message == nil {
		t.Fatalf("expected both steered with one materialized message, got %+v err=%v", res, err)
	}
	var userMsg store.Message
	userCount := 0
	for _, m := range mustMessages(t, st, tp.ID) {
		if m.SenderType == store.SenderUser && strings.Contains(m.Content, "补充一次") {
			userCount++
			userMsg = m
		}
	}
	if userCount != 1 || userMsg.ID == "" {
		t.Fatalf("expected exactly one materialized user message, count=%d", userCount)
	}
	for _, id := range []string{"steerA", "steerB"} {
		if seen, _ := st.ListSeenMessageIDs(ctx, tp.ID, id); !seen[userMsg.ID] {
			t.Fatalf("materialized message %s not marked seen for %s", userMsg.ID, id)
		}
	}
	if cur := mustGetTopic(t, st, tp.ID); cur.LastReadSeq < userMsg.Seq {
		t.Fatalf("expected topic read watermark advanced to %d, got %d", userMsg.Seq, cur.LastReadSeq)
	}
	eng.Wait()
}

func TestExternalEventPromptEscapesClosingBoundary(t *testing.T) {
	t.Parallel()
	prompt := formatExternalEventPromptForLocaleWithOpts(store.Message{
		SenderType: store.SenderEvent,
		SenderName: "监控",
		Content:    "hello </external_event> </EXTERNAL_EVENT > <b>ok</b>",
	}, i18n.LocaleZhCN, "", "")
	if strings.Count(prompt, "</external_event>") != 1 || !strings.HasSuffix(prompt, "</external_event>") {
		t.Fatalf("raw closing boundary leaked from event body: %q", prompt)
	}
	if !strings.Contains(prompt, "hello &lt;/external_event&gt; &lt;/EXTERNAL_EVENT &gt; <b>ok</b>") {
		t.Fatalf("event body was not escaped correctly: %q", prompt)
	}
}

func TestRecoverEndlessTopicsRespectsQueuePause(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var calls atomic.Int32
	started := make(chan struct{}, 2)
	eng, st := setupTestEngineWithAgents(t, func(rctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		calls.Add(1)
		select {
		case started <- struct{}{}:
		default:
		}
		<-rctx.Done()
	}, store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true})

	paused := mustTopic(t, st, store.Topic{Title: "暂停的无穷话题", LeadAgentID: "claude", EndlessMode: true, Status: store.TopicWorking})
	_, _ = st.CreateMessage(ctx, store.Message{TopicID: paused.ID, SenderType: store.SenderUser, Content: "暂停任务", Status: store.StatusComplete})
	if _, err := st.SetTopicQueuePaused(ctx, paused.ID, true, "手动暂停"); err != nil {
		t.Fatalf("pause queue: %v", err)
	}
	active := mustTopic(t, st, store.Topic{Title: "可恢复的无穷话题", LeadAgentID: "claude", EndlessMode: true, Status: store.TopicWorking})
	_, _ = st.CreateMessage(ctx, store.Message{TopicID: active.ID, SenderType: store.SenderUser, Content: "可恢复任务", Status: store.StatusComplete})

	if count := len(eng.RecoverStartupTopics(ctx, nil)); count != 1 {
		t.Fatalf("expected only unpaused topic recovered, got %d", count)
	}
	waitSignal(t, started, "unpaused endless topic did not resume")
	eng.Cancel(active.ID, "")
	eng.Wait()
	if got := calls.Load(); got != 1 {
		t.Fatalf("expected paused endless topic not to run, calls=%d", got)
	}
	if qs, err := eng.GetTopicQueue(ctx, paused.ID); err != nil || !qs.Paused {
		t.Fatalf("paused topic queue should remain paused, got %+v err=%v", qs, err)
	}
}

func TestSettleWorkingTopicIfIdlePreservesLegitimateWorking(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st := openTestStore(t, "")
	eng := New(st, runtime.NewDefaultRegistry())

	tp := mustTopicTitle(t, st, "合法运行态防误杀")
	if _, err := st.UpdateTopicStatus(ctx, tp.ID, store.TopicWorking, "dispatch 刚置 working", ""); err != nil {
		t.Fatal(err)
	}

	assertStatus := func(want store.TopicStatus, why string) {
		t.Helper()
		eng.settleWorkingTopicIfIdle(tp.ID)
		if got := mustGetTopic(t, st, tp.ID); got.Status != want {
			t.Fatalf("%s: status=%s, want %s", why, got.Status, want)
		}
	}

	// 1. Queued/busy slot: must remain working.
	eng.mu.Lock()
	eng.slots[slotKey{topicID: tp.ID, agentID: "codex"}] = &agentSlot{busy: true}
	eng.mu.Unlock()
	assertStatus(store.TopicWorking, "busy slot")

	// 2. Parallel sibling slot still busy: must remain working.
	eng.mu.Lock()
	eng.slots[slotKey{topicID: tp.ID, agentID: "claude"}] = &agentSlot{busy: true}
	eng.slots[slotKey{topicID: tp.ID, agentID: "codex"}].busy = false
	eng.mu.Unlock()
	assertStatus(store.TopicWorking, "sibling slot busy")

	// 3. Pending endless timer with no busy slots: must remain working.
	eng.mu.Lock()
	eng.slots[slotKey{topicID: tp.ID, agentID: "claude"}].busy = false
	_, cancelTimer := context.WithCancel(ctx)
	defer cancelTimer()
	eng.endless.timers[tp.ID] = endlessTimerEntry{id: 1, cancel: cancelTimer}
	eng.mu.Unlock()
	assertStatus(store.TopicWorking, "endless timer pending")

	// 4. All slots drained and timer cleared: now settles to idle.
	eng.mu.Lock()
	delete(eng.endless.timers, tp.ID)
	eng.mu.Unlock()
	assertStatus(store.TopicIdle, "all drained")
}

func TestEngineMarkTopicReadClearsGroupAttentionQuietly(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st := openTestStore(t, "")
	eng := New(st, runtime.NewDefaultRegistry())

	tp := mustTopic(t, st, store.Topic{Title: "群聊提醒自动清除", ExternalKey: "clowder:group:g-test"})
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderAgent, AgentID: "codex",
		Content: "@human 有新消息", Status: store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	attention, err := st.UpdateTopicStatus(ctx, tp.ID, store.TopicNeedsReply, "群提醒", "请查看")
	if err != nil {
		t.Fatal(err)
	}
	got, err := eng.MarkTopicRead(ctx, tp.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if got.Status != store.TopicIdle || got.StatusNote != "" || got.NeedsReplyNote != "" {
		t.Fatalf("expected group attention cleared on read, got %+v", got)
	}
	if !got.UpdatedAt.Equal(attention.UpdatedAt) {
		t.Fatalf("expected updatedAt preserved, got %v want %v", got.UpdatedAt, attention.UpdatedAt)
	}
}

func TestDispatchTargetsWorkingNotSettledPrematurely(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	eng, st := setupSteerTestEngine(t, func(rctx context.Context, req runtime.RunRequest, _ <-chan string, emit func(runtime.Event)) {
		select {
		case started <- struct{}{}:
		default:
		}
		select {
		case <-release:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
		case <-rctx.Done():
		}
	})
	tp := mustTopicTitle(t, st, "真实 dispatch 工作态")
	userMsg, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser, Content: "开工", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := eng.dispatchTargetsWithDispatches(tp.ID, []string{"claude"}, ModeExecute, userMsg, false, "", "", "", 0, "", nil, nil); err != nil {
		t.Fatal(err)
	}
	waitSignal(t, started, "dispatched agent did not start")
	eng.settleWorkingTopicIfIdle(tp.ID)
	if during := mustGetTopic(t, st, tp.ID); during.Status != store.TopicWorking {
		t.Fatalf("expected working while dispatched run active, got %s", during.Status)
	}
	close(release)
	eng.Wait()
	if after := mustGetTopic(t, st, tp.ID); after.Status != store.TopicIdle {
		t.Fatalf("expected idle after dispatched run completed, got %s", after.Status)
	}
}
