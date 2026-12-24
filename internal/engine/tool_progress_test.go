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

	recent := now.Add(-119 * time.Second)
	if got := FormatSilentDuration(now, start, &recent, AgentSilentThreshold); got != "" {
		t.Fatalf("expected empty hint below 2m threshold, got %q", got)
	}

	twoMin := now.Add(-2 * time.Minute)
	if got := FormatSilentDuration(now, start, &twoMin, AgentSilentThreshold); got != "已 2m 无新输出" {
		t.Fatalf("expected '已 2m 无新输出', got %q", got)
	}

	twentySix := now.Add(-26 * time.Minute)
	if got := FormatSilentDuration(now, start, &twentySix, AgentSilentThreshold); got != "已 26m 无新输出" {
		t.Fatalf("expected '已 26m 无新输出', got %q", got)
	}

	oneHour := now.Add(-60 * time.Minute)
	if got := FormatSilentDuration(now, start, &oneHour, AgentSilentThreshold); got != "已 1h 无新输出" {
		t.Fatalf("expected '已 1h 无新输出', got %q", got)
	}

	oneHourFifteen := now.Add(-75 * time.Minute)
	if got := FormatSilentDuration(now, start, &oneHourFifteen, AgentSilentThreshold); got != "已 1h15m 无新输出" {
		t.Fatalf("expected '已 1h15m 无新输出', got %q", got)
	}

	// When lastEventAt is nil, falls back to startedAt.
	if got := FormatSilentDuration(now, start, nil, AgentSilentThreshold); got != "已 10m 无新输出" {
		t.Fatalf("expected fallback to startedAt ('已 10m 无新输出'), got %q", got)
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
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "工具实时进度流测试"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	topicID := tp.ID

	evCh, unsub := eng.Broker().Subscribe(topicID)
	defer unsub()

	if _, err := eng.PostUserMessage(ctx, PostInput{
		TopicID: topicID,
		Content: "@claude 跑下验证",
	}); err != nil {
		t.Fatal(err)
	}

	<-toolRunning
	// Wait until ActiveAgentStates reflects the tool_use event.
	deadline := time.Now().Add(3 * time.Second)
	var firstState ActiveAgentState
	for time.Now().Before(deadline) {
		states := eng.ActiveAgentStates(topicID)
		if st, ok := states["claude"]; ok && st.LastEventAt != nil && strings.Contains(st.Activity, "verify.js") {
			firstState = st
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if firstState.LastEventAt == nil {
		t.Fatal("expected ActiveAgentStates to expose non-nil LastEventAt after EventToolUse")
	}

	// Reading snapshots (ActiveAgentStates / PeekTopic / ListPeerTopics) must NEVER mutate LastEventAt.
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

	// Now send tool_progress + retry events and verify LastEventAt advances and hydrated preview is bounded.
	close(releaseProgress)
	<-progressSeen

	var sawToolProgressSSE bool
	waitSSE := time.After(3 * time.Second)
	for !sawToolProgressSSE {
		select {
		case ev := <-evCh:
			if ev.Type == "tool_progress" {
				if m, ok := ev.Data.(map[string]any); ok {
					out, _ := m["output"].(string)
					if strings.Contains(out, "output line 80") && !strings.Contains(out, "output line 01") {
						sawToolProgressSSE = true
					}
				}
			}
		case <-waitSSE:
			t.Fatal("timed out waiting for tool_progress SSE event")
		}
	}

	statesAfterProgress := eng.ActiveAgentStates(topicID)
	if statesAfterProgress["claude"].LastEventAt == nil || !statesAfterProgress["claude"].LastEventAt.After(*firstState.LastEventAt) {
		t.Fatalf("expected LastEventAt to advance on real CLI progress events: before=%v after=%v", firstState.LastEventAt, statesAfterProgress["claude"].LastEventAt)
	}

	// HydrateStreamingMessages must expose the bounded live preview on the running tool_use.
	msgsLive, err := st.ListMessages(ctx, topicID, 0)
	if err != nil {
		t.Fatal(err)
	}
	eng.HydrateStreamingMessages(topicID, msgsLive)
	var liveAgent store.Message
	for _, m := range msgsLive {
		if m.SenderType == store.SenderAgent {
			liveAgent = m
		}
	}
	var foundPreview bool
	for _, te := range liveAgent.ToolEvents {
		if te.Type == "tool_use" && te.ID == "t1" {
			if strings.Contains(te.Output, "output line 80") && !strings.Contains(te.Output, "output line 01") && len(te.Output) <= maxToolProgressPreviewBytes {
				foundPreview = true
			}
		}
	}
	if !foundPreview {
		t.Fatalf("expected hydrated streaming tool_use to carry bounded tail preview, got %+v", liveAgent.ToolEvents)
	}

	// Finish turn and verify transient tool_use preview is cleared while final tool_result is intact.
	close(releaseFinish)
	eng.Wait()

	msgsFinal, err := st.ListMessages(ctx, topicID, 0)
	if err != nil {
		t.Fatal(err)
	}
	var finalAgent store.Message
	for _, m := range msgsFinal {
		if m.SenderType == store.SenderAgent {
			finalAgent = m
		}
	}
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

func TestEngineToolEvents300LargeCallsBoundedInSQLite(t *testing.T) {
	t.Parallel()
	const totalCalls = 300
	bigWriteContent := strings.Repeat("const payloadLine = '中文工具载荷防膨胀测试🚀';\n", 260) // ~13 KB per input
	bigCmdOutput := "RUN_START\n" + strings.Repeat("step stdout line 中文诊断输出\n", 320) + "RUN_END"
	wantThinking := strings.Repeat("深度推理过程必须完整保留在 messages.thinking 列。", 80)
	wantReply := "全部 300 次工具调用已完成并收口。"

	eng, st := setupTestEngine(t, func(ctx context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-300"})
		emit(runtime.Event{Kind: runtime.EventThinkingDelta, Text: wantThinking})
		exit0 := 0
		for i := 0; i < totalCalls; i++ {
			id := fmt.Sprintf("call-%03d", i)
			inBytes, _ := json.Marshal(map[string]any{
				"Path":    fmt.Sprintf("/repo/src/mod_%03d.ts", i),
				"Content": bigWriteContent,
			})
			emit(runtime.Event{
				Kind:      runtime.EventToolUse,
				ToolUseID: id,
				ToolName:  "write_file",
				ToolInput: string(inBytes),
			})
			emit(runtime.Event{
				Kind:         runtime.EventToolResult,
				ToolUseID:    id,
				ToolName:     "write_file",
				ToolOutput:   bigCmdOutput,
				ToolStatus:   "ok",
				ToolExitCode: &exit0,
			})
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: wantReply})
	})

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "300次大输出工具调用免疫测试"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{
		TopicID: tp.ID,
		Content: "@claude 执行 300 步工具调用",
	}); err != nil {
		t.Fatalf("PostUserMessage: %v", err)
	}
	eng.Wait()

	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
	var agentMsg store.Message
	for _, m := range msgs {
		if m.SenderType == store.SenderAgent {
			agentMsg = m
		}
	}
	if agentMsg.ID == "" {
		t.Fatalf("expected persisted agent message")
	}
	if agentMsg.Content != wantReply {
		t.Fatalf("content corrupted: got %q want %q", agentMsg.Content, wantReply)
	}
	if agentMsg.Thinking != wantThinking {
		t.Fatalf("thinking corrupted: len=%d want=%d", len(agentMsg.Thinking), len(wantThinking))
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
	if len(rawToolEvents) > store.MaxPersistedToolEventsBytes {
		t.Fatalf("persisted tool_events_json exceeded budget: got %d bytes > %d bytes", len(rawToolEvents), store.MaxPersistedToolEventsBytes)
	}
	if !utf8.ValidString(rawToolEvents) {
		t.Fatalf("persisted tool_events_json is not valid UTF-8")
	}
	if len(agentMsg.ToolEvents) == 0 {
		t.Fatalf("expected non-empty compacted toolEvents")
	}
	// Verify latest tool call remains intact at the tail.
	last := agentMsg.ToolEvents[len(agentMsg.ToolEvents)-1]
	if last.ID != fmt.Sprintf("call-%03d", totalCalls-1) || last.Type != "tool_result" {
		t.Fatalf("expected final tool_result preserved at tail, got %+v", last)
	}
}
