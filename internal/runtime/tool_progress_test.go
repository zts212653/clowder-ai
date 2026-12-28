package runtime

import (
	"encoding/json"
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
