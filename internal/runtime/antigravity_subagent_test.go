package runtime

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func writeTranscriptLine(t *testing.T, path string, obj any) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir transcript dir: %v", err)
	}
	b, err := json.Marshal(obj)
	if err != nil {
		t.Fatalf("marshal transcript line: %v", err)
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		t.Fatalf("open transcript: %v", err)
	}
	defer f.Close()
	if _, err := f.Write(append(b, '\n')); err != nil {
		t.Fatalf("write transcript: %v", err)
	}
}

func TestAntigravitySubagentTracker_LifecycleAndBaselineIsolation(t *testing.T) {
	t.Parallel()
	appDir := t.TempDir()
	parentID := "parent-conv-1"
	oldChildID := "old-child-before-turn"
	child1ID := "child-conv-1"
	child2ID := "child-conv-2"

	parentPath, ok := antigravityTranscriptPath(appDir, parentID)
	if !ok {
		t.Fatal("expected valid parent transcript path")
	}

	// Historical subagent from an earlier turn must be ignored by baseline offset.
	writeTranscriptLine(t, parentPath, map[string]any{
		"type":    "GENERIC",
		"status":  "DONE",
		"content": "Created the following subagent:\n{\"conversationId\": \"" + oldChildID + "\"}",
	})

	var (
		mu     sync.Mutex
		events []Event
	)
	emit := func(ev Event) {
		mu.Lock()
		events = append(events, ev)
		mu.Unlock()
	}

	tracker := newAntigravitySubagentTracker(appDir, parentID, emit, 15*time.Millisecond)
	parser := &acpEventParser{
		emittedTools: map[string]string{},
		toolObserver: tracker,
	}

	// Dispatch two subagents in parallel; ACP immediately sends completed tool_call_update.
	for _, tc := range []struct {
		id   string
		role string
	}{
		{"call-1", "Slice 1 Chat Core"},
		{"call-2", "Slice 2 Settings"},
	} {
		useParams, _ := json.Marshal(map[string]any{
			"sessionId": parentID,
			"update": map[string]any{
				"sessionUpdate": "tool_call",
				"toolCallId":    tc.id,
				"title":         "Run invoke_subagent",
				"rawInput":      map[string]any{"Role": tc.role, "TypeName": "self", "Prompt": "work"},
			},
		})
		parser.HandleUpdate(useParams, parentID, emit)

		doneParams, _ := json.Marshal(map[string]any{
			"sessionId": parentID,
			"update": map[string]any{
				"sessionUpdate": "tool_call_update",
				"toolCallId":    tc.id,
				"title":         "Run invoke_subagent",
				"status":        "completed",
			},
		})
		parser.HandleUpdate(doneParams, parentID, emit)
	}

	// Verify premature tool_result was suppressed for both calls.
	mu.Lock()
	for _, ev := range events {
		if ev.Kind == EventToolResult {
			mu.Unlock()
			t.Fatalf("expected premature tool_result to be intercepted, got %+v", ev)
		}
	}
	mu.Unlock()

	// Parent transcript records the two new child conversation IDs.
	writeTranscriptLine(t, parentPath, map[string]any{
		"type":    "GENERIC",
		"status":  "DONE",
		"content": "Created the following subagent:\n{\"conversationId\": \"" + child1ID + "\"}",
	})
	writeTranscriptLine(t, parentPath, map[string]any{
		"type":    "GENERIC",
		"status":  "DONE",
		"content": "Created the following subagent:\n{\"conversationId\": \"" + child2ID + "\"}",
	})

	// Child 1 executes read_file + edit_file; Child 2 runs a command.
	child1Path, _ := antigravityTranscriptPath(appDir, child1ID)
	child2Path, _ := antigravityTranscriptPath(appDir, child2ID)
	writeTranscriptLine(t, child1Path, map[string]any{
		"type":   "PLANNER_RESPONSE",
		"status": "DONE",
		"tool_calls": []map[string]any{
			{"name": "read_file", "args": map[string]any{"Path": `"/repo/web/src/ChatPane.tsx"`}},
			{"name": "edit_file", "args": map[string]any{"Path": `"/repo/web/src/ChatPane.tsx"`}},
		},
	})
	writeTranscriptLine(t, child2Path, map[string]any{
		"type":   "PLANNER_RESPONSE",
		"status": "DONE",
		"tool_calls": []map[string]any{
			{"name": "run_command", "args": map[string]any{"CommandLine": `"npm test"`, "toolSummary": `"Run frontend tests"`}},
		},
	})

	// Wait for live progress events from both children.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		var got1, got2 bool
		for _, ev := range events {
			if ev.Kind == EventToolProgress && ev.ToolUseID == "call-1" && strings.Contains(ev.ToolOutput, "编辑 ChatPane.tsx") {
				got1 = true
			}
			if ev.Kind == EventToolProgress && ev.ToolUseID == "call-2" && strings.Contains(ev.ToolOutput, "运行 Run frontend tests") {
				got2 = true
			}
		}
		mu.Unlock()
		if got1 && got2 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}

	// Child 1 reports completion back to parent via SYSTEM_MESSAGE.
	writeTranscriptLine(t, parentPath, map[string]any{
		"type":    "SYSTEM_MESSAGE",
		"source":  "SYSTEM",
		"status":  "DONE",
		"content": "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-19T06:39:07Z sender=" + child1ID + " priority=HIGH content=已完成 Slice 1 迁移并通过检查\n</SYSTEM_MESSAGE>",
	})

	var res1 *Event
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		for i := range events {
			if events[i].Kind == EventToolResult && events[i].ToolUseID == "call-1" {
				cp := events[i]
				res1 = &cp
				break
			}
		}
		mu.Unlock()
		if res1 != nil {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if res1 == nil {
		t.Fatal("expected call-1 to emit final EventToolResult after parent SYSTEM_MESSAGE")
	}
	if res1.ToolStatus != "ok" || !strings.Contains(res1.ToolOutput, "已完成 Slice 1 迁移并通过检查") || !strings.Contains(res1.ToolOutput, "编辑 ChatPane.tsx") {
		t.Fatalf("unexpected call-1 final result: %+v", *res1)
	}

	// Cancel parent while child 2 is still running: Finish(true) must cleanly close call-2 as error.
	tracker.Finish(true, emit)

	mu.Lock()
	defer mu.Unlock()
	var res2 *Event
	for i := range events {
		if events[i].Kind == EventToolResult && events[i].ToolUseID == "call-2" {
			cp := events[i]
			res2 = &cp
		}
	}
	if res2 == nil {
		t.Fatal("expected call-2 to emit EventToolResult on Finish(canceled)")
	}
	if res2.ToolStatus != "error" || !strings.Contains(res2.ToolOutput, "已取消执行") {
		t.Fatalf("unexpected call-2 canceled result: %+v", *res2)
	}
}

func TestAntigravitySubagentTracker_LaunchFailurePassesThrough(t *testing.T) {
	t.Parallel()
	appDir := t.TempDir()
	var events []Event
	emit := func(ev Event) { events = append(events, ev) }

	tracker := newAntigravitySubagentTracker(appDir, "parent-fail", emit, 15*time.Millisecond)
	defer tracker.Finish(false, emit)

	if tracker.InterceptToolResult("call-err", "Run invoke_subagent", "error", "agent not found") {
		t.Fatal("launch failure should not be intercepted")
	}
}

func TestReadJSONLLinesFromOffset_IncompleteTrailingLine(t *testing.T) {
	t.Parallel()
	p := filepath.Join(t.TempDir(), "transcript.jsonl")
	if err := os.WriteFile(p, []byte("{\"a\":1}\n{\"b\":2"), 0o644); err != nil {
		t.Fatal(err)
	}
	lines, off := readJSONLLinesFromOffset(p, 0)
	if len(lines) != 1 || string(lines[0]) != `{"a":1}` || off != int64(len("{\"a\":1}\n")) {
		t.Fatalf("unexpected partial read: lines=%q off=%d", lines, off)
	}
	f, err := os.OpenFile(p, os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString("}\n")
	_ = f.Close()

	lines2, off2 := readJSONLLinesFromOffset(p, off)
	if len(lines2) != 1 || string(lines2[0]) != `{"b":2}` || off2 <= off {
		t.Fatalf("unexpected resumed read: lines=%q off2=%d", lines2, off2)
	}
}

func TestReadJSONLLinesFromOffset_SkipsOversizedLineOverChunkCap(t *testing.T) {
	t.Parallel()
	p := filepath.Join(t.TempDir(), "big.jsonl")
	bigLine := `{"huge":"` + strings.Repeat("x", maxAntigravityTranscriptChunkBytes+4096) + "\"}\n"
	tailLine := "{\"after\":true}\n"
	if err := os.WriteFile(p, []byte(bigLine+tailLine), 0o644); err != nil {
		t.Fatal(err)
	}
	lines1, off1 := readJSONLLinesFromOffset(p, 0)
	if len(lines1) != 0 || off1 != int64(len(bigLine)) {
		t.Fatalf("expected oversized line skip to offset %d, got lines=%d off=%d", len(bigLine), len(lines1), off1)
	}
	lines2, off2 := readJSONLLinesFromOffset(p, off1)
	if len(lines2) != 1 || string(lines2[0]) != `{"after":true}` || off2 != int64(len(bigLine)+len(tailLine)) {
		t.Fatalf("expected clean read after oversized line, got lines=%q off=%d", lines2, off2)
	}
}

func TestAntigravitySubagentTracker_TitleMutationAndFailedPendingCleanup(t *testing.T) {
	t.Parallel()
	appDir := t.TempDir()
	var events []Event
	emit := func(ev Event) { events = append(events, ev) }

	tracker := newAntigravitySubagentTracker(appDir, "parent-edge", emit, 15*time.Millisecond)
	defer tracker.Finish(false, emit)

	// Rewritten title on completion frame must still be intercepted via pendingMeta.
	tracker.OnToolUse("call-mut", "Run invoke_subagent", `{"Role":"Reviewer"}`)
	if !tracker.InterceptToolResult("call-mut", "Launched subagent Reviewer", "ok", "") {
		t.Fatal("expected InterceptToolResult to honor tracked pendingMeta even when title changed")
	}

	// Launch error must clean up pendingMeta and pass through.
	tracker.OnToolUse("call-bad", "Run invoke_subagent", `{"Role":"Bad"}`)
	if tracker.InterceptToolResult("call-bad", "Run invoke_subagent", "error", "boom") {
		t.Fatal("launch error must not be intercepted")
	}
	tracker.mu.Lock()
	_, leaked := tracker.pendingMeta["call-bad"]
	tracker.mu.Unlock()
	if leaked {
		t.Fatal("expected failed launch to clean up pendingMeta")
	}
}
