package runtime

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"
	"time"
)

func TestClaudeStreamParser(t *testing.T) {
	t.Parallel()
	p := &claudeStreamParser{streamedMsgIDs: map[string]bool{}}
	var events []Event
	emit := func(e Event) { events = append(events, e) }

	lines := []string{
		`{"type":"system","subtype":"init","session_id":"sess-abc"}`,
		`{"type":"stream_event","event":{"type":"message_start","message":{"id":"msg-1"}}}`,
		`{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"plan"}}}`,
		`{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello "}}}`,
		`{"type":"assistant","message":{"id":"msg-1","content":[{"type":"text","text":"Hello "},{"type":"tool_use","id":"tu-1","name":"Bash","input":{"cmd":"ls"}}]}}`,
		`{"type":"result","subtype":"success","is_error":false,"total_cost_usd":0.01,"usage":{"input_tokens":10,"cache_read_input_tokens":5,"output_tokens":3}}`,
	}
	var sawResult bool
	for _, l := range lines {
		if p.HandleLine([]byte(l), emit) {
			sawResult = true
		}
	}

	if !sawResult {
		t.Fatalf("expected result line to return true")
	}
	// Expect: SessionInit, ThinkingDelta, TextDelta (only once, not duplicated by assistant), ToolUse, Usage.
	if len(events) != 5 {
		t.Fatalf("expected 5 events, got %d: %+v", len(events), events)
	}
	if events[0].Kind != EventSessionInit || events[0].SessionID != "sess-abc" {
		t.Fatalf("unexpected event[0]: %+v", events[0])
	}
	if events[1].Kind != EventThinkingDelta || events[1].Text != "plan" {
		t.Fatalf("unexpected event[1]: %+v", events[1])
	}
	if events[2].Kind != EventTextDelta || events[2].Text != "Hello " {
		t.Fatalf("unexpected event[2]: %+v", events[2])
	}
	if events[3].Kind != EventToolUse || events[3].ToolName != "Bash" {
		t.Fatalf("unexpected event[3]: %+v", events[3])
	}
	if events[4].Kind != EventUsage || events[4].InputTokens != 10 || events[4].CacheReadTokens != 5 || events[4].OutputTokens != 3 {
		t.Fatalf("unexpected event[4]: %+v", events[4])
	}
}

func TestCodexAppServerParser(t *testing.T) {
	t.Parallel()
	p := &codexAppServerParser{streamedItems: map[string]bool{}}
	var events []Event
	emit := func(e Event) { events = append(events, e) }

	type notif struct {
		method string
		params string
	}
	notifs := []notif{
		{"thread/started", `{"thread":{"id":"th-99"}}`},
		{"item/started", `{"item":{"id":"c1","type":"commandExecution","command":"go test ./..."}}`},
		{"item/completed", `{"item":{"id":"c1","type":"commandExecution","aggregatedOutput":"ok","exitCode":0,"status":"completed"}}`},
		{"item/agentMessage/delta", `{"itemId":"m1","delta":"First "}`},
		{"item/agentMessage/delta", `{"itemId":"m1","delta":"para"}`},
		{"item/completed", `{"item":{"id":"m1","type":"agentMessage","text":"First para"}}`},
		{"item/completed", `{"item":{"id":"m2","type":"agentMessage","text":"Second para"}}`},
		{"error", `{"message":"Reconnecting... 1/3"}`},
		{"thread/tokenUsage/updated", `{"tokenUsage":{"last":{"inputTokens":100,"cachedInputTokens":20,"outputTokens":40}}}`},
		{"turn/completed", `{"turn":{"id":"turn-1","status":"completed"}}`},
	}

	var done bool
	for _, n := range notifs {
		if p.HandleNotification(n.method, json.RawMessage(n.params), emit) {
			done = true
		}
	}

	if !done {
		t.Fatalf("expected turn/completed to signal done")
	}
	// SessionInit, ToolUse, ToolResult, TextDelta("First "), TextDelta("para"), TextDelta("\n\nSecond para"), Retry(Reconnecting), Usage.
	if len(events) != 8 {
		t.Fatalf("expected 8 events (deduped streamed m1 & reconnect mapped to EventRetry), got %d: %+v", len(events), events)
	}
	if events[0].SessionID != "th-99" {
		t.Fatalf("unexpected session init: %+v", events[0])
	}
	if events[2].Kind != EventToolResult || events[2].ToolStatus != "ok" {
		t.Fatalf("unexpected tool result: %+v", events[2])
	}
	if events[5].Text != "\n\nSecond para" {
		t.Fatalf("expected paragraph separator, got %q", events[5].Text)
	}
	if events[6].Kind != EventRetry || events[6].RetryPhase != "start" || events[6].Text != "Reconnecting... 1/3" {
		t.Fatalf("expected reconnect mapped to EventRetry, got %+v", events[6])
	}
	if events[7].InputTokens != 80 || events[7].CacheReadTokens != 20 || events[7].OutputTokens != 40 {
		t.Fatalf("unexpected usage: %+v", events[7])
	}
}

func TestMockRunnerSteerAndUnsupported(t *testing.T) {
	t.Parallel()
	// 1. Static handler returns ErrSteerUnsupported.
	m1 := NewMockRunner()
	m1.Handler = func(ctx context.Context, req RunRequest, emit func(Event)) {
		emit(Event{Kind: EventTextDelta, Text: "plain"})
	}
	h1, err := m1.Run(context.Background(), RunRequest{AgentID: "a1"})
	if err != nil {
		t.Fatalf("run m1: %v", err)
	}
	if err := h1.Steer(context.Background(), "hello"); !errors.Is(err, ErrSteerUnsupported) {
		t.Fatalf("expected ErrSteerUnsupported, got %v", err)
	}
	for range h1.Events() {
	}

	// 2. SteerHandler receives mid-turn injected message.
	m2 := NewMockRunner()
	ready := make(chan struct{})
	m2.SteerHandler = func(ctx context.Context, req RunRequest, steerCh <-chan string, emit func(Event)) {
		close(ready)
		select {
		case msg := <-steerCh:
			emit(Event{Kind: EventTextDelta, Text: "got:" + msg})
		case <-time.After(2 * time.Second):
			emit(Event{Kind: EventError, Err: "timeout"})
		}
	}
	h2, err := m2.Run(context.Background(), RunRequest{AgentID: "a2"})
	if err != nil {
		t.Fatalf("run m2: %v", err)
	}
	<-ready
	if err := h2.Steer(context.Background(), "switch-to-omega"); err != nil {
		t.Fatalf("steer m2: %v", err)
	}
	var got string
	for ev := range h2.Events() {
		if ev.Kind == EventTextDelta {
			got += ev.Text
		}
	}
	if got != "got:switch-to-omega" {
		t.Fatalf("unexpected steered output: %q", got)
	}
}

func TestBuildClaudeArgsWithAdditionalDirs(t *testing.T) {
	t.Parallel()
	args := buildClaudeArgs(RunRequest{
		Model:           "claude-opus-4-6",
		ReasoningEffort: "xhigh",
		AdditionalDirs:  []string{"/tmp/ref-a", " ", "/tmp/ref-b"},
	}, "/tmp/sys.md")

	var addDirs []string
	var effort string
	for i := 0; i < len(args)-1; i++ {
		if args[i] == "--add-dir" {
			addDirs = append(addDirs, args[i+1])
		}
		if args[i] == "--effort" {
			effort = args[i+1]
		}
	}
	if len(addDirs) != 2 || addDirs[0] != "/tmp/ref-a" || addDirs[1] != "/tmp/ref-b" {
		t.Fatalf("expected two --add-dir flags, got %v (full args: %v)", addDirs, args)
	}
	if effort != "xhigh" {
		t.Fatalf("expected --effort xhigh, got %q (full args: %v)", effort, args)
	}

	plainArgs := buildClaudeArgs(RunRequest{Model: "claude-opus-4-6"}, "")
	for _, a := range plainArgs {
		if a == "--effort" {
			t.Fatalf("expected no --effort when ReasoningEffort is empty, got %v", plainArgs)
		}
	}
}

func TestBuildAntigravityArgs(t *testing.T) {
	t.Parallel()
	args := buildAntigravityArgs(RunRequest{
		Model:           "gemini-4-neon-high",
		ReasoningEffort: "xhigh",
		SessionID:       "sess-1",
		AdditionalDirs:  []string{"/tmp/extra"},
	})
	want := []string{
		"acp",
		"--dangerously-skip-permissions",
		"--add-dir", "/tmp/extra",
	}
	if len(args) != len(want) {
		t.Fatalf("unexpected antigravity args: got %v, want %v", args, want)
	}
	for i := range want {
		if args[i] != want[i] {
			t.Fatalf("arg[%d] = %q, want %q", i, args[i], want[i])
		}
	}

	defaultArgs := buildAntigravityArgs(RunRequest{})
	if len(defaultArgs) != 2 || defaultArgs[0] != "acp" || defaultArgs[1] != "--dangerously-skip-permissions" {
		t.Fatalf("unexpected default antigravity args: got %v", defaultArgs)
	}
}

func TestDevinACPRunnerWithSteerAndUsage(t *testing.T) {
	t.Parallel()
	if goruntime.GOOS == "windows" {
		t.Skip("shell script fixture requires POSIX sh")
	}
	tmp := t.TempDir()
	fakeDevin := filepath.Join(tmp, "fake-devin")
	script := `#!/usr/bin/env python3
import sys, json

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    mid = msg.get("id")
    method = msg.get("method", "")
    params = msg.get("params") or {}
    if method == "initialize":
        resp = {
            "jsonrpc": "2.0", "id": mid,
            "result": {
                "protocolVersion": 1,
                "agentCapabilities": {
                    "loadSession": True,
                    "_meta": {"cognition.ai/midTurnPrompts": True},
                },
            },
        }
        print(json.dumps(resp), flush=True)
    elif method == "session/new":
        resp = {
            "jsonrpc": "2.0", "id": mid,
            "result": {
                "sessionId": "devin-sess-1",
                "configOptions": [
                    {"id": "mode", "category": "mode", "currentValue": "accept-edits"},
                    {"id": "model", "category": "model", "currentValue": "swe-2-high"},
                ],
            },
        }
        print(json.dumps(resp), flush=True)
    elif method == "session/set_config_option":
        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"ok": True}}), flush=True)
    elif method == "session/prompt":
        txt = params["prompt"][0]["text"]
        if "FIRST" in txt:
            # Emit partial text and wait for mid-turn steer prompt on stdin before finishing.
            print(json.dumps({
                "jsonrpc": "2.0", "method": "session/update",
                "params": {"sessionId": "devin-sess-1", "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "part1 "}}},
            }), flush=True)
            # Read next line which should be the mid-turn steer request.
            steer_line = sys.stdin.readline()
            steer_msg = json.loads(steer_line)
            steer_txt = steer_msg["params"]["prompt"][0]["text"]
            print(json.dumps({
                "jsonrpc": "2.0", "method": "session/update",
                "params": {"sessionId": "devin-sess-1", "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "steered:" + steer_txt}}},
            }), flush=True)
            # Subagent usage should be ignored; root usage should be emitted.
            print(json.dumps({
                "jsonrpc": "2.0", "method": "session/update",
                "params": {"sessionId": "devin-sess-1", "update": {"sessionUpdate": "usage_update", "used": 999, "_meta": {"cognition.ai/inputTokens": 900, "cognition.ai/outputTokens": 99, "cognition.ai/subagent_context": {"parentAgentId": "root"}}}},
            }), flush=True)
            print(json.dumps({
                "jsonrpc": "2.0", "id": mid,
                "result": {"stopReason": "end_turn", "usage": {"inputTokens": 1200, "outputTokens": 45}},
            }), flush=True)
            print(json.dumps({
                "jsonrpc": "2.0", "id": steer_msg["id"],
                "result": {"stopReason": "end_turn"},
            }), flush=True)
`
	if err := os.WriteFile(fakeDevin, []byte(script), 0o755); err != nil {
		t.Fatalf("write fake devin: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	runner := &DevinRunner{Binary: fakeDevin}
	handle, err := runner.Run(ctx, RunRequest{
		Prompt: "FIRST prompt",
		Model:  "devin-default", // legacy placeholder should be stripped
		Cwd:    tmp,
	})
	if err != nil {
		t.Fatalf("DevinRunner.Run: %v", err)
	}

	var gotSession, gotModel, textOut string
	var gotIn, gotOut int
	steered := false
	for ev := range handle.Events() {
		switch ev.Kind {
		case EventSessionInit:
			gotSession = ev.SessionID
			gotModel = ev.Model
		case EventTextDelta:
			textOut += ev.Text
			if !steered && strings.Contains(textOut, "part1") {
				steered = true
				if err := handle.Steer(ctx, "pivot-now"); err != nil {
					t.Fatalf("Steer failed: %v", err)
				}
			}
		case EventUsage:
			gotIn = ev.InputTokens
			gotOut = ev.OutputTokens
		case EventError:
			t.Fatalf("unexpected error event: %s", ev.Err)
		}
	}
	if gotSession != "devin-sess-1" {
		t.Fatalf("expected session devin-sess-1, got %q", gotSession)
	}
	if gotModel != "swe-2-high" {
		t.Fatalf("expected resolved model swe-2-high (with devin-default stripped), got %q", gotModel)
	}
	if !strings.Contains(textOut, "part1 ") || !strings.Contains(textOut, "steered:pivot-now") {
		t.Fatalf("expected steered text output, got %q", textOut)
	}
	if gotIn != 1200 || gotOut != 45 {
		t.Fatalf("expected usage 1200/45 (ignoring subagent usage), got %d/%d", gotIn, gotOut)
	}
}

func TestSanitizeEnvEnsuresLoopbackNoProxy(t *testing.T) {
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:7890")
	t.Setenv("NO_PROXY", "corp.internal")
	if goruntime.GOOS != "windows" {
		// On Windows env vars are case-insensitive, so setting no_proxy="" would clobber NO_PROXY.
		t.Setenv("no_proxy", "")
	}

	env := sanitizeEnv("", nil, nil)
	var gotNoProxy string
	for _, kv := range env {
		if k, v, ok := strings.Cut(kv, "="); ok && k == "NO_PROXY" {
			gotNoProxy = v
		}
	}
	for _, want := range []string{"corp.internal", "localhost", "127.0.0.1", "::1"} {
		if !strings.Contains(gotNoProxy, want) {
			t.Fatalf("expected NO_PROXY to contain %q, got %q", want, gotNoProxy)
		}
	}
}

func TestSanitizeEnvPrependsClowderBinDirToPath(t *testing.T) {
	t.Parallel()
	findEnv := func(env []string, key string, fold bool) (string, string, int) {
		count := 0
		var foundK, foundV string
		for _, kv := range env {
			k, v, ok := strings.Cut(kv, "=")
			if !ok {
				continue
			}
			match := k == key
			if fold {
				match = strings.EqualFold(k, key)
			}
			if match {
				count++
				foundK, foundV = k, v
			}
		}
		return foundK, foundV, count
	}

	// 1. Unix: prepends bundled app bin dir when missing from PATH.
	env := sanitizeEnvForOS(
		[]string{"PATH=/usr/bin:/bin"},
		"",
		nil,
		map[string]string{"CLOWDER_BIN": "/Applications/Clowder.app/Contents/Resources/bin/clowder"},
		"darwin",
	)
	if _, got, cnt := findEnv(env, "PATH", false); cnt != 1 || got != "/Applications/Clowder.app/Contents/Resources/bin:/usr/bin:/bin" {
		t.Fatalf("unexpected darwin PATH (cnt=%d): %q", cnt, got)
	}

	// 2. Unix: deduplicates when already present with trailing slash.
	env = sanitizeEnvForOS(
		[]string{"PATH=/Users/alice/.local/bin/:/usr/bin"},
		"",
		nil,
		map[string]string{"CLOWDER_BIN": "/Users/alice/.local/bin/clowder"},
		"darwin",
	)
	if _, got, cnt := findEnv(env, "PATH", false); cnt != 1 || got != "/Users/alice/.local/bin/:/usr/bin" {
		t.Fatalf("expected existing PATH unchanged (cnt=%d), got %q", cnt, got)
	}

	// 3. Unix: bare or relative CLOWDER_BIN never injects "." into PATH.
	for _, rel := range []string{"clowder", "./clowder", "bin/clowder", ""} {
		env = sanitizeEnvForOS(
			[]string{"PATH=/usr/bin:/bin"},
			"",
			nil,
			map[string]string{"CLOWDER_BIN": rel},
			"linux",
		)
		if _, got, _ := findEnv(env, "PATH", false); got != "/usr/bin:/bin" {
			t.Fatalf("relative/bare CLOWDER_BIN %q should not modify PATH, got %q", rel, got)
		}
	}

	// 4. Unix: creates PATH if absent.
	env = sanitizeEnvForOS(
		nil,
		"",
		nil,
		map[string]string{"CLOWDER_BIN": "/opt/clowder/bin/clowder"},
		"linux",
	)
	if _, got, cnt := findEnv(env, "PATH", false); cnt != 1 || got != "/opt/clowder/bin" {
		t.Fatalf("expected new PATH=/opt/clowder/bin (cnt=%d), got %q", cnt, got)
	}

	// 5. Windows: preserves original Path key casing, uses ';', normalizes '/' -> '\'.
	env = sanitizeEnvForOS(
		[]string{`Path=C:\Windows\System32`},
		"",
		nil,
		map[string]string{"CLOWDER_BIN": `C:/Program Files/Clowder/clowder.exe`},
		"windows",
	)
	if key, got, cnt := findEnv(env, "PATH", true); cnt != 1 || key != "Path" || got != `C:\Program Files\Clowder;C:\Windows\System32` {
		t.Fatalf("unexpected windows Path (cnt=%d, key=%q): %q", cnt, key, got)
	}

	// 6. Windows: case-insensitive, quoted, trailing-backslash deduplication.
	env = sanitizeEnvForOS(
		[]string{`Path=C:\Windows\System32;"c:\program files\clowder\"`},
		"",
		nil,
		map[string]string{"CLOWDER_BIN": `C:\Program Files\Clowder\clowder.exe`},
		"windows",
	)
	if _, got, cnt := findEnv(env, "PATH", true); cnt != 1 || got != `C:\Windows\System32;"c:\program files\clowder\"` {
		t.Fatalf("expected windows Path unchanged on case-insensitive match (cnt=%d), got %q", cnt, got)
	}

	// 7. Windows: bare clowder.exe does not touch Path.
	env = sanitizeEnvForOS(
		[]string{`Path=C:\Windows\System32`},
		"",
		nil,
		map[string]string{"CLOWDER_BIN": `clowder.exe`},
		"windows",
	)
	if _, got, cnt := findEnv(env, "PATH", true); cnt != 1 || got != `C:\Windows\System32` {
		t.Fatalf("bare windows CLOWDER_BIN should not modify Path (cnt=%d), got %q", cnt, got)
	}
}

func TestResolveCLIBinaryPreferredDirs(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("executable bit test requires POSIX")
	}
	dir := t.TempDir()
	bin := filepath.Join(dir, "grok")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GROK_BIN_DIR", dir)
	got, ok := ResolveCLIBinary("grok")
	if !ok || got != bin {
		t.Fatalf("expected GROK_BIN_DIR binary %q, got ok=%v path=%q", bin, ok, got)
	}
}

func TestClaudeStreamParserRateLimitObserver(t *testing.T) {
	var seen []ClaudeRateLimitInfo
	SetClaudeRateLimitObserver(func(context.Context) func(ClaudeRateLimitInfo) {
		return func(info ClaudeRateLimitInfo) {
			seen = append(seen, info)
		}
	})
	t.Cleanup(func() { SetClaudeRateLimitObserver(nil) })

	p := newClaudeStreamParser()
	p.onRateLimit = bindClaudeRateLimit(context.Background())
	line := []byte(`{"type":"rate_limit_event","rate_limit_info":{"rateLimitType":"five_hour","utilization":0.34,"resetsAt":1790000000,"status":"allowed","isUsingOverage":false}}`)
	p.HandleLine(line, func(Event) {})
	if len(seen) != 1 || seen[0].RateLimitType != "five_hour" || seen[0].Utilization != 0.34 || seen[0].ResetsAt != 1790000000 {
		t.Fatalf("unexpected rate limit observation: %+v", seen)
	}
	// Real claude 2.1.358 "allowed" frame: names the window but omits utilization, which must not read as 0%.
	line = []byte(`{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1799222400,"rateLimitType":"seven_day","overageStatus":"rejected","isUsingOverage":false,"unifiedWindows":{"seven_day":{"utilization":0.03,"resetsAt":1799222400,"status":"allowed"}}}}`)
	p.HandleLine(line, func(Event) {})
	if len(seen) != 2 || seen[1].RateLimitType != "" || seen[1].IsUsingOverage == nil {
		t.Fatalf("frame without utilization must not report a window: %+v", seen)
	}
	p.HandleLine([]byte(`{"type":"rate_limit_event","rate_limit_info":{"rateLimitType":"five_hour","utilization":0}}`), func(Event) {})
	if len(seen) != 3 || seen[2].RateLimitType != "five_hour" || seen[2].Utilization != 0 {
		t.Fatalf("explicit 0 is a real reading: %+v", seen)
	}
}

func TestMarshalClaudeUserFrameWithImageAttachments(t *testing.T) {
	t.Parallel()
	tmp := t.TempDir()
	pngPath := filepath.Join(tmp, "shot.png")
	rawPNG, _ := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")
	if err := os.WriteFile(pngPath, rawPNG, 0o600); err != nil {
		t.Fatalf("write png: %v", err)
	}
	svgPath := filepath.Join(tmp, "icon.svg")
	_ = os.WriteFile(svgPath, []byte("<svg></svg>"), 0o600)

	// 1. Plain text without attachments stays a string content
	plainFrame, err := marshalClaudeUserFrameWithUUID("", "hello", nil)
	if err != nil {
		t.Fatalf("marshal plain: %v", err)
	}
	var plainOut struct {
		Message struct {
			Content any `json:"content"`
		} `json:"message"`
	}
	_ = json.Unmarshal(plainFrame, &plainOut)
	if s, ok := plainOut.Message.Content.(string); !ok || s != "hello" {
		t.Fatalf("expected string content, got %#v", plainOut.Message.Content)
	}

	// 2. Supported PNG produces multimodal content array; unsupported SVG is skipped from inline blocks
	mmFrame, err := marshalClaudeUserFrameWithUUID("", "check ui", []Attachment{
		{Name: "shot.png", MimeType: "image/png", Path: pngPath, IsImage: true},
		{Name: "icon.svg", MimeType: "image/svg+xml", Path: svgPath, IsImage: true},
	})
	if err != nil {
		t.Fatalf("marshal multimodal: %v", err)
	}
	var mmOut struct {
		Message struct {
			Content []map[string]any `json:"content"`
		} `json:"message"`
	}
	if err := json.Unmarshal(mmFrame, &mmOut); err != nil {
		t.Fatalf("unmarshal multimodal frame: %v", err)
	}
	if len(mmOut.Message.Content) != 2 {
		t.Fatalf("expected 2 content blocks (1 image + 1 text), got %d: %s", len(mmOut.Message.Content), string(mmFrame))
	}
	if mmOut.Message.Content[0]["type"] != "image" || mmOut.Message.Content[1]["type"] != "text" {
		t.Fatalf("unexpected block types: %#v", mmOut.Message.Content)
	}
}

func TestBuildCodexUserInputWithLocalImages(t *testing.T) {
	t.Parallel()
	items := buildCodexUserInput("look at this", []Attachment{
		{Name: "shot.png", MimeType: "image/png", Path: "/tmp/shot.png", IsImage: true},
		{Name: "notes.txt", MimeType: "text/plain", Path: "/tmp/notes.txt", IsText: true},
	})
	if len(items) != 2 {
		t.Fatalf("expected 2 codex input items (localImage + text), got %#v", items)
	}
	if items[0]["type"] != "localImage" || items[0]["path"] != "/tmp/shot.png" {
		t.Fatalf("unexpected image item: %#v", items[0])
	}
	if items[1]["type"] != "text" || !strings.Contains(items[1]["text"].(string), "look at this") {
		t.Fatalf("unexpected text item: %#v", items[1])
	}
}

func TestCodexResumeFailureReturnsErrSessionExpired(t *testing.T) {
	t.Parallel()
	if goruntime.GOOS == "windows" {
		t.Skip("requires POSIX sh fake codex binary")
	}
	tmp := t.TempDir()
	fakeBin := filepath.Join(tmp, "fake-codex")
	script := `#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":1,"result":{"userAgent":"fake"}}\n'
      ;;
    *'"method":"thread/resume"'*)
      printf '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"thread not found"}}\n'
      ;;
    *'"method":"thread/start"'*)
      printf '{"jsonrpc":"2.0","id":3,"result":{"thread":{"id":"should-not-start"}}}\n'
      ;;
  esac
done
`
	if err := os.WriteFile(fakeBin, []byte(script), 0o755); err != nil {
		t.Fatalf("write fake codex: %v", err)
	}

	runner := &CodexRunner{Binary: fakeBin}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	_, err := runner.Run(ctx, RunRequest{
		SessionID:        "stale-thread-id",
		CodexServiceTier: "default",
		Prompt:           "hello",
	})
	if !errors.Is(err, ErrSessionExpired) {
		t.Fatalf("expected ErrSessionExpired when thread/resume fails, got: %v", err)
	}
}

func TestClaudeParserEmitsToolResultAndResolvesName(t *testing.T) {
	t.Parallel()
	p := newClaudeStreamParser()
	var events []Event
	emit := func(ev Event) { events = append(events, ev) }

	lines := []string{
		`{"type":"assistant","message":{"id":"m1","content":[{"type":"tool_use","id":"tu-1","name":"Bash","input":{"command":"ls -la"}}]}}`,
		`{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tu-1","content":"README.md\nMakefile","is_error":false}]}}`,
		`{"type":"assistant","message":{"id":"m2","content":[{"type":"tool_use","id":"tu-2","name":"Read","input":{"file_path":"missing.go"}}]}}`,
		`{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tu-2","content":[{"type":"text","text":"file not found"}],"is_error":true}]}}`,
	}
	for _, line := range lines {
		p.HandleLine([]byte(line), emit)
	}

	if len(events) != 4 {
		t.Fatalf("expected 4 events, got %d: %#v", len(events), events)
	}
	if events[1].Kind != EventToolResult || events[1].ToolUseID != "tu-1" || events[1].ToolName != "Bash" || events[1].ToolStatus != "ok" || events[1].ToolOutput != "README.md\nMakefile" {
		t.Fatalf("unexpected first tool_result: %#v", events[1])
	}
	if events[3].Kind != EventToolResult || events[3].ToolUseID != "tu-2" || events[3].ToolName != "Read" || events[3].ToolStatus != "error" || events[3].ToolOutput != "file not found" {
		t.Fatalf("unexpected second tool_result: %#v", events[3])
	}
}

func TestClaudeCacheTTLEnv(t *testing.T) {
	t.Parallel()
	envMap := func(env []string) map[string]string {
		out := make(map[string]string, len(env))
		for _, kv := range env {
			if k, v, ok := strings.Cut(kv, "="); ok {
				out[k] = v
			}
		}
		return out
	}

	hostWith1H := []string{"CLAUDE_CODE_PROMPT_CACHE_TTL=1h", "ENABLE_PROMPT_CACHING_1H=1"}
	cases := []struct {
		name    string
		baseEnv []string
		goos    string
		ttl     string
		reqEnv  map[string]string
		wantTTL string
		want1H  string
		hasTTL  bool
		has1H   bool
	}{
		{
			name:    "follow CLI preserves host env",
			baseEnv: hostWith1H,
			goos:    "linux",
			ttl:     "",
			wantTTL: "1h",
			want1H:  "1",
			hasTTL:  true,
			has1H:   true,
		},
		{
			name:    "follow CLI injects nothing when host env unset",
			baseEnv: nil,
			goos:    "linux",
			ttl:     "",
			hasTTL:  false,
			has1H:   false,
		},
		{
			name:    "5m overrides ttl and strips 1h from host and req env",
			baseEnv: hostWith1H,
			goos:    "linux",
			ttl:     "5m",
			reqEnv:  map[string]string{"ENABLE_PROMPT_CACHING_1H": "1", "CLAUDE_CODE_PROMPT_CACHE_TTL": "1h", "KEEP": "yes"},
			wantTTL: "5m",
			hasTTL:  true,
			has1H:   false,
		},
		{
			name:    "5m strips mixed-case host env on windows",
			baseEnv: []string{"enable_prompt_caching_1h=1", "claude_code_prompt_cache_ttl=1h"},
			goos:    "windows",
			ttl:     "5m",
			wantTTL: "5m",
			hasTTL:  true,
			has1H:   false,
		},
		{
			name:    "1h injects both ttl and legacy compat flag",
			baseEnv: hostWith1H,
			goos:    "linux",
			ttl:     "1h",
			reqEnv:  map[string]string{"ENABLE_PROMPT_CACHING_1H": "0", "KEEP": "yes"},
			wantTTL: "1h",
			want1H:  "1",
			hasTTL:  true,
			has1H:   true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			origLen := len(tc.reqEnv)
			strip, extra := claudeRunEnvSpec(RunRequest{ClaudeCacheTTL: tc.ttl, Env: tc.reqEnv})
			got := envMap(sanitizeEnvForOS(tc.baseEnv, "", strip, extra, tc.goos))
			if v, ok := got["CLAUDE_CODE_PROMPT_CACHE_TTL"]; ok != tc.hasTTL || v != tc.wantTTL {
				t.Fatalf("CLAUDE_CODE_PROMPT_CACHE_TTL = (%q, %v), want (%q, %v)", v, ok, tc.wantTTL, tc.hasTTL)
			}
			if v, ok := got["ENABLE_PROMPT_CACHING_1H"]; ok != tc.has1H || v != tc.want1H {
				t.Fatalf("ENABLE_PROMPT_CACHING_1H = (%q, %v), want (%q, %v)", v, ok, tc.want1H, tc.has1H)
			}
			if tc.reqEnv != nil {
				if got["KEEP"] != "yes" {
					t.Fatalf("expected unrelated req.Env preserved, got %q", got["KEEP"])
				}
				if len(tc.reqEnv) != origLen {
					t.Fatalf("claudeRunEnvSpec mutated caller req.Env")
				}
			}
		})
	}
}

func TestCodexParserEmitsExitCodeAndFileChangeResult(t *testing.T) {
	t.Parallel()
	p := &codexAppServerParser{streamedItems: map[string]bool{}}
	var events []Event
	emit := func(ev Event) { events = append(events, ev) }

	p.HandleNotification("item/completed", json.RawMessage(`{"item":{"id":"cmd-1","type":"commandExecution","command":"rg foo","aggregatedOutput":"no match","exitCode":2,"status":"failed"}}`), emit)
	p.HandleNotification("item/completed", json.RawMessage(`{"item":{"id":"fc-1","type":"fileChange","status":"completed","changes":[{"path":"main.go","kind":"update","diff":"-old\n+new"}]}}`), emit)

	if len(events) != 3 {
		t.Fatalf("expected 3 events, got %d: %#v", len(events), events)
	}
	if events[0].Kind != EventToolResult || events[0].ToolStatus != "error" || events[0].ToolExitCode == nil || *events[0].ToolExitCode != 2 {
		t.Fatalf("expected exit code 2 error result, got %#v", events[0])
	}
	if events[1].Kind != EventToolUse || events[1].ToolName != "file_change" {
		t.Fatalf("expected file_change tool_use, got %#v", events[1])
	}
	if events[2].Kind != EventToolResult || events[2].ToolName != "file_change" || events[2].ToolStatus != "ok" || !strings.Contains(events[2].ToolOutput, "+new") {
		t.Fatalf("expected file_change tool_result with diff, got %#v", events[2])
	}
}

func TestACPUsageUpdateIgnoresContextOccupancyAndReadsAntigravityTurnUsage(t *testing.T) {
	t.Parallel()
	p := &acpEventParser{
		emittedTools: map[string]string{},
		defaultModel: "gemini-4-neon",
	}
	var events []Event
	emit := func(ev Event) { events = append(events, ev) }

	// 1. Context window occupancy frame (only `used`/`size`, no token counters) must NOT emit EventUsage.
	p.HandleUpdate(json.RawMessage(`{
		"sessionId": "s1",
		"update": {"sessionUpdate": "usage_update", "used": 436543, "size": 1048576}
	}`), "s1", emit)
	if len(events) != 0 {
		t.Fatalf("expected no usage event for context-window-only frame, got %#v", events)
	}

	// 2. Antigravity ACP nests per-turn counters under _meta.antigravity.turnUsage alongside top-level `used`.
	p.HandleUpdate(json.RawMessage(`{
		"sessionId": "s1",
		"update": {
			"sessionUpdate": "usage_update",
			"used": 17229,
			"size": 1048576,
			"_meta": {
				"antigravity": {
					"turnUsage": {
						"inputTokens": 2306,
						"outputTokens": 27,
						"cachedReadTokens": 14896,
						"cachedWriteTokens": 120,
						"thoughtTokens": 25,
						"totalTokens": 17229
					}
				}
			}
		}
	}`), "s1", emit)
	if len(events) != 1 {
		t.Fatalf("expected 1 usage event from turnUsage, got %d: %#v", len(events), events)
	}
	ev := events[0]
	if ev.Kind != EventUsage || ev.Model != "gemini-4-neon" ||
		ev.InputTokens != 2306 || ev.OutputTokens != 27 ||
		ev.CacheReadTokens != 14896 || ev.CacheWriteTokens != 120 || ev.ReasoningTokens != 25 {
		t.Fatalf("unexpected antigravity turnUsage event: %#v", ev)
	}

	// 3. Top-level cachedReadTokens / cachedWriteTokens / thoughtTokens aliases also work.
	p.HandleUpdate(json.RawMessage(`{
		"sessionId": "s1",
		"update": {
			"sessionUpdate": "usage_update",
			"inputTokens": 500,
			"outputTokens": 40,
			"cachedReadTokens": 3000,
			"cachedWriteTokens": 50,
			"thoughtTokens": 12
		}
	}`), "s1", emit)
	if len(events) != 2 {
		t.Fatalf("expected 2 usage events, got %d", len(events))
	}
	ev2 := events[1]
	if ev2.InputTokens != 500 || ev2.OutputTokens != 40 || ev2.CacheReadTokens != 3000 || ev2.CacheWriteTokens != 50 || ev2.ReasoningTokens != 12 {
		t.Fatalf("unexpected top-level usage_update event: %#v", ev2)
	}
}

func TestCodexAppServerModelReroutedAndSettingsUpdated(t *testing.T) {
	t.Parallel()
	p := &codexAppServerParser{streamedItems: map[string]bool{}}
	var events []Event
	emit := func(ev Event) { events = append(events, ev) }

	// 1. Server reroutes requested Astra to actual Luna.
	p.HandleNotification("model/rerouted", json.RawMessage(`{
		"threadId": "th-1",
		"turnId": "turn-1",
		"fromModel": "gpt-6.3-astra",
		"toModel": "gpt-6-luna",
		"reason": "highRiskCyberActivity"
	}`), emit)
	if len(events) != 1 {
		t.Fatalf("expected 1 model_update event, got %d: %#v", len(events), events)
	}
	if events[0].Kind != EventModelUpdate || events[0].FromModel != "gpt-6.3-astra" || events[0].Model != "gpt-6-luna" {
		t.Fatalf("unexpected reroute event: %#v", events[0])
	}

	// 2. Subsequent thread/settings/updated with configured model must NOT revert rerouted model,
	//    but should still forward updated reasoning effort.
	p.HandleNotification("thread/settings/updated", json.RawMessage(`{
		"threadId": "th-1",
		"threadSettings": {"model": "gpt-6.3-astra", "effort": "xhigh"}
	}`), emit)
	if len(events) != 2 {
		t.Fatalf("expected 2 events after settings update, got %d: %#v", len(events), events)
	}
	if events[1].Kind != EventModelUpdate || events[1].Model != "" || events[1].ReasoningEffort != "xhigh" {
		t.Fatalf("unexpected settings update event: %#v", events[1])
	}

	// 3. Token usage emitted after reroute carries the actual rerouted model.
	p.HandleNotification("thread/tokenUsage/updated", json.RawMessage(`{
		"tokenUsage": {
			"last": {"inputTokens": 1000, "cachedInputTokens": 200, "outputTokens": 120}
		}
	}`), emit)
	if len(events) != 3 {
		t.Fatalf("expected 3 events after token usage, got %d: %#v", len(events), events)
	}
	if events[2].Kind != EventUsage || events[2].Model != "gpt-6-luna" || events[2].InputTokens != 800 || events[2].CacheReadTokens != 200 {
		t.Fatalf("unexpected usage event after reroute: %#v", events[2])
	}
}

func TestClaudeStreamEmitsLiveModelUpdate(t *testing.T) {
	t.Parallel()
	p := &claudeStreamParser{}
	var events []Event
	emit := func(ev Event) { events = append(events, ev) }

	p.HandleLine([]byte(`{"type":"system","subtype":"init","session_id":"s-1","model":"claude-opus-4-6"}`), emit)
	p.HandleLine([]byte(`{"type":"stream_event","event":{"type":"message_start","message":{"id":"m-1","model":"claude-sonnet-4-6"}}}`), emit)

	if len(events) != 2 {
		t.Fatalf("expected 2 events (init + model_update), got %d: %#v", len(events), events)
	}
	if events[0].Kind != EventSessionInit || events[0].Model != "claude-opus-4-6" {
		t.Fatalf("unexpected init event: %#v", events[0])
	}
	if events[1].Kind != EventModelUpdate || events[1].Model != "claude-sonnet-4-6" {
		t.Fatalf("unexpected model_update event: %#v", events[1])
	}
}

func TestClaudeStreamIgnoresSyntheticModel(t *testing.T) {
	t.Parallel()
	t.Run("preserves observed real model when synthetic API error frame arrives", func(t *testing.T) {
		p := newClaudeStreamParser()
		var events []Event
		emit := func(ev Event) { events = append(events, ev) }

		p.HandleLine([]byte(`{"type":"system","subtype":"init","session_id":"s-1","model":"kitcoding-claude/claude-opus-5-5"}`), emit)
		p.HandleLine([]byte(`{"type":"assistant","isApiErrorMessage":true,"error":"max_output_tokens","message":{"id":"m-err","model":"<synthetic>","content":[{"type":"text","text":"API Error: Claude's response exceeded the 128000 output token maximum."}]}}`), emit)
		p.HandleLine([]byte(`{"type":"result","subtype":"error_during_execution","is_error":true,"result":"API Error: Claude's response exceeded the 128000 output token maximum.","usage":{"input_tokens":4,"output_tokens":0},"modelUsage":{"<synthetic>":{"inputTokens":0},"kitcoding-claude/claude-opus-5-5":{"inputTokens":4}}}`), emit)

		var sawUsage, sawErr bool
		for _, ev := range events {
			if ev.Kind == EventModelUpdate {
				t.Fatalf("unexpected EventModelUpdate for <synthetic> frame: %#v", ev)
			}
			if ev.Kind == EventTextDelta {
				t.Fatalf("unexpected EventTextDelta for synthetic API error frame: %#v", ev)
			}
			if ev.Kind == EventUsage {
				sawUsage = true
				if ev.Model != "kitcoding-claude/claude-opus-5-5" {
					t.Fatalf("expected usage model to stay real model, got %q", ev.Model)
				}
			}
			if ev.Kind == EventError {
				sawErr = true
			}
		}
		if !sawUsage || !sawErr {
			t.Fatalf("expected both usage and error events, got %#v", events)
		}
	})

	t.Run("filters synthetic placeholder from message_start and modelUsage fallback", func(t *testing.T) {
		p := newClaudeStreamParser()
		var events []Event
		emit := func(ev Event) { events = append(events, ev) }

		p.HandleLine([]byte(`{"type":"stream_event","event":{"type":"message_start","message":{"id":"m-1","model":"<synthetic>"}}}`), emit)
		p.HandleLine([]byte(`{"type":"result","subtype":"success","usage":{"input_tokens":10,"output_tokens":5},"modelUsage":{"<synthetic>":{"inputTokens":0},"claude-opus-5-5":{"inputTokens":10}}}`), emit)

		var sawUsage bool
		for _, ev := range events {
			if ev.Kind == EventModelUpdate {
				t.Fatalf("unexpected EventModelUpdate for <synthetic> message_start: %#v", ev)
			}
			if ev.Kind == EventUsage {
				sawUsage = true
				if ev.Model != "claude-opus-5-5" {
					t.Fatalf("expected modelUsage fallback to skip <synthetic> and pick claude-opus-5-5, got %q", ev.Model)
				}
			}
		}
		if !sawUsage {
			t.Fatalf("expected usage event, got %#v", events)
		}
	})

	t.Run("emits empty model when only synthetic is present", func(t *testing.T) {
		p := newClaudeStreamParser()
		var events []Event
		emit := func(ev Event) { events = append(events, ev) }

		p.HandleLine([]byte(`{"type":"system","subtype":"init","session_id":"s-2","model":"<synthetic>"}`), emit)
		p.HandleLine([]byte(`{"type":"assistant","message":{"id":"m-err","model":"<SYNTHETIC>","content":[{"type":"text","text":"API Error"}]}}`), emit)
		p.HandleLine([]byte(`{"type":"result","subtype":"error","is_error":true,"result":"API Error","usage":{"input_tokens":0,"output_tokens":0},"modelUsage":{"<synthetic>":{"inputTokens":0}}}`), emit)

		var sawInit, sawUsage, sawErr bool
		for _, ev := range events {
			if ev.Kind == EventModelUpdate {
				t.Fatalf("unexpected EventModelUpdate: %#v", ev)
			}
			if ev.Kind == EventSessionInit {
				sawInit = true
				if ev.Model != "" {
					t.Fatalf("expected empty init model for <synthetic>, got %q", ev.Model)
				}
			}
			if ev.Kind == EventUsage {
				sawUsage = true
				if ev.Model != "" {
					t.Fatalf("expected empty usage model when only <synthetic> present, got %q", ev.Model)
				}
			}
			if ev.Kind == EventError {
				sawErr = true
			}
		}
		if !sawInit || !sawUsage || !sawErr {
			t.Fatalf("expected init, usage, and error events, got %#v", events)
		}
	})
}

func TestClaudeStreamSuppressesSyntheticAPIErrorText(t *testing.T) {
	t.Parallel()
	t.Run("real stream-json snake_case API error emits single EventError without EventTextDelta", func(t *testing.T) {
		p := newClaudeStreamParser()
		var events []Event
		emit := func(ev Event) { events = append(events, ev) }

		p.HandleLine([]byte(`{"type":"assistant","message":{"id":"a2f51a8a","model":"<synthetic>","role":"assistant","content":[{"type":"text","text":"API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)"}]},"error":"server_error","is_api_error_message":true,"api_error":"connection_failed"}`), emit)
		p.HandleLine([]byte(`{"type":"result","is_error":true,"subtype":"success","terminal_reason":"api_error","api_error":"connection_failed","result":"API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)"}`), emit)

		var errs []string
		for _, ev := range events {
			if ev.Kind == EventTextDelta {
				t.Fatalf("unexpected EventTextDelta for synthetic API error: %#v", ev)
			}
			if ev.Kind == EventModelUpdate {
				t.Fatalf("unexpected EventModelUpdate for <synthetic>: %#v", ev)
			}
			if ev.Kind == EventError {
				errs = append(errs, ev.Err)
			}
		}
		want := "API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)"
		if len(errs) != 1 || errs[0] != want {
			t.Fatalf("expected single EventError %q, got %#v", want, errs)
		}
	})

	t.Run("falls back to buffered synthetic API error when result text is empty", func(t *testing.T) {
		p := newClaudeStreamParser()
		var events []Event
		emit := func(ev Event) { events = append(events, ev) }

		p.HandleLine([]byte(`{"type":"assistant","is_api_error_message":true,"message":{"id":"m-err","model":"<synthetic>","content":[{"type":"text","text":"API Error: rate limit exceeded"}]}}`), emit)
		p.HandleLine([]byte(`{"type":"result","subtype":"error","is_error":true,"result":""}`), emit)

		var errs []string
		for _, ev := range events {
			if ev.Kind == EventTextDelta {
				t.Fatalf("unexpected EventTextDelta for synthetic API error: %#v", ev)
			}
			if ev.Kind == EventError {
				errs = append(errs, ev.Err)
			}
		}
		if len(errs) != 1 || errs[0] != "API Error: rate limit exceeded" {
			t.Fatalf("expected buffered synthetic error fallback, got %#v", errs)
		}
	})

	t.Run("keeps non-error synthetic message text such as No response requested", func(t *testing.T) {
		p := newClaudeStreamParser()
		var events []Event
		emit := func(ev Event) { events = append(events, ev) }

		p.HandleLine([]byte(`{"type":"assistant","isApiErrorMessage":false,"message":{"id":"dffca33f","model":"<synthetic>","content":[{"type":"text","text":"No response requested."}]}}`), emit)

		var textParts []string
		for _, ev := range events {
			if ev.Kind == EventModelUpdate {
				t.Fatalf("unexpected EventModelUpdate for <synthetic>: %#v", ev)
			}
			if ev.Kind == EventTextDelta {
				textParts = append(textParts, ev.Text)
			}
		}
		if got := strings.Join(textParts, ""); got != "No response requested." {
			t.Fatalf("expected non-error synthetic text to pass through, got %q", got)
		}
	})

	t.Run("keeps normal model text containing API Error prefix", func(t *testing.T) {
		p := newClaudeStreamParser()
		var events []Event
		emit := func(ev Event) { events = append(events, ev) }

		p.HandleLine([]byte(`{"type":"assistant","message":{"id":"m-ok","model":"kitcoding-claude/claude-opus-5-5","content":[{"type":"text","text":"API Error: example quote"}]}}`), emit)

		var textParts []string
		for _, ev := range events {
			if ev.Kind == EventTextDelta {
				textParts = append(textParts, ev.Text)
			}
		}
		if got := strings.Join(textParts, ""); got != "API Error: example quote" {
			t.Fatalf("expected normal model text to pass through, got %q", got)
		}
	})
}

func TestClaudeStreamParsesDurationAndAPIDurationMS(t *testing.T) {
	t.Parallel()
	p := newClaudeStreamParser()
	var got *Event
	emit := func(ev Event) {
		if ev.Kind == EventUsage {
			c := ev
			got = &c
		}
	}

	p.HandleLine([]byte(`{"type":"result","subtype":"success","model":"claude-sonnet-4-6","duration_ms":42000,"duration_api_ms":7500,"total_cost_usd":0.12,"usage":{"input_tokens":500,"output_tokens":600,"cache_read_input_tokens":2000}}`), emit)

	if got == nil {
		t.Fatal("expected EventUsage from claude result")
	}
	if got.DurationMS != 42000 {
		t.Fatalf("DurationMS = %d, want 42000 (full turn duration preserved)", got.DurationMS)
	}
	if got.APIDurationMS != 7500 {
		t.Fatalf("APIDurationMS = %d, want 7500", got.APIDurationMS)
	}
}

func TestACPUsagePreservesDurationAndAPIDurationSeparately(t *testing.T) {
	t.Parallel()
	t.Run("prompt result with both durationMs and apiDurationMs", func(t *testing.T) {
		var got *Event
		emitACPPromptResultUsage(json.RawMessage(`{"model":"grok-4.7","usage":{"inputTokens":200,"outputTokens":400,"durationMs":30000,"apiDurationMs":4800}}`), "", func(ev Event) {
			if ev.Kind == EventUsage {
				c := ev
				got = &c
			}
		})
		if got == nil {
			t.Fatal("expected EventUsage")
		}
		if got.DurationMS != 30000 || got.APIDurationMS != 4800 {
			t.Fatalf("got DurationMS=%d APIDurationMS=%d, want 30000 and 4800", got.DurationMS, got.APIDurationMS)
		}
	})

	t.Run("prompt result with only apiDurationMs does not overwrite DurationMS", func(t *testing.T) {
		var got *Event
		emitACPPromptResultUsage(json.RawMessage(`{"_meta":{"modelId":"grok-4.7","usage":{"inputTokens":100,"outputTokens":200,"apiDurationMs":3200}}}`), "", func(ev Event) {
			if ev.Kind == EventUsage {
				c := ev
				got = &c
			}
		})
		if got == nil {
			t.Fatal("expected EventUsage")
		}
		if got.DurationMS != 0 || got.APIDurationMS != 3200 {
			t.Fatalf("got DurationMS=%d APIDurationMS=%d, want 0 and 3200", got.DurationMS, got.APIDurationMS)
		}
	})

	t.Run("prompt result with flat _meta preserves durationMs and apiDurationMs", func(t *testing.T) {
		var got *Event
		emitACPPromptResultUsage(json.RawMessage(`{"_meta":{"modelId":"grok-4.7","outputTokens":100,"durationMs":10000,"apiDurationMs":1000}}`), "", func(ev Event) {
			if ev.Kind == EventUsage {
				c := ev
				got = &c
			}
		})
		if got == nil {
			t.Fatal("expected EventUsage from flat _meta")
		}
		if got.Model != "grok-4.7" || got.OutputTokens != 100 || got.DurationMS != 10000 || got.APIDurationMS != 1000 {
			t.Fatalf("got %+v, want model=grok-4.7 out=100 dur=10000 apiDur=1000", *got)
		}
	})

	t.Run("usage_update notification parses apiDurationMs from _meta", func(t *testing.T) {
		p := &acpEventParser{defaultModel: "gemini-4-neon"}
		var got *Event
		p.HandleUpdate(json.RawMessage(`{"sessionId":"s1","update":{"sessionUpdate":"usage_update","_meta":{"antigravity":{"turnUsage":{"inputTokens":150,"outputTokens":300,"durationMs":18000,"apiDurationMs":4500}}}}}`), "s1", func(ev Event) {
			if ev.Kind == EventUsage {
				c := ev
				got = &c
			}
		})
		if got == nil {
			t.Fatal("expected EventUsage from usage_update")
		}
		if got.DurationMS != 18000 || got.APIDurationMS != 4500 {
			t.Fatalf("got DurationMS=%d APIDurationMS=%d, want 18000 and 4500", got.DurationMS, got.APIDurationMS)
		}
	})

	t.Run("segmented acpRunHandle accumulates APIDurationMS across prompts", func(t *testing.T) {
		var last Event
		h := &acpRunHandle{
			segmented: true,
			emit: func(e Event) {
				if e.Kind == EventUsage {
					last = e
				}
			},
		}
		h.update(Event{Kind: EventUsage, OutputTokens: 100, DurationMS: 10000, APIDurationMS: 1500})
		h.commitActivePromptUsage()
		h.update(Event{Kind: EventUsage, OutputTokens: 200, DurationMS: 12000, APIDurationMS: 2500})
		if last.OutputTokens != 300 || last.DurationMS != 22000 || last.APIDurationMS != 4000 {
			t.Fatalf("segmented totalUsage = %+v, want out=300 dur=22000 apiDur=4000", last)
		}
	})

	t.Run("segmented acpRunHandle drops partial APIDurationMS or DurationMS in both orders", func(t *testing.T) {
		cases := []struct {
			name       string
			seg1       Event
			seg2       Event
			wantOut    int
			wantDurMS  int64
			wantAPIDur int64
		}{
			{
				name:       "api duration present then missing",
				seg1:       Event{Kind: EventUsage, OutputTokens: 100, DurationMS: 10000, APIDurationMS: 1000},
				seg2:       Event{Kind: EventUsage, OutputTokens: 900, DurationMS: 9000},
				wantOut:    1000,
				wantDurMS:  19000,
				wantAPIDur: 0,
			},
			{
				name:       "api duration missing then present",
				seg1:       Event{Kind: EventUsage, OutputTokens: 900, DurationMS: 9000},
				seg2:       Event{Kind: EventUsage, OutputTokens: 100, DurationMS: 10000, APIDurationMS: 1000},
				wantOut:    1000,
				wantDurMS:  19000,
				wantAPIDur: 0,
			},
			{
				name:       "total duration present then missing",
				seg1:       Event{Kind: EventUsage, OutputTokens: 100, DurationMS: 10000, APIDurationMS: 1000},
				seg2:       Event{Kind: EventUsage, OutputTokens: 900, APIDurationMS: 4000},
				wantOut:    1000,
				wantDurMS:  0,
				wantAPIDur: 5000,
			},
			{
				name:       "total duration missing then present",
				seg1:       Event{Kind: EventUsage, OutputTokens: 900, APIDurationMS: 4000},
				seg2:       Event{Kind: EventUsage, OutputTokens: 100, DurationMS: 10000, APIDurationMS: 1000},
				wantOut:    1000,
				wantDurMS:  0,
				wantAPIDur: 5000,
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				var last Event
				h := &acpRunHandle{
					segmented: true,
					emit: func(e Event) {
						if e.Kind == EventUsage {
							last = e
						}
					},
				}
				h.update(tc.seg1)
				h.commitActivePromptUsage()
				h.update(tc.seg2)
				h.commitActivePromptUsage()
				if last.OutputTokens != tc.wantOut || last.DurationMS != tc.wantDurMS || last.APIDurationMS != tc.wantAPIDur {
					t.Fatalf("got out=%d dur=%d apiDur=%d, want out=%d dur=%d apiDur=%d",
						last.OutputTokens, last.DurationMS, last.APIDurationMS,
						tc.wantOut, tc.wantDurMS, tc.wantAPIDur)
				}
			})
		}
	})
}
