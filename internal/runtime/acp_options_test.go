package runtime

import (
	"bufio"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestACPOptionsHelperProcess acts as a mock ACP server whose thinking-effort
// tier table is refreshed by the response of the model switch — the shape that
// exposed the silent first-turn effort drop fixed in this package.
// Scenario (ACP_OPTIONS_SCENARIO):
//   - refresh:          the model-switch response carries the refreshed table
//   - no_refresh_table: the response carries no configOptions field at all
//
// Requested effort comes via ACP_OPTIONS_EFFORT (e.g. xhigh / max / high).
func TestACPOptionsHelperProcess(t *testing.T) {
	t.Parallel()
	if os.Getenv("GO_WANT_ACP_OPTIONS_HELPER") == "" {
		return
	}
	defer os.Exit(0)

	writeMsg := func(v any) {
		b, _ := json.Marshal(v)
		_, _ = os.Stdout.Write(append(b, '\n'))
	}

	staleConfigOptions := []map[string]any{
		{
			"id":           "model",
			"name":         "Model",
			"category":     "model",
			"currentValue": "glm-5.4",
			"options":      []map[string]any{{"value": "glm-5.4"}, {"value": "MiniMax-M4"}},
		},
		{
			"id":           "thinkingEffort",
			"name":         "Thinking effort",
			"category":     "thought_level",
			"currentValue": "max",
			"options":      []map[string]any{{"value": "low"}, {"value": "high"}, {"value": "max"}},
		},
	}
	refreshedConfigOptions := []map[string]any{
		{
			"id":           "model",
			"name":         "Model",
			"category":     "model",
			"currentValue": "MiniMax-M4",
			"options":      []map[string]any{{"value": "glm-5.4"}, {"value": "MiniMax-M4"}},
		},
		{
			"id":           "thinkingEffort",
			"name":         "Thinking effort",
			"category":     "thought_level",
			"currentValue": "default",
			"options": []map[string]any{
				{"value": "low"}, {"value": "medium"}, {"value": "high"},
				{"value": "xhigh"}, {"value": "max"}, {"value": "default"},
			},
		},
	}

	modelSwitched := false
	effortWrite := ""
	markerFile := os.Getenv("ACP_OPTIONS_MARKER_FILE")

	scanner := bufio.NewScanner(os.Stdin)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params struct {
				SessionID string          `json:"sessionId"`
				ConfigID  string          `json:"configId"`
				Value     json.RawMessage `json:"value"`
			} `json:"params"`
		}
		if json.Unmarshal([]byte(line), &req) != nil {
			continue
		}

		switch req.Method {
		case "initialize":
			writeMsg(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"protocolVersion": 1},
			})
		case "session/new":
			writeMsg(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"sessionId":     "sess-effort-1",
					"configOptions": staleConfigOptions,
				},
			})
		case "session/set_config_option":
			var wanted string
			_ = json.Unmarshal(req.Params.Value, &wanted)
			if req.Params.ConfigID == "model" {
				modelSwitched = true
			}
			if req.Params.ConfigID == "thinkingEffort" {
				effortWrite = wanted
			}
			var result map[string]any
			switch os.Getenv("ACP_OPTIONS_SCENARIO") {
			case "no_refresh_table":
				result = map[string]any{"sessionId": req.Params.SessionID}
			default:
				result = map[string]any{
					"sessionId":     req.Params.SessionID,
					"configOptions": refreshedConfigOptions,
				}
			}
			writeMsg(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  result,
			})
		case "session/prompt":
			state := "modelSwitched=" + boolStr(modelSwitched) + ";effortWrite=" + effortWrite + ";scenario=" + os.Getenv("ACP_OPTIONS_SCENARIO")
			_ = os.WriteFile(markerFile, []byte(state), 0600)
			writeMsg(map[string]any{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]any{
					"sessionId": "sess-effort-1",
					"update": map[string]any{
						"sessionUpdate": "agent_message_chunk",
						"content":       map[string]any{"type": "text", "text": "ok"},
					},
				},
			})
			writeMsg(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"stopReason": "end_turn"},
			})
		}
	}
}

func boolStr(b bool) string {
	if b {
		return "true"
	}
	return "false"
}

// TestACPEffortTierAppliedAfterModelSwitchInFirstTurn pins the fix for the
// silent first-turn effort drop: after a same-turn model switch the declared
// tier must be resolved against the REFRESHED option table published by the
// switch response — covering both loss paths (tier missing from the stale
// choices; tier equal to the stale current value) and pinning the declared
// snapshot fallback when the switch response carries no table.
func TestACPEffortTierAppliedAfterModelSwitchInFirstTurn(t *testing.T) {
	cases := []struct {
		name      string
		scenario  string
		effort    string
		wantWrite string
	}{
		{"declared tier exists only on the refreshed table", "refresh", "xhigh", "xhigh"},
		{"declared tier equals the stale current value", "refresh", "max", "max"},
		{"no refreshed table in the response falls back to the snapshot", "no_refresh_table", "high", "high"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tmpDir := t.TempDir()
			marker := filepath.Join(tmpDir, "effort.marker")
			r := &ACPRunner{
				Binary: os.Args[0],
				Args:   []string{"-test.run=TestACPOptionsHelperProcess"},
			}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			handle, err := r.Run(ctx, RunRequest{
				Cwd:             tmpDir,
				Prompt:          "hi",
				Model:           "MiniMax-M4",
				ReasoningEffort: tc.effort,
				Env: map[string]string{
					"GO_WANT_ACP_OPTIONS_HELPER": "effort_switch",
					"ACP_OPTIONS_SCENARIO":       tc.scenario,
					"ACP_OPTIONS_EFFORT":         tc.effort,
					"ACP_OPTIONS_MARKER_FILE":    marker,
				},
			})
			if err != nil {
				t.Fatalf("Run failed: %v", err)
			}
			done := make(chan struct{})
			go func() {
				defer close(done)
				for range handle.Events() {
				}
			}()
			select {
			case <-done:
			case <-time.After(10 * time.Second):
				t.Fatal("timed out waiting for Events() to close")
			}
			raw, err := os.ReadFile(marker)
			if err != nil {
				t.Fatalf("expected the helper to reach session/prompt (marker missing): %v", err)
			}
			state := string(raw)
			if !strings.Contains(state, "modelSwitched=true") {
				t.Fatalf("expected the mock to see the model switch, got %q", state)
			}
			want := "effortWrite=" + tc.wantWrite
			if !strings.Contains(state, want) {
				t.Fatalf("declared effort %q was not written on the first turn: marker=%q", tc.effort, state)
			}
		})
	}
}
