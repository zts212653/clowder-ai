package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/memory"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestMemoryCLIAndStdioBridge(t *testing.T) {
	var gotTool, gotQuery, gotTopic, gotAgent, gotListAgent string
	gotArgs := map[string]any{}
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/memory/mcp":
			var req struct {
				Params struct {
					Name      string         `json:"name"`
					Arguments map[string]any `json:"arguments"`
				} `json:"params"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			gotTool, gotArgs, gotTopic, gotAgent = req.Params.Name, req.Params.Arguments, r.Header.Get(memory.HeaderTopicID), r.Header.Get(memory.HeaderAgentID)
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"[{\"id\":\"m1\"}]"}]}}`))
		case "/api/v1/memory/status":
			_, _ = w.Write([]byte(`{"config":{"dreamIntervalMinutes":60}}`))
		case "/api/v1/memory/items":
			gotQuery, gotListAgent = r.URL.RawQuery, r.Header.Get("X-Clowder-CLI")+":"+r.Header.Get(memory.HeaderAgentID)
			_, _ = w.Write([]byte(`{"items":[{"id":"m1","text":"审查命中"}]}`))
		case "/api/v1/memory/dreams":
			_, _ = w.Write([]byte(`{"runs":[{"id":"r1","summary":"去重合并 1 条"}]}`))
		}
	}))
	defer ts.Close()
	t.Setenv("CLOWDER_TOPIC_ID", "cli-topic")
	t.Setenv("CLOWDER_AGENT_ID", "cli-agent")
	run := func(args ...string) string {
		var out bytes.Buffer
		if err := runMemoryCLI(append([]string{"--api", ts.URL}, args...), "", &out); err != nil {
			t.Fatalf("%v: %v", args, err)
		}
		return strings.TrimSpace(out.String())
	}
	if !strings.Contains(run("status"), `"dreamIntervalMinutes":60`) {
		t.Fatal("status")
	}
	run("search", "代码审查")
	if gotTool != "memory_search" || gotArgs["query"] != "代码审查" || gotTopic != "cli-topic" || gotAgent != "cli-agent" {
		t.Fatalf("search %v %v %v", gotArgs, gotTopic, gotAgent)
	}
	run("search", "--kind", "fact", "代码审查", "--scope", "project", "--limit", "3")
	if gotArgs["kind"] != "fact" || gotArgs["scope"] != "project" || gotArgs["limit"] != float64(3) {
		t.Fatalf("flags %v", gotArgs)
	}
	run("save", "--kind", "rule", "remember this")
	if gotTool != "memory_save" || gotArgs["text"] != "remember this" || gotArgs["kind"] != "rule" {
		t.Fatalf("save %v", gotArgs)
	}
	run("save", "--kind", "fact", "--", "-x")
	if gotTool != "memory_save" || gotArgs["text"] != "-x" || gotArgs["kind"] != "fact" {
		t.Fatalf("save -- -x: %v", gotArgs)
	}
	run("save", "--scope", "global", "--", "- memory bullet")
	if gotTool != "memory_save" || gotArgs["text"] != "- memory bullet" || gotArgs["scope"] != "global" {
		t.Fatalf("save -- - memory bullet: %v", gotArgs)
	}
	run("save", "--", "--help")
	if gotTool != "memory_save" || gotArgs["text"] != "--help" {
		t.Fatalf("save -- --help: %v", gotArgs)
	}
	if s := run("forget", "m1"); !strings.Contains(s, "m1") || gotTool != "memory_forget" {
		t.Fatalf("forget %s", s)
	}
	if s := run("list", "审查", "--scope", "project"); !strings.Contains(s, "审查命中") || !strings.Contains(gotQuery, "scope=project") || gotListAgent != "1:cli-agent" {
		t.Fatalf("list %s %s %s", s, gotQuery, gotListAgent)
	}
	if s := run("dream"); !strings.Contains(s, "去重合并 1 条") {
		t.Fatalf("dream %s", s)
	}
	if h := run("--help"); !strings.Contains(h, "clowder mcp memory") || !strings.Contains(h, "clowder memory list") {
		t.Fatalf("help %s", h)
	}
	var out bytes.Buffer
	if err := runMemoryCLI([]string{"--api", ts.URL, "search", "--bogus", "x"}, "", &out); err == nil {
		t.Fatal("unknown flag accepted")
	}
	var bridgeTopic, bridgeAgent string
	relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bridgeTopic, bridgeAgent = r.Header.Get(memory.HeaderTopicID), r.Header.Get(memory.HeaderAgentID)
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"[]"}]}}`))
	}))
	defer relay.Close()
	input := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"memory_search","arguments":{}}}` + "\n"
	out.Reset()
	if err := runMCPCLI([]string{"memory", "--api", relay.URL}, "", strings.NewReader(input), &out); err != nil || bridgeTopic != "cli-topic" || bridgeAgent != "cli-agent" {
		t.Fatalf("bridge %v %s %s", err, bridgeTopic, bridgeAgent)
	}
	t.Setenv("CLOWDER_TOPIC_ID", "")
	t.Setenv("CLOWDER_AGENT_ID", "")
	out.Reset()
	if err := runMCPCLI([]string{"memory", "--api", relay.URL}, "", strings.NewReader(input), &out); err != nil || bridgeTopic != "" || bridgeAgent != "" {
		t.Fatalf("external bridge %v", err)
	}
}

func TestMemoryCLIExplicitContextFlagsAndSubcommandHelp(t *testing.T) {
	var gotTopic, gotAgent, gotListTopic, gotListAgent, gotTool string
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/memory/mcp":
			var req struct {
				Params struct {
					Name string `json:"name"`
				} `json:"params"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			gotTool = req.Params.Name
			gotTopic, gotAgent = r.Header.Get(memory.HeaderTopicID), r.Header.Get(memory.HeaderAgentID)
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"{\"ok\":true}"}]}}`))
		case "/api/v1/memory/items":
			gotListTopic, gotListAgent = r.Header.Get(memory.HeaderTopicID), r.Header.Get(memory.HeaderAgentID)
			_, _ = w.Write([]byte(`{"items":[]}`))
		}
	}))
	defer ts.Close()

	run := func(args ...string) string {
		var out bytes.Buffer
		if err := runMemoryCLI(append([]string{"--api", ts.URL}, args...), "", &out); err != nil {
			t.Fatalf("%v: %v", args, err)
		}
		return out.String()
	}

	// Flags override empty env vars (after subcommand, before & after positional args).
	t.Setenv("CLOWDER_TOPIC_ID", "")
	t.Setenv("CLOWDER_AGENT_ID", "")
	run("save", "-scope", "project", "--topic", "t-after", "--agent", "a-after", "hello")
	if gotTool != "memory_save" || gotTopic != "t-after" || gotAgent != "a-after" {
		t.Fatalf("save after-sub flags: tool=%q topic=%q agent=%q", gotTool, gotTopic, gotAgent)
	}
	run("--topic", "t-before", "--agent", "a-before", "save", "hello", "-scope", "agent")
	if gotTopic != "t-before" || gotAgent != "a-before" {
		t.Fatalf("save before-sub flags: topic=%q agent=%q", gotTopic, gotAgent)
	}

	// Explicit flags override non-empty env vars across search/list/forget.
	t.Setenv("CLOWDER_TOPIC_ID", "env-topic")
	t.Setenv("CLOWDER_AGENT_ID", "env-agent")
	run("search", "--topic", "t-search", "--agent", "a-search", "query")
	if gotTool != "memory_search" || gotTopic != "t-search" || gotAgent != "a-search" {
		t.Fatalf("search override: tool=%q topic=%q agent=%q", gotTool, gotTopic, gotAgent)
	}
	run("list", "--topic", "t-list", "--agent", "a-list", "--scope", "project")
	if gotListTopic != "t-list" || gotListAgent != "a-list" {
		t.Fatalf("list override: topic=%q agent=%q", gotListTopic, gotListAgent)
	}
	run("forget", "--topic", "t-forget", "--agent", "a-forget", "mem-1")
	if gotTool != "memory_forget" || gotTopic != "t-forget" || gotAgent != "a-forget" {
		t.Fatalf("forget override: tool=%q topic=%q agent=%q", gotTool, gotTopic, gotAgent)
	}

	// Subcommand -help / --help writes clear usage with context hints and exits nil.
	for _, sub := range []string{"save", "search", "list", "forget"} {
		h := run(sub, "-help")
		for _, want := range []string{"-topic", "-agent", "CLOWDER_TOPIC_ID", "CLOWDER_AGENT_ID"} {
			if !strings.Contains(h, want) {
				t.Fatalf("memory %s -help missing %q:\n%s", sub, want, h)
			}
		}
	}
}

func TestMemoryCLIEndToEndWithServerContextValidation(t *testing.T) {
	root, ctx := t.TempDir(), context.Background()
	st, err := store.Open(filepath.Join(root, "clowder.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	demoDir := filepath.Join(root, "demo")
	if err := os.MkdirAll(demoDir, 0o755); err != nil {
		t.Fatalf("mkdir demo: %v", err)
	}
	proj, err := st.EnsureProject(ctx, "demo", demoDir)
	if err != nil {
		t.Fatalf("ensure project: %v", err)
	}
	boundTopic, err := st.CreateTopic(ctx, store.Topic{Title: "Bound"}, []string{proj.ID})
	if err != nil {
		t.Fatalf("create bound topic: %v", err)
	}
	unboundTopic, err := st.CreateTopic(ctx, store.Topic{Title: "Unbound"}, nil)
	if err != nil {
		t.Fatalf("create unbound topic: %v", err)
	}
	reg := runtime.NewDefaultRegistry()
	srv := server.New(st, engine.New(st, reg), reg)
	srv.SetMemoryDir(filepath.Join(root, "memory"))
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	t.Setenv("CLOWDER_API_URL", ts.URL)
	t.Setenv("CLOWDER_TOPIC_ID", "")
	t.Setenv("CLOWDER_AGENT_ID", "")

	var out bytes.Buffer
	err = runMemoryCLI([]string{"save", "-scope", "agent", "no agent"}, "", &out)
	if err == nil || !strings.Contains(err.Error(), "CLOWDER_AGENT_ID") || strings.Contains(err.Error(), "access denied") {
		t.Fatalf("expected explicit agent context error, got: %v", err)
	}
	err = runMemoryCLI([]string{"save", "-scope", "project", "no topic"}, "", &out)
	if err == nil || !strings.Contains(err.Error(), "CLOWDER_TOPIC_ID") || strings.Contains(err.Error(), "access denied") {
		t.Fatalf("expected explicit topic context error, got: %v", err)
	}
	err = runMemoryCLI([]string{"save", "-scope", "project", "--topic", unboundTopic.ID, "unbound"}, "", &out)
	if err == nil || !strings.Contains(err.Error(), "no bound project") || strings.Contains(err.Error(), "access denied") {
		t.Fatalf("expected unbound topic error, got: %v", err)
	}

	out.Reset()
	if err := runMemoryCLI([]string{"save", "-scope", "agent", "--agent", "codex", "agent explicit ok"}, "", &out); err != nil || !strings.Contains(out.String(), `"agentId":"codex"`) {
		t.Fatalf("explicit --agent save failed: %v out=%s", err, out.String())
	}
	out.Reset()
	if err := runMemoryCLI([]string{"save", "-scope", "project", "--topic", boundTopic.ID, "project explicit ok"}, "", &out); err != nil || !strings.Contains(out.String(), `"scope":"project"`) {
		t.Fatalf("explicit --topic save failed: %v out=%s", err, out.String())
	}
}

func TestMemoryCLIQueryFlagFormsAndConflicts(t *testing.T) {
	t.Parallel()
	var gotQuery atomic.Value
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/memory/mcp":
			var req struct {
				Params struct {
					Arguments map[string]any `json:"arguments"`
				} `json:"params"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			q, _ := req.Params.Arguments["query"].(string)
			gotQuery.Store(q)
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"[]"}]}}`))
		case "/api/v1/memory/items":
			gotQuery.Store(r.URL.Query().Get("q"))
			_, _ = w.Write([]byte(`{"items":[]}`))
		}
	}))
	defer ts.Close()

	run := func(args ...string) error {
		var out bytes.Buffer
		return runMemoryCLI(append([]string{"--api", ts.URL}, args...), "", &out)
	}
	cases := []struct {
		args []string
		want string
	}{
		{[]string{"search", "--query", "--json"}, "--json"},
		{[]string{"list", "--query", "--topic"}, "--topic"},
		{[]string{"search", "--json", "--query=--effort"}, "--effort"},
		{[]string{"--json", "search", "foo"}, "foo"},
		{[]string{"search", "--query=--effort"}, "--effort"},
		{[]string{"search", "--query", "--effort"}, "--effort"},
		{[]string{"search", "--", "--effort"}, "--effort"},
		{[]string{"search", "记忆 召回", "--limit", "5"}, "记忆 召回"},
		{[]string{"search", "--scope", "project", "--query=Windows 静默"}, "Windows 静默"},
		{[]string{"list", "--query=--effort"}, "--effort"},
		{[]string{"list", "--", "--effort"}, "--effort"},
	}
	for _, c := range cases {
		gotQuery.Store("<unset>")
		if err := run(c.args...); err != nil {
			t.Fatalf("%v: %v", c.args, err)
		}
		if gotQuery := gotQuery.Load(); gotQuery != c.want {
			t.Fatalf("%v query = %q, want %q", c.args, gotQuery, c.want)
		}
	}
	// Positional query plus --query must error instead of silently picking one.
	for _, args := range [][]string{{"search", "foo", "--query", "bar"}, {"list", "foo", "--query=bar"}} {
		if err := run(args...); err == nil {
			t.Fatalf("%v accepted both positional and --query", args)
		}
	}
	// Unknown flags still rejected.
	if err := run("search", "--bogus", "x"); err == nil {
		t.Fatal("unknown flag accepted")
	}
}

func TestMemoryCLIDreamTimeoutSurfacesClearError(t *testing.T) {
	t.Parallel()
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/api/v1/memory/dreams" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusGatewayTimeout)
			_, _ = w.Write([]byte(`{"error":"memory consolidation timed out","code":"memory_dream_timeout"}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer ts.Close()

	var out bytes.Buffer
	err := runMemoryCLI([]string{"--api", ts.URL, "dream", "run"}, "", &out)
	if err == nil {
		t.Fatal("expected timeout error")
	}
	msg := err.Error()
	if !strings.Contains(msg, "504") || !strings.Contains(msg, "memory consolidation timed out") || strings.Contains(msg, `{"error"`) {
		t.Fatalf("expected clean 504 timeout error, got: %q", msg)
	}
}
func TestMemoryCLIManualCRUDWithAutomationOff(t *testing.T) {
	root := t.TempDir()
	st, err := store.Open(filepath.Join(root, "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	t.Setenv("CLOWDER_TOPIC_ID", "")
	t.Setenv("CLOWDER_AGENT_ID", "")
	reg := runtime.NewDefaultRegistry()
	for _, phase := range []string{"default", "disabled", "reopened"} {
		t.Run(phase, func(t *testing.T) {
			srv := server.New(st, engine.New(st, reg), reg)
			srv.SetMemoryDir(filepath.Join(root, "memory"))
			defer srv.Close()
			ts := httptest.NewServer(srv.Handler())
			defer ts.Close()
			t.Setenv("CLOWDER_API_URL", ts.URL)
			if phase == "disabled" {
				for _, on := range []bool{true, false} {
					cfg := memory.Config{Enabled: on, DreamEnabled: on, AgentID: "codex", DreamIntervalMinutes: 60}
					if _, err := memoryRequest(ts.Client(), ts.URL, http.MethodPut, "/api/v1/memory/config", cfg, nil); err != nil {
						t.Fatal(err)
					}
				}
			}
			run := func(args ...string) string {
				t.Helper()
				var out bytes.Buffer
				if err := runMemoryCLI(args, "", &out); err != nil {
					t.Fatal(args, err)
				}
				return out.String()
			}
			var status memory.Status
			if err := json.Unmarshal([]byte(run("status")), &status); err != nil || status.Config.Enabled || status.Config.DreamEnabled {
				t.Fatalf("status %+v %v", status, err)
			}
			var m memory.Memory
			key := "manual" + phase
			if err := json.Unmarshal([]byte(run("save", "--scope", "global", key)), &m); err != nil || m.ID == "" {
				t.Fatalf("save %+v %v", m, err)
			}
			for _, op := range []string{"search", "list"} {
				if got := run(op, key); !strings.Contains(got, m.ID) {
					t.Fatalf("%s: %s", op, got)
				}
			}
			run("forget", m.ID)
			if strings.Contains(run("list", key), m.ID) {
				t.Fatal("forgotten item still visible")
			}
		})
	}
}
