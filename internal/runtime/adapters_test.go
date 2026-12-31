package runtime

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"
	"time"
)

func TestBuiltinSpecsSingleSourceOfTruth(t *testing.T) {
	t.Parallel()
	reg := NewDefaultRegistry()
	specs := BuiltinSpecs()
	seen := map[string]bool{}
	for _, sp := range specs {
		if sp.ID == "" || sp.Label == "" || sp.Binary == "" || sp.Color == "" {
			t.Fatalf("incomplete spec: %+v", sp)
		}
		if seen[sp.ID] {
			t.Fatalf("duplicate spec ID %q", sp.ID)
		}
		seen[sp.ID] = true
		if _, err := reg.Get(sp.ID); err != nil {
			t.Fatalf("spec %q not registered in NewDefaultRegistry: %v", sp.ID, err)
		}
	}
	if _, err := reg.Get("mock"); err != nil {
		t.Fatalf("mock runner missing: %v", err)
	}
	for _, expected := range []string{"claude", "codex", "antigravity", "pi", "kimi", "opencode", "deepseek", "grok", "devin", "gemini"} {
		if !seen[expected] {
			t.Fatalf("expected built-in spec %q missing", expected)
		}
	}
}

func TestExtractACPExecutorErrorAndWarningBuffer(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		in   string
		want string
	}{
		{name: "agy 404 status code", in: "⚠ NOT_FOUND (code 404): Requested entity was not found.", want: "NOT_FOUND (code 404): Requested entity was not found."},
		{name: "agy 503 with variation selector", in: "⚠️ UNAVAILABLE (code 503): Service unavailable\n", want: "UNAVAILABLE (code 503): Service unavailable"},
		{name: "agy individual quota reached", in: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 14h15m44s.", want: "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 14h15m44s."},
		{name: "agy transport error", in: "⚠ transport error (NotFound, HTTP 404): Requested entity was not found.", want: "transport error (NotFound, HTTP 404): Requested entity was not found."},
		{name: "http 503 status", in: "⚠ HTTP 503: Service Unavailable", want: "HTTP 503: Service Unavailable"},
		{name: "trailing 404 after partial text", in: "partial reply\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n", want: "NOT_FOUND (code 404): Requested entity was not found."},
		{name: "legacy executor error without warning prefix", in: "agent executor error: direct fail", want: "agent executor error: direct fail"},
		{name: "inline warning mention ignored", in: "normal reply mentioning ⚠ NOT_FOUND (code 404): Requested entity was not found.", want: ""},
		{name: "backtick quoted warning ignored", in: "`⚠ NOT_FOUND (code 404): Requested entity was not found.`", want: ""},
		{name: "natural chinese warning ignored", in: "⚠ 注意：不要直接修改 main 分支", want: ""},
		{name: "chinese doc mentioning http 404 ignored", in: "⚠ HTTP 404 处理建议", want: ""},
		{name: "plain short http reply without warning ignored", in: "HTTP 404 Not Found", want: ""},
		{name: "warning-prefixed cursor intercept", in: "⚠ Upgrade your plan to continue", want: "Upgrade your plan to continue"},
	}
	for _, tc := range cases {
		if got := extractACPExecutorError(tc.in); got != tc.want {
			t.Errorf("%s: extractACPExecutorError(%q) = %q, want %q", tc.name, tc.in, got, tc.want)
		}
	}
	if !acpIsAuthError(errors.New("Please sign in to continue")) {
		t.Fatalf("expected cursor sign-in notice to classify as ACP auth error")
	}
}

func TestACPParserWarningLineBuffer(t *testing.T) {
	t.Parallel()
	makeChunk := func(text string) json.RawMessage {
		raw, _ := json.Marshal(map[string]any{
			"sessionId": "s1",
			"update": map[string]any{
				"sessionUpdate": "agent_message_chunk",
				"content":       map[string]any{"type": "text", "text": text},
			},
		})
		return raw
	}

	// 1. Split warning error followed by usage_update emits zero text deltas and surfaces EventError at finishTurn.
	p1 := &acpEventParser{}
	var texts1 []string
	emit1 := func(ev Event) {
		if ev.Kind == EventTextDelta {
			texts1 = append(texts1, ev.Text)
		}
	}
	p1.HandleUpdate(makeChunk("⚠ "), "s1", emit1)
	p1.HandleUpdate(makeChunk("NOT_FOUND (code 404): "), "s1", emit1)
	p1.HandleUpdate(makeChunk("Requested entity was not found.\n"), "s1", emit1)
	p1.HandleUpdate(json.RawMessage(`{"sessionId":"s1","update":{"sessionUpdate":"usage_update","_meta":{"antigravity":{"turnUsage":{"inputTokens":10,"outputTokens":5}}}}}`), "s1", emit1)
	if len(texts1) != 0 {
		t.Fatalf("expected warning error chunks not emitted as text, got %q", texts1)
	}
	if errStr := p1.finishTurn(emit1); errStr != "NOT_FOUND (code 404): Requested entity was not found." {
		t.Fatalf("finishTurn = %q, want 404 error", errStr)
	}
	if len(texts1) != 0 {
		t.Fatalf("expected zero text deltas after finishTurn error, got %q", texts1)
	}

	// 2. Partial prose + trailing warning error keeps clean prose without trailing newline or warning text.
	p2 := &acpEventParser{}
	var text2 strings.Builder
	emit2 := func(ev Event) {
		if ev.Kind == EventTextDelta {
			text2.WriteString(ev.Text)
		}
	}
	p2.HandleUpdate(makeChunk("分析中...\n⚠ Individual quota reached. Resets in 12h.\n"), "s1", emit2)
	if errStr := p2.finishTurn(emit2); errStr != "Individual quota reached. Resets in 12h." {
		t.Fatalf("finishTurn = %q, want quota error", errStr)
	}
	if text2.String() != "分析中..." {
		t.Fatalf("expected clean prose without warning suffix, got %q", text2.String())
	}

	// 3. Normal warning lines (mid-reply, before tool_call, or end-of-reply) flush verbatim with zero loss.
	p3 := &acpEventParser{}
	var text3 strings.Builder
	emit3 := func(ev Event) {
		if ev.Kind == EventTextDelta {
			text3.WriteString(ev.Text)
		}
	}
	p3.HandleUpdate(makeChunk("⚠ 注意：先备份\n"), "s1", emit3)
	p3.HandleUpdate(makeChunk("再执行迁移\n"), "s1", emit3)
	p3.HandleUpdate(makeChunk("⚠ 准备检查"), "s1", emit3)
	p3.HandleUpdate(json.RawMessage(`{"sessionId":"s1","update":{"sessionUpdate":"tool_call","toolCallId":"t1","title":"read_file"}}`), "s1", emit3)
	p3.HandleUpdate(makeChunk("\n⚠ 最后一行普通提示"), "s1", emit3)
	if errStr := p3.finishTurn(emit3); errStr != "" {
		t.Fatalf("expected normal warnings not treated as error, got %q", errStr)
	}
	if want := "⚠ 注意：先备份\n再执行迁移\n⚠ 准备检查\n⚠ 最后一行普通提示"; text3.String() != want {
		t.Fatalf("flushed text = %q, want %q", text3.String(), want)
	}

	// 4. Standalone plain-text ACP intercepts (e.g. Cursor ACP) suppress reply text only when whole-turn.
	thoughtEv := json.RawMessage(`{"sessionId":"s1","update":{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"translating..."}}}`)
	toolEv := json.RawMessage(`{"sessionId":"s1","update":{"sessionUpdate":"tool_call","toolCallId":"t1","title":"read_file"}}`)
	imgEv := json.RawMessage(`{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"image","data":"AAAA","mimeType":"image/png"}}}`)
	usageEv := json.RawMessage(`{"sessionId":"s1","update":{"sessionUpdate":"usage_update","inputTokens":10,"outputTokens":5}}`)
	for _, tc := range []struct {
		name              string
		updates           []json.RawMessage
		wantErr, wantText string
	}{
		{"cursor upgrade single chunk", []json.RawMessage{makeChunk("Upgrade your plan to continue")}, "Upgrade your plan to continue", ""},
		{"cursor upgrade split + period + usage", []json.RawMessage{makeChunk("Upgrade "), makeChunk("your plan "), makeChunk("to continue.\n"), usageEv}, "Upgrade your plan to continue.", ""},
		{"cursor payment method", []json.RawMessage{makeChunk("Add a payment method to continue")}, "Add a payment method to continue", ""},
		{"cursor sign in + leading whitespace", []json.RawMessage{makeChunk("\n "), makeChunk("Please sign in to continue")}, "Please sign in to continue", ""},
		{"leading whitespace before warning error", []json.RawMessage{makeChunk("  "), makeChunk("⚠ NOT_FOUND (code 404): Requested entity was not found.")}, "NOT_FOUND (code 404): Requested entity was not found.", ""},
		{"prose continuing after intercept phrase", []json.RawMessage{makeChunk("Upgrade your plan to continue"), makeChunk(" is what Cursor returns.")}, "", "Upgrade your plan to continue is what Cursor returns."},
		{"multiline reply quoting phrase on last line", []json.RawMessage{makeChunk("Cursor says:\nUpgrade your plan to continue")}, "", "Cursor says:\nUpgrade your plan to continue"},
		{"backtick quoted phrase", []json.RawMessage{makeChunk("`Upgrade your plan to continue`")}, "", "`Upgrade your plan to continue`"},
		{"preceded by thinking stays normal", []json.RawMessage{thoughtEv, makeChunk("Upgrade your plan to continue")}, "", "Upgrade your plan to continue"},
		{"preceded by tool call stays normal", []json.RawMessage{toolEv, makeChunk("Upgrade your plan to continue")}, "", "Upgrade your plan to continue"},
		{"prefix flushed before tool call", []json.RawMessage{makeChunk("Upgrade "), toolEv, makeChunk("your plan to continue")}, "", "Upgrade your plan to continue"},
		{"reply image flushes buffered phrase", []json.RawMessage{makeChunk("Upgrade your plan to continue"), imgEv}, "", "Upgrade your plan to continue"},
		{"incomplete prefix flushes at turn end", []json.RawMessage{makeChunk("Please")}, "", "Please"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := &acpEventParser{}
			var gotText strings.Builder
			emit := func(ev Event) {
				if ev.Kind == EventTextDelta {
					gotText.WriteString(ev.Text)
				}
			}
			for _, u := range tc.updates {
				p.HandleUpdate(u, "s1", emit)
			}
			if gotErr := p.finishTurn(emit); gotErr != tc.wantErr {
				t.Fatalf("finishTurn = %q, want %q", gotErr, tc.wantErr)
			}
			if gotText.String() != tc.wantText {
				t.Fatalf("emitted text = %q, want %q", gotText.String(), tc.wantText)
			}
		})
	}
}

func TestHelperACPWarningErrorProcess(t *testing.T) {
	t.Parallel()
	mode := os.Getenv("CLOWDER_TEST_ACP_WARN_HELPER")
	if mode != "1" && mode != "cursor-intercept" && mode != "custom-prefix" && mode != "custom-prefix-hang" {
		return
	}
	sc := bufio.NewScanner(os.Stdin)
	for sc.Scan() {
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		if json.Unmarshal(sc.Bytes(), &req) != nil {
			continue
		}
		switch req.Method {
		case "initialize":
			fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"_meta":{"antigravity":{"systemPrompt":{"append":true}}}}}}`+"\n", req.ID)
		case "session/new":
			fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"agy-err-1","configOptions":[]}}`+"\n", req.ID)
		case "session/prompt":
			if mode == "cursor-intercept" {
				fmt.Fprintln(os.Stdout, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-err-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Upgrade your plan to continue"}}}}`)
				fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}`+"\n", req.ID)
				continue
			}
			if mode == "custom-prefix" {
				fmt.Fprintln(os.Stdout, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-err-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"[Session"}}}}`)
				fmt.Fprintln(os.Stdout, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-err-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":" Error] {\"error\":{\"message\":\"daily token limit reached\"}}"}}}}`)
				fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}`+"\n", req.ID)
				continue
			}
			if mode == "custom-prefix-hang" {
				fmt.Fprintln(os.Stdout, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-err-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"[Session Error] {\"error\":{\"message\":\"429 daily token limit reached (TPD)\"}}"}}}}`)
				continue
			}
			fmt.Fprintln(os.Stdout, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-err-1","update":{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"inspecting..."}}}}`)
			fmt.Fprintln(os.Stdout, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-err-1","update":{"sessionUpdate":"tool_call","toolCallId":"tc-1","title":"read_file"}}}`)
			fmt.Fprintln(os.Stdout, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-err-1","update":{"sessionUpdate":"tool_call_update","toolCallId":"tc-1","status":"completed","rawOutput":"ok"}}}`)
			fmt.Fprintln(os.Stdout, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-err-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"⚠ NOT_FOUND (code 404): Requested entity was not found."}}}}`)
			fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn","usage":{"inputTokens":50,"outputTokens":10}}}`+"\n", req.ID)
		}
	}
	os.Exit(0)
}

func TestAntigravityACPWarningErrorEndToEnd(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		mode, wantErr string
		prefixes      []string
	}{
		{"1", "NOT_FOUND (code 404): Requested entity was not found.", nil},
		{"cursor-intercept", "Upgrade your plan to continue", nil},
		{"custom-prefix", `[Session Error] {"error":{"message":"daily token limit reached"}}`, []string{"[Session Error]"}},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			t.Parallel()
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			runner := &ACPRunner{
				AllowConcurrentPromptSteer: true,
				Binary:                     os.Args[0],
				Args:                       []string{"-test.run=^TestHelperACPWarningErrorProcess$"},
				ErrorTextPrefixes:          tc.prefixes,
			}
			handle, err := runner.Run(ctx, RunRequest{
				Prompt: "check pr #155",
				Env:    map[string]string{"CLOWDER_TEST_ACP_WARN_HELPER": tc.mode},
			})
			if err != nil {
				t.Fatalf("run failed: %v", err)
			}
			var text strings.Builder
			var gotErr string
			for ev := range handle.Events() {
				switch ev.Kind {
				case EventTextDelta:
					text.WriteString(ev.Text)
				case EventError:
					gotErr = ev.Err
				}
			}
			if text.Len() != 0 {
				t.Fatalf("expected error text suppressed from text deltas, got %q", text.String())
			}
			if gotErr != tc.wantErr {
				t.Fatalf("EventError = %q, want %q", gotErr, tc.wantErr)
			}
		})
	}
}

func TestACPParserCustomErrorTextPrefixes(t *testing.T) {
	t.Parallel()
	makeChunk := func(text string) json.RawMessage {
		raw, _ := json.Marshal(map[string]any{
			"sessionId": "s1",
			"update": map[string]any{
				"sessionUpdate": "agent_message_chunk",
				"content":       map[string]any{"type": "text", "text": text},
			},
		})
		return raw
	}
	prefixes := normalizeACPErrorTextPrefixes([]string{" [Session Error] ", "[session error]"})
	for _, tc := range []struct {
		name              string
		chunks            []string
		wantErr, wantText string
	}{
		{"split prefix single line", []string{"[Session", " Error] {\"error\":\"daily quota\"}\n"}, `[Session Error] {"error":"daily quota"}`, ""},
		{"leading spaces then prefix", []string{"  ", "[Session Error] quota exhausted"}, "[Session Error] quota exhausted", ""},
		{"prose then trailing prefix", []string{"partial\n[Session Error] quota exhausted\n"}, "[Session Error] quota exhausted", "partial"},
		{"non-matching bracket flushes immediately", []string{"[", "1] item\n"}, "", "[1] item\n"},
		{"prefix followed by more lines stays normal prose", []string{"[Session Error] example\n", "explanation"}, "", "[Session Error] example\nexplanation"},
		{"inline mention stays normal prose", []string{"see [Session Error] in logs"}, "", "see [Session Error] in logs"},
		{"duplicate echo without prefix stays error", []string{`[Session Error] API Error: {"error":"daily quota"}`, `API Error: {"error":"daily quota"}`}, `[Session Error] API Error: {"error":"daily quota"}`, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := &acpEventParser{errorTextPrefixes: prefixes}
			var got strings.Builder
			emit := func(ev Event) {
				if ev.Kind == EventTextDelta {
					got.WriteString(ev.Text)
				}
			}
			for _, c := range tc.chunks {
				p.HandleUpdate(makeChunk(c), "s1", emit)
			}
			if errStr := p.finishTurn(emit); errStr != tc.wantErr {
				t.Fatalf("finishTurn = %q, want %q", errStr, tc.wantErr)
			}
			if got.String() != tc.wantText {
				t.Fatalf("text = %q, want %q", got.String(), tc.wantText)
			}
		})
	}

	t.Run("consecutive error-prefix retries emit EventRetry without 4KB overflow leak", func(t *testing.T) {
		t.Parallel()
		p := &acpEventParser{errorTextPrefixes: prefixes}
		var text strings.Builder
		var retries []Event
		emit := func(ev Event) {
			switch ev.Kind {
			case EventTextDelta:
				text.WriteString(ev.Text)
			case EventRetry:
				retries = append(retries, ev)
			}
		}
		pad := strings.Repeat("x", 450)
		for i := 1; i <= 11; i++ {
			chunk := fmt.Sprintf(`[Session Error] {"attempt":%d,"message":"429 daily token limit (TPD)","pad":%q}`, i, pad)
			p.HandleUpdate(makeChunk(chunk), "s1", emit)
		}
		if text.Len() != 0 {
			t.Fatalf("expected 0 leaked text deltas across 11 large error frames, got %d bytes", text.Len())
		}
		if len(retries) != 10 || retries[0].RetryAttempt != 2 || retries[len(retries)-1].RetryAttempt != 11 {
			t.Fatalf("expected 10 EventRetry frames (attempts 2..11), got %d (%+v)", len(retries), retries)
		}
		if gotErr := p.finishTurn(emit); !strings.Contains(gotErr, `"attempt":11`) {
			t.Fatalf("finishTurn = %q, want latest attempt 11", gotErr)
		}
	})

	t.Run("retry loop recovery discards buffered retry error before prose or thinking", func(t *testing.T) {
		t.Parallel()
		p := &acpEventParser{errorTextPrefixes: prefixes}
		var text strings.Builder
		var retries int
		emit := func(ev Event) {
			if ev.Kind == EventTextDelta {
				text.WriteString(ev.Text)
			} else if ev.Kind == EventRetry {
				retries++
			}
		}
		p.HandleUpdate(makeChunk("[Session Error] 502 bad gateway"), "s1", emit)
		p.HandleUpdate(makeChunk("[Session Error] 502 bad gateway"), "s1", emit)
		p.HandleUpdate(makeChunk("recovered reply"), "s1", emit)
		if errStr := p.finishTurn(emit); errStr != "" {
			t.Fatalf("unexpected error after recovery: %q", errStr)
		}
		if retries != 1 || text.String() != "recovered reply" {
			t.Fatalf("retries=%d text=%q, want 1 and %q", retries, text.String(), "recovered reply")
		}
	})

	t.Run("canceled hanging turn surfaces pending error prefix instead of generic cancel", func(t *testing.T) {
		t.Parallel()
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		runner := &ACPRunner{
			Binary:            os.Args[0],
			Args:              []string{"-test.run=^TestHelperACPWarningErrorProcess$"},
			ErrorTextPrefixes: []string{"[Session Error]"},
		}
		handle, err := runner.Run(ctx, RunRequest{
			Prompt: "hang after error",
			Env:    map[string]string{"CLOWDER_TEST_ACP_WARN_HELPER": "custom-prefix-hang"},
		})
		if err != nil {
			t.Fatalf("run failed: %v", err)
		}
		var gotErr string
		for ev := range handle.Events() {
			if ev.Kind == EventSessionInit {
				// Give the helper a brief moment to emit the pending error frame before canceling.
				time.AfterFunc(120*time.Millisecond, cancel)
			}
			if ev.Kind == EventError {
				gotErr = ev.Err
			}
		}
		if !strings.Contains(gotErr, "daily token limit reached (TPD)") {
			t.Fatalf("expected pending error surfaced on cancel, got %q", gotErr)
		}
	})
}

func TestAntigravityACPRunnerAndHelpers(t *testing.T) {
	t.Parallel()
	if got := extractACPExecutorError("partial\n⚠ agent executor error: rate limited\n"); got != "agent executor error: rate limited" {
		t.Fatalf("expected trailing executor error extracted, got %q", got)
	}
	if got := extractACPExecutorError("⚠ failed to construct executor: missing credentials\n"); got != "failed to construct executor: missing credentials" {
		t.Fatalf("expected standalone executor error extracted, got %q", got)
	}
	if got := extractACPExecutorError("normal reply mentioning ⚠ warning"); got != "" {
		t.Fatalf("expected normal text not misclassified, got %q", got)
	}

	if goruntime.GOOS == "windows" {
		t.Skip("requires POSIX sh fake agy binary; pure helper assertions passed")
	}
	// End-to-end fake `agy acp` binary verifying:
	// - `_meta.antigravity.systemPrompt.append` delivered on session/new (and NOT duplicated into prompt)
	// - legacy combined model "gemini-4-hydrogen-low" normalized to "gemini-4-hydrogen" + thought_level="low"
	// - thinking/text/tool_call/usage updates streamed
	// - concurrent steering covered by TestACPParity
	binDir := t.TempDir()
	fakeAgy := filepath.Join(binDir, "agy")
	logFile := filepath.Join(binDir, "rpc.log")
	script := fmt.Sprintf(`#!/bin/sh
while IFS= read -r line; do
  printf '%%s\n' "$line" >> %q
  id=$(printf '%%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%%s,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"_meta":{"antigravity":{"systemPrompt":{"append":true}}}}}}\n' "$id"
      ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":%%s,"result":{"sessionId":"agy-acp-1","configOptions":[{"id":"model","category":"model","currentValue":"gemini-4-neon","options":[{"value":"gemini-4-neon","name":"Gemini 4 Neon"},{"value":"gemini-4-hydrogen","name":"Gemini 4 Hydrogen"}]},{"id":"thought_level","category":"thought_level","currentValue":"high","options":[{"value":"low","name":"Low"},{"value":"high","name":"High"}]}]}}\n' "$id"
      ;;
    *'"method":"session/set_config_option"'*)
      printf '{"jsonrpc":"2.0","id":%%s,"result":{"configOptions":[]}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*)
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-acp-1","update":{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"thinking..."}}}}\n'
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-acp-1","update":{"sessionUpdate":"tool_call","toolCallId":"tc-1","title":"read_file","rawInput":{"Path":"a.go"}}}}\n'
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-acp-1","update":{"sessionUpdate":"tool_call_update","toolCallId":"tc-1","status":"completed","rawOutput":"package main"}}}\n'
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-acp-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Hello AGY ACP"}}}}\n'
      sleep 0.1
      printf '{"jsonrpc":"2.0","id":%%s,"result":{"stopReason":"end_turn","usage":{"inputTokens":120,"cachedReadTokens":30,"outputTokens":25}}}\n' "$id"
      ;;
  esac
done
`, logFile)
	if err := os.WriteFile(fakeAgy, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	runner := &AntigravityRunner{Binary: fakeAgy}
	handle, err := runner.Run(ctx, RunRequest{
		Model:        "gemini-4-hydrogen-low",
		SystemPrompt: "CLOWDER_SYS_RULE",
		Prompt:       "turn1",
	})
	if err != nil {
		t.Fatalf("agy acp run failed: %v", err)
	}

	var sid, model, think, text, tool, toolOut string
	var inTok, cacheRead, outTok int
	for ev := range handle.Events() {
		switch ev.Kind {
		case EventSessionInit:
			sid = ev.SessionID
			model = ev.Model
		case EventThinkingDelta:
			think += ev.Text
		case EventTextDelta:
			text += ev.Text
		case EventToolUse:
			tool = ev.ToolName
		case EventToolResult:
			toolOut = ev.ToolOutput
		case EventUsage:
			inTok, cacheRead, outTok = ev.InputTokens, ev.CacheReadTokens, ev.OutputTokens
		case EventError:
			t.Fatalf("unexpected error: %s", ev.Err)
		}
	}
	if sid != "agy-acp-1" || model != "gemini-4-hydrogen" || think != "thinking..." || text != "Hello AGY ACP" || tool != "read_file" || toolOut != "package main" || inTok != 120 || cacheRead != 30 || outTok != 25 {
		t.Fatalf("unexpected agy acp events: sid=%q model=%q think=%q text=%q tool=%q out=%q usage=%d+%d/%d", sid, model, think, text, tool, toolOut, inTok, cacheRead, outTok)
	}

	rawLog, err := os.ReadFile(logFile)
	if err != nil {
		t.Fatalf("read rpc log: %v", err)
	}
	logStr := string(rawLog)
	if !strings.Contains(logStr, `"append":"CLOWDER_SYS_RULE"`) {
		t.Fatalf("expected systemPrompt.append in session/new, got:\n%s", logStr)
	}
	if strings.Contains(logStr, `<system>\nCLOWDER_SYS_RULE`) || strings.Contains(logStr, `<system>`) {
		t.Fatalf("expected system prompt NOT duplicated into user prompt when append capability is active, got:\n%s", logStr)
	}
	if !strings.Contains(logStr, `"configId":"model","sessionId":"agy-acp-1","value":"gemini-4-hydrogen"`) {
		t.Fatalf("expected legacy model normalized to gemini-4-hydrogen, got:\n%s", logStr)
	}
	if !strings.Contains(logStr, `"configId":"thought_level","sessionId":"agy-acp-1","value":"low"`) {
		t.Fatalf("expected inferred effort low applied, got:\n%s", logStr)
	}
}

func TestPiRunnerRPCAndProbe(t *testing.T) {
	t.Parallel()
	// Unit-test probe parser (including unknown/unknown filtering).
	res, ok := parsePiProbeResponses(
		json.RawMessage(`{"thinkingLevel":"high","model":{"provider":"magpie","id":"codex/gpt-6.1-sol","name":"GPT-6.1 Sol"}}`),
		json.RawMessage(`{"models":[{"provider":"unknown","id":"unknown","name":"bad"},{"provider":"magpie","id":"codex/gpt-6.1-sol","name":"GPT-6.1 Sol","reasoning":true},{"provider":"openai-codex","id":"gpt-5.4","name":"GPT 5.4","reasoning":false}]}`),
		json.RawMessage(`{"levels":["low","medium","high","max"]}`),
	)
	if !ok {
		t.Fatalf("expected pi probe parse ok")
	}
	if res.DefaultModel != "magpie/codex/gpt-6.1-sol" || res.DefaultEffort != "high" || len(res.Options) != 2 {
		t.Fatalf("unexpected pi probe result: %+v", res)
	}
	if len(res.Options[0].EffortLevels) != 4 || len(res.Options[1].EffortLevels) != 0 {
		t.Fatalf("expected reasoning effort levels only on reasoning model, got %+v", res.Options)
	}

	if goruntime.GOOS == "windows" {
		t.Skip("requires POSIX sh fake pi binary; pure probe parser assertions passed")
	}
	// End-to-end fake pi RPC binary verifying get_state + prompt + mid-turn Steer + tool events + usage.
	binDir := t.TempDir()
	fakePi := filepath.Join(binDir, "pi")
	script := `#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
  case "$line" in
    *'"type":"get_state"'*)
      printf '{"id":"%s","type":"response","command":"get_state","success":true,"data":{"sessionId":"pi-sess-9"}}\n' "$id"
      ;;
    *'"type":"prompt"'*)
      printf '{"id":"%s","type":"response","command":"prompt","success":true,"data":{}}\n' "$id"
      printf '{"type":"message_start","message":{"role":"assistant"}}\n'
      printf '{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","delta":"plan"}}\n'
      printf '{"type":"tool_execution_start","toolCallId":"tc-1","toolName":"bash","args":{"cmd":"ls"}}\n'
      printf '{"type":"tool_execution_end","toolCallId":"tc-1","toolName":"bash","result":{"text":"ok.go"},"isError":false}\n'
      printf '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"hello "}}\n'
      ;;
    *'"type":"steer"'*)
      printf '{"id":"%s","type":"response","command":"steer","success":true,"data":{}}\n' "$id"
      printf '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"pi"}}\n'
      printf '{"type":"message_end","message":{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"hello pi"}],"usage":{"input":50,"cacheRead":10,"output":20,"cost":{"total":0.01}}}}\n'
      printf '{"type":"agent_end"}\n'
      exit 0
      ;;
  esac
done
`
	if err := os.WriteFile(fakePi, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	runner := &PiRunner{Binary: fakePi, SessionDir: t.TempDir()}
	handle, err := runner.Run(ctx, RunRequest{Prompt: "hi", Model: "magpie/codex/gpt-6.1-sol", ReasoningEffort: "high"})
	if err != nil {
		t.Fatalf("pi run failed: %v", err)
	}
	if err := handle.Steer(ctx, "add more"); err != nil {
		t.Fatalf("pi steer failed: %v", err)
	}

	var sid, text, think, tool, toolOut string
	var inTok, cacheReadTok, outTok int
	for ev := range handle.Events() {
		switch ev.Kind {
		case EventSessionInit:
			sid = ev.SessionID
		case EventTextDelta:
			text += ev.Text
		case EventThinkingDelta:
			think += ev.Text
		case EventToolUse:
			tool = ev.ToolName
		case EventToolResult:
			toolOut = ev.ToolOutput
		case EventUsage:
			inTok, cacheReadTok, outTok = ev.InputTokens, ev.CacheReadTokens, ev.OutputTokens
		case EventError:
			t.Fatalf("unexpected pi error: %s", ev.Err)
		}
	}
	if sid != "pi-sess-9" || text != "hello pi" || think != "plan" || tool != "bash" || toolOut != "ok.go" || inTok != 50 || cacheReadTok != 10 || outTok != 20 {
		t.Fatalf("unexpected pi events: sid=%q text=%q think=%q tool=%q out=%q usage=%d+%d/%d", sid, text, think, tool, toolOut, inTok, cacheReadTok, outTok)
	}
}

func TestKimiConfigProbe(t *testing.T) {
	t.Parallel()
	tomlDoc := `
# [models.commented-out]
default_model = 'kimi-k2-thinking' # inline comment
[models.kimi-k2-thinking]
provider = "moonshot"
[models."kimi-k2-0905-preview"]
provider = "moonshot"
`
	res, ok := parseKimiConfigToml(tomlDoc)
	if !ok || res.DefaultModel != "kimi-k2-thinking" || len(res.Options) != 2 {
		t.Fatalf("unexpected kimi toml probe: ok=%v res=%+v", ok, res)
	}
	if res.Options[0].ID != "kimi-k2-thinking" || res.Options[1].ID != "kimi-k2-0905-preview" {
		t.Fatalf("unexpected kimi model order: %+v", res.Options)
	}

	if kimiConfigHasAPIKey("# api_key = \"commented\"\n") {
		t.Fatalf("commented api_key must not count as logged in")
	}
	if !kimiConfigHasAPIKey("[providers.moonshot]\napi_key = 'sk-nested'\n") {
		t.Fatalf("nested provider api_key should be detected")
	}
}

func TestKimiConfigProbeEffortMetadata(t *testing.T) {
	t.Parallel()
	tomlDoc := `
default_model = "native/new-model"
[thinking]
enabled = true
effort = "medium"
[models."native/old-model"]
model = "k3"
support_efforts = ["low", "high", "max"]
default_effort = "max"
overrides = { default_effort = "low" }
[models."native/new-model"]
model = "k3.1-pro"
support_efforts = ["low", "medium", "high"]
default_effort = "high"
[models."native/default-only"]
support_efforts = ["low", "high"]
default_effort = "high"
[models."native/no-tiers"]
model = "gemini-3.1-pro"
[providers.native]
api_key = "private-sentinel"
`
	res, ok := parseKimiConfigToml(tomlDoc)
	if !ok {
		t.Fatalf("expected kimi config with declared effort metadata to parse")
	}
	if res.DefaultModel != "native/new-model" || strings.Join(res.DefaultEffortLevels, ",") != "low,medium,high" || res.DefaultEffort != "medium" {
		t.Fatalf("unexpected kimi default effort metadata: %+v", res)
	}
	byID := map[string]ModelOption{}
	for _, opt := range res.Options {
		byID[opt.ID] = opt
	}
	if got := strings.Join(byID["native/old-model"].EffortLevels, ","); got != "low,high,max" || byID["native/old-model"].DefaultEffort != "low" {
		t.Fatalf("expected overrides.default_effort to beat default_effort, got %+v", byID["native/old-model"])
	}
	if got := strings.Join(byID["native/default-only"].EffortLevels, ","); got != "low,high" || byID["native/default-only"].DefaultEffort != "high" {
		t.Fatalf("expected default_effort fallback when thinking.effort is not supported, got %+v", byID["native/default-only"])
	}
	if len(byID["native/no-tiers"].EffortLevels) != 0 || byID["native/no-tiers"].DefaultEffort != "" {
		t.Fatalf("must not invent tier levels for models without support_efforts: %+v", byID["native/no-tiers"])
	}
	if strings.Contains(fmt.Sprintf("%+v", res), "private-sentinel") {
		t.Fatalf("credential fields must not leak into probed metadata: %+v", res)
	}

	disabledDoc := `
default_model = "native/k3.1"
[thinking]
enabled = false
effort = "high"
[models."native/k3.1"]
support_efforts = ["low", "high", "max"]
default_effort = "high"
[providers.native]
api_key = "private-sentinel"
`
	res, ok = parseKimiConfigToml(disabledDoc)
	if !ok || len(res.Options) != 1 {
		t.Fatalf("expected disabled-thinking kimi config to parse: ok=%v res=%+v", ok, res)
	}
	if strings.Join(res.DefaultEffortLevels, ",") != "low,high,max" || res.DefaultEffort != "" {
		t.Fatalf("thinking.enabled=false must not guess a default effort: %+v", res)
	}
	if res.Options[0].DefaultEffort != "" || strings.Join(res.Options[0].EffortLevels, ",") != "low,high,max" {
		t.Fatalf("thinking.enabled=false must keep declared tiers but clear default effort: %+v", res.Options[0])
	}

	defaultThinkingDoc := `
default_thinking = false
default_model = "native/k3.1"
[models."native/k3.1"]
support_efforts = ["low", "high", "max"]
default_effort = "high"
`
	res, ok = parseKimiConfigToml(defaultThinkingDoc)
	if !ok || res.DefaultEffort != "" || res.Options[0].DefaultEffort != "" {
		t.Fatalf("default_thinking=false must not guess a default effort: ok=%v res=%+v", ok, res)
	}
}

func TestOpenCodeConfigAndSkipVersionProbe(t *testing.T) {
	cfg := []byte(`{"model":"anthropic/claude-sonnet-4-6","provider":{"openrouter":{"name":"OpenRouter","models":{"deepseek/r1":{"name":"DeepSeek R1"}}}}}`)
	res, ok := parseOpenCodeConfigJSON(cfg)
	if !ok || res.DefaultModel != "anthropic/claude-sonnet-4-6" || len(res.Options) != 2 || res.Options[1].ID != "openrouter/deepseek/r1" {
		t.Fatalf("unexpected opencode config probe: ok=%v res=%+v", ok, res)
	}

	// Verify LL-055 guard: DetectLocalHarnesses must NOT run `opencode --version`.
	binDir := t.TempDir()
	marker := filepath.Join(binDir, "version-called")
	ext := ""
	script := "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then touch " + marker + "; fi\n"
	if goruntime.GOOS == "windows" {
		ext = ".cmd"
		script = "@echo off\r\nif \"%~1\"==\"--version\" type nul > \"" + marker + "\"\r\n"
	}
	fakeOC := filepath.Join(binDir, "opencode"+ext)
	if err := os.WriteFile(fakeOC, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", binDir)
	isolateDetectHomeEnv(t, t.TempDir())
	_ = DetectLocalHarnesses(context.Background())
	if _, err := os.Stat(marker); err == nil {
		t.Fatalf("expected opencode --version probe to be skipped (LL-055)")
	}
}

func TestACPAndDeepSeekDSHRunner(t *testing.T) {
	t.Parallel()
	// Verify npx cache discovery for @deepseek-ai/dsh (cross-platform, runs on Windows too).
	cacheRoot := t.TempDir()
	pkgDir := filepath.Join(cacheRoot, "_npx", "hash1", "node_modules", "@deepseek-ai", "dsh")
	if err := os.MkdirAll(filepath.Join(pkgDir, "lib"), 0o755); err != nil {
		t.Fatal(err)
	}
	entry := filepath.Join(pkgDir, "lib", "bin.js")
	if err := os.WriteFile(entry, []byte("#!/usr/bin/env node\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkgDir, "package.json"), []byte(`{"name":"@deepseek-ai/dsh","bin":{"dsh":"lib/bin.js"}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := findCachedDSHEntry([]string{cacheRoot}); got != entry {
		t.Fatalf("findCachedDSHEntry = %q, want %q", got, entry)
	}

	if goruntime.GOOS == "windows" {
		t.Skip("requires POSIX sh fake dsh binary; npx cache discovery assertions passed")
	}

	binDir := t.TempDir()
	fakeDSH := filepath.Join(binDir, "dsh")
	script := `#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}}\n' "$id"
      ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"dsh-sess-1","configOptions":[{"id":"model","category":"model","currentValue":"deepseek-chat","options":[{"value":"deepseek-chat","name":"DeepSeek Chat"},{"value":"deepseek-reasoner","name":"DeepSeek R1"}]},{"id":"thought_level","category":"thought_level","currentValue":"medium","options":[{"value":"low","name":"Low"},{"value":"high","name":"High"}]}]}}\n' "$id"
      ;;
    *'"method":"session/load"'*)
      printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32001,"message":"session not found"}}\n' "$id"
      ;;
    *'"method":"session/set_config_option"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*)
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"dsh-sess-1","update":{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"step1"}}}}\n'
      printf '{"jsonrpc":"2.0","id":"perm-1","method":"session/request_permission","params":{"sessionId":"dsh-sess-1","options":[{"optionId":"allow-1","kind":"allow_once"},{"optionId":"deny-1","kind":"reject_once"}]}}\n'
      read -r permReply
      case "$permReply" in
        *'"optionId":"allow-1"'*)
          printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"dsh-sess-1","update":{"sessionUpdate":"tool_call","toolCallId":"t1","title":"bash","rawInput":{"cmd":"pwd"}}}}\n'
          printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"dsh-sess-1","update":{"sessionUpdate":"tool_call_update","toolCallId":"t1","status":"completed","content":[{"type":"text","text":"/work"}]}}}\n'
          printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"dsh-sess-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"hello dsh"}}}}\n'
          printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"dsh-sess-1","update":{"sessionUpdate":"usage_update","inputTokens":70,"outputTokens":12}}}\n'
          printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
          ;;
        *)
          printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"permission not approved"}}\n' "$id"
          ;;
      esac
      ;;
    *)
      [ -n "$id" ] && printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32601,"message":"method not found"}}\n' "$id"
      ;;
  esac
done
`
	if err := os.WriteFile(fakeDSH, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// 1. Live ACP model probing.
	probed, ok := probeACPModels(ctx, fakeDSH, []string{"--profile", "acp"})
	if !ok || probed.DefaultModel != "deepseek-chat" || len(probed.Options) != 2 || len(probed.DefaultEffortLevels) != 2 {
		t.Fatalf("unexpected ACP probe result: ok=%v res=%+v", ok, probed)
	}

	// 2. Full DeepSeekRunner (DSH ACP) turn including permission auto-approve.
	runner := &DeepSeekRunner{Binary: fakeDSH}
	handle, err := runner.Run(ctx, RunRequest{Prompt: "hello", Model: "deepseek-reasoner", ReasoningEffort: "high"})
	if err != nil {
		t.Fatalf("dsh run failed: %v", err)
	}
	var sid, think, text, tool, out string
	var inTok, outTok int
	for ev := range handle.Events() {
		switch ev.Kind {
		case EventSessionInit:
			sid = ev.SessionID
		case EventThinkingDelta:
			think += ev.Text
		case EventTextDelta:
			text += ev.Text
		case EventToolUse:
			tool = ev.ToolName
		case EventToolResult:
			out = ev.ToolOutput
		case EventUsage:
			inTok, outTok = ev.InputTokens, ev.OutputTokens
		case EventError:
			t.Fatalf("unexpected dsh error: %s", ev.Err)
		}
	}
	if sid != "dsh-sess-1" || think != "step1" || text != "hello dsh" || tool != "bash" || out != "/work" || inTok != 70 || outTok != 12 {
		t.Fatalf("unexpected dsh events: sid=%q think=%q text=%q tool=%q out=%q usage=%d/%d", sid, think, text, tool, out, inTok, outTok)
	}

	// 3. Stale session resume must return ErrSessionExpired so engine retries with full history.
	if _, err := runner.Run(ctx, RunRequest{SessionID: "stale-id", Prompt: "hello"}); !errors.Is(err, ErrSessionExpired) {
		t.Fatalf("expected ErrSessionExpired on failed ACP session/load, got %v", err)
	}
}

func TestLiveLocalHarnessesAndRunners(t *testing.T) {
	t.Parallel()
	if os.Getenv("CLOWDER_LIVE_SMOKE") != "1" {
		t.Skip("set CLOWDER_LIVE_SMOKE=1 to run against locally installed CLIs")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	harnesses := DetectLocalHarnesses(ctx)
	byID := map[string]DetectedHarness{}
	for _, h := range harnesses {
		byID[h.ID] = h
		t.Logf("harness %-12s installed=%-5v version=%-10s source=%-8s models=%d default=%q efforts=%v steer=%v",
			h.ID, h.Installed, h.Version, h.ModelsSource, len(h.ModelOptions), h.DefaultModel, h.DefaultEffortLevels, h.SupportsSteer)
	}

	if h := byID["pi"]; h.Installed {
		if h.ModelsSource != "live" || len(h.ModelOptions) == 0 {
			t.Fatalf("expected live models for installed pi, got %+v", h)
		}
		pctx, pcancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer pcancel()
		handle, err := (&PiRunner{SessionDir: t.TempDir()}).Run(pctx, RunRequest{
			Cwd:    t.TempDir(),
			Prompt: "Reply with exactly the single word OK.",
		})
		if err != nil {
			t.Fatalf("live pi run failed: %v", err)
		}
		var sid, text string
		for ev := range handle.Events() {
			if ev.Kind == EventSessionInit {
				sid = ev.SessionID
			}
			if ev.Kind == EventTextDelta {
				text += ev.Text
			}
			if ev.Kind == EventError {
				t.Fatalf("live pi error: %s", ev.Err)
			}
		}
		t.Logf("live pi result: session=%q text=%q", sid, strings.TrimSpace(text))
		if strings.TrimSpace(text) == "" {
			t.Fatalf("live pi returned empty text")
		}
	}

	if h := byID["antigravity"]; h.Installed {
		if h.ModelsSource != "live" || len(h.ModelOptions) == 0 {
			t.Fatalf("expected live models for installed antigravity, got %+v", h)
		}
		actx, acancel := context.WithTimeout(context.Background(), 45*time.Second)
		defer acancel()
		handle, err := (&AntigravityRunner{}).Run(actx, RunRequest{
			Cwd:    t.TempDir(),
			Model:  "gemini-4-hydrogen-low",
			Prompt: "Reply with exactly the single word OK.",
		})
		if err != nil {
			t.Fatalf("live agy run failed: %v", err)
		}
		var sid, text string
		for ev := range handle.Events() {
			if ev.Kind == EventSessionInit {
				sid = ev.SessionID
			}
			if ev.Kind == EventTextDelta {
				text += ev.Text
			}
			if ev.Kind == EventError {
				t.Fatalf("live agy error: %s", ev.Err)
			}
		}
		t.Logf("live agy result: session=%q text=%q", sid, strings.TrimSpace(text))
		if strings.TrimSpace(text) == "" {
			t.Fatalf("live agy returned empty text")
		}
	}

	if h := byID["grok"]; h.Installed {
		if h.ModelsSource != "live" || len(h.ModelOptions) == 0 {
			t.Fatalf("expected live models for installed grok, got %+v", h)
		}
		gctx, gcancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer gcancel()
		handle, err := (&GrokRunner{}).Run(gctx, RunRequest{
			Cwd:             t.TempDir(),
			Model:           h.DefaultModel,
			ReasoningEffort: "low",
			Prompt:          "Reply with exactly the single word OK.",
		})
		if err != nil {
			t.Fatalf("live grok acp run failed: %v", err)
		}
		var sid, text string
		var gotIn, gotOut int
		for ev := range handle.Events() {
			if ev.Kind == EventSessionInit {
				sid = ev.SessionID
			}
			if ev.Kind == EventTextDelta {
				text += ev.Text
			}
			if ev.Kind == EventUsage {
				gotIn, gotOut = ev.InputTokens, ev.OutputTokens
			}
			if ev.Kind == EventError {
				t.Fatalf("live grok acp error: %s", ev.Err)
			}
		}
		t.Logf("live grok acp result: session=%q text=%q usage=%d/%d", sid, strings.TrimSpace(text), gotIn, gotOut)
		if sid == "" || strings.TrimSpace(text) == "" {
			t.Fatalf("live grok acp returned empty session=%q or text=%q", sid, text)
		}
	}
}

func TestFormatJSONRPCErrorPreservesDataDetail(t *testing.T) {
	t.Parallel()
	got := formatJSONRPCError(-32603, "Internal error", json.RawMessage(`"NOT_FOUND (code 404): Requested entity was not found."`))
	if !strings.Contains(got, "Internal error") || !strings.Contains(got, "Requested entity was not found") {
		t.Fatalf("expected data detail preserved, got %q", got)
	}

	gotObj := formatJSONRPCError(-32000, "Server error", json.RawMessage(`{"message":"transport error (NotFound, HTTP 404): Requested entity was not found."}`))
	if !strings.Contains(gotObj, "Requested entity was not found") {
		t.Fatalf("expected object data.message preserved, got %q", gotObj)
	}

	gotDedup := formatJSONRPCError(-32603, "already detailed", json.RawMessage(`"already detailed"`))
	if gotDedup != "already detailed" {
		t.Fatalf("expected no duplication, got %q", gotDedup)
	}
}

func TestGeminiRunnerACPAndQuotaModelUsage(t *testing.T) {
	t.Parallel()
	// 1. Verify _meta.quota.model_usage resolves the real routed model when top-level model is omitted (e.g. `auto`).
	var usageEv Event
	emitACPPromptResultUsage(json.RawMessage(`{
		"stopReason":"end_turn",
		"usage":{"inputTokens":120,"outputTokens":45,"cachedReadTokens":30,"thoughtTokens":12},
		"_meta":{"quota":{"model_usage":[{"model":"gemini-3.1-pro-preview","token_count":{"input_tokens":120,"output_tokens":45}}]}}
	}`), "auto", func(ev Event) { usageEv = ev })
	if usageEv.Kind != EventUsage || usageEv.Model != "gemini-3.1-pro-preview" || usageEv.InputTokens != 120 || usageEv.OutputTokens != 45 || usageEv.CacheReadTokens != 30 || usageEv.ReasoningTokens != 12 {
		t.Fatalf("unexpected gemini ACP usage event: %+v", usageEv)
	}
	if !acpIsAuthError(errors.New("Gemini API key is missing or not configured.")) {
		t.Fatalf("expected Gemini missing API key error to classify as auth error")
	}

	// 2. Cross-platform end-to-end check against `gemini --acp --yolo` helper: probe, session/load replay suppression, usage.
	bin, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	argvPath := filepath.Join(dir, "argv.txt")
	env := map[string]string{"GO_PARITY_HELPER": "gemini-acp", "PARITY_FILE": argvPath}
	probed, ok := probeGeminiModels(withProbeEnv(context.Background(), ProbeEnvOverrides{ExtraEnv: env}), bin)
	if !ok || probed.DefaultModel != "auto" || len(probed.Options) != 2 {
		t.Fatalf("probeGeminiModels ACP failed: ok=%v %+v", ok, probed)
	}
	if raw, _ := os.ReadFile(argvPath); string(raw) != "--acp --yolo" {
		t.Fatalf("gemini args = %q, want %q", string(raw), "--acp --yolo")
	}

	r := &GeminiRunner{Binary: bin}
	h, err := r.Run(context.Background(), RunRequest{Cwd: dir, SessionID: "gem-sess-1", Prompt: "hi", Env: env})
	if err != nil {
		t.Fatalf("GeminiRunner.Run(session/load): %v", err)
	}
	var text strings.Builder
	var gotUsage Event
	for ev := range h.Events() {
		switch ev.Kind {
		case EventTextDelta:
			text.WriteString(ev.Text)
		case EventUsage:
			gotUsage = ev
		case EventError:
			t.Fatalf("unexpected error: %s", ev.Err)
		}
	}
	if text.String() != "hello acp" {
		t.Fatalf("got text %q, want %q (history replay must be suppressed)", text.String(), "hello acp")
	}
	if gotUsage.Model != "gemini-3.8-flash" || gotUsage.InputTokens != 50 || gotUsage.OutputTokens != 10 {
		t.Fatalf("unexpected usage: %+v", gotUsage)
	}
}

func TestGrokRunnerAndProbe(t *testing.T) {
	t.Parallel()
	// 1. Verify ACP CLI argument construction and subcommand ordering (`stdio` last).
	args := buildGrokACPArgs(RunRequest{
		Cwd:             "/tmp/repo",
		Model:           "grok-4.7",
		ReasoningEffort: "xhigh",
		SessionID:       "sess-prev",
	})
	want := []string{"agent", "--no-leader", "--always-approve", "--model", "grok-4.7", "--reasoning-effort", "xhigh", "stdio"}
	if strings.Join(args, " ") != strings.Join(want, " ") {
		t.Fatalf("buildGrokACPArgs = %v, want %v", args, want)
	}
	defaultArgs := buildGrokACPArgs(RunRequest{})
	if strings.Join(defaultArgs, " ") != "agent --no-leader --always-approve stdio" {
		t.Fatalf("unexpected default grok ACP args: %v", defaultArgs)
	}

	// 2. Verify fallback `grok models` text parser.
	cliModels, ok := parseGrokModelsOutput("You are not authenticated.\n\nDefault model: grok-4.6\n\nAvailable models:\n  * grok-4.6 (default)\n  - grok-4.5\n")
	if !ok || cliModels.DefaultModel != "grok-4.6" || len(cliModels.Options) != 2 || !cliModels.Options[0].IsDefault || cliModels.Options[1].ID != "grok-4.5" {
		t.Fatalf("unexpected parseGrokModelsOutput result: ok=%v %+v", ok, cliModels)
	}

	if goruntime.GOOS == "windows" {
		t.Skip("requires POSIX sh fake grok binary; arg/parser assertions passed")
	}
	// 3. End-to-end test against a fake grok ACP binary verifying:
	//    - ACP initialize model probing
	//    - session/new + vendor notifications + streaming updates + _meta.usage (with costUsdTicks)
	//    - session/load resume with history replay suppression
	//    - auth error surfacing directly without ErrSessionExpired wrapping
	dir := t.TempDir()
	fakeGrok := filepath.Join(dir, "fake-grok.sh")
	script := `#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true},"_meta":{"modelState":{"currentModelId":"grok-4.6","availableModels":[{"modelId":"grok-4.6","name":"Grok 4.6","description":"Frontier model","_meta":{"supportsReasoningEffort":true,"reasoningEffort":"high","reasoningEfforts":[{"id":"xhigh","value":"xhigh","default":false},{"id":"high","value":"high","default":true},{"id":"medium","value":"medium","default":false},{"id":"low","value":"low","default":false}]}},{"modelId":"grok-4.5","name":"Grok 4.5","_meta":{"supportsReasoningEffort":true,"reasoningEffort":"high","reasoningEfforts":[{"id":"high","value":"high","default":true},{"id":"low","value":"low","default":false}]}}]}}}}\n' "$id"
      ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","method":"_x.ai/session/setup","params":{"method":"session/new","phase":"auth","sessionId":null}}\n'
      printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"grok-sess-1","models":{"currentModelId":"grok-4.6","availableModels":[{"modelId":"grok-4.6","name":"Grok 4.6"}]}}}\n' "$id"
      ;;
    *'"method":"session/load"'*)
      case "$line" in
        *AUTH_ERR_SESSION*)
          printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"Not signed in. Run grok login."}}\n' "$id"
          ;;
        *)
          printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"grok-sess-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"REPLAY_MUST_IGNORE"}}}}\n'
          printf '{"jsonrpc":"2.0","id":%s,"result":{"models":{"currentModelId":"grok-4.6"}}}\n' "$id"
          ;;
      esac
      ;;
    *'"method":"session/prompt"'*)
      case "$line" in
        *TRIGGER_AUTH_ERR*)
          printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"Not signed in. Run grok login."}}\n' "$id"
          ;;
        *)
          printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"grok-sess-1","update":{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"checking repo"}}}}\n'
          printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"grok-sess-1","update":{"sessionUpdate":"tool_call","toolCallId":"call_1","title":"read_file","rawInput":{"path":"go.mod"}}}}\n'
          printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"grok-sess-1","update":{"sessionUpdate":"tool_call_update","toolCallId":"call_1","status":"completed","rawOutput":"module clowder"}}}\n'
          printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"grok-sess-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Hello "}}}}\n'
          printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"grok-sess-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Grok"}}}}\n'
          printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn","_meta":{"modelId":"grok-4.6","usage":{"inputTokens":120,"outputTokens":35,"cachedReadTokens":80,"cacheCreationTokens":10,"reasoningTokens":15,"apiDurationMs":420,"costUsdTicks":42000000}}}}\n' "$id"
          ;;
      esac
      ;;
  esac
done
`
	if err := os.WriteFile(fakeGrok, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// Probe live models via ACP initialize.
	probed, ok := probeGrokModels(ctx, fakeGrok)
	if !ok || probed.DefaultModel != "grok-4.6" || probed.DefaultModelLabel != "Grok 4.6" || len(probed.Options) != 2 {
		t.Fatalf("unexpected probeGrokModels result: ok=%v %+v", ok, probed)
	}
	if probed.DefaultEffort != "high" || len(probed.Options[0].EffortLevels) != 4 || len(probed.Options[1].EffortLevels) != 2 {
		t.Fatalf("unexpected per-model reasoning efforts: %+v", probed.Options)
	}
	if strings.Join(probed.Options[0].EffortLevels, ",") != "low,medium,high,xhigh" {
		t.Fatalf("expected ascending effort levels, got %v", probed.Options[0].EffortLevels)
	}

	// Stream a full successful turn over ACP.
	runner := &GrokRunner{Binary: fakeGrok}
	handle, err := runner.Run(ctx, RunRequest{
		Cwd:             dir,
		Model:           "grok-4.6",
		ReasoningEffort: "high",
		SystemPrompt:    "You are Grok in Clowder.",
		Prompt:          "Say hi",
	})
	if err != nil {
		t.Fatalf("GrokRunner.Run failed: %v", err)
	}
	if err := handle.Steer(ctx, "hi"); !errors.Is(err, ErrSteerUnsupported) {
		t.Fatalf("expected ErrSteerUnsupported, got %v", err)
	}

	var sid, model, text, think, toolName, toolOut string
	var gotIn, gotOut, gotCacheRead, gotCacheWrite, gotReason int
	var gotDurMS, gotAPIDurMS int64
	var gotCost float64
	for ev := range handle.Events() {
		switch ev.Kind {
		case EventSessionInit:
			sid = ev.SessionID
			model = ev.Model
		case EventTextDelta:
			text += ev.Text
		case EventThinkingDelta:
			think += ev.Text
		case EventToolUse:
			toolName = ev.ToolName
		case EventToolResult:
			toolOut = ev.ToolOutput
		case EventUsage:
			gotIn, gotOut = ev.InputTokens, ev.OutputTokens
			gotCacheRead, gotCacheWrite, gotReason = ev.CacheReadTokens, ev.CacheWriteTokens, ev.ReasoningTokens
			gotCost = ev.CostUSD
			gotDurMS = ev.DurationMS
			gotAPIDurMS = ev.APIDurationMS
			if ev.Model != "" {
				model = ev.Model
			}
		case EventError:
			t.Fatalf("unexpected error event: %s", ev.Err)
		}
	}
	if sid != "grok-sess-1" || model != "grok-4.6" || text != "Hello Grok" || think != "checking repo" || toolName != "read_file" || toolOut != "module clowder" {
		t.Fatalf("unexpected streamed output: sid=%q model=%q text=%q think=%q tool=%q out=%q", sid, model, text, think, toolName, toolOut)
	}
	if gotIn != 120 || gotOut != 35 || gotCacheRead != 80 || gotCacheWrite != 10 || gotReason != 15 || gotDurMS != 0 || gotAPIDurMS != 420 || gotCost < 0.00419 || gotCost > 0.00421 {
		t.Fatalf("unexpected usage: in=%d out=%d cr=%d cw=%d reason=%d dur=%d apiDur=%d cost=%v", gotIn, gotOut, gotCacheRead, gotCacheWrite, gotReason, gotDurMS, gotAPIDurMS, gotCost)
	}

	// Verify session/load resume suppresses replay chunks.
	resumeHandle, err := runner.Run(ctx, RunRequest{
		Cwd:       dir,
		SessionID: "grok-sess-1",
		Model:     "grok-4.6",
		Prompt:    "Continue",
	})
	if err != nil {
		t.Fatalf("GrokRunner.Run resume failed: %v", err)
	}
	var resumedText string
	for ev := range resumeHandle.Events() {
		if ev.Kind == EventTextDelta {
			resumedText += ev.Text
		}
		if ev.Kind == EventError {
			t.Fatalf("unexpected resume error: %s", ev.Err)
		}
	}
	if strings.Contains(resumedText, "REPLAY_MUST_IGNORE") || resumedText != "Hello Grok" {
		t.Fatalf("expected replay suppressed on resume, got %q", resumedText)
	}

	// Verify auth error on session/load is not misclassified as ErrSessionExpired.
	if _, err := runner.Run(ctx, RunRequest{Cwd: dir, SessionID: "AUTH_ERR_SESSION", Prompt: "hi"}); err == nil || errors.Is(err, ErrSessionExpired) || !strings.Contains(err.Error(), "Not signed in") {
		t.Fatalf("expected direct auth error (not ErrSessionExpired), got %v", err)
	}

	// Verify prompt RPC error surfaces as EventError cleanly.
	errHandle, err := runner.Run(ctx, RunRequest{Cwd: dir, Prompt: "TRIGGER_AUTH_ERR"})
	if err != nil {
		t.Fatalf("GrokRunner error run start failed: %v", err)
	}
	var errCount int
	var errMsg string
	for ev := range errHandle.Events() {
		if ev.Kind == EventError {
			errCount++
			errMsg = ev.Err
		}
	}
	if errCount != 1 || !strings.Contains(errMsg, "Not signed in") {
		t.Fatalf("expected single auth error event, got count=%d msg=%q", errCount, errMsg)
	}
}

func runPiRecoveryHelper(mode string) {
	scan := bufio.NewScanner(os.Stdin)
	prompted := false
	for scan.Scan() {
		var q struct{ ID, Type string }
		if json.Unmarshal(scan.Bytes(), &q) != nil {
			return
		}
		reply := func(data string) {
			fmt.Printf(`{"type":"response","id":%q,"command":%q,"success":true,"data":%s}`+"\n", q.ID, q.Type, data)
		}
		switch q.Type {
		case "get_state":
			if !prompted && mode == "cold" {
				continue
			}
			if !prompted && (mode == "fast" || mode == "cancel") {
				fmt.Printf(`{"type":"response","id":%q,"command":"get_state","success":false,"error":"not ready"}`+"\n", q.ID)
				continue
			}
			reply(`{"sessionId":"pi-test","model":{"provider":"google-ai-ultra","id":"gemini-4-neon"}}`)
			if prompted && mode == "fast" {
				fmt.Println(`{"type":"agent_end"}`)
				return
			}
		case "prompt":
			prompted = true
			if mode == "compaction" {
				reply(`{"disposition":"started"}`)
				fmt.Println(`{"type":"message_end","message":{"role":"assistant","stopReason":"length","content":[{"type":"text","text":"cut"}]}}`)
				fmt.Println(`{"type":"agent_end","willRetry":false}`)
				fmt.Println(`{"type":"compaction_start","reason":"overflow"}`)
				fmt.Println(`{"type":"compaction_end","reason":"overflow","result":{"summary":"kept","tokensBefore":150000,"estimatedTokensAfter":30000},"aborted":false,"willRetry":true}`)
				fmt.Println(`{"type":"message_end","message":{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"recovered"}]}}`)
				fmt.Println(`{"type":"agent_end","willRetry":false}`)
				fmt.Println(`{"type":"agent_settled"}`)
				continue
			}
			reply("{}")
			switch mode {
			case "cold":
				for range 100 {
					fmt.Println(`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"x"}}`)
				}
			case "fast", "cancel":
			default:
				fmt.Println(`{"type":"message_end","message":{"role":"assistant","stopReason":"error","errorMessage":"ECONNRESET"}}`)
				if mode == "eof" {
					return
				}
				if mode == "legacy" {
					fmt.Println(`{"type":"agent_end"}`)
					continue
				}
				fmt.Println(`{"type":"agent_end","willRetry":true}`)
				fmt.Println(`{"type":"auto_retry_start","attempt":1,"maxAttempts":1,"delayMs":10,"errorMessage":"ECONNRESET"}`)
				if mode == "success" {
					fmt.Println(`{"type":"message_end","message":{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"ok"}]}}`)
				} else {
					fmt.Println(`{"type":"message_end","message":{"role":"assistant","stopReason":"error","errorMessage":"Google stream ended before interaction.completed"}}`)
				}
				fmt.Println(`{"type":"agent_end","willRetry":false}`)
			}
		case "steer":
			reply("{}")
			fmt.Println(`{"type":"agent_settled"}`)
		case "abort":
			reply("{}")
			return
		}
	}
}

func TestPiRunnerRecovery(t *testing.T) {
	t.Parallel()
	bin, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ mode, wantErr string }{
		{"success", ""}, {"exhausted", "Google stream ended before interaction.completed"}, {"legacy", "ECONNRESET"}, {"eof", "ECONNRESET"}, {"cold", ""}, {"fast", ""}, {"cancel", ""}, {"compaction", ""},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			t.Parallel()
			ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
			defer cancel()
			runner := PiRunner{Binary: bin, SessionDir: t.TempDir()}
			if tc.mode == "cold" {
				runner.stateTimeout = 150 * time.Millisecond
			}
			h, err := runner.Run(ctx, RunRequest{Prompt: "test", Env: map[string]string{"GO_PARITY_HELPER": "pi-recovery-" + tc.mode}})
			if err != nil {
				t.Fatal(err)
			}
			if tc.mode == "cancel" {
				cancel()
			}
			var text string
			var errs []string
			var compactions int
			var session, done bool
			for ev := range h.Events() {
				switch ev.Kind {
				case EventSessionInit:
					session = ev.SessionID == "pi-test" && ev.Model == "gemini-4-neon"
					if tc.mode == "cold" {
						if err := h.Steer(ctx, "finish"); err != nil {
							t.Fatal(err)
						}
					}
				case EventTextDelta:
					text += ev.Text
				case EventCompaction:
					compactions++
				case EventError:
					errs = append(errs, ev.Err)
				case EventDone:
					done = true
				}
			}
			if !done || ctx.Err() == context.DeadlineExceeded {
				t.Fatalf("turn did not finish: %v", errs)
			}
			if tc.mode == "cancel" {
				return
			}
			if tc.wantErr == "" && len(errs) != 0 || tc.wantErr != "" && (len(errs) != 1 || errs[0] != tc.wantErr) {
				t.Fatalf("errors %q, want %q", errs, tc.wantErr)
			}
			if tc.mode == "success" && text != "ok" {
				t.Fatalf("retry output %q", text)
			}
			if tc.mode == "compaction" && (compactions != 2 || text != "cutrecovered") {
				t.Fatalf("compaction recovery got compactions=%d text=%q", compactions, text)
			}
			if tc.mode == "cold" && (!session || len(text) != 100) {
				t.Fatalf("session=%v, text length=%d", session, len(text))
			}
		})
	}
}
