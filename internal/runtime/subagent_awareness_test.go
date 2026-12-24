package runtime

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestCodexParser_CollabAgentAndSubAgentActivity(t *testing.T) {
	t.Parallel()
	p := &codexAppServerParser{}
	var events []Event
	emit := func(ev Event) { events = append(events, ev) }

	startParams, _ := json.Marshal(map[string]any{
		"item": map[string]any{
			"id":                "collab-1",
			"type":              "collabAgentToolCall",
			"tool":              "spawnAgent",
			"prompt":            "Inspect API routes",
			"model":             "gpt-6.3-astra",
			"reasoningEffort":   "medium",
			"receiverThreadIds": []string{"thread-abc12345"},
		},
	})
	p.HandleNotification("item/started", startParams, emit)

	doneParams, _ := json.Marshal(map[string]any{
		"item": map[string]any{
			"id":                "collab-1",
			"type":              "collabAgentToolCall",
			"tool":              "spawnAgent",
			"status":            "completed",
			"receiverThreadIds": []string{"thread-abc12345"},
			"agentsStates": map[string]any{
				"thread-abc12345": map[string]any{
					"status":  "completed",
					"message": "Found 3 handlers",
				},
			},
		},
	})
	p.HandleNotification("item/completed", doneParams, emit)

	actParams, _ := json.Marshal(map[string]any{
		"item": map[string]any{
			"id":            "sub-act-1",
			"type":          "subAgentActivity",
			"agentPath":     "/root/reviewer",
			"agentThreadId": "thread-abc12345",
			"kind":          "completed",
		},
	})
	p.HandleNotification("item/completed", actParams, emit)

	if len(events) != 4 {
		t.Fatalf("expected 4 events (collab use+result, activity use+result), got %d: %+v", len(events), events)
	}
	if events[0].Kind != EventToolUse || events[0].ToolName != "subagent:spawnAgent" || !strings.Contains(events[0].ToolInput, "Inspect API routes") {
		t.Fatalf("unexpected collab tool_use: %+v", events[0])
	}
	if events[1].Kind != EventToolResult || events[1].ToolStatus != "ok" || !strings.Contains(events[1].ToolOutput, "Found 3 handlers") {
		t.Fatalf("unexpected collab tool_result: %+v", events[1])
	}
	if events[2].Kind != EventToolUse || events[2].ToolName != "subagent:activity" || !strings.Contains(events[2].ToolInput, "/root/reviewer") {
		t.Fatalf("unexpected subAgentActivity tool_use: %+v", events[2])
	}
	if events[3].Kind != EventToolResult || events[3].ToolStatus != "ok" || !strings.Contains(events[3].ToolOutput, "已完成") {
		t.Fatalf("unexpected subAgentActivity tool_result: %+v", events[3])
	}
}

func TestClaudeParser_SubagentParentToolUseRoutingAndIsolation(t *testing.T) {
	t.Parallel()
	p := newClaudeStreamParser()
	var events []Event
	emit := func(ev Event) { events = append(events, ev) }

	lines := []string{
		// Parent spawns Agent tool
		`{"type":"assistant","message":{"id":"m1","content":[{"type":"tool_use","id":"agent-tu-1","name":"Agent","input":{"description":"Explore parser","subagent_type":"Explore"}}]}}`,
		// Child streaming text must NOT leak into parent EventTextDelta
		`{"type":"stream_event","parent_tool_use_id":"agent-tu-1","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"internal subagent draft"}}}`,
		// Child tool_use routes to parent EventToolProgress
		`{"type":"assistant","parent_tool_use_id":"agent-tu-1","message":{"id":"m-sub-1","content":[{"type":"tool_use","id":"child-tu-1","name":"Read","input":{"file_path":"/repo/internal/runtime/acp.go"}},{"type":"text","text":"subagent internal prose"}]}}`,
		// Native task_progress system notification routes to parent EventToolProgress
		`{"type":"system","subtype":"task_progress","tool_use_id":"agent-tu-1","last_tool_name":"Grep","description":"Search ACP hooks"}`,
		// Child tool error attaches to parent progress without orphan tool_result
		`{"type":"user","parent_tool_use_id":"agent-tu-1","message":{"content":[{"type":"tool_result","tool_use_id":"child-tu-1","is_error":true,"content":"file not found"}]}}`,
		// Parent receives final Agent tool_result
		`{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"agent-tu-1","is_error":false,"content":"Done exploring"}]}}`,
	}
	for _, ln := range lines {
		p.HandleLine([]byte(ln), emit)
	}

	var progressOuts []string
	var finalResult *Event
	for i := range events {
		ev := events[i]
		if ev.Kind == EventTextDelta {
			t.Fatalf("subagent text leaked to parent EventTextDelta: %q", ev.Text)
		}
		if ev.Kind == EventToolUse && ev.ToolUseID != "agent-tu-1" {
			t.Fatalf("subagent tool_use leaked to top level: %+v", ev)
		}
		if ev.Kind == EventToolProgress {
			if ev.ToolUseID != "agent-tu-1" {
				t.Fatalf("expected progress on agent-tu-1, got %+v", ev)
			}
			progressOuts = append(progressOuts, ev.ToolOutput)
		}
		if ev.Kind == EventToolResult {
			if ev.ToolUseID != "agent-tu-1" {
				t.Fatalf("unexpected orphan tool_result: %+v", ev)
			}
			cp := ev
			finalResult = &cp
		}
	}

	if len(progressOuts) != 3 {
		t.Fatalf("expected 3 parent progress updates, got %d: %#v", len(progressOuts), progressOuts)
	}
	lastProg := progressOuts[len(progressOuts)-1]
	if !strings.Contains(lastProg, "读取 acp.go") || !strings.Contains(lastProg, "Grep · Search ACP hooks") || !strings.Contains(lastProg, "file not found") {
		t.Fatalf("unexpected aggregated subagent progress:\n%s", lastProg)
	}
	if finalResult == nil || finalResult.ToolStatus != "ok" || finalResult.ToolOutput != "Done exploring" {
		t.Fatalf("unexpected final Agent tool_result: %+v", finalResult)
	}

	// Nested/unknown parent_tool_use_id and late task_notification after tool completion must be ignored.
	beforeCount := len(events)
	p.HandleLine([]byte(`{"type":"assistant","parent_tool_use_id":"inner-grandchild-id","message":{"id":"m-gc","content":[{"type":"tool_use","id":"gc-1","name":"Read","input":{"file_path":"x.go"}}]}}`), emit)
	p.HandleLine([]byte(`{"type":"system","subtype":"task_notification","tool_use_id":"agent-tu-1","status":"completed","summary":"late notice"}`), emit)
	if len(events) != beforeCount {
		t.Fatalf("expected nested orphan and late task_notification to be ignored, got %d extra events", len(events)-beforeCount)
	}
}
