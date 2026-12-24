package runtime

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func buildBenchACPPayload() ([]json.RawMessage, int64) {
	frames := make([]json.RawMessage, 0, 1300)
	var totalBytes int64
	add := func(v any) {
		raw, err := json.Marshal(v)
		if err != nil {
			panic(err)
		}
		frames = append(frames, raw)
		totalBytes += int64(len(raw))
	}

	thinkChunk := strings.Repeat("reasoning step detail for architecture analysis. ", 16)  // ~784 B
	textChunk := strings.Repeat("这是一段用于基准测试的中文长回复内容，包含代码块和说明。", 24)                        // ~1.8 KB
	toolOut := strings.Repeat("line output from shell command execution benchmark\n", 180) // ~8.8 KB

	for i := 0; i < 200; i++ {
		add(map[string]any{
			"sessionId": "sess-bench",
			"update": map[string]any{
				"sessionUpdate": "agent_thought_chunk",
				"content":       map[string]any{"type": "text", "text": thinkChunk},
			},
		})
	}
	for i := 0; i < 50; i++ {
		id := fmt.Sprintf("call-%03d", i)
		add(map[string]any{
			"sessionId": "sess-bench",
			"update": map[string]any{
				"sessionUpdate": "tool_call",
				"toolCallId":    id,
				"title":         "run_command",
				"kind":          "execute",
				"rawInput":      map[string]any{"command": fmt.Sprintf("go test ./internal/pkg%d", i)},
			},
		})
		add(map[string]any{
			"sessionId": "sess-bench",
			"update": map[string]any{
				"sessionUpdate": "tool_call_update",
				"toolCallId":    id,
				"title":         "run_command",
				"status":        "completed",
				"content":       []map[string]any{{"type": "text", "text": toolOut}},
			},
		})
	}
	for i := 0; i < 1000; i++ {
		add(map[string]any{
			"sessionId": "sess-bench",
			"update": map[string]any{
				"sessionUpdate": "agent_message_chunk",
				"content":       map[string]any{"type": "text", "text": textChunk},
			},
		})
	}
	add(map[string]any{
		"sessionId": "sess-bench",
		"update": map[string]any{
			"sessionUpdate":    "usage_update",
			"model":            "gemini-4-neon",
			"inputTokens":      48000,
			"outputTokens":     6200,
			"cachedReadTokens": 32000,
			"costUsd":          0.142,
		},
	})
	return frames, totalBytes
}

func buildBenchClaudePayload() ([][]byte, int64) {
	lines := make([][]byte, 0, 1300)
	var totalBytes int64
	add := func(v any) {
		raw, err := json.Marshal(v)
		if err != nil {
			panic(err)
		}
		lines = append(lines, raw)
		totalBytes += int64(len(raw))
	}

	thinkChunk := strings.Repeat("claude reasoning block trace for benchmark. ", 16)
	textChunk := strings.Repeat("这是一段用于基准测试的 Claude 流式中文长回复内容。", 26)
	toolOut := strings.Repeat("command stdout line for claude parser benchmark\n", 180)

	add(map[string]any{
		"type":       "system",
		"subtype":    "init",
		"session_id": "claude-sess-bench",
		"model":      "claude-opus-5-5",
	})
	add(map[string]any{
		"type": "stream_event",
		"event": map[string]any{
			"type":    "message_start",
			"message": map[string]any{"id": "msg-1", "model": "claude-opus-5-5"},
		},
	})
	for i := 0; i < 200; i++ {
		add(map[string]any{
			"type": "stream_event",
			"event": map[string]any{
				"type":  "content_block_delta",
				"delta": map[string]any{"type": "thinking_delta", "thinking": thinkChunk},
			},
		})
	}
	for i := 0; i < 50; i++ {
		id := fmt.Sprintf("toolu_%03d", i)
		add(map[string]any{
			"type": "assistant",
			"message": map[string]any{
				"id":    fmt.Sprintf("msg-tool-%d", i),
				"model": "claude-opus-5-5",
				"content": []map[string]any{{
					"type":  "tool_use",
					"id":    id,
					"name":  "Bash",
					"input": map[string]any{"command": fmt.Sprintf("go test ./internal/pkg%d", i)},
				}},
			},
		})
		add(map[string]any{
			"type": "user",
			"message": map[string]any{
				"content": []map[string]any{{
					"type":        "tool_result",
					"tool_use_id": id,
					"content":     toolOut,
				}},
			},
		})
	}
	for i := 0; i < 1000; i++ {
		add(map[string]any{
			"type": "stream_event",
			"event": map[string]any{
				"type":  "content_block_delta",
				"delta": map[string]any{"type": "text_delta", "text": textChunk},
			},
		})
	}
	add(map[string]any{
		"type":            "result",
		"subtype":         "success",
		"session_id":      "claude-sess-bench",
		"total_cost_usd":  0.195,
		"duration_ms":     12400,
		"duration_api_ms": 9800,
		"usage": map[string]any{
			"input_tokens":            51000,
			"cache_read_input_tokens": 36000,
			"output_tokens":           6400,
			"thinking_tokens":         1800,
		},
	})
	return lines, totalBytes
}

type codexBenchNotif struct {
	method string
	params json.RawMessage
}

func buildBenchCodexPayload() ([]codexBenchNotif, int64) {
	notifs := make([]codexBenchNotif, 0, 1300)
	var totalBytes int64
	add := func(method string, v any) {
		raw, err := json.Marshal(v)
		if err != nil {
			panic(err)
		}
		notifs = append(notifs, codexBenchNotif{method: method, params: raw})
		totalBytes += int64(len(raw))
	}

	thinkChunk := strings.Repeat("codex reasoning delta line for performance benchmark. ", 14)
	textChunk := strings.Repeat("这是一段用于基准测试的 Codex 流式中文长回复内容。", 26)
	toolOut := strings.Repeat("shell command output line for codex parser benchmark\n", 180)

	add("thread/started", map[string]any{"thread": map[string]any{"id": "thr-bench"}})
	for i := 0; i < 200; i++ {
		add("item/reasoning/textDelta", map[string]any{
			"threadId": "thr-bench",
			"turnId":   "turn-bench",
			"delta":    thinkChunk,
		})
	}
	for i := 0; i < 50; i++ {
		id := fmt.Sprintf("cmd-%03d", i)
		add("item/started", map[string]any{
			"threadId": "thr-bench",
			"turnId":   "turn-bench",
			"item": map[string]any{
				"id":      id,
				"type":    "commandExecution",
				"command": fmt.Sprintf("go test ./internal/pkg%d", i),
			},
		})
		add("item/completed", map[string]any{
			"threadId": "thr-bench",
			"turnId":   "turn-bench",
			"item": map[string]any{
				"id":               id,
				"type":             "commandExecution",
				"command":          fmt.Sprintf("go test ./internal/pkg%d", i),
				"aggregatedOutput": toolOut,
				"exitCode":         0,
				"status":           "completed",
			},
		})
	}
	for i := 0; i < 1000; i++ {
		add("item/agentMessage/delta", map[string]any{
			"threadId": "thr-bench",
			"turnId":   "turn-bench",
			"itemId":   "msg-1",
			"delta":    textChunk,
		})
	}
	add("thread/tokenUsage/updated", map[string]any{
		"threadId": "thr-bench",
		"turnId":   "turn-bench",
		"tokenUsage": map[string]any{
			"total": map[string]any{
				"inputTokens":           49000,
				"cachedInputTokens":     34000,
				"outputTokens":          6100,
				"reasoningOutputTokens": 1500,
			},
		},
	})
	add("turn/completed", map[string]any{
		"threadId": "thr-bench",
		"turnId":   "turn-bench",
		"turn":     map[string]any{"id": "turn-bench", "status": "completed"},
	})
	return notifs, totalBytes
}

func TestACPParserBoundedTailExecutorError(t *testing.T) {
	t.Parallel()
	// 1. Multi-MB normal output followed by trailing executor error line must still be detected.
	p := &acpEventParser{}
	longLine := strings.Repeat("normal assistant output chunk ", 300) + "\n" // ~9 KB per line
	for i := 0; i < 10; i++ {
		p.appendAssistantText(longLine)
	}
	p.appendAssistantText("⚠ agent executor error: upstream rate limit\n")
	if got := extractACPExecutorError(p.takeTurnAssistantText()); got != "agent executor error: upstream rate limit" {
		t.Fatalf("expected trailing executor error after long reply, got %q", got)
	}

	// 2. Single unbroken >4KB line containing error text in the middle must not false-positive.
	p.appendAssistantText(strings.Repeat("a", 5000) + "agent executor error: fake")
	if got := extractACPExecutorError(p.takeTurnAssistantText()); got != "" {
		t.Fatalf("expected no false positive on unbroken long line, got %q", got)
	}

	// 3. Direct short executor error without newlines still matches.
	p.appendAssistantText("agent executor error: direct fail")
	if got := extractACPExecutorError(p.takeTurnAssistantText()); got != "agent executor error: direct fail" {
		t.Fatalf("expected direct short executor error, got %q", got)
	}
}

func BenchmarkACPParserLongReply(b *testing.B) {
	frames, totalBytes := buildBenchACPPayload()
	b.SetBytes(totalBytes)
	b.ReportAllocs()
	b.ResetTimer()
	var emitted int
	for i := 0; i < b.N; i++ {
		p := &acpEventParser{defaultModel: "gemini-4-neon"}
		for _, fr := range frames {
			p.HandleUpdate(fr, "sess-bench", func(Event) { emitted++ })
		}
		_ = p.takeTurnAssistantText()
	}
	if emitted == 0 {
		b.Fatal("expected parsed ACP events")
	}
}

func BenchmarkClaudeParserLongReply(b *testing.B) {
	lines, totalBytes := buildBenchClaudePayload()
	b.SetBytes(totalBytes)
	b.ReportAllocs()
	b.ResetTimer()
	var emitted int
	for i := 0; i < b.N; i++ {
		p := newClaudeStreamParser()
		for _, line := range lines {
			p.HandleLine(line, func(Event) { emitted++ })
		}
	}
	if emitted == 0 {
		b.Fatal("expected parsed Claude events")
	}
}

func BenchmarkCodexParserLongReply(b *testing.B) {
	notifs, totalBytes := buildBenchCodexPayload()
	b.SetBytes(totalBytes)
	b.ReportAllocs()
	b.ResetTimer()
	var emitted int
	for i := 0; i < b.N; i++ {
		p := &codexAppServerParser{}
		p.SetRootThread("thr-bench")
		p.SetRootTurn("turn-bench")
		for _, n := range notifs {
			p.HandleNotification(n.method, n.params, func(Event) { emitted++ })
		}
	}
	if emitted == 0 {
		b.Fatal("expected parsed Codex events")
	}
}
