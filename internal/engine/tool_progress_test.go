package engine

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestClipToolEventForStorageBoundsJSONInputAndUTF8Output(t *testing.T) {
	t.Parallel()
	// 1. Oversized write_file JSON input stays valid JSON with path preserved and bounded size.
	bigInputObj := map[string]any{
		"Path":    "/repo/web/index.html",
		"Content": strings.Repeat("<div>大型页面内容测试</div>\n", 6000), // ~180 KB
	}
	rawIn, _ := json.Marshal(bigInputObj)
	clippedUse := clipToolEventForStorage(store.ToolEvent{
		ID:       "call-1",
		Type:     "tool_use",
		ToolName: "write_file",
		Input:    string(rawIn),
	})
	if len(clippedUse.Input) > maxPersistedToolInputBytes {
		t.Fatalf("expected clipped input <= %d bytes, got %d", maxPersistedToolInputBytes, len(clippedUse.Input))
	}
	var parsed map[string]any
	if err := json.Unmarshal([]byte(clippedUse.Input), &parsed); err != nil {
		t.Fatalf("clipped JSON input must remain valid JSON: %v", err)
	}
	if parsed["Path"] != "/repo/web/index.html" {
		t.Fatalf("expected Path metadata preserved, got %v", parsed["Path"])
	}
	if contentStr, _ := parsed["Content"].(string); !strings.Contains(contentStr, "truncated") {
		t.Fatalf("expected truncated marker in oversized Content field")
	}

	// 2. Oversized UTF-8 tool_result output retains both head and tail diagnostics cleanly.
	bigOut := "HEADER_START\n" + strings.Repeat("中文命令执行日志行🚀\n", 4000) + "FINAL_ERROR_TAIL"
	clippedRes := clipToolEventForStorage(store.ToolEvent{
		ID:       "call-1",
		Type:     "tool_result",
		ToolName: "run_command",
		Output:   bigOut,
	})
	if len(clippedRes.Output) > maxPersistedToolOutputBytes {
		t.Fatalf("expected clipped output <= %d bytes, got %d", maxPersistedToolOutputBytes, len(clippedRes.Output))
	}
	if !utf8.ValidString(clippedRes.Output) {
		t.Fatalf("clipped output broke UTF-8 boundary")
	}
	if !strings.HasPrefix(clippedRes.Output, "HEADER_START\n") || !strings.HasSuffix(clippedRes.Output, "FINAL_ERROR_TAIL") {
		t.Fatalf("expected both head and tail preserved in clipped output")
	}

	// 3. Thinking events are never truncated.
	bigThink := strings.Repeat("thinking trace ", 3000)
	thinkEv := clipToolEventForStorage(store.ToolEvent{Type: "thinking", Output: bigThink})
	if thinkEv.Output != bigThink {
		t.Fatalf("thinking event must not be truncated")
	}
}

func TestClipToolProgressTailBoundsLinesAndUTF8Bytes(t *testing.T) {
	t.Parallel()
	// 1. Line bound (including trailing newline and CRLF normalization).
	var sb strings.Builder
	for i := 1; i <= 60; i++ {
		fmt.Fprintf(&sb, "line-%02d\r\n", i)
	}
	clipped := clipToolProgressTail(sb.String(), maxToolProgressPreviewBytes, maxToolProgressPreviewLines)
	if strings.Contains(clipped, "\r") {
		t.Fatalf("expected CRLF normalized to LF")
	}
	lines := strings.Split(strings.TrimSuffix(clipped, "\n"), "\n")
	if len(lines) != maxToolProgressPreviewLines {
		t.Fatalf("expected %d lines, got %d", maxToolProgressPreviewLines, len(lines))
	}
	if lines[0] != "line-21" || lines[len(lines)-1] != "line-60" {
		t.Fatalf("unexpected line window: first=%q last=%q", lines[0], lines[len(lines)-1])
	}

	// 2. Byte bound with multi-byte Chinese characters must stay valid UTF-8.
	huge := strings.Repeat("中文日志输出测试🚀", 800)
	byBytes := clipToolProgressTail(huge, 128, 40)
	if len(byBytes) > 128 {
		t.Fatalf("expected <= 128 bytes, got %d", len(byBytes))
	}
	if !utf8.ValidString(byBytes) {
		t.Fatalf("clipped output broke UTF-8 boundary: %q", byBytes)
	}
}

func TestFormatSilentDuration(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 19, 12, 30, 0, 0, time.UTC)
	start := now.Add(-10 * time.Minute)
	ptr := func(v time.Time) *time.Time { return &v }

	cases := []struct {
		last *time.Time
		want string
	}{
		{ptr(now.Add(-119 * time.Second)), ""},
		{ptr(now.Add(-2 * time.Minute)), "已 2m 无新输出"},
		{ptr(now.Add(-26 * time.Minute)), "已 26m 无新输出"},
		{ptr(now.Add(-60 * time.Minute)), "已 1h 无新输出"},
		{ptr(now.Add(-75 * time.Minute)), "已 1h15m 无新输出"},
		{nil, "已 10m 无新输出"},
	}
	for _, tc := range cases {
		if got := FormatSilentDuration(now, start, tc.last, AgentSilentThreshold); got != tc.want {
			t.Fatalf("FormatSilentDuration(%v) = %q, want %q", tc.last, got, tc.want)
		}
	}
}

func TestEngineToolProgressPreviewLastEventAtAndCleanResult(t *testing.T) {
	t.Parallel()
	toolRunning := make(chan struct{})
	releaseProgress := make(chan struct{})
	progressSeen := make(chan struct{})
	releaseFinish := make(chan struct{})

	eng, st := setupTestEngine(t, func(ctx context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-p1"})
		emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "t1", ToolName: "bash", ToolInput: `{"command":"node verify.js"}`})
		close(toolRunning)

		select {
		case <-releaseProgress:
		case <-ctx.Done():
			return
		}
		// Emit oversized cumulative output to verify strict tail clipping.
		var big strings.Builder
		for i := 1; i <= 80; i++ {
			fmt.Fprintf(&big, "output line %02d\n", i)
		}
		emit(runtime.Event{
			Kind:              runtime.EventToolProgress,
			ToolUseID:         "t1",
			ToolName:          "bash",
			ToolOutput:        big.String(),
			ToolOutputReplace: true,
		})
		emit(runtime.Event{
			Kind:             runtime.EventRetry,
			RetryPhase:       "start",
			RetryAttempt:     1,
			RetryMaxAttempts: 3,
			RetryDelayMS:     1000,
			Err:              "rate limit",
		})
		emit(runtime.Event{
			Kind:         runtime.EventRetry,
			RetryPhase:   "end",
			RetryAttempt: 1,
			RetrySuccess: true,
		})
		close(progressSeen)

		select {
		case <-releaseFinish:
		case <-ctx.Done():
			return
		}
		exit0 := 0
		emit(runtime.Event{
			Kind:         runtime.EventToolResult,
			ToolUseID:    "t1",
			ToolName:     "bash",
			ToolOutput:   "final authoritative output",
			ToolStatus:   "ok",
			ToolExitCode: &exit0,
		})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已完成验证。"})
	})

	ctx := context.Background()
	tp := mustTopicTitle(t, st, "工具实时进度流测试")
	topicID := tp.ID

	evCh, unsub := eng.Broker().Subscribe(topicID)
	defer unsub()

	mustPost(t, eng, topicID, "@claude 跑下验证")
	<-toolRunning

	var firstState ActiveAgentState
	waitUntil(t, 3*time.Second, func() bool {
		states := eng.ActiveAgentStates(topicID)
		if st, ok := states["claude"]; ok && st.LastEventAt != nil && strings.Contains(st.Activity, "verify.js") {
			firstState = st
			return true
		}
		return false
	}, "ActiveAgentStates non-nil LastEventAt after EventToolUse")

	time.Sleep(40 * time.Millisecond)
	againStates := eng.ActiveAgentStates(topicID)
	peek1, err := eng.PeekTopic(ctx, topicID, "", "", 5)
	if err != nil {
		t.Fatalf("PeekTopic: %v", err)
	}
	if _, err := eng.ListPeerTopics(ctx, ListPeerTopicsOptions{IncludeCurrent: true}); err != nil {
		t.Fatalf("ListPeerTopics: %v", err)
	}
	if againStates["claude"].LastEventAt == nil || !againStates["claude"].LastEventAt.Equal(*firstState.LastEventAt) {
		t.Fatalf("ActiveAgentStates mutated LastEventAt: before=%v after=%v", firstState.LastEventAt, againStates["claude"].LastEventAt)
	}
	if len(peek1.ActiveAgents) != 1 || peek1.ActiveAgents[0].LastEventAt == nil || !peek1.ActiveAgents[0].LastEventAt.Equal(*firstState.LastEventAt) {
		t.Fatalf("PeekTopic LastEventAt mismatch: %+v", peek1.ActiveAgents)
	}

	close(releaseProgress)
	<-progressSeen

	waitSSE(t, evCh, 3*time.Second, func(ev SSEEvent) bool {
		if ev.Type != "tool_progress" {
			return false
		}
		m, ok := ev.Data.(map[string]any)
		out, _ := m["output"].(string)
		return ok && strings.Contains(out, "output line 80") && !strings.Contains(out, "output line 01")
	}, "tool_progress SSE event")

	statesAfterProgress := eng.ActiveAgentStates(topicID)
	if statesAfterProgress["claude"].LastEventAt == nil || !statesAfterProgress["claude"].LastEventAt.After(*firstState.LastEventAt) {
		t.Fatalf("expected LastEventAt to advance on real CLI progress events: before=%v after=%v", firstState.LastEventAt, statesAfterProgress["claude"].LastEventAt)
	}

	msgsLive := mustMessages(t, st, topicID)
	eng.HydrateStreamingMessages(topicID, msgsLive)
	var liveAgent store.Message
	for _, m := range msgsLive {
		if m.SenderType == store.SenderAgent {
			liveAgent = m
		}
	}
	var foundPreview bool
	for _, te := range liveAgent.ToolEvents {
		if te.Type == "tool_use" && te.ID == "t1" && strings.Contains(te.Output, "output line 80") && !strings.Contains(te.Output, "output line 01") && len(te.Output) <= maxToolProgressPreviewBytes {
			foundPreview = true
		}
	}
	if !foundPreview {
		t.Fatalf("expected hydrated streaming tool_use to carry bounded tail preview, got %+v", liveAgent.ToolEvents)
	}

	close(releaseFinish)
	eng.Wait()

	finalAgent := persistedAgentMessage(t, st, topicID)
	var sawCleanUse, sawFinalResult, sawRetryPair bool
	for _, te := range finalAgent.ToolEvents {
		if te.Type == "tool_use" && te.ID == "t1" {
			if te.Output != "" {
				t.Fatalf("expected transient live preview cleared on final tool_use, got %q", te.Output)
			}
			sawCleanUse = true
		}
		if te.Type == "tool_result" && te.ID == "t1" && te.Output == "final authoritative output" {
			sawFinalResult = true
		}
		if te.Type == "tool_result" && te.ToolName == "自动重试" && te.Status == "ok" {
			sawRetryPair = true
		}
	}
	if !sawCleanUse || !sawFinalResult || !sawRetryPair {
		t.Fatalf("unexpected final toolEvents (cleanUse=%v finalRes=%v retryPair=%v): %+v", sawCleanUse, sawFinalResult, sawRetryPair, finalAgent.ToolEvents)
	}
}

func TestStreamBufferBackfillsLateToolInputWithoutDuplication(t *testing.T) {
	t.Parallel()
	sb := newStreamBuffer("m1", "t1")
	now := time.Now().UTC()

	// Case 1: late input arrives on tool_result -> persisted onto tool_use, stripped from persisted tool_result, preserved on SSE stamped result.
	sb.appendToolEvent(store.ToolEvent{ID: "tc-1", Type: "tool_use", ToolName: "Terminal", Status: "pending", Timestamp: now})
	_, stamped := sb.appendToolEvent(store.ToolEvent{
		ID: "tc-1", Type: "tool_result", ToolName: "echo hi", Input: "echo hi", Output: "hi", Status: "ok", Timestamp: now,
	})
	if stamped.Input != "echo hi" {
		t.Fatalf("expected SSE stamped tool_result to retain late Input, got %+v", stamped)
	}

	// Case 2: late input arrives on tool_progress with empty output -> marks updated and updates tool_use.Input.
	sb.appendToolEvent(store.ToolEvent{ID: "tc-2", Type: "tool_use", ToolName: "Terminal", Status: "pending", Timestamp: now})
	_, nextIn, _, updated := sb.updateToolProgress("tc-2", `{"command":"go test"}`, "", true)
	if !updated || nextIn != `{"command":"go test"}` {
		t.Fatalf("expected progress with late input to update tool_use, updated=%v nextIn=%q", updated, nextIn)
	}

	_, _, evs, _ := sb.snapshot()
	if len(evs) != 3 {
		t.Fatalf("expected 3 events, got %d: %+v", len(evs), evs)
	}
	if evs[0].Type != "tool_use" || evs[0].Input != "echo hi" {
		t.Fatalf("expected persisted tool_use[0] to be backfilled with late input, got %+v", evs[0])
	}
	if evs[1].Type != "tool_result" || evs[1].Input != "" {
		t.Fatalf("expected persisted tool_result[1] not to duplicate input, got %+v", evs[1])
	}
	if evs[2].Type != "tool_use" || evs[2].Input != `{"command":"go test"}` {
		t.Fatalf("expected persisted tool_use[2] to carry late progress input, got %+v", evs[2])
	}
}

func TestEngineToolEvents300LargeCallsBoundedInSQLite(t *testing.T) {
	t.Parallel()
	const totalCalls = 300
	bigIn := strings.Repeat("const payloadLine = '中文工具载荷防膨胀测试🚀';\n", 260)
	bigOut := strings.Repeat("step stdout line 中文诊断输出\n", 320)
	wantThinking := strings.Repeat("深度推理过程必须完整保留在 messages.thinking 列。", 80)
	wantReply := "全部 300 次工具调用已完成并收口。"

	eng, st := setupTestEngine(t, func(ctx context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-300"})
		emit(runtime.Event{Kind: runtime.EventThinkingDelta, Text: wantThinking})
		exit0 := 0
		for i := 0; i < totalCalls; i++ {
			id := fmt.Sprintf("call-%03d", i)
			inBytes, _ := json.Marshal(map[string]any{"Path": fmt.Sprintf("/repo/src/mod_%03d.ts", i), "Content": bigIn})
			emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: id, ToolName: "write_file", ToolInput: string(inBytes)})
			emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: id, ToolName: "write_file", ToolOutput: bigOut, ToolStatus: "ok", ToolExitCode: &exit0})
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: wantReply})
	})

	ctx := context.Background()
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "300次大输出免疫测试"}, nil)
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 执行 300 步工具调用"}); err != nil {
		t.Fatalf("PostUserMessage: %v", err)
	}
	eng.Wait()

	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	var agentMsg store.Message
	for _, m := range msgs {
		if m.SenderType == store.SenderAgent {
			agentMsg = m
		}
	}
	if agentMsg.ID == "" || agentMsg.Content != wantReply || agentMsg.Thinking != wantThinking || len(agentMsg.ToolEvents) == 0 {
		t.Fatalf("unexpected agent msg: id=%q content=%q thinkingLen=%d tools=%d", agentMsg.ID, agentMsg.Content, len(agentMsg.Thinking), len(agentMsg.ToolEvents))
	}
	last := agentMsg.ToolEvents[len(agentMsg.ToolEvents)-1]
	if last.ID != fmt.Sprintf("call-%03d", totalCalls-1) || last.Type != "tool_result" {
		t.Fatalf("expected final tool_result at tail, got %+v", last)
	}

	rawDB, err := sql.Open("sqlite", st.Path())
	if err != nil {
		t.Fatalf("open raw sqlite: %v", err)
	}
	defer rawDB.Close()
	var rawToolEvents string
	if err := rawDB.QueryRowContext(ctx, `SELECT tool_events_json FROM messages WHERE id = ?`, agentMsg.ID).Scan(&rawToolEvents); err != nil {
		t.Fatalf("query raw tool_events_json: %v", err)
	}
	if len(rawToolEvents) > store.MaxPersistedToolEventsBytes || !utf8.ValidString(rawToolEvents) {
		t.Fatalf("persisted tool_events_json invalid: len=%d cap=%d utf8=%v", len(rawToolEvents), store.MaxPersistedToolEventsBytes, utf8.ValidString(rawToolEvents))
	}
}

func TestEngineCompactionProgressLifecycleAndWatchdog(t *testing.T) {
	t.Parallel()

	compacting := make(chan struct{})
	releaseFinish := make(chan struct{})

	eng, st := setupTestEngine(t, func(ctx context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-cmp"})
		emit(runtime.Event{Kind: runtime.EventCompaction, CompactionPhase: "start", CompactionTrigger: "auto", CompactionTokensBefore: 150000})
		close(compacting)

		// Keep emitting compaction progress across multiple stall ticks to verify watchdog reset.
		for i := 0; i < 3; i++ {
			select {
			case <-time.After(35 * time.Millisecond):
				emit(runtime.Event{Kind: runtime.EventCompaction, CompactionPhase: "progress", Text: fmt.Sprintf("chunk %d ", i+1), ToolOutputReplace: false})
			case <-ctx.Done():
				return
			}
		}
		select {
		case <-releaseFinish:
		case <-ctx.Done():
			return
		}
		emit(runtime.Event{
			Kind:                   runtime.EventCompaction,
			CompactionPhase:        "end",
			CompactionTrigger:      "auto",
			CompactionTokensBefore: 150000,
			CompactionTokensAfter:  32000,
			CompactionSuccess:      true,
			Text:                   "保留了核心决策",
			DurationMS:             4200,
		})
		// Standalone end-only compaction (e.g. legacy compact_boundary / thread/compacted)
		emit(runtime.Event{
			Kind:                   runtime.EventCompaction,
			CompactionPhase:        "end",
			CompactionTrigger:      "manual",
			CompactionTokensBefore: 60000,
			CompactionSuccess:      true,
		})
		// Unclosed start auto-closes once model resumes prose output
		emit(runtime.Event{Kind: runtime.EventCompaction, CompactionPhase: "start"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "继续完成任务。"})
	})
	// Tight modelTimeout (90ms): total compaction sleep (~105ms) would stall if compaction events did not reset watchdog.
	eng.SetTurnStallConfigForTest(90*time.Millisecond, 500*time.Millisecond, 200*time.Millisecond, time.Second, 15*time.Millisecond, nil)

	tp := mustTopicTitle(t, st, "上下文压缩感知与看门狗保活")
	mustPost(t, eng, tp.ID, "@claude 继续分析")
	<-compacting

	waitUntil(t, 3*time.Second, func() bool {
		if s, ok := eng.ActiveAgentStates(tp.ID)["claude"]; ok {
			return s.Activity == "正在压缩上下文" && s.LastEventAt != nil
		}
		return false
	}, "active agent activity reflects compaction")

	close(releaseFinish)
	eng.Wait()

	finalMsg := persistedAgentMessage(t, st, tp.ID)
	if finalMsg.Status != store.StatusComplete || !strings.Contains(finalMsg.Content, "继续完成任务") {
		t.Fatalf("unexpected final msg: status=%q err=%q content=%q", finalMsg.Status, finalMsg.ErrorText, finalMsg.Content)
	}
	if finalMsg.Usage != nil && finalMsg.Usage.ToolCalls != 0 {
		t.Fatalf("compaction must not inflate ToolCalls, got %d", finalMsg.Usage.ToolCalls)
	}
	var uses, results []store.ToolEvent
	for _, ev := range finalMsg.ToolEvents {
		if ev.ToolName != compactionStepToolName {
			continue
		}
		if ev.Type == "tool_use" {
			uses = append(uses, ev)
		} else if ev.Type == "tool_result" {
			results = append(results, ev)
		}
	}
	if len(uses) != 3 || len(results) != 3 {
		t.Fatalf("expected 3 paired compaction steps, got uses=%d results=%d: %+v", len(uses), len(results), finalMsg.ToolEvents)
	}
	if results[0].Status != "ok" || results[0].DurationMS != 4200 || !strings.Contains(results[0].Output, "150k → 32k tokens") || !strings.Contains(results[0].Output, "保留了核心决策") {
		t.Fatalf("unexpected first compaction result: %+v", results[0])
	}
	if uses[1].Input != "手动压缩 · 压缩前 60k tokens" || results[1].Status != "ok" {
		t.Fatalf("unexpected standalone end compaction: use=%+v res=%+v", uses[1], results[1])
	}
	if results[2].Status != "ok" || results[2].Output != "压缩完成" {
		t.Fatalf("expected unclosed compaction to auto-close on prose: %+v", results[2])
	}
}
