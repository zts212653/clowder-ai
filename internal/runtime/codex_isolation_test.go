package runtime

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"
)

// Keep the v2 envelope separate from thread IDs referenced by collaboration items.
const (
	childThread     = `{"thread":{"id":"th-sub","parentThreadId":"th-root"}}`
	childTurn       = `{"threadId":"th-sub","turn":{"id":"turn-sub","items":[],"status":"completed"}}`
	childScope      = `"threadId":"th-sub","turnId":"turn-sub",`
	rootScopeFields = `"threadId":"th-root","turnId":"turn-root",`
	childText       = `{` + childScope + `"itemId":"sub-msg","delta":"private"}`
	rootText        = `{` + rootScopeFields + `"itemId":"msg","delta":"after"}`
	rootDone        = `{"threadId":"th-root","turn":{"id":"turn-root","items":[],"status":"completed"}}`
)

func codexUsageParams(scope string, input int) string {
	counts := fmt.Sprintf(`{"inputTokens":%d,"cachedInputTokens":0,"outputTokens":1,"reasoningOutputTokens":0,"totalTokens":%d}`, input, input+1)
	return `{` + scope + `"tokenUsage":{"last":` + counts + `,"total":` + counts + `}}`
}

func TestCodexSubagentIsolation(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"explicit", "thread/started"} {
		t.Run(mode, func(t *testing.T) {
			var p codexAppServerParser
			var events []Event
			send := func(method, params string) bool {
				t.Helper()
				if !json.Valid([]byte(params)) {
					t.Fatalf("invalid %s: %s", method, params)
				}
				return p.HandleNotification(method, json.RawMessage(params), func(e Event) { events = append(events, e) })
			}
			silent := func(method, params string) {
				t.Helper()
				n := len(events)
				if send(method, params) || len(events) != n {
					t.Fatalf("%s escaped isolation: %+v", method, events[n:])
				}
			}
			if mode == "explicit" {
				p.SetRootThread("th-root")
			}
			silent("thread/started", childThread)
			send("thread/started", `{"thread":{"id":"th-root"}}`)
			if len(events) != 1 || events[0].Kind != EventSessionInit || events[0].SessionID != "th-root" {
				t.Fatalf("init: %+v", events)
			}
			silent("thread/started", `{"thread":{"id":"other"}}`)
			// No turn pinned yet: these must be rejected on thread ID alone.
			silent("item/agentMessage/delta", childText)
			silent("turn/completed", childTurn)
			p.SetRootTurn("turn-root")
			events = nil
			send("item/agentMessage/delta", `{`+rootScopeFields+`"itemId":"msg","delta":"before"}`)
			send("item/started", `{`+rootScopeFields+`"startedAtMs":1,"item":{"type":"collabAgentToolCall","id":"spawn","tool":"spawnAgent","status":"inProgress","senderThreadId":"th-root","receiverThreadIds":["th-sub"],"agentsStates":{}}}`)
			send("item/started", `{`+rootScopeFields+`"startedAtMs":2,"item":{"type":"subAgentActivity","id":"activity","agentPath":"/root/ui","agentThreadId":"th-sub","kind":"started"}}`)
			if len(events) != 3 || events[0].Text != "before" || events[1].ToolName != "subagent:spawnAgent" || events[2].ToolName != "subagent:activity" {
				t.Fatalf("root progress: %+v", events)
			}
			silent("thread/started", childThread)
			silent("thread/settings/updated", `{"threadId":"th-sub","threadSettings":{"model":"child","effort":"high"}}`)
			silent("item/agentMessage/delta", childText)
			const cmd = `"type":"commandExecution","id":"cmd","command":"echo hi","cwd":"/tmp","commandActions":[]`
			for _, n := range []struct{ method, fields string }{
				{"model/rerouted", `"fromModel":"old","toModel":"child","reason":"highRiskCyberActivity"`},
				{"item/started", `"startedAtMs":3,"item":{` + cmd + `,"status":"inProgress"}`},
				{"item/commandExecution/outputDelta", `"itemId":"cmd","delta":"hi"`},
				{"item/fileChange/outputDelta", `"itemId":"file","delta":"patch"`},
				{"item/mcpToolCall/progress", `"itemId":"tool","message":"progress"`},
				{"item/reasoning/textDelta", `"itemId":"reason","contentIndex":0,"delta":"thinking"`},
				{"item/reasoning/summaryTextDelta", `"itemId":"reason","summaryIndex":0,"delta":"summary"`},
				{"item/completed", `"completedAtMs":4,"item":{"type":"agentMessage","id":"reply","text":"private"}`},
				{"item/completed", `"completedAtMs":5,"item":{` + cmd + `,"status":"completed"}`},
				{"item/completed", `"completedAtMs":6,"item":{"type":"subAgentActivity","id":"reverse","agentPath":"/root","agentThreadId":"th-root","kind":"interacted"}`},
				{"error", `"willRetry":false,"error":{"message":"child failed"}`},
				{"error", `"willRetry":true,"error":{"message":"Reconnecting... 1/5"}`},
			} {
				silent(n.method, `{`+childScope+n.fields+`}`)
			}
			silent("thread/tokenUsage/updated", codexUsageParams(childScope, 99))
			silent("turn/completed", childTurn)
			silent("turn/completed", `{"threadId":"th-sub","turn":{"id":"turn-sub","items":[],"status":"failed","error":{"message":"child failed"}}}`)
			silent("turn/completed", `{"threadId":"th-root","turn":{"id":"turn-other","items":[],"status":"completed"}}`)
			events = nil
			send("item/completed", `{`+rootScopeFields+`"completedAtMs":7,"item":{"type":"subAgentActivity","id":"activity","agentPath":"/root/ui","agentThreadId":"th-sub","kind":"completed"}}`)
			send("item/agentMessage/delta", rootText)
			send("thread/tokenUsage/updated", codexUsageParams(rootScopeFields, 42))
			send("thread/settings/updated", `{"threadId":"th-root","threadSettings":{"model":"child","effort":"high"}}`)
			if !send("turn/completed", rootDone) || len(events) != 4 || events[0].Kind != EventToolResult || events[0].ToolName != "subagent:activity" ||
				events[1].Text != "after" || events[2].Kind != EventUsage || events[2].InputTokens != 42 || events[2].Model != "" ||
				events[3].Model != "child" || events[3].ReasoningEffort != "high" {
				t.Fatalf("root continuation: %+v", events)
			}
		})
	}
}

// CodexRunner supplies fixed app-server arguments, so dispatch before testing parses flags.
func init() {
	if os.Getenv("GO_WANT_CODEX_ISOLATION_HELPER") != "1" {
		return
	}
	notify := func(method, params string) {
		fmt.Printf(`{"jsonrpc":"2.0","method":%q,"params":%s}`+"\n", method, params)
	}
	scanner := bufio.NewScanner(os.Stdin)
	for scanner.Scan() {
		var req struct {
			ID     json.RawMessage
			Method string
			Params struct {
				ThreadID, ExpectedTurnID string
				ExcludeTurns             bool
				ServiceTier              json.RawMessage
				Config                   map[string]any
			}
		}
		if err := json.Unmarshal(scanner.Bytes(), &req); err != nil {
			panic(err)
		}
		reply := func(result string) { fmt.Printf(`{"jsonrpc":"2.0","id":%s,"result":%s}`+"\n", req.ID, result) }
		if req.Method == "thread/start" || req.Method == "thread/resume" || req.Method == "turn/start" {
			if string(req.Params.ServiceTier) != os.Getenv("WANT_TIER") {
				panic(string(scanner.Bytes()))
			}
		}
		if req.Method == "thread/start" || req.Method == "thread/resume" {
			if want := os.Getenv("WANT_CFG_AGENT"); want != "" && req.Params.Config["shell_environment_policy.set.CLOWDER_AGENT_ID"] != want {
				panic(fmt.Sprintf("missing shell_environment_policy config: %+v", req.Params.Config))
			}
		}
		switch req.Method {
		case "initialize":
			reply(`{"userAgent":"test"}`)
		case "config/read":
			config := os.Getenv("CONFIG_TIER")
			if config == "error" {
				fmt.Printf(`{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"cannot read config"}}`+"\n", req.ID)
			} else {
				reply(fmt.Sprintf(`{"config":{"service_tier":%s}}`, config))
			}
		case "thread/start", "thread/resume":
			if req.Method == "thread/resume" {
				if !req.Params.ExcludeTurns {
					panic("thread/resume missing excludeTurns:true")
				}
				notify("turn/completed", childTurn)
			} else if req.Params.ExcludeTurns {
				panic("thread/start must not send excludeTurns")
			}
			reply(fmt.Sprintf(`{"thread":{"id":"th-root"},"serviceTier":%q}`, os.Getenv("RETURN_TIER")))
		case "turn/start":
			const turn = `{"id":"turn-root","items":[],"status":"inProgress"}`
			reply(`{"turn":` + turn + `}`)
			notify("thread/tokenUsage/updated", codexUsageParams(rootScopeFields, 20))
			notify("thread/started", childThread)
			notify("turn/started", `{"threadId":"th-sub","turn":{"id":"turn-sub","items":[],"status":"inProgress"}}`)
			notify("item/agentMessage/delta", childText)
			notify("thread/tokenUsage/updated", codexUsageParams(childScope, 99))
			notify("turn/completed", childTurn)
			// Receipt of this delta proves the reader has processed the child completion.
			notify("item/agentMessage/delta", `{`+rootScopeFields+`"itemId":"msg","delta":"ready"}`)
		case "turn/steer":
			if req.Params.ThreadID != "th-root" || req.Params.ExpectedTurnID != "turn-root" {
				panic(fmt.Sprintf("wrong steer target: %+v", req.Params))
			}
			reply(`{"turnId":"turn-root"}`)
			notify("item/agentMessage/delta", rootText)
			notify("thread/tokenUsage/updated", codexUsageParams(rootScopeFields, 42))
			notify("turn/completed", rootDone)
			os.Exit(0)
		}
	}
	os.Exit(1)
}

func TestCodexRunnerSteerAfterSubagentCompletion(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ name, session, tier, config, want, observed string }{
		{"start", "", "priority", "", `"priority"`, "priority"},
		{"resume", "th-root", "default", "", `"default"`, "default"},
		{"inherit", "", "", "", "", "default"},
		{"resume-standard", "th-root", "", `"default"`, `"default"`, "default"},
		{"resume-fast", "th-root", "", `"priority"`, `"priority"`, "priority"},
		{"resume-unset", "th-root", "", "null", "null", "default"},
		{"read-error", "th-root", "", "error", "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			r := CodexRunner{Binary: os.Args[0]}
			handle, err := r.Run(ctx, RunRequest{
				Cwd: t.TempDir(), SessionID: tc.session, Prompt: "hello", CodexServiceTier: tc.tier,
				Env: map[string]string{"GO_WANT_CODEX_ISOLATION_HELPER": "1", "CONFIG_TIER": tc.config, "WANT_TIER": tc.want, "RETURN_TIER": tc.observed, "CLOWDER_AGENT_ID": "codex", "WANT_CFG_AGENT": "codex"},
			})
			if tc.config == "error" {
				if handle != nil || err == nil || !strings.Contains(err.Error(), "cannot read config") {
					t.Fatalf("config failure: %v", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			var text string
			var usage, done, initCount int
			for e := range handle.Events() {
				switch e.Kind {
				case EventSessionInit:
					initCount++
					if e.SessionID != "th-root" || e.ServiceTier == nil || *e.ServiceTier != tc.observed {
						t.Fatalf("session: %+v", e)
					}
				case EventTextDelta:
					text += e.Text
					if e.Text == "ready" {
						if err := handle.Steer(ctx, "continue"); err != nil {
							t.Fatal(err)
						}
					}
				case EventUsage:
					usage++
					if (usage == 1 && e.InputTokens != 20) || (usage == 2 && e.InputTokens != 42) {
						t.Fatalf("usage: %+v", e)
					}
				case EventDone:
					done++
				default:
					t.Fatalf("unexpected event: %+v", e)
				}
			}
			if text != "readyafter" || usage != 2 || done != 1 || initCount != 1 {
				t.Fatalf("text=%q usage=%d done=%d init=%d", text, usage, done, initCount)
			}
		})
	}
}

func TestCodexModelServiceTiers(t *testing.T) {
	t.Parallel()
	var items []codexModelPayload
	if err := json.Unmarshal([]byte(`[
 {"id":"gpt-6.3-astra","model":"gpt-6.3-astra","additionalSpeedTiers":["fast"],"serviceTiers":[{"id":"priority","name":"Fast","description":"2x speed, increased usage"}],"defaultServiceTier":null},
 {"id":"legacy","additionalSpeedTiers":["fast","fast"]},{"id":"unsupported","serviceTiers":[],"additionalSpeedTiers":["fast"]},{"id":"unknown"}
 ]`), &items); err != nil {
		t.Fatal(err)
	}
	res, ok := parseCodexModelsPayload(items)
	if !ok || len(res.Options) != 4 {
		t.Fatal(res)
	}
	for i, want := range []string{`["priority"]`, `["fast"]`, "[]", ""} {
		raw, err := json.Marshal(res.Options[i])
		if err != nil {
			t.Fatal(err)
		}
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(raw, &fields); err != nil || string(fields["serviceTiers"]) != want {
			t.Fatalf("%s: %v", raw, err)
		}
	}
}

func TestCodexResumeTurnUsage(t *testing.T) {
	t.Parallel()
	// Previous turn replay and 15 calls from a real rollout.
	samples := []struct{ total, last codexTokenCounts }{
		{codexTokenCounts{653264, 608716, 0, 3983, 365}, codexTokenCounts{54618, 53945, 0, 1172, 127}},
		{codexTokenCounts{714788, 663331, 0, 4234, 365}, codexTokenCounts{61524, 54615, 0, 251, 0}},
		{codexTokenCounts{779555, 724852, 0, 4376, 365}, codexTokenCounts{64767, 61521, 0, 142, 0}},
		{codexTokenCounts{847538, 789616, 0, 4701, 435}, codexTokenCounts{67983, 64764, 0, 325, 70}},
		{codexTokenCounts{920249, 857596, 0, 5005, 519}, codexTokenCounts{72711, 67980, 0, 304, 84}},
		{codexTokenCounts{993409, 930304, 0, 5246, 577}, codexTokenCounts{73160, 72708, 0, 241, 58}},
		{codexTokenCounts{1068505, 1003461, 0, 5435, 634}, codexTokenCounts{75096, 73157, 0, 189, 57}},
		{codexTokenCounts{1144014, 1078554, 0, 5754, 696}, codexTokenCounts{75509, 75093, 0, 319, 62}},
		{codexTokenCounts{1221288, 1154060, 0, 5900, 716}, codexTokenCounts{77274, 75506, 0, 146, 20}},
		{codexTokenCounts{1299061, 1231331, 0, 6007, 716}, codexTokenCounts{77773, 77271, 0, 107, 0}},
		{codexTokenCounts{1377138, 1309101, 0, 6099, 716}, codexTokenCounts{78077, 77770, 0, 92, 0}},
		{codexTokenCounts{1455544, 1387175, 0, 6237, 728}, codexTokenCounts{78406, 78074, 0, 138, 12}},
		{codexTokenCounts{1534820, 1465578, 0, 6264, 728}, codexTokenCounts{79276, 78403, 0, 27, 0}},
		{codexTokenCounts{1614355, 1544835, 0, 6409, 737}, codexTokenCounts{79535, 79257, 0, 145, 9}},
		{codexTokenCounts{1694132, 1624354, 0, 6508, 744}, codexTokenCounts{79777, 79519, 0, 99, 7}},
		{codexTokenCounts{1774286, 1704128, 0, 7305, 757}, codexTokenCounts{80154, 79774, 0, 797, 13}},
	}
	p := codexAppServerParser{isResume: true}
	p.SetRootThread("th-root")
	var got []Event
	send := func(scope string, i int) {
		b, err := json.Marshal(map[string]any{"last": samples[i].last, "total": samples[i].total})
		if err != nil {
			t.Fatal(err)
		}
		p.HandleNotification("thread/tokenUsage/updated", json.RawMessage(`{`+scope+`"tokenUsage":`+string(b)+`}`), func(e Event) { got = append(got, e) })
	}
	const old = `"threadId":"th-root","turnId":"old",`
	send(old, 0)
	p.SetRootTurn("turn-root")
	for i := 1; i < len(samples); i++ {
		send(childScope, 15)
		send(old, 15)
		send(rootScopeFields, i)
		send(rootScopeFields, i)
		if len(got) != i {
			t.Fatalf("step %d: %+v", i, got)
		}
		u := got[i-1]
		if u.InputTokens+u.CacheReadTokens+u.OutputTokens != samples[i].total.InputTokens+samples[i].total.OutputTokens-657247 {
			t.Fatalf("step %d: %+v", i, u)
		}
	}
	u := got[14]
	if got[0].InputTokens+got[0].CacheReadTokens+got[0].OutputTokens != 61775 || u.InputTokens != 25610 || u.CacheReadTokens != 1095412 || u.CacheWriteTokens != 0 || u.OutputTokens != 3322 || u.ReasoningTokens != 392 {
		t.Fatalf("first=%+v final=%+v", got[0], u)
	}
}

func TestCodexPartialUsageAndCounterReset(t *testing.T) {
	t.Parallel()
	for _, resume := range []bool{false, true} {
		p := codexAppServerParser{isResume: resume}
		p.SetRootTurn("turn-root")
		var got []Event
		send := func(fields string) {
			p.HandleNotification("thread/tokenUsage/updated", json.RawMessage(`{`+rootScopeFields+`"tokenUsage":{`+fields+`}}`), func(e Event) { got = append(got, e) })
		}
		send(`"total":{"inputTokens":100}`)
		base := 100
		if resume {
			base = 0
		}
		if len(got) != base/100 {
			t.Fatalf("resume=%v: %+v", resume, got)
		}
		got = nil
		send(`"last":{"inputTokens":10}`)
		send(`"last":{"inputTokens":10}`)
		send(`"total":{"inputTokens":125}`)
		send(`"total":{"inputTokens":5}`)
		send(`"total":{"inputTokens":130}`)
		send(`"total":{"inputTokens":3},"last":{"inputTokens":3}`)
		send(`"total":{"inputTokens":4}`)
		p.HandleNotification("model/rerouted", json.RawMessage(`{"fromModel":"a","toModel":"b"}`), func(Event) {})
		send(`"last":{"cacheWriteInputTokens":7}`)
		send(`"last":{"reasoningOutputTokens":2}`)
		if len(got) != 8 {
			t.Fatalf("%+v", got)
		}
		for i, n := range []int{10, 20, 25, 30, 33, 34, 34, 34} {
			if got[i].InputTokens != base+n {
				t.Fatalf("step %d: %+v", i, got[i])
			}
		}
		if u := got[7]; u.Model != "b" || u.CacheWriteTokens != 7 || u.ReasoningTokens != 2 {
			t.Fatalf("%+v", u)
		}
	}
}

func TestCodexParserDuplicateItemStartedDedupesToolUse(t *testing.T) {
	t.Parallel()
	p := codexAppServerParser{}
	p.SetRootThread("thr_root")
	p.SetRootTurn("turn_root")

	var events []Event
	emit := func(e Event) { events = append(events, e) }

	dupStarted := json.RawMessage(`{"threadId":"thr_root","turnId":"turn_root","item":{"id":"cmd_dup_1","type":"commandExecution","command":"echo hi"}}`)
	p.HandleNotification("item/started", dupStarted, emit)
	p.HandleNotification("item/started", dupStarted, emit)

	otherStarted := json.RawMessage(`{"threadId":"thr_root","turnId":"turn_root","item":{"id":"cmd_dup_2","type":"commandExecution","command":"echo bye"}}`)
	p.HandleNotification("item/started", otherStarted, emit)

	var toolUses []Event
	for _, ev := range events {
		if ev.Kind == EventToolUse {
			toolUses = append(toolUses, ev)
		}
	}
	if len(toolUses) != 2 {
		t.Fatalf("expected 2 tool_use events (duplicate id deduped), got %d: %+v", len(toolUses), toolUses)
	}
	if toolUses[0].ToolUseID != "cmd_dup_1" || toolUses[1].ToolUseID != "cmd_dup_2" {
		t.Fatalf("unexpected tool IDs: %+v", toolUses)
	}
}
