package runtime

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
)

func TestPiEventParserToolProgressAndAutoRetry(t *testing.T) {
	t.Parallel()
	p := &piEventParser{}
	var events []Event
	emit := func(ev Event) { events = append(events, ev) }

	lines := []string{
		`{"type":"tool_execution_start","toolCallId":"call-1","toolName":"bash","args":{"command":"node verify.js"}}`,
		`{"type":"tool_execution_update","toolCallId":"call-1","toolName":"bash","partialResult":{"content":[{"type":"text","text":"step 1\nstep 2"}]}}`,
		`{"type":"tool_execution_update","toolCallId":"call-1","toolName":"bash","partialResult":{"content":[{"type":"text","text":"step 1\nstep 2\nstep 3"}]}}`,
		`{"type":"tool_execution_end","toolCallId":"call-1","toolName":"bash","result":{"content":[{"type":"text","text":"step 1\nstep 2\nstep 3\ndone"}]},"isError":false}`,
		`{"type":"auto_retry_start","attempt":1,"maxAttempts":3,"delayMs":2000,"errorMessage":"overloaded_error"}`,
		`{"type":"auto_retry_end","attempt":1,"success":true}`,
		`{"type":"auto_retry_start","attempt":2,"maxAttempts":3,"delayMs":4000,"errorMessage":"rate_limit"}`,
		`{"type":"auto_retry_end","attempt":2,"success":false,"finalError":"quota exhausted"}`,
		`{"type":"agent_end"}`,
	}

	var settled bool
	for _, ln := range lines {
		if p.HandleEvent([]byte(ln), emit) {
			settled = true
		}
	}
	if !settled {
		t.Fatal("expected agent_end to mark turn settled")
	}
	if len(events) != 9 {
		t.Fatalf("expected 9 events, got %d: %+v", len(events), events)
	}
	if events[8].Kind != EventError || events[8].Err != "quota exhausted" {
		t.Fatalf("missing final retry failure: %+v", events[8])
	}
	if events[0].Kind != EventToolUse || events[0].ToolUseID != "call-1" || events[0].ToolName != "bash" {
		t.Fatalf("unexpected event[0]: %+v", events[0])
	}
	if events[1].Kind != EventToolProgress || events[1].ToolUseID != "call-1" || !events[1].ToolOutputReplace || events[1].ToolOutput != "step 1\nstep 2" {
		t.Fatalf("unexpected event[1]: %+v", events[1])
	}
	if events[2].Kind != EventToolProgress || events[2].ToolOutput != "step 1\nstep 2\nstep 3" || !events[2].ToolOutputReplace {
		t.Fatalf("unexpected event[2]: %+v", events[2])
	}
	if events[3].Kind != EventToolResult || events[3].ToolStatus != "ok" || events[3].ToolOutput != "step 1\nstep 2\nstep 3\ndone" {
		t.Fatalf("unexpected event[3]: %+v", events[3])
	}
	if events[4].Kind != EventRetry || events[4].RetryPhase != "start" || events[4].RetryAttempt != 1 || events[4].RetryMaxAttempts != 3 || events[4].RetryDelayMS != 2000 || events[4].Err != "overloaded_error" {
		t.Fatalf("unexpected event[4]: %+v", events[4])
	}
	if events[5].Kind != EventRetry || events[5].RetryPhase != "end" || !events[5].RetrySuccess || events[5].RetryAttempt != 1 {
		t.Fatalf("unexpected event[5]: %+v", events[5])
	}
	if events[7].Kind != EventRetry || events[7].RetryPhase != "end" || events[7].RetrySuccess || events[7].Err != "quota exhausted" {
		t.Fatalf("unexpected event[7]: %+v", events[7])
	}
}

func TestACPEventParserToolCallUpdateProgress(t *testing.T) {
	t.Parallel()
	p := &acpEventParser{emittedTools: map[string]string{}}
	var events []Event
	emit := func(ev Event) { events = append(events, ev) }

	updates := []string{
		`{"sessionId":"s1","update":{"sessionUpdate":"tool_call","toolCallId":"tc-1","title":"Run tests","kind":"execute","rawInput":{"cmd":"go test"}}}`,
		`{"sessionId":"s1","update":{"sessionUpdate":"tool_call_update","toolCallId":"tc-1","status":"in_progress","content":[{"type":"text","text":"running pkg A..."}]}}`,
		`{"sessionId":"s1","update":{"sessionUpdate":"tool_call_update","toolCallId":"tc-1","status":"in_progress"}}`,
		`{"sessionId":"s1","update":{"sessionUpdate":"tool_call_update","toolCallId":"tc-1","status":"completed","content":[{"type":"text","text":"PASS"}]}}`,
	}
	for _, u := range updates {
		p.HandleUpdate(json.RawMessage(u), "s1", emit)
	}

	if len(events) != 4 {
		t.Fatalf("expected 4 events (tool_use, 2x tool_progress, tool_result), got %d: %+v", len(events), events)
	}
	if events[1].Kind != EventToolProgress || events[1].ToolUseID != "tc-1" || events[1].ToolOutput != "running pkg A..." || !events[1].ToolOutputReplace {
		t.Fatalf("unexpected first tool_progress: %+v", events[1])
	}
	if events[2].Kind != EventToolProgress || events[2].ToolUseID != "tc-1" || events[2].ToolOutput != "" {
		t.Fatalf("expected status-only tick to emit EventToolProgress, got %+v", events[2])
	}
	if events[3].Kind != EventToolResult || events[3].ToolOutput != "PASS" || events[3].ToolStatus != "ok" {
		t.Fatalf("unexpected tool_result: %+v", events[3])
	}
}

func TestACPEventParserLateToolInputAndTitleBackfill(t *testing.T) {
	t.Parallel()
	p := &acpEventParser{}
	var events []Event
	emit := func(ev Event) { events = append(events, ev) }

	updates := []string{
		// 1. Placeholder title + empty rawInput -> refined title on completed update.
		`{"sessionId":"s1","update":{"sessionUpdate":"tool_call","toolCallId":"tc-title","title":"Terminal","kind":"execute","status":"pending","rawInput":{}}}`,
		`{"sessionId":"s1","update":{"sessionUpdate":"tool_call_update","toolCallId":"tc-title","title":"echo hello-acp","status":"completed","content":[{"type":"content","content":{"type":"text","text":"hello-acp"}}]}}`,
		// 2. Placeholder title + empty rawInput -> failed command with refined title.
		`{"sessionId":"s1","update":{"sessionUpdate":"tool_call","toolCallId":"tc-fail","title":"Terminal","kind":"execute","status":"pending","rawInput":{}}}`,
		`{"sessionId":"s1","update":{"sessionUpdate":"tool_call_update","toolCallId":"tc-fail","title":"exit 1","status":"failed"}}`,
		// 3. Empty rawInput -> late structured rawInput on in_progress update.
		`{"sessionId":"s1","update":{"sessionUpdate":"tool_call","toolCallId":"tc-late","title":"Terminal","kind":"execute","status":"pending","rawInput":{}}}`,
		`{"sessionId":"s1","update":{"sessionUpdate":"tool_call_update","toolCallId":"tc-late","status":"in_progress","rawInput":{"command":"go test ./..."}}}`,
		`{"sessionId":"s1","update":{"sessionUpdate":"tool_call_update","toolCallId":"tc-late","title":"Run done","status":"completed","content":[{"type":"text","text":"ok"}]}}`,
		// 4. Initial real rawInput must not be overwritten by title-only update.
		`{"sessionId":"s1","update":{"sessionUpdate":"tool_call","toolCallId":"tc-keep","title":"Terminal","kind":"execute","rawInput":{"command":"git status"}}}`,
		`{"sessionId":"s1","update":{"sessionUpdate":"tool_call_update","toolCallId":"tc-keep","title":"git status (done)","status":"completed","content":[{"type":"text","text":"clean"}]}}`,
	}
	for _, u := range updates {
		p.HandleUpdate(json.RawMessage(u), "s1", emit)
	}

	if len(events) != 9 {
		t.Fatalf("expected 9 events, got %d: %+v", len(events), events)
	}
	if events[1].Kind != EventToolResult || events[1].ToolInput != "echo hello-acp" || events[1].ToolStatus != "ok" {
		t.Fatalf("expected refined title as late ToolInput on completed result: %+v", events[1])
	}
	if events[3].Kind != EventToolResult || events[3].ToolInput != "exit 1" || events[3].ToolStatus != "error" {
		t.Fatalf("expected refined title as late ToolInput on failed result: %+v", events[3])
	}
	if events[5].Kind != EventToolProgress || events[5].ToolInput != `{"command":"go test ./..."}` {
		t.Fatalf("expected late rawInput on tool_progress: %+v", events[5])
	}
	if events[6].Kind != EventToolResult || events[6].ToolInput != "" {
		t.Fatalf("expected title-only completed update not to overwrite earlier rawInput: %+v", events[6])
	}
	if events[8].Kind != EventToolResult || events[8].ToolInput != "" {
		t.Fatalf("expected title-only update not to overwrite initial rawInput: %+v", events[8])
	}
}

func TestCodexParserToolOutputDeltasAndMCPProgress(t *testing.T) {
	t.Parallel()
	p := &codexAppServerParser{streamedItems: map[string]bool{}}
	var events []Event
	emit := func(ev Event) { events = append(events, ev) }

	p.HandleNotification("item/started", json.RawMessage(`{"item":{"id":"cmd-1","type":"commandExecution","command":"npm test"}}`), emit)
	p.HandleNotification("item/commandExecution/outputDelta", json.RawMessage(`{"itemId":"cmd-1","delta":"line 1\n"}`), emit)
	p.HandleNotification("item/commandExecution/outputDelta", json.RawMessage(`{"itemId":"cmd-1","delta":"line 2\n"}`), emit)
	p.HandleNotification("item/mcpToolCall/progress", json.RawMessage(`{"itemId":"mcp-1","message":"fetching page"}`), emit)
	p.HandleNotification("item/completed", json.RawMessage(`{"item":{"id":"cmd-1","type":"commandExecution","aggregatedOutput":"line 1\nline 2\n","exitCode":0,"status":"completed"}}`), emit)

	if len(events) != 5 {
		t.Fatalf("expected 5 events, got %d: %+v", len(events), events)
	}
	if events[1].Kind != EventToolProgress || events[1].ToolUseID != "cmd-1" || events[1].ToolOutput != "line 1\n" || events[1].ToolOutputReplace {
		t.Fatalf("unexpected codex outputDelta[1]: %+v", events[1])
	}
	if events[2].Kind != EventToolProgress || events[2].ToolOutput != "line 2\n" || events[2].ToolOutputReplace {
		t.Fatalf("unexpected codex outputDelta[2]: %+v", events[2])
	}
	if events[3].Kind != EventToolProgress || events[3].ToolUseID != "mcp-1" || events[3].ToolOutput != "fetching page\n" {
		t.Fatalf("unexpected codex mcp progress: %+v", events[3])
	}
}

func TestClaudeParserToolProgressAndAPIRetry(t *testing.T) {
	t.Parallel()
	p := newClaudeStreamParser()
	var events []Event
	emit := func(ev Event) { events = append(events, ev) }

	p.HandleLine([]byte(`{"type":"assistant","message":{"id":"m1","content":[{"type":"tool_use","id":"tu-1","name":"Bash","input":{"command":"sleep 5"}}]}}`), emit)
	p.HandleLine([]byte(`{"type":"tool_progress","tool_use_id":"tu-1","tool_name":"Bash","output":"working..."}`), emit)
	p.HandleLine([]byte(`{"type":"system","subtype":"api_retry","attempt":1,"max_retries":3,"retry_delay_ms":1500,"error":"529 overloaded"}`), emit)

	if len(events) != 3 {
		t.Fatalf("expected 3 events, got %d: %+v", len(events), events)
	}
	if events[1].Kind != EventToolProgress || events[1].ToolUseID != "tu-1" || events[1].ToolName != "Bash" || events[1].ToolOutput != "working..." {
		t.Fatalf("unexpected claude tool_progress: %+v", events[1])
	}
	if events[2].Kind != EventRetry || events[2].RetryPhase != "start" || events[2].RetryAttempt != 1 || events[2].RetryMaxAttempts != 3 || events[2].RetryDelayMS != 1500 || events[2].Err != "529 overloaded" {
		t.Fatalf("unexpected claude api_retry: %+v", events[2])
	}
}

func TestCompactionParsersAcrossCLIs(t *testing.T) {
	t.Parallel()

	t.Run("claude status, compact_result success/failed, boundary, and subagent isolation", func(t *testing.T) {
		t.Parallel()
		p := newClaudeStreamParser()
		var got []Event
		emit := func(ev Event) { got = append(got, ev) }
		lines := []string{
			`{"type":"assistant","message":{"id":"m0","content":[{"type":"tool_use","id":"sub-1","name":"Agent","input":{"description":"research"}}]}}`,
			// Real modern Claude auto-compaction order: compacting -> status:null + compact_result:success -> compact_boundary (must emit exactly 1 end)
			`{"type":"system","subtype":"status","status":"compacting"}`,
			`{"type":"system","subtype":"compact_progress","description":"Summarizing history"}`,
			`{"type":"system","subtype":"status","status":null,"compact_result":"success"}`,
			`{"type":"system","subtype":"compact_boundary","compact_metadata":{"trigger":"auto","pre_tokens":160000,"post_tokens":34000,"duration_ms":9200}}`,
			// Real modern Claude failed compaction: status:null + compact_result:failed + compact_error (must emit failure)
			`{"type":"system","subtype":"status","status":"compacting"}`,
			`{"type":"system","subtype":"status","status":null,"compact_result":"failed","compact_error":"too_few_groups"}`,
			// Success without subsequent compact_boundary flushes cleanly on next assistant event
			`{"type":"system","subtype":"status","status":"compacting"}`,
			`{"type":"system","subtype":"status","status":null,"compact_result":"success"}`,
			`{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"ok"}]}}`,
			// Subagent compaction stays scoped to parent tool progress
			`{"type":"system","subtype":"status","parent_tool_use_id":"sub-1","status":"compacting"}`,
			`{"type":"system","subtype":"compact_boundary","parent_tool_use_id":"sub-1","compact_metadata":{"trigger":"auto","pre_tokens":99999}}`,
			// Standalone camelCase boundary
			`{"type":"system","subtype":"compact_boundary","compactMetadata":{"trigger":"manual","preTokens":42000}}`,
		}
		for _, ln := range lines {
			p.HandleLine([]byte(ln), emit)
		}
		if len(got) != 11 {
			t.Fatalf("got %d events, want 11: %+v", len(got), got)
		}
		if got[1].Kind != EventCompaction || got[1].CompactionPhase != "start" {
			t.Fatalf("ev[1]=%+v", got[1])
		}
		if got[2].CompactionPhase != "progress" || got[2].Text != "Summarizing history" || !got[2].ToolOutputReplace {
			t.Fatalf("ev[2]=%+v", got[2])
		}
		if got[3].CompactionPhase != "end" || !got[3].CompactionSuccess || got[3].CompactionTrigger != "auto" || got[3].CompactionTokensBefore != 160000 || got[3].CompactionTokensAfter != 34000 || got[3].DurationMS != 9200 {
			t.Fatalf("ev[3]=%+v", got[3])
		}
		if got[4].CompactionPhase != "start" || got[5].CompactionPhase != "end" || got[5].CompactionSuccess || got[5].Err != "too_few_groups" {
			t.Fatalf("failed compaction ev[4..5]=%+v", got[4:6])
		}
		if got[6].CompactionPhase != "start" || got[7].CompactionPhase != "end" || !got[7].CompactionSuccess || got[8].Kind != EventTextDelta || got[8].Text != "ok" {
			t.Fatalf("flushed success compaction ev[6..8]=%+v", got[6:9])
		}
		if got[9].Kind != EventToolProgress || got[9].ToolUseID != "sub-1" || !strings.Contains(got[9].ToolOutput, "正在压缩上下文") {
			t.Fatalf("expected subagent compaction routed to tool progress, got ev[9]=%+v", got[9])
		}
		if got[10].CompactionPhase != "end" || got[10].CompactionTrigger != "manual" || got[10].CompactionTokensBefore != 42000 {
			t.Fatalf("ev[10]=%+v", got[10])
		}
	})

	t.Run("codex contextCompaction item and legacy thread/compacted dedup", func(t *testing.T) {
		t.Parallel()
		p := &codexAppServerParser{}
		var got []Event
		emit := func(ev Event) { got = append(got, ev) }
		p.HandleNotification("item/started", json.RawMessage(`{"item":{"id":"cmp-1","type":"contextCompaction"}}`), emit)
		p.HandleNotification("thread/compacted", json.RawMessage(`{"threadId":"th-1","turnId":"tu-1"}`), emit) // ignored while item active
		p.HandleNotification("item/completed", json.RawMessage(`{"item":{"id":"cmp-1","type":"contextCompaction"}}`), emit)
		p.HandleNotification("thread/compacted", json.RawMessage(`{"threadId":"th-1","turnId":"tu-1"}`), emit) // deduped after item completed
		p.HandleNotification("turn/completed", json.RawMessage(`{"turn":{"status":"completed"}}`), emit)
		p.HandleNotification("thread/compacted", json.RawMessage(`{"threadId":"th-1","turnId":"tu-2"}`), emit) // standalone legacy notification
		if len(got) != 3 {
			t.Fatalf("got %d events, want 3: %+v", len(got), got)
		}
		if got[0].CompactionPhase != "start" || got[1].CompactionPhase != "end" || !got[1].CompactionSuccess || got[2].CompactionPhase != "end" || !got[2].CompactionSuccess {
			t.Fatalf("unexpected codex compaction events: %+v", got)
		}
	})

	t.Run("pi modern agent_end(willRetry=false) waits for compaction and agent_settled", func(t *testing.T) {
		t.Parallel()
		p := &piEventParser{expectSettled: true}
		var got []Event
		emit := func(ev Event) { got = append(got, ev) }
		lines := []string{
			`{"type":"message_end","message":{"role":"assistant","stopReason":"error","errorMessage":"context length exceeded"}}`,
			`{"type":"agent_end","willRetry":false}`,
			`{"type":"compaction_start","reason":"overflow"}`,
			`{"type":"compaction_end","reason":"overflow","result":{"summary":"Kept key decisions","tokensBefore":180000,"estimatedTokensAfter":36000},"aborted":false,"willRetry":true}`,
			`{"type":"message_end","message":{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"recovered"}]}}`,
			`{"type":"agent_end","willRetry":false}`,
			`{"type":"compaction_end","reason":"manual","aborted":true,"willRetry":false}`,
			`{"type":"compaction_end","reason":"threshold","aborted":false,"willRetry":false,"errorMessage":"summarizer failed"}`,
			`{"type":"agent_settled"}`,
		}
		settledAt := -1
		for i, ln := range lines {
			if p.HandleEvent([]byte(ln), emit) {
				settledAt = i
				break
			}
		}
		if settledAt != len(lines)-1 {
			t.Fatalf("settledAt=%d, want %d (must not stop on agent_end before compaction/agent_settled)", settledAt, len(lines)-1)
		}
		if len(got) != 5 {
			t.Fatalf("got %d events (pendingErr cleared on overflow recovery), want 5: %+v", len(got), got)
		}
		if got[0].CompactionPhase != "start" || got[0].CompactionTrigger != "overflow" {
			t.Fatalf("ev[0]=%+v", got[0])
		}
		if got[1].CompactionPhase != "end" || !got[1].CompactionSuccess || got[1].CompactionTokensBefore != 180000 || got[1].CompactionTokensAfter != 36000 || got[1].Text != "Kept key decisions" {
			t.Fatalf("ev[1]=%+v", got[1])
		}
		if got[2].Kind != EventTextDelta || got[2].Text != "recovered" {
			t.Fatalf("ev[2]=%+v", got[2])
		}
		if got[3].CompactionSuccess || got[3].Err != "压缩已取消" {
			t.Fatalf("ev[3]=%+v", got[3])
		}
		if got[4].CompactionSuccess || got[4].Err != "summarizer failed" {
			t.Fatalf("ev[4]=%+v", got[4])
		}
	})

	t.Run("acp standard compaction_update, opencode meta fallback, and grok auto_compact", func(t *testing.T) {
		t.Parallel()
		p := &acpEventParser{}
		var got []Event
		emit := func(ev Event) { got = append(got, ev) }
		updates := []string{
			// Standard ACP (OpenCode / Devin / DSH bridge)
			`{"sessionId":"s1","update":{"sessionUpdate":"compaction_update","compactionId":"c1","status":"in_progress"}}`,
			`{"sessionId":"s1","update":{"sessionUpdate":"compaction_summary_chunk","compactionId":"c1","content":{"type":"text","text":"part 1 "}}}`,
			`{"sessionId":"s1","update":{"sessionUpdate":"compaction_update","compactionId":"c1","status":"completed","summary":[{"type":"text","text":"Summary text"}],"_meta":{"tokensBefore":95000}}}`,
			// OpenCode session_info_update fallback
			`{"sessionId":"s1","update":{"sessionUpdate":"session_info_update","_meta":{"opencode/compaction":{"status":"started","reason":"auto"}}}}`,
			`{"sessionId":"s1","update":{"sessionUpdate":"session_info_update","_meta":{"opencode/compaction":{"status":"failed","reason":"auto","error":{"type":"aborted","message":"cancelled"}}}}}`,
			// Grok x.ai/session_notification shapes + cross-session filtering
			`{"session_id":"other","update":{"sessionUpdate":"auto_compact_started","tokens_used":99999}}`,
			`{"sessionId":"s1","update":{"sessionUpdate":"auto_compact_started","tokens_used":120000,"reason":"threshold"}}`,
			`{"sessionId":"s1","update":{"sessionUpdate":"auto_compact_completed","tokens_before":120000,"tokens_after":28000,"elapsed_ms":5100,"summary_preview":"Compacted thread"}}`,
			`{"sessionId":"s1","update":{"sessionUpdate":"auto_compact_failed","error":"upstream 503"}}`,
			`{"sessionId":"s1","sessionUpdate":"auto_compact_cancelled","reason":"user aborted"}`,
		}
		for _, u := range updates {
			p.HandleUpdate(json.RawMessage(u), "s1", emit)
		}
		if len(got) != 9 {
			t.Fatalf("got %d events, want 9: %+v", len(got), got)
		}
		if got[0].CompactionPhase != "start" || got[1].CompactionPhase != "progress" || got[1].Text != "part 1 " || got[1].ToolOutputReplace {
			t.Fatalf("standard start/progress mismatch: %+v", got[:2])
		}
		if got[2].CompactionPhase != "end" || !got[2].CompactionSuccess || got[2].Text != "Summary text" || got[2].CompactionTokensBefore != 95000 {
			t.Fatalf("standard end mismatch: %+v", got[2])
		}
		if got[3].CompactionPhase != "start" || got[3].CompactionTrigger != "auto" || got[4].CompactionSuccess || got[4].Err != "压缩已取消" {
			t.Fatalf("opencode meta fallback mismatch: %+v", got[3:5])
		}
		if got[5].CompactionPhase != "start" || got[5].CompactionTokensBefore != 120000 || got[6].CompactionTokensAfter != 28000 || got[6].DurationMS != 5100 || got[6].Text != "Compacted thread" {
			t.Fatalf("grok compact mismatch: %+v", got[5:7])
		}
		if got[7].CompactionSuccess || got[7].Err != "upstream 503" {
			t.Fatalf("grok failed mismatch: %+v", got[7])
		}
		if got[8].CompactionPhase != "end" || got[8].CompactionSuccess || got[8].Err != "user aborted" {
			t.Fatalf("flat grok cancelled mismatch: %+v", got[8])
		}
	})

	t.Run("acp session handler forwards _x.ai/session_notification only when ready", func(t *testing.T) {
		t.Parallel()
		var got []Event
		sess := &acpRunSession{
			ctx:             context.Background(),
			activeSessionID: "s1",
			parser:          &acpEventParser{},
			handle:          &acpRunHandle{emit: func(ev Event) { got = append(got, ev) }},
		}
		h := sess.jsonrpcHandlers()
		startFrame := json.RawMessage(`{"sessionId":"s1","update":{"sessionUpdate":"auto_compact_started","tokens_used":80000}}`)
		endFrame := json.RawMessage(`{"sessionId":"s1","update":{"sessionUpdate":"auto_compact_completed","tokens_before":80000,"tokens_after":20000}}`)
		otherFrame := json.RawMessage(`{"sessionId":"other","update":{"sessionUpdate":"auto_compact_started","tokens_used":90000}}`)
		h.OnNotification("_x.ai/session_notification", startFrame) // ignored before readyForUpdates
		if len(got) != 0 {
			t.Fatalf("expected replay notification before ready to be ignored, got %+v", got)
		}
		sess.readyForUpdates.Store(true)
		h.OnNotification("_x.ai/session_notification", startFrame)
		h.OnNotification("_x.ai/session_notification", otherFrame) // filtered by sessionId
		h.OnNotification("x.ai/session_notification", endFrame)    // legacy alias still accepted
		h.OnNotification("other/custom_notification", startFrame)
		if len(got) != 2 || got[0].CompactionPhase != "start" || got[0].CompactionTokensBefore != 80000 || got[1].CompactionPhase != "end" || !got[1].CompactionSuccess || got[1].CompactionTokensAfter != 20000 {
			t.Fatalf("unexpected forwarded events: %+v", got)
		}
	})
}
