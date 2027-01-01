package runtime

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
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

	sessID := os.Getenv("ACP_OPTIONS_SESSION_ID")
	if sessID == "" {
		sessID = "acp-opt-sess"
	}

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
			result := map[string]any{"protocolVersion": 1}
			if scenario == "trigger_meta" {
				result["agentCapabilities"] = map[string]any{
					"_meta": map[string]any{"clowder": map[string]any{"trigger": true}},
				}
			}
			writeMsg(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  result,
			})

		case "session/new":
			switch scenario {
			case "empty_default_model":
				writeMsg(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"sessionId": sessID,
						"models": map[string]any{
							"currentModelId": "",
							"availableModels": []map[string]any{
								{"modelId": "glm-5.4", "name": "GLM 5.4"},
								{"modelId": "MiniMax-M4", "name": "MiniMax M4"},
							},
						},
						"configOptions": []map[string]any{
							{
								"id":           "model",
								"category":     "model",
								"currentValue": "",
								"options":      initialModelOptions,
							},
						},
					},
				})
			case "flat_set_model_refreshes_config":
				writeMsg(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"sessionId": sessID,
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
						"sessionId": sessID,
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
						"sessionId": sessID,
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
			case "prefixed_catalog":
				writeMsg(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"sessionId": sessID,
						"configOptions": []map[string]any{
							{
								"id":           "model",
								"category":     "model",
								"currentValue": "vendor/default-fast",
								"options": []map[string]any{
									{"value": "vendor/default-fast", "name": "Default Fast"},
									{"value": "vendor/alpha-pro-v1", "name": "Alpha Pro"},
									{"value": "alt/org/nested-v2", "name": "Nested V2"},
								},
							},
						},
					},
				})
			case "effort_low_unsupported":
				writeMsg(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"sessionId": sessID,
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
						"sessionId": sessID,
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
				case "prefixed_catalog":
					writeMsg(map[string]any{
						"jsonrpc": "2.0",
						"id":      req.ID,
						"result": map[string]any{
							"configOptions": []map[string]any{
								{
									"id":           "model",
									"category":     "model",
									"currentValue": val,
									"options": []map[string]any{
										{"value": "vendor/default-fast", "name": "Default Fast"},
										{"value": "vendor/alpha-pro-v1", "name": "Alpha Pro"},
										{"value": "alt/org/nested-v2", "name": "Nested V2"},
									},
								},
							},
						},
					})
				case "model_set_rpc_error":
					writeMsg(map[string]any{
						"jsonrpc": "2.0",
						"id":      req.ID,
						"error":   map[string]any{"code": -32602, "message": "model rejected by backend"},
					})
				case "model_not_applied":
					writeMsg(map[string]any{
						"jsonrpc": "2.0",
						"id":      req.ID,
						"result": map[string]any{
							"configOptions": []map[string]any{
								{
									"id":           "model",
									"category":     "model",
									"currentValue": "glm-5.4",
									"options":      initialModelOptions,
								},
							},
						},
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
					cfg := m4Config("default")
					if val != "" {
						cfg[0]["currentValue"] = val
					}
					writeMsg(map[string]any{
						"jsonrpc": "2.0",
						"id":      req.ID,
						"result":  map[string]any{"configOptions": cfg},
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
			var permParams map[string]any
			switch scenario {
			case "perm_questionnaire_reject_once":
				permParams = map[string]any{
					"sessionId": sessID,
					"toolCall": map[string]any{
						"toolCallId": "choice-1",
						"title":      "Choose a target",
						"kind":       "other",
						"status":     "pending",
					},
					"options": []map[string]any{
						{"optionId": "choice-opt-1", "name": "Option 1", "kind": "allow_once"},
						{"optionId": "choice-opt-2", "name": "Option 2", "kind": "allow_once"},
						{"optionId": "choice-opt-3", "name": "Option 3", "kind": "allow_once"},
						{"optionId": "choice-cancel", "name": "Reply in chat instead", "kind": "reject_once"},
					},
				}
			case "perm_questionnaire_cancelled":
				permParams = map[string]any{
					"sessionId": sessID,
					"toolCall": map[string]any{
						"toolCallId": "choice-2",
						"title":      "Choose without reject_once",
						"kind":       "other",
						"status":     "pending",
					},
					"options": []map[string]any{
						{"optionId": "choice-a", "name": "A", "kind": "allow_once"},
						{"optionId": "choice-b", "name": "B", "kind": "allow_once"},
					},
				}
			case "perm_tool_single_allow_once":
				permParams = map[string]any{
					"sessionId": sessID,
					"toolCall": map[string]any{
						"toolCallId": "tool-1",
						"title":      "Run command",
						"kind":       "execute",
						"status":     "pending",
					},
					"options": []map[string]any{
						{"optionId": "allow-1", "name": "Allow once", "kind": "allow_once"},
						{"optionId": "deny-1", "name": "Deny", "kind": "reject_once"},
					},
				}
			case "perm_tool_allow_always":
				permParams = map[string]any{
					"sessionId": sessID,
					"toolCall": map[string]any{
						"toolCallId": "tool-2",
						"title":      "Edit file",
						"kind":       "edit",
						"status":     "pending",
					},
					"options": []map[string]any{
						{"optionId": "allow-once-1", "name": "Allow once", "kind": "allow_once"},
						{"optionId": "allow-always-1", "name": "Allow always", "kind": "allow_always"},
						{"optionId": "deny-1", "name": "Deny", "kind": "reject_once"},
					},
				}
			}
			if permParams != nil {
				writeMsg(map[string]any{
					"jsonrpc": "2.0",
					"id":      "perm-req-1",
					"method":  "session/request_permission",
					"params":  permParams,
				})
				if scanner.Scan() {
					var permResp struct {
						ID     json.RawMessage `json:"id"`
						Result map[string]any  `json:"result"`
					}
					if json.Unmarshal(scanner.Bytes(), &permResp) == nil {
						appendRecord("session/request_permission_reply", permResp.Result)
					}
				}
			}
			writeMsg(map[string]any{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]any{
					"sessionId": sessID,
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

var acpOptionsSessionSeq atomic.Uint64

func captureSessionLogs(sessionTag string) (func() string, func()) {
	var mu sync.Mutex
	var buf strings.Builder
	needle := "session=" + sessionTag
	stop := applog.AddOutputTapForTest(func(line string) {
		if slices.Contains(strings.Fields(line), needle) {
			mu.Lock()
			buf.WriteString(line)
			mu.Unlock()
		}
	})
	return func() string { mu.Lock(); defer mu.Unlock(); return buf.String() }, stop
}

func runACPOptionsScenario(t *testing.T, scenario string, runnerMode string, req RunRequest) ([]acpOptionsTestRecord, []Event, string) {
	t.Helper()
	sessID := fmt.Sprintf("opt%d", acpOptionsSessionSeq.Add(1))
	readLogs, stopLogs := captureSessionLogs(sessID)
	defer stopLogs()

	logFile := filepath.Join(t.TempDir(), "rpc.jsonl")
	env := map[string]string{
		"GO_WANT_ACP_OPTIONS_HELPER": scenario,
		"ACP_OPTIONS_LOG_FILE":       logFile,
		"ACP_OPTIONS_SESSION_ID":     sessID,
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
	return records, events, readLogs()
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

func TestACPOptionsRefreshConfigOptionsOnModelSwitch(t *testing.T) {
	t.Parallel()
	t.Run("applies new-model-only effort xhigh after model switch refreshes configOptions", func(t *testing.T) {
		t.Parallel()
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
		t.Parallel()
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
		t.Parallel()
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
		t.Parallel()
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
		t.Parallel()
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
		t.Parallel()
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

func TestACPOptionsEffortFailureAndMismatchWarnings(t *testing.T) {
	t.Parallel()
	t.Run("warns and reports actual effort when set_config_option returns RPC error", func(t *testing.T) {
		t.Parallel()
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
		t.Parallel()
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
		t.Parallel()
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
		t.Parallel()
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
		t.Parallel()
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
		t.Parallel()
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

func extractPermissionOutcome(t *testing.T, reply map[string]any) (outcome string, optionID string) {
	t.Helper()
	inner, ok := reply["outcome"].(map[string]any)
	if !ok {
		t.Fatalf("missing outcome object in permission reply: %#v", reply)
	}
	outcome, _ = inner["outcome"].(string)
	optionID, _ = inner["optionId"].(string)
	return outcome, optionID
}

func TestBuildACPPermissionReply(t *testing.T) {
	t.Parallel()
	t.Run("rejects multi-choice questionnaire with reject_once instead of auto-picking first option", func(t *testing.T) {
		readLogs, stop := captureSessionLogs("mvs_1234")
		defer stop()

		params := json.RawMessage(`{
			"sessionId": "mvs_1234567890",
			"toolCall": {"toolCallId": "ask_1", "title": "Pick one", "kind": "other", "status": "pending"},
			"options": [
				{"optionId": "opt-1", "name": "First", "kind": "allow_once"},
				{"optionId": "opt-2", "name": "Second", "kind": "allow_once"},
				{"optionId": "opt-3", "name": "Third", "kind": "allow_once"},
				{"optionId": "opt-cancel", "name": "Reply in chat instead", "kind": "reject_once"}
			]
		}`)
		outcome, optID := extractPermissionOutcome(t, buildACPPermissionReply("fallback-sess", params))
		if outcome != "selected" || optID != "opt-cancel" {
			t.Fatalf("got outcome=%q optionId=%q, want selected/opt-cancel", outcome, optID)
		}
		logs := readLogs()
		for _, want := range []string{
			"acp.permission_questionnaire_rejected",
			"session=mvs_1234",
			"toolCallId=ask_1",
			"toolKind=other",
			"allowOnceCount=3",
			"options=4",
			"outcome=reject_once",
			"optionId=opt-cancel",
		} {
			if !strings.Contains(logs, want) {
				t.Fatalf("expected %q in log output, got %q", want, logs)
			}
		}
	})

	t.Run("cancels multi-choice questionnaire when no reject_once option exists", func(t *testing.T) {
		cases := []struct {
			name   string
			params string
		}{
			{
				name: "only allow_once choices",
				params: `{
					"toolCall": {"toolCallId": "q-1", "kind": "other"},
					"options": [
						{"optionId": "a", "kind": "allow_once"},
						{"optionId": "b", "kind": "allow_once"}
					]
				}`,
			},
			{
				name: "multiple allow_once with reject_always only",
				params: `{
					"toolCall": {"toolCallId": "q-2", "kind": "other"},
					"options": [
						{"optionId": "a", "kind": "allow_once"},
						{"optionId": "b", "kind": "allow_once"},
						{"optionId": "never", "kind": "reject_always"}
					]
				}`,
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				readLogs, stop := captureSessionLogs("sess-fal")
				defer stop()

				outcome, optID := extractPermissionOutcome(t, buildACPPermissionReply("sess-fallback-9999", json.RawMessage(tc.params)))
				if outcome != "cancelled" || optID != "" {
					t.Fatalf("got outcome=%q optionId=%q, want cancelled/empty", outcome, optID)
				}
				logs := readLogs()
				for _, want := range []string{
					"acp.permission_questionnaire_rejected",
					"session=sess-fal",
					"allowOnceCount=2",
					"outcome=cancelled",
				} {
					if !strings.Contains(logs, want) {
						t.Fatalf("expected %q in log output, got %q", want, logs)
					}
				}
				if strings.Contains(logs, "optionId=") {
					t.Fatalf("did not expect optionId in cancelled log, got %q", logs)
				}
			})
		}
	})

	t.Run("auto-approves normal single allow_once tool permission", func(t *testing.T) {
		readLogs, stop := captureSessionLogs("dsh-sess-1")
		defer stop()

		params := json.RawMessage(`{
			"sessionId": "dsh-sess-1",
			"toolCall": {"toolCallId": "exec-1", "kind": "execute"},
			"options": [
				{"optionId": "allow-1", "kind": "allow_once"},
				{"optionId": "deny-1", "kind": "reject_once"}
			]
		}`)
		outcome, optID := extractPermissionOutcome(t, buildACPPermissionReply("dsh-sess-1", params))
		if outcome != "selected" || optID != "allow-1" {
			t.Fatalf("got outcome=%q optionId=%q, want selected/allow-1", outcome, optID)
		}
		if logs := readLogs(); strings.Contains(logs, "acp.permission_questionnaire_rejected") {
			t.Fatalf("unexpected questionnaire rejection log: %q", logs)
		}
	})

	t.Run("auto-approves tool permission containing allow_always even with multiple allow_once", func(t *testing.T) {
		readLogs, stop := captureSessionLogs("tool-sess")
		defer stop()

		params := json.RawMessage(`{
			"sessionId": "tool-sess",
			"toolCall": {"toolCallId": "edit-1", "kind": "edit"},
			"options": [
				{"optionId": "once-1", "kind": "allow_once"},
				{"optionId": "once-2", "kind": "allow_once"},
				{"optionId": "always-1", "kind": "allow_always"},
				{"optionId": "deny-1", "kind": "reject_once"}
			]
		}`)
		outcome, optID := extractPermissionOutcome(t, buildACPPermissionReply("tool-sess", params))
		if outcome != "selected" || optID != "always-1" {
			t.Fatalf("got outcome=%q optionId=%q, want selected/always-1", outcome, optID)
		}
		if logs := readLogs(); strings.Contains(logs, "acp.permission_questionnaire_rejected") {
			t.Fatalf("unexpected questionnaire rejection log: %q", logs)
		}
	})

	t.Run("handles duplicate allow_once optionId, custom non-reject fallback, and empty options", func(t *testing.T) {
		dupParams := json.RawMessage(`{
			"options": [
				{"optionId": "allow-1", "kind": "allow_once"},
				{"optionId": "allow-1", "kind": "allow_once"},
				{"optionId": "deny-1", "kind": "reject_once"}
			]
		}`)
		if outcome, optID := extractPermissionOutcome(t, buildACPPermissionReply("", dupParams)); outcome != "selected" || optID != "allow-1" {
			t.Fatalf("duplicate allow_once: got %q/%q, want selected/allow-1", outcome, optID)
		}

		customParams := json.RawMessage(`{"options":[{"optionId":"custom-ok","kind":"approve"}]}`)
		if outcome, optID := extractPermissionOutcome(t, buildACPPermissionReply("", customParams)); outcome != "selected" || optID != "custom-ok" {
			t.Fatalf("custom non-reject: got %q/%q, want selected/custom-ok", outcome, optID)
		}

		rejectOnlyParams := json.RawMessage(`{"options":[{"optionId":"deny-1","kind":"reject_once"}]}`)
		if outcome, optID := extractPermissionOutcome(t, buildACPPermissionReply("", rejectOnlyParams)); outcome != "cancelled" || optID != "" {
			t.Fatalf("reject-only: got %q/%q, want cancelled/empty", outcome, optID)
		}
	})
}

func TestACPRunnerPermissionQuestionnaireFallback(t *testing.T) {
	t.Parallel()
	findPermReply := func(t *testing.T, records []acpOptionsTestRecord) (string, string) {
		t.Helper()
		for _, rec := range records {
			if rec.Method == "session/request_permission_reply" {
				return extractPermissionOutcome(t, rec.Params)
			}
		}
		t.Fatalf("missing session/request_permission_reply in records: %+v", records)
		return "", ""
	}

	t.Run("multi-choice questionnaire returns reject_once over JSON-RPC", func(t *testing.T) {
		t.Parallel()
		records, _, logs := runACPOptionsScenario(t, "perm_questionnaire_reject_once", "", RunRequest{})
		outcome, optID := findPermReply(t, records)
		if outcome != "selected" || optID != "choice-cancel" {
			t.Fatalf("got outcome=%q optionId=%q, want selected/choice-cancel", outcome, optID)
		}
		if !strings.Contains(logs, "acp.permission_questionnaire_rejected") || !strings.Contains(logs, "outcome=reject_once") {
			t.Fatalf("expected questionnaire reject_once log, got %q", logs)
		}
	})

	t.Run("multi-choice questionnaire without reject_once returns cancelled over JSON-RPC", func(t *testing.T) {
		t.Parallel()
		records, _, logs := runACPOptionsScenario(t, "perm_questionnaire_cancelled", "", RunRequest{})
		outcome, optID := findPermReply(t, records)
		if outcome != "cancelled" || optID != "" {
			t.Fatalf("got outcome=%q optionId=%q, want cancelled/empty", outcome, optID)
		}
		if !strings.Contains(logs, "acp.permission_questionnaire_rejected") || !strings.Contains(logs, "outcome=cancelled") {
			t.Fatalf("expected questionnaire cancelled log, got %q", logs)
		}
	})

	t.Run("single allow_once tool permission still auto-approves over JSON-RPC", func(t *testing.T) {
		t.Parallel()
		records, _, logs := runACPOptionsScenario(t, "perm_tool_single_allow_once", "", RunRequest{})
		outcome, optID := findPermReply(t, records)
		if outcome != "selected" || optID != "allow-1" {
			t.Fatalf("got outcome=%q optionId=%q, want selected/allow-1", outcome, optID)
		}
		if strings.Contains(logs, "acp.permission_questionnaire_rejected") {
			t.Fatalf("unexpected questionnaire rejection log: %q", logs)
		}
	})

	t.Run("allow_always tool permission still auto-approves over JSON-RPC", func(t *testing.T) {
		t.Parallel()
		records, _, logs := runACPOptionsScenario(t, "perm_tool_allow_always", "", RunRequest{})
		outcome, optID := findPermReply(t, records)
		if outcome != "selected" || optID != "allow-always-1" {
			t.Fatalf("got outcome=%q optionId=%q, want selected/allow-always-1", outcome, optID)
		}
		if strings.Contains(logs, "acp.permission_questionnaire_rejected") {
			t.Fatalf("unexpected questionnaire rejection log: %q", logs)
		}
	})
}

func TestFallbackACPDefaultModel(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name      string
		rawMeta   string
		wantModel string
		wantForce bool
	}{
		{
			name:      "empty or unlisted configOption currentValue falls back to first choice",
			rawMeta:   `{"configOptions":[{"id":"model","category":"model","currentValue":"MODEL_UNSPECIFIED","options":[{"value":"gemini-4-neon"},{"value":"claude-opus-5-5"}]}]}`,
			wantModel: "gemini-4-neon", wantForce: true,
		},
		{
			name:      "valid configOption with empty flat currentModelId forces apply",
			rawMeta:   `{"models":{"currentModelId":"","availableModels":[{"modelId":"gemini-4-neon-high"}]},"configOptions":[{"id":"model","category":"model","currentValue":"gemini-4-neon","options":[{"value":"gemini-4-neon"}]}]}`,
			wantModel: "gemini-4-neon", wantForce: true,
		},
		{
			name:      "valid configOption and flat currentModelId skips redundant set",
			rawMeta:   `{"models":{"currentModelId":"gemini-4-neon-high","availableModels":[{"modelId":"gemini-4-neon-high"}]},"configOptions":[{"id":"model","category":"model","currentValue":"gemini-4-neon","options":[{"value":"gemini-4-neon"}]}]}`,
			wantModel: "", wantForce: false,
		},
		{
			name:      "empty configOption preserves valid flat currentModelId instead of forcing first",
			rawMeta:   `{"models":{"currentModelId":"chosen","availableModels":[{"modelId":"first"},{"modelId":"chosen"}]},"configOptions":[{"id":"model","category":"model","currentValue":"","options":[{"value":"first"},{"value":"chosen"}]}]}`,
			wantModel: "chosen", wantForce: true,
		},
		{
			name:      "legacy effort-suffixed configOption currentValue resolves matching base choice",
			rawMeta:   `{"configOptions":[{"id":"model","category":"model","currentValue":"chosen-high","options":[{"value":"first"},{"value":"chosen"}]}]}`,
			wantModel: "chosen-high", wantForce: true,
		},
		{
			name:      "flat models only skips empty first item and falls back to first usable model",
			rawMeta:   `{"models":{"currentModelId":"","availableModels":[{"modelId":"","id":""},{"modelId":"usable"}]}}`,
			wantModel: "usable", wantForce: true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var meta acpSessionMeta
			if err := json.Unmarshal([]byte(tc.rawMeta), &meta); err != nil {
				t.Fatalf("unmarshal meta: %v", err)
			}
			gotModel, gotForce := fallbackACPDefaultModel(&meta)
			if gotModel != tc.wantModel || gotForce != tc.wantForce {
				t.Fatalf("fallbackACPDefaultModel = (%q, %v), want (%q, %v)", gotModel, gotForce, tc.wantModel, tc.wantForce)
			}
		})
	}

	// End-to-end JSON-RPC verification: empty req.Model with unset session default explicitly sets first option.
	records, events, _ := runACPOptionsScenario(t, "empty_default_model", "", RunRequest{})
	setModel := false
	for _, rec := range records {
		if rec.Method == "session/set_config_option" && rec.Params["configId"] == "model" && rec.Params["value"] == "glm-5.4" {
			setModel = true
		}
	}
	if !setModel {
		t.Fatalf("expected session/set_config_option(model=glm-5.4) for empty default, got records: %+v", records)
	}
	var initModel string
	for _, ev := range events {
		if ev.Kind == EventSessionInit {
			initModel = ev.Model
		}
	}
	if initModel != "glm-5.4" {
		t.Fatalf("EventSessionInit.Model = %q, want glm-5.4", initModel)
	}
}

func TestACPRunnerPromptTriggerMeta(t *testing.T) {
	t.Parallel()
	trig := &TriggerMeta{
		MessageID: "m-1", TopicID: "t-1", Channel: "public",
		SenderType: "user", SenderName: "刘政东", Content: "@gemini 画一只猫", ExplicitMention: true,
	}
	for _, tc := range []struct {
		name     string
		scenario string
		trigger  *TriggerMeta
		wantMeta bool
	}{
		{"unsupported", "default", trig, false},
		{"no_trigger", "trigger_meta", nil, false},
		{"supported_with_trigger", "trigger_meta", trig, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			records, _, _ := runACPOptionsScenario(t, tc.scenario, "", RunRequest{Trigger: tc.trigger})
			var params map[string]any
			for _, rec := range records {
				if rec.Method == "session/prompt" {
					params = rec.Params
					break
				}
			}
			if params == nil {
				t.Fatalf("%s: missing session/prompt", tc.scenario)
			}
			rawMeta, exists := params["_meta"]
			if !tc.wantMeta {
				if exists {
					t.Errorf("%s: expected no _meta, got %+v", tc.scenario, rawMeta)
				}
				return
			}
			meta, _ := rawMeta.(map[string]any)
			clowderMeta, _ := meta["clowder"].(map[string]any)
			got, _ := clowderMeta["trigger"].(map[string]any)
			if got["messageId"] != "m-1" || got["topicId"] != "t-1" || got["channel"] != "public" ||
				got["senderType"] != "user" || got["senderName"] != "刘政东" || got["content"] != trig.Content ||
				got["explicitMention"] != true || got["groupMention"] != false {
				t.Errorf("unexpected _meta.clowder.trigger: %+v", got)
			}
		})
	}
}

func TestResolveACPModelOptionSlugAndCase(t *testing.T) {
	t.Parallel()

	opt := &acpConfigOption{
		ID:       "model",
		Category: "model",
		Options: []acpConfigOptionItem{
			{Value: "vendor/alpha-pro-v1"},
			{Value: "alt/org/nested-v2"},
			{Value: "vendor-a/shared-model"},
			{Value: "vendor-b/shared-model"},
		},
	}
	for _, tc := range []struct {
		in   string
		want string
	}{
		{"alpha-pro-v1", "vendor/alpha-pro-v1"},
		{"VENDOR/ALPHA-PRO-V1", "vendor/alpha-pro-v1"},
		{"org/nested-v2", "alt/org/nested-v2"},
		{"shared-model", "shared-model"},
		{"other/alpha-pro-v1", "other/alpha-pro-v1"},
	} {
		if got, _ := resolveACPModelOption(opt, tc.in); got != tc.want {
			t.Errorf("resolveACPModelOption(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestACPOptionsModelSwitchValidation(t *testing.T) {
	t.Parallel()
	t.Run("resolves bare model ID to provider-prefixed configOption value", func(t *testing.T) {
		t.Parallel()
		records, events, _ := runACPOptionsScenario(t, "prefixed_catalog", "", RunRequest{
			Model: "alpha-pro-v1",
		})
		var sentVal string
		for _, rec := range records {
			if rec.Method == "session/set_config_option" && rec.Params["configId"] == "model" {
				sentVal, _ = rec.Params["value"].(string)
			}
		}
		if sentVal != "vendor/alpha-pro-v1" {
			t.Fatalf("set_config_option value = %q, want vendor/alpha-pro-v1", sentVal)
		}
		for _, ev := range events {
			if ev.Kind == EventSessionInit && ev.Model != "vendor/alpha-pro-v1" {
				t.Fatalf("EventSessionInit.Model = %q, want vendor/alpha-pro-v1", ev.Model)
			}
			if ev.Kind == EventModelUpdate {
				t.Fatalf("unexpected EventModelUpdate on clean switch: %+v", ev)
			}
		}
	})

	for _, tc := range []struct {
		name     string
		scenario string
		wantLog  string
	}{
		{"rpc error falls back to actual model", "model_set_rpc_error", "acp.model_set_failed"},
		{"unapplied reply falls back to actual model", "model_not_applied", "acp.model_not_applied"},
	} {
		t.Run("non-strict "+tc.name, func(t *testing.T) {
			t.Parallel()
			_, events, logs := runACPOptionsScenario(t, tc.scenario, "", RunRequest{Model: "MiniMax-M4"})
			if !strings.Contains(logs, tc.wantLog) {
				t.Fatalf("expected %s in logs, got %q", tc.wantLog, logs)
			}
			var initModel string
			var sawUpdate bool
			for _, ev := range events {
				if ev.Kind == EventSessionInit {
					initModel = ev.Model
				}
				if ev.Kind == EventModelUpdate && ev.Model == "glm-5.4" && ev.FromModel == "MiniMax-M4" {
					sawUpdate = true
				}
			}
			if initModel != "glm-5.4" || !sawUpdate {
				t.Fatalf("expected active model glm-5.4 with EventModelUpdate from MiniMax-M4, got init=%q events=%+v", initModel, events)
			}
		})
	}

	runStrict := func(t *testing.T, scenario, model string) (RunHandle, string, error) {
		t.Helper()
		logFile := filepath.Join(t.TempDir(), "rpc.jsonl")
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		t.Cleanup(cancel)
		runner := &ACPRunner{
			Binary:                    os.Args[0],
			Args:                      []string{"-test.run=^TestACPOptionsHelperProcess$"},
			RequireModelOptionSuccess: true,
		}
		h, err := runner.Run(ctx, RunRequest{
			Prompt: "hello",
			Model:  model,
			Env:    map[string]string{"GO_WANT_ACP_OPTIONS_HELPER": scenario, "ACP_OPTIONS_LOG_FILE": logFile},
		})
		return h, logFile, err
	}

	t.Run("strict forwards unlisted custom-provider model when server accepts switch", func(t *testing.T) {
		t.Parallel()
		handle, logFile, err := runStrict(t, "prefixed_catalog", "custom-provider/dynamic-model")
		if err != nil {
			t.Fatalf("expected unlisted custom-provider model to succeed when server applies it, got %v", err)
		}
		var initModel string
		for ev := range handle.Events() {
			if ev.Kind == EventSessionInit {
				initModel = ev.Model
			}
			if ev.Kind == EventModelUpdate {
				t.Fatalf("unexpected EventModelUpdate on accepted switch: %+v", ev)
			}
		}
		if initModel != "custom-provider/dynamic-model" {
			t.Fatalf("EventSessionInit.Model = %q, want custom-provider/dynamic-model", initModel)
		}
		raw, rErr := os.ReadFile(logFile)
		if rErr != nil {
			t.Fatalf("read rpc log: %v", rErr)
		}
		if !strings.Contains(string(raw), `"custom-provider/dynamic-model"`) || !strings.Contains(string(raw), `"session/prompt"`) {
			t.Fatalf("expected set_config_option and session/prompt for custom-provider/dynamic-model, got %s", string(raw))
		}
	})

	for _, tc := range []struct {
		name, scenario, model string
	}{
		{"rpc error", "model_set_rpc_error", "MiniMax-M4"},
		{"unapplied reply", "model_not_applied", "MiniMax-M4"},
	} {
		t.Run("strict fails fast on "+tc.name, func(t *testing.T) {
			t.Parallel()
			_, logFile, err := runStrict(t, tc.scenario, tc.model)
			if err == nil || !strings.Contains(err.Error(), "model switch failed") {
				t.Fatalf("expected model switch failed error, got %v", err)
			}
			if raw, rErr := os.ReadFile(logFile); rErr == nil && strings.Contains(string(raw), `"session/prompt"`) {
				t.Fatalf("session/prompt must not be sent after strict model switch failure")
			}
		})
	}
}

func TestParseACPSessionModelsHandlesBooleanConfigOptions(t *testing.T) {
	t.Parallel()
	raw := []byte(`{
		"sessionId": "s1",
		"configOptions": [
			{"type":"select","id":"model","category":"model","currentValue":"hy4std","options":[{"value":"hy4std","name":"Hy4"},{"value":"deepseek-v4.1-flash","name":"DeepSeek"}]},
			{"type":"boolean","id":"multitask","category":"_codebuddy.ai/multitask","currentValue":false}
		]
	}`)
	res, ok := parseACPSessionModels(raw)
	if !ok || len(res.Options) != 2 || res.DefaultModel != "hy4std" {
		t.Fatalf("parseACPSessionModels = (ok=%v, res=%+v), want 2 models with default hy4std", ok, res)
	}
}
