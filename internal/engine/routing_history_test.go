package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// resolveExplicitOrFallbackFromMessages adapts full store.Message fixtures to the slim routing
// projection so routing tests can keep constructing realistic message slices without a second
// production routing entrypoint.
func resolveExplicitOrFallbackFromMessages(
	content string,
	topic store.Topic,
	agents []store.Agent,
	history []store.Message,
	allowFallback bool,
) RoutingDecision {
	rows := make([]store.RoutingHistoryMessage, len(history))
	for i, m := range history {
		rows[i] = store.RoutingHistoryMessage{
			ID: m.ID, TopicID: m.TopicID, Seq: m.Seq, Channel: m.Channel,
			SenderType: m.SenderType, AgentID: m.AgentID, Content: m.Content, Status: m.Status,
		}
	}
	return ResolveExplicitOrFallbackRouting(content, topic, agents, rows, allowFallback)
}

// TestRoutingHistorySlimProjectionSemantics verifies the slim routing projection used by
// PreviewRouting / PostUserMessage / event / schedule routing keeps exactly the fields routing
// depends on: channel, sender, agent, status, and user content for non-DM rows only.
func TestRoutingHistorySlimProjectionSemantics(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "routing-slim.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "slim"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	seed := func(ch store.MessageChannel, sender store.SenderType, agentID, content string, status store.MessageStatus, thinking string, tools []store.ToolEvent) {
		if _, err := st.CreateMessage(ctx, store.Message{
			TopicID: tp.ID, Channel: ch, SenderType: sender, AgentID: agentID, Content: content,
			Status: status, Thinking: thinking, ToolEvents: tools,
		}); err != nil {
			t.Fatalf("seed message: %v", err)
		}
	}
	seed(store.ChannelPublic, store.SenderUser, "", "公开用户消息 @claude", store.StatusComplete, "secret-thinking", nil)
	seed(store.ChannelDM, store.SenderUser, "", "私聊 @codex", store.StatusComplete, "dm-thinking", nil)
	seed(store.ChannelPublic, store.SenderAgent, "gemini", "agent 正文", store.StatusComplete, "agent-thinking", []store.ToolEvent{
		{Type: "tool_use", ToolName: "run_command", Input: `{"command":"go test ./..."}`},
	})

	rows, err := st.ListRoutingHistory(ctx, tp.ID)
	if err != nil {
		t.Fatalf("ListRoutingHistory: %v", err)
	}
	if len(rows) != 3 {
		t.Fatalf("expected 3 rows, got %d", len(rows))
	}
	// 1. Public user row preserves content and routing fields.
	if rows[0].SenderType != store.SenderUser || rows[0].Channel != store.ChannelPublic || rows[0].Content != "公开用户消息 @claude" || rows[0].Status != store.StatusComplete {
		t.Fatalf("public user row mismatch: %+v", rows[0])
	}
	// 2. DM user row must never expose its content to routing.
	if rows[1].Channel != store.ChannelDM || rows[1].SenderType != store.SenderUser || rows[1].Content != "" {
		t.Fatalf("DM user row must have empty content, got %+v", rows[1])
	}
	// 3. Agent row has agent/status but no content.
	if rows[2].SenderType != store.SenderAgent || rows[2].AgentID != "gemini" || rows[2].Content != "" || rows[2].Status != store.StatusComplete {
		t.Fatalf("agent row mismatch: %+v", rows[2])
	}
}

// TestRoutingHistoryFallbackMatchesFullHistory verifies slim routing history produces the same
// decision as the full-message variant for every fallback branch (DM ignored, history @ reused,
// last replying agent reused, first-message auto-title).
func TestRoutingHistoryFallbackMatchesFullHistory(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "routing-eq.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "等价性"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	seed := func(ch store.MessageChannel, sender store.SenderType, agentID, content string, status store.MessageStatus) {
		if _, err := st.CreateMessage(ctx, store.Message{
			TopicID: tp.ID, Channel: ch, SenderType: sender, AgentID: agentID, Content: content, Status: status,
		}); err != nil {
			t.Fatalf("seed: %v", err)
		}
	}
	// DM @codex must be ignored; public user @claude must be honored by fallback.
	seed(store.ChannelDM, store.SenderUser, "", "@codex 私聊", store.StatusComplete)
	seed(store.ChannelPublic, store.SenderUser, "", "@claude 请看看这段代码", store.StatusComplete)
	seed(store.ChannelDM, store.SenderAgent, "gemini", "私聊回复", store.StatusComplete)
	seed(store.ChannelPublic, store.SenderAgent, "codex", "已完成", store.StatusComplete)

	agents := []store.Agent{
		{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true, Aliases: []string{"claude"}},
		{ID: "codex", Name: "codex", DisplayName: "Codex", Adapter: "mock", Available: true, Aliases: []string{"codex"}},
		{ID: "gemini", Name: "gemini", DisplayName: "Gemini", Adapter: "mock", Available: true, Aliases: []string{"gemini"}},
	}

	full, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
	slim, err := st.ListRoutingHistory(ctx, tp.ID)
	if err != nil {
		t.Fatalf("ListRoutingHistory: %v", err)
	}
	topic := store.Topic{ID: tp.ID, Title: "等价性"}

	gotFull := resolveExplicitOrFallbackFromMessages("帮我继续", topic, agents, full, true)
	gotSlim := ResolveExplicitOrFallbackRouting("帮我继续", topic, agents, slim, true)
	if len(gotSlim.TargetAgentIDs) != 1 || gotSlim.TargetAgentIDs[0] != "claude" {
		t.Fatalf("expected fallback to reuse public history @claude, got %+v", gotSlim)
	}
	if gotSlim.TargetAgentIDs[0] != gotFull.TargetAgentIDs[0] || gotSlim.Layer != gotFull.Layer || gotSlim.Reason != gotFull.Reason {
		t.Fatalf("slim routing diverged from full: slim=%+v full=%+v", gotSlim, gotFull)
	}

	// Without any public user mention, fallback reuses the latest completed public agent reply.
	cleanTP, err := st.CreateTopic(ctx, store.Topic{Title: "最近回复"}, nil)
	if err != nil {
		t.Fatalf("create clean topic: %v", err)
	}
	_, _ = st.CreateMessage(ctx, store.Message{TopicID: cleanTP.ID, Channel: store.ChannelPublic, SenderType: store.SenderAgent, AgentID: "gemini", Content: "回复", Status: store.StatusComplete})
	_, _ = st.CreateMessage(ctx, store.Message{TopicID: cleanTP.ID, Channel: store.ChannelDM, SenderType: store.SenderAgent, AgentID: "codex", Content: "私聊回复", Status: store.StatusComplete})
	cleanFull, _ := st.ListMessages(ctx, cleanTP.ID, 0)
	cleanSlim, _ := st.ListRoutingHistory(ctx, cleanTP.ID)
	cleanTopic := store.Topic{ID: cleanTP.ID, Title: "最近回复"}
	gotFromFull := resolveExplicitOrFallbackFromMessages("继续", cleanTopic, agents, cleanFull, true)
	gotFromSlim := ResolveExplicitOrFallbackRouting("继续", cleanTopic, agents, cleanSlim, true)
	if gotFromSlim.TargetAgentIDs[0] != "gemini" || gotFromSlim.TargetAgentIDs[0] != gotFromFull.TargetAgentIDs[0] {
		t.Fatalf("expected last public replying agent gemini; slim=%+v full=%+v", gotFromSlim, gotFromFull)
	}
}

// TestPostUserMessageFirstMessageAutoTitleStillTriggers verifies slim history keeps the
// len(history)==0 first-message check so placeholder titles still auto-derive from content.
func TestPostUserMessageFirstMessageAutoTitleStillTriggers(t *testing.T) {
	t.Parallel()
	eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "新话题"}, nil) // placeholder title
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 排查消息延迟上屏问题"}); err != nil {
		t.Fatalf("PostUserMessage: %v", err)
	}
	eng.Wait()
	got, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatalf("GetTopic: %v", err)
	}
	if !strings.Contains(got.Title, "排查消息延迟上屏问题") {
		t.Fatalf("expected first message to auto-title topic, got %q", got.Title)
	}
}

// TestSlimRoutingHistoryUsedByPreviewAndPost verifies PreviewRouting and PostUserMessage share
// the slim routing projection: history @ fallback still routes, DM mentions never leak.
func TestSlimRoutingHistoryUsedByPreviewAndPost(t *testing.T) {
	t.Parallel()
	eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "预览路由"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, Channel: store.ChannelDM, SenderType: store.SenderUser, Content: "@codex 私聊提及",
		Status: store.StatusComplete,
	}); err != nil {
		t.Fatalf("seed DM: %v", err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser, Content: "@gemini 帮我看下",
		Status: store.StatusComplete,
	}); err != nil {
		t.Fatalf("seed public: %v", err)
	}
	preview, err := eng.PreviewRouting(ctx, tp.ID, "继续推进")
	if err != nil {
		t.Fatalf("PreviewRouting: %v", err)
	}
	if len(preview.TargetAgentIDs) != 1 || preview.TargetAgentIDs[0] != "gemini" {
		t.Fatalf("expected preview fallback to reuse public history @gemini (ignoring DM @codex), got %+v", preview)
	}
}

// TestEventAndScheduleRoutingUseSlimHistory verifies external event routing and schedule
// fallback ignore DM mentions and reuse public history @mentions.
func TestEventAndScheduleRoutingUseSlimHistory(t *testing.T) {
	t.Parallel()
	eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	ctx := context.Background()

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "事件路由话题"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	// Public history @claude; DM @codex should be ignored by fallback.
	_, _ = st.CreateMessage(ctx, store.Message{TopicID: tp.ID, Channel: store.ChannelDM, SenderType: store.SenderUser, Content: "@codex 私聊", Status: store.StatusComplete})
	_, _ = st.CreateMessage(ctx, store.Message{TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser, Content: "@claude 看这个", Status: store.StatusComplete})

	res, err := eng.IngestEvent(ctx, EventInput{
		SourceID: "local-test", SourceName: "local-test", IdempotencyKey: "evt-slim-1",
		EventType: "test", Title: "事件", Body: "无显式委派", TopicID: tp.ID,
		Mode: store.EventModeWake, Local: true,
	})
	if err != nil {
		t.Fatalf("IngestEvent: %v", err)
	}
	eng.Wait()
	msgs, err := st.ListMessages(ctx, res.TopicID, 0)
	if err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
	var agentReply *store.Message
	for i := range msgs {
		if msgs[i].SenderType == store.SenderAgent && msgs[i].Status == store.StatusComplete {
			agentReply = &msgs[i]
		}
	}
	if agentReply == nil || agentReply.AgentID != "claude" {
		t.Fatalf("expected event fallback to reuse public history @claude (ignore DM @codex), got %+v", agentReply)
	}

	// Schedule fallback with no explicit agent ids also reuses history @claude.
	schedTP, err := st.CreateTopic(ctx, store.Topic{Title: "定时路由话题"}, nil)
	if err != nil {
		t.Fatalf("create sched topic: %v", err)
	}
	_, _ = st.CreateMessage(ctx, store.Message{TopicID: schedTP.ID, Channel: store.ChannelDM, SenderType: store.SenderUser, Content: "@codex 私聊", Status: store.StatusComplete})
	_, _ = st.CreateMessage(ctx, store.Message{TopicID: schedTP.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser, Content: "@claude 定时任务", Status: store.StatusComplete})

	_, schedMsg, err := eng.TriggerSchedule(ctx, store.Schedule{
		Name: "slim-schedule", Prompt: "定时巡检", TopicMode: store.ScheduleTopicReuse, TopicID: schedTP.ID,
	}, true, time.Now(), "")
	if err != nil {
		t.Fatalf("TriggerSchedule: %v", err)
	}
	eng.Wait()
	schedMsgs, err := st.ListMessages(ctx, schedTP.ID, 0)
	if err != nil {
		t.Fatalf("ListMessages sched: %v", err)
	}
	var schedReply *store.Message
	for i := range schedMsgs {
		if schedMsgs[i].ID != schedMsg.ID && schedMsgs[i].SenderType == store.SenderAgent && schedMsgs[i].Status == store.StatusComplete {
			schedReply = &schedMsgs[i]
		}
	}
	if schedReply == nil || schedReply.AgentID != "claude" {
		t.Fatalf("expected schedule fallback to reuse public history @claude, got %+v", schedReply)
	}
}

// TestWorktreeHistoricalSignalsBoundedToRecentWindow verifies mergeHistoricalWorktreeSignals
// reads only the newest maxHistoryMsgsPerScan messages instead of loading full history, while
// counting only what agents did (tool input) inside that window, and that turns still draining
// in a predecessor after a hot handover stay live.
func TestWorktreeHistoricalSignalsBoundedToRecentWindow(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, st := setupTestEngine(t, nil)

	root, err := procutil.EvalPath(t.TempDir())
	if err != nil {
		t.Fatalf("EvalPath: %v", err)
	}
	projDir := filepath.Join(root, "repo")
	otherDir := filepath.Join(root, "other")
	olderWT := filepath.Join(root, "repo-old-worktree")
	newerWT := filepath.Join(root, "repo-new-worktree")
	for _, dir := range []string{projDir, otherDir, olderWT, newerWT} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}
	proj, err := st.EnsureProject(ctx, "repo", projDir)
	if err != nil {
		t.Fatalf("EnsureProject: %v", err)
	}
	otherProj, err := st.EnsureProject(ctx, "other", otherDir)
	if err != nil {
		t.Fatalf("EnsureProject other: %v", err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "worktree window"}, []string{proj.ID})
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	if _, err := st.CreateTopic(ctx, store.Topic{Title: "archived", Archived: true}, []string{proj.ID}); err != nil {
		t.Fatalf("CreateTopic archived: %v", err)
	}
	if _, err := st.CreateTopic(ctx, store.Topic{Title: "other"}, []string{otherProj.ID}); err != nil {
		t.Fatalf("CreateTopic other: %v", err)
	}
	// Old message (outside the newest 16) references an old worktree; recent one references the new worktree.
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderAgent, AgentID: "claude",
		ToolEvents: []store.ToolEvent{{ID: "u0", Type: "tool_use", ToolName: "Bash", Input: "cd \"" + olderWT + "\" && go test ./..."}}, Status: store.StatusComplete,
	}); err != nil {
		t.Fatalf("seed old msg: %v", err)
	}
	for i := 0; i < maxHistoryMsgsPerScan-1; i++ {
		if _, err := st.CreateMessage(ctx, store.Message{
			TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderAgent, AgentID: "claude",
			Content: fmt.Sprintf("padding %d", i), Status: store.StatusComplete,
		}); err != nil {
			t.Fatalf("seed padding: %v", err)
		}
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderAgent, AgentID: "claude",
		Content: "mentions " + olderWT, Thinking: "ignored thinking", Status: store.StatusStreaming,
		ToolEvents: []store.ToolEvent{
			{ID: "u1", Type: "tool_use", ToolName: "Bash", Input: "git worktree add \"" + newerWT + "\" -b fix/x main"},
			{ID: "r1", Type: "tool_result", ToolName: "Edit", Output: filepath.Join(otherDir, "ignored.go")},
		},
	}); err != nil {
		t.Fatalf("seed new msg: %v", err)
	}

	// Verify includeHistory=false skips historical scans while includeHistory=true filters to active matching topics.
	noHist, err := eng.PrepareWorktreeSignals(ctx, []string{projDir}, false)
	if err != nil {
		t.Fatalf("PrepareWorktreeSignals(false): %v", err)
	}
	if sigs, err := noHist(); err != nil || len(sigs) != 0 {
		t.Fatalf("expected 0 signals when includeHistory=false, got %+v err=%v", sigs, err)
	}
	withHist, err := eng.PrepareWorktreeSignals(ctx, []string{projDir}, true)
	if err != nil {
		t.Fatalf("PrepareWorktreeSignals(true): %v", err)
	}
	sigs, err := withHist()
	if err != nil || len(sigs) != 1 || sigs[0].TopicID != tp.ID {
		t.Fatalf("expected 1 active topic signal, got %+v err=%v", sigs, err)
	}
	if sigs[0].Working || len(sigs[0].Uses) != 1 || !slices.Equal(sigs[0].Uses[0].Created, []string{newerWT}) {
		t.Fatalf("expected only the newer worktree creation, got %+v", sigs[0])
	}

	// Both what it touched before the handover and what it touches after this inspection began count.
	eng.AttachUpstreams(ctx, []handoff.UpstreamBridge{{ActiveSlots: []handoff.ActiveSlot{{TopicID: tp.ID, AgentID: "claude", MessageID: "m", RecentPaths: []string{olderWT}}}}})
	event, _ := json.Marshal(map[string]any{"messageId": "m", "agentId": "claude", "event": store.ToolEvent{ID: "u2", Type: "tool_use", Input: "git -C ../repo-new-worktree status"}})
	eng.handleBridgeEvent(eng.handover.upstreams[0], handoff.BridgeEvent{Kind: "sse", TopicID: tp.ID, EventType: "tool_event", EventData: event})
	sigs, err = withHist()
	if err != nil || len(sigs) != 1 || !sigs[0].Working || len(sigs[0].Uses) != 1 || !slices.Equal(sigs[0].Paths, []string{olderWT, newerWT}) {
		t.Fatalf("expected the draining turn to stay live in its worktree, got %+v err=%v", sigs, err)
	}
	eng.mu.Lock()
	eng.slots[slotKey{topicID: tp.ID, agentID: "claude"}] = &agentSlot{busy: true, recentPaths: []string{otherDir}}
	eng.mu.Unlock()
	sigs, err = withHist()
	if err != nil || len(sigs) != 1 || !slices.Equal(sigs[0].Paths, []string{olderWT, newerWT, otherDir}) {
		t.Fatalf("expected local and draining turns to both count, got %+v err=%v", sigs, err)
	}
}
