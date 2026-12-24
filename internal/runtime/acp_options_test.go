package runtime

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
)

type acpOptionsTestRecord struct {
	Method string         `json:"method"`
	Params map[string]any `json:"params"`
}

// TestACPOptionsHelperProcess acts as a cross-platform mock ACP server subprocess
// when invoked with GO_WANT_ACP_OPTIONS_HELPER=<scenario>.
func TestACPOptionsHelperProcess(t *testing.T) {
	scenario := os.Getenv("GO_WANT_ACP_OPTIONS_HELPER")
	if scenario == "" {
		return
	}
	defer os.Exit(0)

	logPath := os.Getenv("ACP_OPTIONS_LOG_FILE")
	appendRecord := func(method string, params map[string]any) {
		if logPath == "" {
			return
		}
		b, err := json.Marshal(acpOptionsTestRecord{Method: method, Params: params})
		if err != nil {
			return
		}
		f, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			return
		}
		_, _ = f.Write(append(b, '\n'))
		_ = f.Close()
	}

	writeMsg := func(v any) {
		b, _ := json.Marshal(v)
		_, _ = os.Stdout.Write(append(b, '\n'))
	}

	initialModelOptions := []map[string]any{
		{"value": "glm-5.4", "name": "GLM 5.4"},
		{"value": "MiniMax-M4", "name": "MiniMax M4"},
	}
	glmEffortOptions := []map[string]any{
		{"value": "low", "name": "Low"},
		{"value": "high", "name": "High"},
		{"value": "max", "name": "Max"},
	}
	m4EffortOptions := []map[string]any{
		{"value": "low", "name": "Low"},
		{"value": "medium", "name": "Medium"},
		{"value": "high", "name": "High"},
		{"value": "xhigh", "name": "XHigh"},
		{"value": "max", "name": "Max"},
		{"value": "default", "name": "Default"},
	}

	m4Config := func(effortCur string) []map[string]any {
		return []map[string]any{
			{
				"id":           "model",
				"category":     "model",
				"currentValue": "MiniMax-M4",
				"options":      initialModelOptions,
			},
			{
				"id":           "thinkingEffort",
				"category":     "thought_level",
				"currentValue": effortCur,
				"options":      m4EffortOptions,
			},
		}
	}

	scanner := bufio.NewScanner(os.Stdin)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params map[string]any  `json:"params"`
		}
		if json.Unmarshal([]byte(line), &req) != nil {
			continue
		}
		appendRecord(req.Method, req.Params)

		switch req.Method {
		case "initialize":
			writeMsg(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"protocolVersion": 1},
			})

		case "session/new":
			switch scenario {
			case "flat_set_model_refreshes_config":
				writeMsg(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"sessionId": "acp-opt-sess",
						"models": map[string]any{
							"currentModelId": "glm-5.4",
							"availableModels": []map[string]any{
								{"modelId": "glm-5.4", "name": "GLM 5.4"},
								{"modelId": "MiniMax-M4", "name": "MiniMax M4"},
							},
						},
						"configOptions": []map[string]any{
							{
								"id":           "thinkingEffort",
								"category":     "thought_level",
								"currentValue": "max",
								"options":      glmEffortOptions,
							},
						},
					},
				})
			case "mode_refreshes_config":
				writeMsg(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"sessionId": "acp-opt-sess",
						"configOptions": []map[string]any{
							{
								"id":           "mode",
								"category":     "mode",
								"currentValue": "ask",
								"options": []map[string]any{
									{"value": "ask", "name": "Ask"},
									{"value": "bypass", "name": "Bypass"},
								},
							},
							{
								"id":           "thinkingEffort",
								"category":     "thought_level",
								"currentValue": "low",
								"options":      glmEffortOptions,
							},
						},
					},
				})
			case "effort_option_missing":
				writeMsg(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"sessionId": "acp-opt-sess",
						"configOptions": []map[string]any{
							{
								"id":           "model",
								"category":     "model",
								"currentValue": "MiniMax-M4",
								"options":      initialModelOptions,
							},
						},
					},
				})
			case "effort_low_unsupported":
				writeMsg(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"sessionId": "acp-opt-sess",
						"configOptions": []map[string]any{
							{
								"id":           "thinkingEffort",
								"category":     "thought_level",
								"currentValue": "high",
								"options": []map[string]any{
									{"value": "high", "name": "High"},
									{"value": "max", "name": "Max"},
								},
							},
						},
					},
				})
			default:
				writeMsg(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"sessionId": "acp-opt-sess",
						"configOptions": []map[string]any{
							{
								"id":           "model",
								"category":     "model",
								"currentValue": "glm-5.4",
								"options":      initialModelOptions,
							},
							{
								"id":           "thinkingEffort",
								"category":     "thought_level",
								"currentValue": "max",
								"options":      glmEffortOptions,
							},
						},
					},
				})
			}

		case "session/set_model":
			writeMsg(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"configOptions": []map[string]any{
						{
							"id":           "thinkingEffort",
							"category":     "thought_level",
							"currentValue": "default",
							"options":      m4EffortOptions,
						},
					},
				},
			})

		case "session/set_config_option":
			cfgID, _ := req.Params["configId"].(string)
			val, _ := req.Params["value"].(string)
			switch cfgID {
			case "mode":
				writeMsg(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"configOptions": []map[string]any{
							{
								"id":           "mode",
								"category":     "mode",
								"currentValue": val,
								"options": []map[string]any{
									{"value": "ask", "name": "Ask"},
									{"value": "bypass", "name": "Bypass"},
								},
							},
							{
								"id":           "thinkingEffort",
								"category":     "thought_level",
								"currentValue": "default",
								"options":      m4EffortOptions,
							},
						},
					},
				})
			case "model":
				switch scenario {
				case "empty_config_options_reply":
					writeMsg(map[string]any{
						"jsonrpc": "2.0",
						"id":      req.ID,
						"result":  map[string]any{"configOptions": []any{}},
					})
				case "omitted_config_options_reply":
					writeMsg(map[string]any{
						"jsonrpc": "2.0",
						"id":      req.ID,
						"result":  map[string]any{},
					})
				default:
					writeMsg(map[string]any{
						"jsonrpc": "2.0",
						"id":      req.ID,
						"result":  map[string]any{"configOptions": m4Config("default")},
					})
				}
			case "thinkingEffort":
				switch scenario {
				case "effort_set_rpc_error":
					writeMsg(map[string]any{
						"jsonrpc": "2.0",
						"id":      req.ID,
						"error":   map[string]any{"code": -32602, "message": "effort rejected by backend"},
					})
				case "effort_not_applied":
					writeMsg(map[string]any{
						"jsonrpc": "2.0",
						"id":      req.ID,
						"result":  map[string]any{"configOptions": m4Config("default")},
					})
				case "empty_config_options_reply":
					writeMsg(map[string]any{
						"jsonrpc": "2.0",
						"id":      req.ID,
						"result":  map[string]any{"configOptions": []any{}},
					})
				case "omitted_config_options_reply":
					writeMsg(map[string]any{
						"jsonrpc": "2.0",
						"id":      req.ID,
						"result":  map[string]any{},
					})
				default:
					writeMsg(map[string]any{
						"jsonrpc": "2.0",
						"id":      req.ID,
						"result":  map[string]any{"configOptions": m4Config(val)},
					})
				}
			default:
				writeMsg(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result":  map[string]any{},
				})
			}

		case "session/prompt":
			writeMsg(map[string]any{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]any{
					"sessionId": "acp-opt-sess",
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

func runACPOptionsScenario(t *testing.T, scenario string, runnerMode string, req RunRequest) ([]acpOptionsTestRecord, []Event, string) {
	t.Helper()
	var logBuf bytes.Buffer
	restoreLog := applog.SetOutputForTest(&logBuf)
	defer restoreLog()

	logFile := filepath.Join(t.TempDir(), "rpc.jsonl")
	env := map[string]string{
		"GO_WANT_ACP_OPTIONS_HELPER": scenario,
		"ACP_OPTIONS_LOG_FILE":       logFile,
	}
	for k, v := range req.Env {
		env[k] = v
	}
	req.Env = env
	if req.Prompt == "" {
		req.Prompt = "hello"
	}

	runner := &ACPRunner{
		Binary: os.Args[0],
		Args:   []string{"-test.run=^TestACPOptionsHelperProcess$"},
		Mode:   runnerMode,
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	handle, err := runner.Run(ctx, req)
	if err != nil {
		t.Fatalf("scenario %s: runner.Run failed: %v", scenario, err)
	}
	var events []Event
	for ev := range handle.Events() {
		if ev.Kind == EventError {
			t.Fatalf("scenario %s: unexpected EventError: %s", scenario, ev.Err)
		}
		events = append(events, ev)
	}

	raw, err := os.ReadFile(logFile)
	if err != nil {
		t.Fatalf("scenario %s: read rpc log: %v", scenario, err)
	}
	var records []acpOptionsTestRecord
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var rec acpOptionsTestRecord
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			t.Fatalf("scenario %s: decode rpc log line %q: %v", scenario, line, err)
		}
		records = append(records, rec)
	}
	return records, events, logBuf.String()
}

func findSetConfigCalls(records []acpOptionsTestRecord, configID string) []string {
	var values []string
	for _, rec := range records {
		if rec.Method != "session/set_config_option" {
			continue
		}
		id, _ := rec.Params["configId"].(string)
		val, _ := rec.Params["value"].(string)
		if id == configID {
			values = append(values, val)
		}
	}
	return values
}

// serial: runACPOptionsScenario redirects global applog output
func TestACPOptionsRefreshConfigOptionsOnModelSwitch(t *testing.T) {
	t.Run("applies new-model-only effort xhigh after model switch refreshes configOptions", func(t *testing.T) {
		records, events, logs := runACPOptionsScenario(t, "model_switch_refreshes_config", "", RunRequest{
			Model:           "MiniMax-M4",
			ReasoningEffort: "xhigh",
		})
		if got := findSetConfigCalls(records, "model"); len(got) != 1 || got[0] != "MiniMax-M4" {
			t.Fatalf("expected model switch to MiniMax-M4, got %v", got)
		}
		if got := findSetConfigCalls(records, "thinkingEffort"); len(got) != 1 || got[0] != "xhigh" {
			t.Fatalf("expected thinkingEffort=xhigh after refreshed configOptions, got %v", got)
		}
		var initEv *Event
		for i := range events {
			if events[i].Kind == EventSessionInit {
				initEv = &events[i]
			}
			if events[i].Kind == EventModelUpdate {
				t.Fatalf("unexpected EventModelUpdate when effort applied cleanly: %+v", events[i])
			}
		}
		if initEv == nil || initEv.Model != "MiniMax-M4" || initEv.ReasoningEffort != "xhigh" {
			t.Fatalf("unexpected EventSessionInit: %+v", initEv)
		}
		if strings.Contains(logs, "acp.effort_") {
			t.Fatalf("unexpected effort warning log: %s", logs)
		}
	})

	t.Run("applies max even when old model currentValue was max because refreshed snapshot reset to default", func(t *testing.T) {
		records, events, logs := runACPOptionsScenario(t, "model_switch_refreshes_config", "", RunRequest{
			Model:           "MiniMax-M4",
			ReasoningEffort: "max",
		})
		if got := findSetConfigCalls(records, "thinkingEffort"); len(got) != 1 || got[0] != "max" {
			t.Fatalf("expected thinkingEffort=max after model reset currentValue to default, got %v", got)
		}
		for _, ev := range events {
			if ev.Kind == EventModelUpdate {
				t.Fatalf("unexpected EventModelUpdate when effort applied cleanly: %+v", ev)
			}
		}
		if strings.Contains(logs, "acp.effort_") {
			t.Fatalf("unexpected effort warning log: %s", logs)
		}
	})

	t.Run("preserves existing snapshot when model switch returns empty configOptions array", func(t *testing.T) {
		records, events, logs := runACPOptionsScenario(t, "empty_config_options_reply", "", RunRequest{
			Model:           "MiniMax-M4",
			ReasoningEffort: "low",
		})
		if got := findSetConfigCalls(records, "thinkingEffort"); len(got) != 1 || got[0] != "low" {
			t.Fatalf("expected fallback to preserved snapshot for thinkingEffort=low, got %v", got)
		}
		var initEv *Event
		for i := range events {
			if events[i].Kind == EventSessionInit {
				initEv = &events[i]
			}
			if events[i].Kind == EventModelUpdate {
				t.Fatalf("unexpected EventModelUpdate on unrefreshed empty configOptions reply: %+v", events[i])
			}
		}
		if initEv == nil || initEv.ReasoningEffort != "low" {
			t.Fatalf("unexpected EventSessionInit: %+v", initEv)
		}
		if strings.Contains(logs, "acp.effort_") {
			t.Fatalf("unexpected effort warning log: %s", logs)
		}
	})

	t.Run("preserves existing snapshot when model switch omits configOptions field", func(t *testing.T) {
		records, _, logs := runACPOptionsScenario(t, "omitted_config_options_reply", "", RunRequest{
			Model:           "MiniMax-M4",
			ReasoningEffort: "low",
		})
		if got := findSetConfigCalls(records, "thinkingEffort"); len(got) != 1 || got[0] != "low" {
			t.Fatalf("expected fallback to preserved snapshot when configOptions omitted, got %v", got)
		}
		if strings.Contains(logs, "acp.effort_") {
			t.Fatalf("unexpected effort warning log: %s", logs)
		}
	})

	t.Run("refreshes configOptions from session/set_model reply when present", func(t *testing.T) {
		records, _, logs := runACPOptionsScenario(t, "flat_set_model_refreshes_config", "", RunRequest{
			Model:           "MiniMax-M4",
			ReasoningEffort: "xhigh",
		})
		if got := findSetConfigCalls(records, "thinkingEffort"); len(got) != 1 || got[0] != "xhigh" {
			t.Fatalf("expected thinkingEffort=xhigh after session/set_model refreshed configOptions, got %v", got)
		}
		if strings.Contains(logs, "acp.effort_") {
			t.Fatalf("unexpected effort warning log: %s", logs)
		}
	})

	t.Run("refreshes configOptions from mode switch before applying effort", func(t *testing.T) {
		records, _, logs := runACPOptionsScenario(t, "mode_refreshes_config", "bypass", RunRequest{
			ReasoningEffort: "xhigh",
		})
		if got := findSetConfigCalls(records, "mode"); len(got) != 1 || got[0] != "bypass" {
			t.Fatalf("expected mode=bypass, got %v", got)
		}
		if got := findSetConfigCalls(records, "thinkingEffort"); len(got) != 1 || got[0] != "xhigh" {
			t.Fatalf("expected thinkingEffort=xhigh after mode switch refreshed configOptions, got %v", got)
		}
		if strings.Contains(logs, "acp.effort_") {
			t.Fatalf("unexpected effort warning log: %s", logs)
		}
	})
}

// serial: runACPOptionsScenario redirects global applog output
func TestACPOptionsEffortFailureAndMismatchWarnings(t *testing.T) {
	t.Run("warns and reports actual effort when set_config_option returns RPC error", func(t *testing.T) {
		records, events, logs := runACPOptionsScenario(t, "effort_set_rpc_error", "", RunRequest{
			Model:           "MiniMax-M4",
			ReasoningEffort: "xhigh",
		})
		if got := findSetConfigCalls(records, "thinkingEffort"); len(got) != 1 || got[0] != "xhigh" {
			t.Fatalf("expected thinkingEffort=xhigh attempt, got %v", got)
		}
		if !strings.Contains(logs, "acp.effort_set_failed") {
			t.Fatalf("expected acp.effort_set_failed warning in logs, got %q", logs)
		}
		var sawUpdate bool
		for _, ev := range events {
			if ev.Kind == EventModelUpdate && ev.ReasoningEffort == "default" && ev.FromEffort == "xhigh" {
				sawUpdate = true
			}
		}
		if !sawUpdate {
			t.Fatalf("expected EventModelUpdate with FromEffort=xhigh and actual effort=default, got %+v", events)
		}
	})

	t.Run("warns and reports actual effort when server reply leaves currentValue unchanged", func(t *testing.T) {
		records, events, logs := runACPOptionsScenario(t, "effort_not_applied", "", RunRequest{
			Model:           "MiniMax-M4",
			ReasoningEffort: "xhigh",
		})
		if got := findSetConfigCalls(records, "thinkingEffort"); len(got) != 1 || got[0] != "xhigh" {
			t.Fatalf("expected thinkingEffort=xhigh attempt, got %v", got)
		}
		if !strings.Contains(logs, "acp.effort_not_applied") {
			t.Fatalf("expected acp.effort_not_applied warning in logs, got %q", logs)
		}
		var sawUpdate bool
		for _, ev := range events {
			if ev.Kind == EventModelUpdate && ev.ReasoningEffort == "default" && ev.FromEffort == "xhigh" {
				sawUpdate = true
			}
		}
		if !sawUpdate {
			t.Fatalf("expected EventModelUpdate with FromEffort=xhigh and actual effort=default, got %+v", events)
		}
	})

	t.Run("warns and reports actual effort when requested effort is unsupported on refreshed model", func(t *testing.T) {
		records, events, logs := runACPOptionsScenario(t, "model_switch_refreshes_config", "", RunRequest{
			Model:           "MiniMax-M4",
			ReasoningEffort: "ultra",
		})
		if got := findSetConfigCalls(records, "thinkingEffort"); len(got) != 0 {
			t.Fatalf("expected no thinkingEffort call for unsupported value, got %v", got)
		}
		if !strings.Contains(logs, "acp.effort_unsupported") {
			t.Fatalf("expected acp.effort_unsupported warning in logs, got %q", logs)
		}
		var sawUpdate bool
		for _, ev := range events {
			if ev.Kind == EventModelUpdate && ev.ReasoningEffort == "default" && ev.FromEffort == "ultra" {
				sawUpdate = true
			}
		}
		if !sawUpdate {
			t.Fatalf("expected EventModelUpdate with FromEffort=ultra and actual effort=default, got %+v", events)
		}
	})

	t.Run("warns and keeps current effort when requested low is unsupported", func(t *testing.T) {
		records, events, logs := runACPOptionsScenario(t, "effort_low_unsupported", "", RunRequest{
			ReasoningEffort: "low",
		})
		if got := findSetConfigCalls(records, "thinkingEffort"); len(got) != 0 {
			t.Fatalf("expected no thinkingEffort call when low is unsupported, got %v", got)
		}
		if !strings.Contains(logs, "acp.effort_unsupported") {
			t.Fatalf("expected acp.effort_unsupported warning in logs, got %q", logs)
		}
		var sawUpdate bool
		for _, ev := range events {
			if ev.Kind == EventModelUpdate && ev.ReasoningEffort == "high" && ev.FromEffort == "low" {
				sawUpdate = true
			}
		}
		if !sawUpdate {
			t.Fatalf("expected EventModelUpdate keeping current effort=high with FromEffort=low, got %+v", events)
		}
	})

	t.Run("reports FromEffort when minimal is downgraded to low on model catalog", func(t *testing.T) {
		records, events, _ := runACPOptionsScenario(t, "model_switch_refreshes_config", "", RunRequest{
			Model:           "glm-5.4",
			ReasoningEffort: "minimal",
		})
		if got := findSetConfigCalls(records, "thinkingEffort"); len(got) != 1 || got[0] != "low" {
			t.Fatalf("expected thinkingEffort=low downgrade from minimal, got %v", got)
		}
		var sawUpdate bool
		for _, ev := range events {
			if ev.Kind == EventModelUpdate && ev.ReasoningEffort == "low" && ev.FromEffort == "minimal" {
				sawUpdate = true
			}
		}
		if !sawUpdate {
			t.Fatalf("expected EventModelUpdate with FromEffort=minimal and ReasoningEffort=low, got %+v", events)
		}
	})

	t.Run("warns when explicit effort is requested but server exposes no effort configOption", func(t *testing.T) {
		_, events, logs := runACPOptionsScenario(t, "effort_option_missing", "", RunRequest{
			Model:           "MiniMax-M4",
			ReasoningEffort: "xhigh",
		})
		if !strings.Contains(logs, "acp.effort_option_missing") {
			t.Fatalf("expected acp.effort_option_missing warning in logs, got %q", logs)
		}
		for _, ev := range events {
			if ev.Kind == EventModelUpdate {
				t.Fatalf("expected no EventModelUpdate when actual effort is unknown, got %+v", ev)
			}
		}
	})
}
