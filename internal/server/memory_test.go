package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	stdruntime "runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/memory"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func memTestMust(t *testing.T, ok bool, f string, a ...any) {
	t.Helper()
	if !ok {
		t.Fatalf(f, a...)
	}
}

func withHeaders(hdr map[string]string) func(*http.Request) {
	return func(r *http.Request) {
		for k, v := range hdr {
			r.Header.Set(k, v)
		}
	}
}

func callMemoryMCP(t *testing.T, h http.Handler, hdr map[string]string, name string, args any) (string, bool) {
	t.Helper()
	var resp struct {
		Error  *struct{ Message string } `json:"error"`
		Result struct {
			IsError bool                    `json:"isError"`
			Content []struct{ Text string } `json:"content"`
		} `json:"result"`
	}
	postJSON(t, h, "/api/v1/memory/mcp", map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "tools/call",
		"params": map[string]any{"name": name, "arguments": args},
	}, http.StatusOK, &resp, withLocal, withHeaders(hdr))
	memTestMust(t, resp.Error == nil && len(resp.Result.Content) > 0, "mcp %s resp error=%v", name, resp.Error)
	return resp.Result.Content[0].Text, resp.Result.IsError
}

func mockServerDreamProposals(prompt string, markers ...string) string {
	var rows []struct {
		ID   string `json:"id"`
		Text string `json:"text"`
	}
	if err := json.Unmarshal([]byte(prompt), &rows); err != nil {
		return `{"proposals":[]}`
	}
	type prop struct {
		Older  string `json:"older"`
		Newer  string `json:"newer"`
		Reason string `json:"reason"`
	}
	out := []prop{}
	for _, marker := range markers {
		var matched []int
		for i, r := range rows {
			if strings.Contains(r.Text, marker) {
				matched = append(matched, i)
			}
		}
		if len(matched) >= 2 {
			out = append(out, prop{Older: rows[matched[len(matched)-1]].ID, Newer: rows[matched[0]].ID, Reason: "duplicate"})
		}
	}
	b, _ := json.Marshal(map[string]any{"proposals": out})
	return string(b)
}

func TestMemoryHTTPContractCompleterDreamAutoExtractAndPersistence(t *testing.T) {
	root, ctx := t.TempDir(), context.Background()
	st, err := store.OpenTest(filepath.Join(root, "clowder.db"))
	memTestMust(t, err == nil, "open: %v", err)
	defer st.Close()
	projADir, projBDir := filepath.Join(root, "proj-a"), filepath.Join(root, "proj-b")
	memTestMust(t, os.MkdirAll(projADir, 0o755) == nil && os.MkdirAll(projBDir, 0o755) == nil, "mkdir projects")
	proj, err := st.EnsureProject(ctx, "proj-a", projADir)
	memTestMust(t, err == nil, "project: %v", err)
	_, _ = st.EnsureProject(ctx, "proj-b", projBDir)
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "Memory 测试"}, []string{proj.ID})
	memTestMust(t, err == nil, "topic: %v", err)
	for _, id := range []string{"cat-memory", "cat-other"} {
		_, err = st.CreateAgent(ctx, store.Agent{ID: id, Name: id, DisplayName: id, Adapter: "mock", Model: "mock-model-x", ReasoningEffort: "high", Available: true})
		memTestMust(t, err == nil, "agent %s: %v", id, err)
	}
	reg := runtime.NewDefaultRegistry()
	mock := runtime.NewMockRunner()
	reg.Register("mock", mock)
	var mu sync.Mutex
	var reqs []runtime.RunRequest
	var memCwd string
	isExtractPrompt := func(systemPrompt string) bool { return strings.Contains(systemPrompt, `"facts"`) }
	mock.Handler = func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		reqs = append(reqs, req)
		mem := isExtractPrompt(req.SystemPrompt) || strings.Contains(req.SystemPrompt, "consolidation")
		if mem {
			memCwd = req.Cwd
		}
		mu.Unlock()
		if mem {
			entries, err := os.ReadDir(req.Cwd)
			if err != nil || len(entries) != 0 {
				t.Errorf("memory cwd not empty: %v %v", entries, err)
			}
		}
		if isExtractPrompt(req.SystemPrompt) {
			emit(runtime.Event{Kind: runtime.EventThinkingDelta, Text: "THINK-LEAK"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: `{"facts":[{"text":"`})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: `公开结论已记住","kind":"fact"}]}`})
		} else if strings.Contains(req.SystemPrompt, "consolidation") {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: mockServerDreamProposals(req.Prompt, "Redis")})
		} else {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "聊天回复"})
		}
	}
	home := t.TempDir()
	for _, dir := range []string{".claude", ".codex"} {
		_ = os.MkdirAll(filepath.Join(home, dir), 0o755)
	}
	libMgr := library.NewManager(filepath.Join(home, ".clowder-l", "library"), library.Options{HomeDir: home, DisablePATH: true})
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	srv.SetLibraryManager(libMgr)
	srv.SetAccountsManager(newTestAccountsManager(filepath.Join(root, "accounts.json")))
	srv.SetBrowserEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder")
	closed := false
	defer func() {
		if !closed {
			_ = srv.Close()
		}
	}()
	h := srv.Handler()
	getItems := func(path string, hdr map[string]string) []memory.ItemView {
		var out struct {
			Items []memory.ItemView `json:"items"`
		}
		getJSON(t, h, path, &out, withLocal, withHeaders(hdr))
		return out.Items
	}

	var status, updated memory.Status
	getJSON(t, h, "/api/v1/memory/status", &status, withLocal)
	memTestMust(t, status.Config == (memory.Config{DreamIntervalMinutes: 60}), "status: %+v", status)
	for _, bad := range []map[string]any{{"providerBindingID": "x", "enabled": true}, {"enabled": true, "dreamIntervalMinutes": 30, "agentId": ""}} {
		doJSON(t, h, http.MethodPut, "/api/v1/memory/config", bad, http.StatusBadRequest, nil, withLocal)
	}
	doJSON(t, h, http.MethodPut, "/api/v1/memory/config", map[string]any{"enabled": true, "dreamEnabled": false, "dreamIntervalMinutes": 30, "agentId": "cat-memory"}, http.StatusOK, &updated, withLocal)
	memTestMust(t, updated.Config == (memory.Config{Enabled: true, DreamIntervalMinutes: 30, AgentID: "cat-memory"}), "PUT config: %+v", updated)

	actorHeaders := map[string]string{memory.HeaderTopicID: topic.ID, memory.HeaderAgentID: "cat-memory"}
	text, isErr := callMemoryMCP(t, h, actorHeaders, "memory_save", map[string]any{"text": "项目约定: 使用 SQLite", "scope": "project"})
	var saved memory.Memory
	mustDecodeJSON(t, []byte(text), &saved)
	memTestMust(t, !isErr && saved.Scope == memory.ScopeProject && saved.ProjectID == procutil.PathKey(proj.Path), "save: %v %s", isErr, text)
	_, isErr = callMemoryMCP(t, h, actorHeaders, "memory_save", map[string]any{"text": "越权", "project": filepath.Join(root, "proj-b")})
	memTestMust(t, isErr, "forged project accepted")
	memTestMust(t, len(getItems("/api/v1/memory/items?q=SQLite", actorHeaders)) == 1, "visible items")
	_, _ = callMemoryMCP(t, h, actorHeaders, "memory_save", map[string]any{"text": "缓存使用 Redis 集群", "scope": "project"})
	_, _ = callMemoryMCP(t, h, actorHeaders, "memory_save", map[string]any{"text": "缓存使用Redis集群。", "scope": "project"})

	var dreamResp struct {
		OK  bool                `json:"ok"`
		Run memory.DreamRunView `json:"run"`
	}
	postJSON(t, h, "/api/v1/memory/dreams", nil, http.StatusOK, &dreamResp, withLocal)
	memTestMust(t, dreamResp.OK && dreamResp.Run.ID != "" && strings.Contains(dreamResp.Run.Summary, "去重合并"), "manual dream: %+v", dreamResp)
	postJSON(t, h, "/api/v1/memory/dreams/"+dreamResp.Run.ID+"/rollback", nil, http.StatusOK, nil, withLocal)

	t.Setenv("CLOWDER_TOPIC_ID", "topic-leak")
	_, err = eng.PostUserMessage(ctx, engine.PostInput{TopicID: topic.ID, Content: "@cat-memory 请记住公开结论 token: sk-live-public-leak1234 " + strings.Repeat("。", 2000)})
	memTestMust(t, err == nil, "post: %v", err)
	eng.Wait()
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline) && len(getItems("/api/v1/memory/items?q=公开结论", nil)) != 1; time.Sleep(25 * time.Millisecond) {
	}
	items := getItems("/api/v1/memory/items?q=公开结论", nil)
	memTestMust(t, len(items) == 1 && items[0].Scope == memory.ScopeProject && items[0].ProjectID == procutil.PathKey(proj.Path) && !strings.Contains(items[0].Text, "THINK-LEAK"), "auto item wrong: %+v", items)

	_, err = eng.SendPeerDM(ctx, engine.PeerDMInput{TopicID: topic.ID, FromAgentID: "cat-memory", ToAgentID: "cat-other", Content: "PRIVATE_DM_LEAK"})
	memTestMust(t, err == nil, "send dm: %v", err)
	eng.Wait()
	time.Sleep(150 * time.Millisecond)

	mu.Lock()
	memCwdCopy := memCwd
	foundExtract, foundChat := false, false
	for _, req := range reqs {
		if !isExtractPrompt(req.SystemPrompt) && !strings.Contains(req.SystemPrompt, "consolidation") {
			if req.AgentID == "cat-memory" {
				foundChat = true
				memTestMust(t, req.ReasoningEffort == "high", "normal chat reasoning effort altered: %q", req.ReasoningEffort)
			}
			continue
		}
		stripHasTopic := strings.Contains(strings.Join(req.StripEnv, " "), "CLOWDER_TOPIC_ID")
		memTestMust(t, req.AgentID == "cat-memory" && req.Model == "mock-model-x" && req.ReasoningEffort == "low" && len(req.AdditionalDirs) == 0 && req.SessionID == "" && req.Env["CLOWDER_TOPIC_ID"] == "" && stripHasTopic, "memory request wrong: %+v", req)
		if isExtractPrompt(req.SystemPrompt) {
			foundExtract = true
			memTestMust(t, strings.Contains(req.Prompt, `"userMessages"`) && !strings.Contains(req.Prompt, "sk-live-public-leak1234") && strings.Contains(req.Prompt, "[redacted]") && !strings.Contains(req.Prompt, "PRIVATE_DM_LEAK"), "extract prompt leaked: %+v", req)
		}
	}
	mu.Unlock()
	memTestMust(t, foundExtract && foundChat && memCwdCopy != "", "auto extraction/chat did not call selected cat")
	if _, err := os.Stat(memCwdCopy); !os.IsNotExist(err) {
		t.Fatalf("memory cwd not cleaned: %s (%v)", memCwdCopy, err)
	}

	_, _ = callMemoryMCP(t, h, actorHeaders, "memory_save", map[string]any{"text": "异常测试甲", "scope": "project"})
	_, _ = callMemoryMCP(t, h, actorHeaders, "memory_save", map[string]any{"text": "异常测试乙", "scope": "project"})
	mock.BeforeRun = func(req runtime.RunRequest) error {
		if strings.Contains(req.SystemPrompt, "consolidation") {
			return errors.New("runner failure sk-live-runner-secret")
		}
		return nil
	}
	rec := postJSON(t, h, "/api/v1/memory/dreams", nil, http.StatusInternalServerError, nil, withLocal)
	memTestMust(t, strings.Contains(rec.Body.String(), `"internal error"`) && !strings.Contains(rec.Body.String(), "sk-live-runner-secret"), "runner failure leak: %s", rec.Body.String())
	mock.BeforeRun = nil

	var enable struct {
		View library.View `json:"view"`
		Sync any          `json:"sync"`
	}
	doJSON(t, h, http.MethodPut, "/api/v1/memory/mcp", map[string]any{"enabled": true}, http.StatusOK, &enable, withLocal)
	foundMCP := false
	for _, m := range enable.View.MCP {
		if m.Name == "clowder-memory" {
			foundMCP = true
			memTestMust(t, m.Note != "", "missing memory description")
			memTestMust(t, m.AllAgents && len(m.Agents) == 0, "expected automatic distribution: %+v", m)
			memTestMust(t, m.Command == "/usr/local/bin/clowder" && len(m.Args) == 2 && m.Args[0] == "mcp" && m.Args[1] == "memory", "mcp args: %+v", m)
		}
	}
	for _, target := range enable.View.Targets {
		if target.CanMCP {
			raw, err := os.ReadFile(target.MCPPath)
			memTestMust(t, err == nil && strings.Contains(string(raw), "clowder-memory"), "clowder-memory not distributed to target %s", target.ID)
		}
	}
	memTestMust(t, enable.Sync != nil && foundMCP, "enable-mcp failed: %+v", enable)
	// Require the uninstall response to explicitly clear view.mcp.
	doJSON(t, h, http.MethodPut, "/api/v1/memory/mcp", map[string]any{"enabled": false}, http.StatusOK, &enable, withLocal)
	memTestMust(t, len(enable.View.MCP) == 0, "uninstall failed: %+v", enable.View.MCP)

	mock.Handler = func(ctx context.Context, _ runtime.RunRequest, _ func(runtime.Event)) { <-ctx.Done() }
	cctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { _, err := srv.completeMemory(cctx, "cat-memory", "sys", "user"); done <- err }()
	time.Sleep(30 * time.Millisecond)
	cancel()
	select {
	case err := <-done:
		memTestMust(t, err != nil, "canceled memory run must fail")
	case <-time.After(2 * time.Second):
		t.Fatal("memory completer ignored context cancellation")
	}
	_ = srv.Close()
	closed = true
	srv2 := New(st, nil, runtime.NewDefaultRegistry())
	defer srv2.Close()
	st2, err := srv2.memoryService().Status(ctx)
	memTestMust(t, err == nil && st2.Config == updated.Config, "config persistence: %+v %v", st2.Config, err)
}

func TestMemoryEndpointsRejectRemoteRelayAndKeepLocalWebAccess(t *testing.T) {
	t.Parallel()
	srv, _ := newTestSecurityServer(t)
	h := srv.Handler()
	for _, tc := range []struct{ m, p, b string }{
		{"POST", "/api/v1/memory/mcp", `{"jsonrpc":"2.0","id":1,"method":"ping"}`}, {"GET", "/api/v1/memory/status", ""},
		{"PUT", "/api/v1/memory/config", `{}`}, {"POST", "/api/v1/memory/items", `{"text":"x","scope":"global"}`},
		{"POST", "/api/v1/memory/items/m1/archive", `{"version":1}`}, {"POST", "/api/v1/memory/items/m1/restore", `{"version":2}`},
		{"DELETE", "/api/v1/memory/items/m1", ""}, {"POST", "/api/v1/memory/dreams/r1/rollback", ""},
		{"GET", "/api/v1/%6demory/status", ""}, {"GET", "/api/v1/memory/access", ""}, {"GET", "/api/v1/memory/unknown", ""},
	} {
		doJSON(t, h, tc.m, tc.p, tc.b, http.StatusForbidden, nil, withLocal, withRemoteTunnel)
	}
	origin := "http://127.0.0.1:3030"
	rec := doJSON(t, h, http.MethodGet, "/api/v1/memory/status", nil, http.StatusOK, nil, withLocal, withHeader("Origin", origin))
	memTestMust(t, rec.Result().Header.Get("Access-Control-Allow-Origin") == origin, "local web access missing ACAO")
	doJSON(t, h, http.MethodPost, "/api/v1/memory/mcp", `{"jsonrpc":"2.0","id":1,"method":"ping"}`, http.StatusForbidden, nil, withLocal, withHeader("Origin", origin))
	doJSON(t, h, http.MethodGet, "/api/v1/memory/status", nil, http.StatusForbidden, nil, withLocal, func(r *http.Request) { r.Host = "rebind.evil.example:3030" })
}

func TestMemoryHTTPLoopbackForwardedHeadersAndMCPToggleRoute(t *testing.T) {
	t.Parallel()
	srv, _ := newTestSecurityServer(t)
	home := t.TempDir()
	srv.SetLibraryManager(library.NewManager(filepath.Join(home, "library"), library.Options{HomeDir: home, DisablePATH: true}))
	h := srv.Handler()
	for _, tc := range []struct{ m, p, b string }{
		{"GET", "/api/v1/memory/status", ""},
		{"PUT", "/api/v1/memory/config", `{}`},
		{"POST", "/api/v1/memory/items", `{"text":"x","scope":"global"}`},
		{"PUT", "/api/v1/memory/mcp", `{"enabled":true}`},
		{"POST", "/api/v1/memory/mcp", `{"jsonrpc":"2.0","id":1,"method":"ping"}`},
		{"POST", "/api/v1/memory/enable-mcp", ""},
		{"POST", "/api/v1/memory/uninstall", ""},
	} {
		for _, remote := range []string{"192.0.2.10:4321", "[2001:db8::1]:4321"} {
			doJSON(t, h, tc.m, tc.p, tc.b, http.StatusForbidden, nil, func(r *http.Request) { r.Host = "127.0.0.1:3030"; r.RemoteAddr = remote })
		}
		for _, hdr := range []struct{ k, v string }{
			{"X-Forwarded-For", "198.51.100.7"}, {"Forwarded", "for=198.51.100.7"}, {"X-Real-IP", "198.51.100.7"},
		} {
			doJSON(t, h, tc.m, tc.p, tc.b, http.StatusForbidden, nil, withLocal, withHeader(hdr.k, hdr.v))
		}
	}
	doJSON(t, h, http.MethodGet, "/api/v1/memory/status", nil, http.StatusOK, nil, withLocal)
	rec := postJSON(t, h, "/api/v1/memory/mcp", `{"jsonrpc":"2.0","id":1,"method":"ping"}`, http.StatusOK, nil, withLocal)
	memTestMust(t, strings.Contains(rec.Body.String(), `"jsonrpc":"2.0"`), "local MCP: %s", rec.Body.String())
	for _, body := range []string{`{}`, `{"enabled":"yes"}`, `{"enabled":false,"extra":1}`, `not-json`} {
		rec = doJSON(t, h, http.MethodPut, "/api/v1/memory/mcp", body, http.StatusBadRequest, nil, withLocal)
		memTestMust(t, strings.Contains(rec.Body.String(), "invalid input"), "bad MCP toggle %s: %s", body, rec.Body.String())
	}
	for _, path := range []string{"/api/v1/memory/enable-mcp", "/api/v1/memory/uninstall"} {
		rec = doReq(t, h, http.MethodPost, path, nil, withLocal)
		memTestMust(t, rec.Code != 200, "removed route %s still works: %d", path, rec.Code)
	}
	rec = doJSON(t, h, http.MethodPut, "/api/v1/memory/mcp", `{"enabled":false}`, http.StatusOK, nil, withLocal)
	memTestMust(t, strings.Contains(rec.Body.String(), `"view"`), "local MCP disable: %s", rec.Body.String())
}

func TestMemoryUIProjectWriteRecalledBySameProjectCLIAndIsolated(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, dbPath := newTestServer(t)
	root := filepath.Dir(dbPath)
	projADir, projBDir := filepath.Join(root, "ProjA"), filepath.Join(root, "ProjB")
	memTestMust(t, os.MkdirAll(projADir, 0o755) == nil && os.MkdirAll(projBDir, 0o755) == nil, "mkdir projects")
	projA, err := st.EnsureProject(ctx, "proj-a", projADir)
	memTestMust(t, err == nil, "project A: %v", err)
	projB, err := st.EnsureProject(ctx, "proj-b", projBDir)
	memTestMust(t, err == nil, "project B: %v", err)
	topicA, err := st.CreateTopic(ctx, store.Topic{Title: "项目 A 会话"}, []string{projA.ID})
	memTestMust(t, err == nil, "topic A: %v", err)
	topicB, err := st.CreateTopic(ctx, store.Topic{Title: "项目 B 会话"}, []string{projB.ID})
	memTestMust(t, err == nil, "topic B: %v", err)
	srv.SetLibraryManager(library.NewManager(filepath.Join(root, "library"), library.Options{HomeDir: root, DisablePATH: true}))
	srv.SetMemoryDir(filepath.Join(root, "memory"))
	h := srv.Handler()

	uiProjectA := procutil.PathKey(projA.Path)
	if stdruntime.GOOS == "windows" {
		uiProjectA = strings.ToUpper(strings.ReplaceAll(projA.Path, `\`, "/"))
	}
	postJSON(t, h, "/api/v1/memory/items", map[string]any{"text": "项目A专用约定：使用 SQLite WAL", "kind": "rule", "scope": "project", "projectId": uiProjectA}, http.StatusOK, nil, withLocal)
	postJSON(t, h, "/api/v1/memory/items", map[string]any{"text": "项目B旧客户端记忆：仅属于 B", "kind": "fact", "scope": "project", "projectId": projB.ID}, http.StatusOK, nil, withLocal)

	headersA := map[string]string{memory.HeaderTopicID: topicA.ID, memory.HeaderAgentID: "cat-a"}
	headersB := map[string]string{memory.HeaderTopicID: topicB.ID, memory.HeaderAgentID: "cat-b"}
	mcpSearch := func(hdr map[string]string, query string) string {
		txt, _ := callMemoryMCP(t, h, hdr, "memory_search", map[string]any{"query": query})
		return txt
	}
	memTestMust(t, strings.Contains(mcpSearch(headersA, "SQLite WAL"), "项目A专用约定"), "same-project CLI MCP did not recall UI memory")
	memTestMust(t, !strings.Contains(mcpSearch(headersB, "SQLite WAL"), "项目A专用约定"), "other project leaked UI memory")
	memTestMust(t, strings.Contains(mcpSearch(headersB, "仅属于 B"), "项目B旧客户端记忆"), "legacy project id mapped to B path not recalled")
	memTestMust(t, !strings.Contains(mcpSearch(headersA, "仅属于 B"), "项目B旧客户端记忆"), "legacy B memory leaked into A")

	list := func(hdr map[string]string, query string) []memory.ItemView {
		var out struct {
			Items []memory.ItemView `json:"items"`
		}
		getJSON(t, h, "/api/v1/memory/items?q="+query, &out, withLocal, withHeader("X-Clowder-CLI", "1"), withHeaders(hdr))
		return out.Items
	}
	itemsA := list(headersA, "SQLite%20WAL")
	memTestMust(t, len(itemsA) == 1 && itemsA[0].ProjectID == procutil.PathKey(projA.Path), "CLI HTTP list A: %+v", itemsA)
	memTestMust(t, len(list(headersB, "SQLite%20WAL")) == 0, "CLI HTTP list B leaked A memory")
}

func TestMemoryServerConcurrentOpenReplaceClose(t *testing.T) {
	t.Parallel()
	root, ctx := t.TempDir(), context.Background()
	st, err := store.OpenTest(filepath.Join(root, "clowder.db"))
	memTestMust(t, err == nil, "open store: %v", err)
	defer st.Close()
	eng := engine.New(st, runtime.NewDefaultRegistry())
	srv := &Server{store: st, engine: eng, memoryState: serverMemoryState{dir: filepath.Join(root, "initial-memory")}}

	var wg sync.WaitGroup
	ptrs := make([]*memory.Service, 16)
	for i := range ptrs {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			ptrs[i] = srv.memoryService()
			if ptrs[i] == nil {
				t.Errorf("memoryService returned nil")
				return
			}
			_, _ = ptrs[i].Status(ctx)
		}(i)
	}
	wg.Wait()
	for i := 1; i < len(ptrs); i++ {
		memTestMust(t, ptrs[i] == ptrs[0], "concurrent first open returned different services")
	}
	dirs := []string{filepath.Join(root, "m1"), filepath.Join(root, "m2"), filepath.Join(root, "m3")}
	for _, d := range dirs {
		memTestMust(t, os.MkdirAll(d, 0o700) == nil, "mkdir %s", d)
	}
	done := make(chan struct{})
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			for j := 0; j < 8; j++ {
				srv.SetMemoryDir(dirs[(i+j)%len(dirs)])
				if svc := srv.memoryService(); svc != nil {
					_, _ = svc.Status(ctx)
					_, _ = svc.Save(ctx, memory.Actor{Agent: "cat-a"}, memory.Input{Text: "并发记忆", Kind: memory.KindFact, Scope: memory.ScopeAgent})
				}
				if j%4 == 0 {
					srv.closeMemory()
				}
			}
		}(i)
	}
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(15 * time.Second):
		t.Fatal("concurrent memory open/replace/close deadlocked")
	}
	srv.SetMemoryDir(filepath.Join(root, "final-memory"))
	status, statusErr := srv.memoryService().Status(ctx)
	memTestMust(t, statusErr == nil && status.Config.DreamIntervalMinutes == 60, "final memory service unusable: %+v %v", status, statusErr)
	srv.closeMemory()
	notDir := filepath.Join(root, "not-a-dir")
	memTestMust(t, os.WriteFile(notDir, []byte("x"), 0o600) == nil, "write blocker")
	srv.SetMemoryDir(filepath.Join(notDir, "memory"))
	_, openErr := srv.memoryService().Status(ctx)
	memTestMust(t, openErr != nil, "expected underlying memory open error, got nil")
	srv.closeMemory()
}

func TestMemoryProjectKeySkipsProjectScanForAbsolutePathsAndPropagatesErrors(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	st, err := store.OpenTest(filepath.Join(root, "clowder.db"))
	memTestMust(t, err == nil, "open store: %v", err)
	memTestMust(t, st.Close() == nil, "close store")
	srv := &Server{store: st}
	req := httptest.NewRequest("POST", "/api/v1/memory/items", nil)
	abs := filepath.Join(root, "Project")
	key, err := srv.memoryProjectKey(req, abs)
	memTestMust(t, err == nil && key == procutil.PathKey(abs), "absolute path should not need project scan: %q %v", key, err)
	_, err = srv.memoryProjectKey(req, "legacy-project-id")
	memTestMust(t, err != nil, "store lookup error must be propagated")
}

func TestMemoryHandover(t *testing.T) {
	t.Parallel()
	st, err := store.OpenTest(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	first := New(st, nil, nil)
	defer first.Close()
	svc := first.memoryService()
	if _, err := svc.SetConfig(context.Background(), memory.Config{Enabled: true, AgentID: "cat", DreamIntervalMinutes: 60}); err != nil || !svc.WorkerRunning() {
		t.Fatalf("enable worker: %v", err)
	}
	next := New(st, nil, nil)
	defer next.Close()
	if next.memoryState.svc != nil && next.memoryState.svc.WorkerRunning() {
		t.Fatal("worker started before takeover")
	}
	first.PauseMemory()
	if svc.WorkerRunning() || first.memoryService() != nil {
		t.Fatal("worker still available during listener transfer")
	}
	first.ResumeMemory()
	svc = first.memoryService()
	if svc == nil || !svc.WorkerRunning() {
		t.Fatal("worker did not resume on rollback")
	}
	first.SetDraining()
	if svc.WorkerRunning() {
		t.Fatal("worker survived drain")
	}
	doJSON(t, first.Handler(), http.MethodGet, "/api/v1/memory/status", nil, http.StatusServiceUnavailable, nil, withLocal)
	if first.memoryService() != nil {
		t.Fatal("drained service reopened")
	}
	next.StartScheduler()
	if next.memoryState.svc == nil || !next.memoryState.svc.WorkerRunning() {
		t.Fatal("persisted worker did not resume on takeover")
	}
}

func TestMemoryContextErrorsAndCrossProjectSecurity(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, dbPath := newTestServer(t)
	root := filepath.Dir(dbPath)
	projADir, projBDir := filepath.Join(root, "ProjA"), filepath.Join(root, "ProjB")
	memTestMust(t, os.MkdirAll(projADir, 0o755) == nil && os.MkdirAll(projBDir, 0o755) == nil, "mkdir projects")
	projA, err := st.EnsureProject(ctx, "proj-a", projADir)
	memTestMust(t, err == nil, "project A: %v", err)
	projB, err := st.EnsureProject(ctx, "proj-b", projBDir)
	memTestMust(t, err == nil, "project B: %v", err)
	boundTopic, err := st.CreateTopic(ctx, store.Topic{Title: "Bound"}, []string{projA.ID})
	memTestMust(t, err == nil, "bound topic: %v", err)
	unboundTopic, err := st.CreateTopic(ctx, store.Topic{Title: "Unbound"}, nil)
	memTestMust(t, err == nil, "unbound topic: %v", err)
	srv.SetMemoryDir(filepath.Join(root, "memory"))
	h := srv.Handler()

	for _, tc := range []struct {
		name   string
		hdr    map[string]string
		args   map[string]any
		want   []string
		forbid string
		isErr  bool
	}{
		{"missing agent", map[string]string{memory.HeaderTopicID: boundTopic.ID}, map[string]any{"text": "a", "scope": "agent"}, []string{"CLOWDER_AGENT_ID", "--agent"}, "access denied", true},
		{"missing topic", map[string]string{memory.HeaderAgentID: "codex"}, map[string]any{"text": "p", "scope": "project"}, []string{"CLOWDER_TOPIC_ID", "--topic"}, "access denied", true},
		{"unknown topic", map[string]string{memory.HeaderTopicID: "no-such-topic", memory.HeaderAgentID: "codex"}, map[string]any{"text": "p", "scope": "project"}, []string{"topic not found"}, "access denied", true},
		{"unbound topic", map[string]string{memory.HeaderTopicID: unboundTopic.ID, memory.HeaderAgentID: "codex"}, map[string]any{"text": "p", "scope": "project"}, []string{"no bound project"}, "access denied", true},
		{"valid project", map[string]string{memory.HeaderTopicID: boundTopic.ID, memory.HeaderAgentID: "codex"}, map[string]any{"text": "ok project", "scope": "project"}, []string{`"scope":"project"`}, "", false},
		{"forged project", map[string]string{memory.HeaderTopicID: boundTopic.ID, memory.HeaderAgentID: "codex"}, map[string]any{"text": "forged", "scope": "project", "project": projB.Path}, []string{`"access denied"`}, "", true},
	} {
		text, isErr := callMemoryMCP(t, h, tc.hdr, "memory_save", tc.args)
		memTestMust(t, isErr == tc.isErr, "%s: isErr=%v text=%s", tc.name, isErr, text)
		for _, sub := range tc.want {
			memTestMust(t, strings.Contains(text, sub), "%s: want %q in %s", tc.name, sub, text)
		}
		if tc.forbid != "" {
			memTestMust(t, !strings.Contains(text, tc.forbid), "%s: forbid %q in %s", tc.name, tc.forbid, text)
		}
	}

	// REST POST /api/v1/memory/items validation & success
	rec := postJSON(t, h, "/api/v1/memory/items", map[string]any{"text": "x", "kind": "fact", "scope": "project"}, http.StatusBadRequest, nil, withLocal)
	memTestMust(t, strings.Contains(rec.Body.String(), "project scope requires projectId"), "REST missing projectId: %s", rec.Body.String())
	rec = postJSON(t, h, "/api/v1/memory/items", map[string]any{"text": "x", "kind": "fact", "scope": "agent"}, http.StatusBadRequest, nil, withLocal)
	memTestMust(t, strings.Contains(rec.Body.String(), "agent scope requires agentId"), "REST missing agentId: %s", rec.Body.String())
	postJSON(t, h, "/api/v1/memory/items", map[string]any{"text": "ok rest proj", "kind": "fact", "scope": "project", "projectId": projA.ID}, http.StatusOK, nil, withLocal)
	postJSON(t, h, "/api/v1/memory/items", map[string]any{"text": "ok rest agent", "kind": "fact", "scope": "agent", "agentId": "codex"}, http.StatusOK, nil, withLocal)
}

func TestMemoryDreamConflictCodesDoNotExposeWrappedDetails(t *testing.T) {
	t.Parallel()
	for code, cause := range map[string]error{
		"memory_dream_busy":     memory.ErrDreamBusy,
		"memory_dream_conflict": memory.ErrDreamConflict,
	} {
		rec := httptest.NewRecorder()
		writeMemoryError(rec, t.Context(), errors.Join(cause, errors.New("private memory content")))
		var body map[string]string
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || rec.Code != 409 ||
			len(body) != 2 || body["code"] != code || body["error"] != cause.Error() {
			t.Errorf("%s: status %d, body %s", code, rec.Code, rec.Body.String())
		}
	}
}

func TestMemoryDreamHTTPBudgetTimeoutCancelAndNoReplay(t *testing.T) {
	t.Parallel()
	root, ctx := t.TempDir(), context.Background()
	st, err := store.OpenTest(filepath.Join(root, "clowder.db"))
	memTestMust(t, err == nil, "open store: %v", err)
	defer st.Close()
	projADir, projBDir := filepath.Join(root, "proj-a"), filepath.Join(root, "proj-b")
	memTestMust(t, os.MkdirAll(projADir, 0o755) == nil && os.MkdirAll(projBDir, 0o755) == nil, "mkdir projects")
	projA, err := st.EnsureProject(ctx, "proj-a", projADir)
	memTestMust(t, err == nil, "proj-a: %v", err)
	projB, err := st.EnsureProject(ctx, "proj-b", projBDir)
	memTestMust(t, err == nil, "proj-b: %v", err)
	_, err = st.CreateAgent(ctx, store.Agent{
		ID: "cat-dream", Name: "cat-dream", DisplayName: "cat-dream", Adapter: "mock", Model: "mock-model", Available: true,
	})
	memTestMust(t, err == nil, "agent: %v", err)

	// Verify default server configuration gives batch dream > 60s budget (~DefaultDreamTimeout).
	t.Run("default_dream_budget_exceeds_60s", func(t *testing.T) {
		reg := runtime.NewDefaultRegistry()
		mock := runtime.NewMockRunner()
		reg.Register("mock", mock)
		var observedRemaining time.Duration
		mock.Handler = func(runCtx context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
			if dl, ok := runCtx.Deadline(); ok {
				observedRemaining = time.Until(dl)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: `{"proposals":[]}`})
		}
		srv := New(st, engine.New(st, reg), reg)
		srv.SetMemoryDir(filepath.Join(root, "mem-default"))
		defer srv.Close()
		svc := srv.memoryService()
		_, err := svc.SetConfig(ctx, memory.Config{DreamIntervalMinutes: 60, AgentID: "cat-dream"})
		memTestMust(t, err == nil, "set config: %v", err)
		_, _ = svc.Save(ctx, memory.Actor{Project: projA.Path}, memory.Input{Text: "默认预算一", Scope: memory.ScopeProject})
		_, _ = svc.Save(ctx, memory.Actor{Project: projA.Path}, memory.Input{Text: "默认预算二", Scope: memory.ScopeProject})

		postJSON(t, srv.Handler(), "/api/v1/memory/dreams", nil, http.StatusOK, nil, withLocal)
		memTestMust(t, observedRemaining > 2*time.Minute && observedRemaining <= memory.DefaultDreamTimeout,
			"expected dream deadline > 2m (not 60s), got %v", observedRemaining)
	})

	reg := runtime.NewDefaultRegistry()
	mock := runtime.NewMockRunner()
	reg.Register("mock", mock)
	srv := New(st, engine.New(st, reg), reg)
	srv.memoryState.extractTimeout = 60 * time.Millisecond
	srv.memoryState.dreamTimeout = 300 * time.Millisecond
	srv.SetMemoryDir(filepath.Join(root, "mem-controlled"))
	defer srv.Close()

	svc := srv.memoryService()
	_, err = svc.SetConfig(ctx, memory.Config{DreamIntervalMinutes: 60, AgentID: "cat-dream"})
	memTestMust(t, err == nil, "set config: %v", err)
	h := srv.Handler()
	postDream := func(reqCtx context.Context) *httptest.ResponseRecorder {
		return doReq(t, h, http.MethodPost, "/api/v1/memory/dreams", nil, withLocal, func(r *http.Request) { *r = *r.WithContext(reqCtx) })
	}

	// 1) Slow success: slower than extract budget (120ms > 60ms) but within dream budget (300ms).
	_, _ = svc.Save(ctx, memory.Actor{Project: projA.Path}, memory.Input{Text: "慢成功记忆项 Alpha", Scope: memory.ScopeProject})
	_, _ = svc.Save(ctx, memory.Actor{Project: projA.Path}, memory.Input{Text: "慢成功记忆项Alpha。", Scope: memory.ScopeProject})
	mock.Handler = func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		select {
		case <-time.After(120 * time.Millisecond):
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: mockServerDreamProposals(req.Prompt, "慢成功记忆项")})
		case <-runCtx.Done():
			emit(runtime.Event{Kind: runtime.EventError, Err: "aborted: " + runCtx.Err().Error()})
		}
	}
	rec := postDream(ctx)
	memTestMust(t, rec.Code == 200 && strings.Contains(rec.Body.String(), `"ok":true`), "slow success failed: %d %s", rec.Code, rec.Body.String())
	itemsA, err := svc.ListItems(ctx, "慢成功记忆项", memory.ScopeProject)
	memTestMust(t, err == nil && len(itemsA) == 1, "slow success did not dedup: %+v %v", itemsA, err)

	// 2) Timeout across two scopes (large-DB sharding >128 active rows): scope 1 commits fast; scope 2 times out -> 504, no leak, no replay.
	const secretMemA = "CONFIDENTIAL-SCOPE-A-TOKEN"
	const secretMemB = "CONFIDENTIAL-SCOPE-B-TOKEN"
	const secretRunnerErr = "INTERNAL-RUNNER-STDERR-LEAK"
	for i := range 64 {
		_, _ = svc.Save(ctx, memory.Actor{Project: projB.Path}, memory.Input{Text: "projB 记忆 " + string(rune('A'+i%26)) + string(rune('a'+i/26)), Scope: memory.ScopeProject})
	}
	_, _ = svc.Save(ctx, memory.Actor{Project: projB.Path}, memory.Input{Text: secretMemB + " 一", Scope: memory.ScopeProject})
	_, _ = svc.Save(ctx, memory.Actor{Project: projB.Path}, memory.Input{Text: secretMemB + " 二", Scope: memory.ScopeProject})
	time.Sleep(10 * time.Millisecond)
	for i := range 64 {
		_, _ = svc.Save(ctx, memory.Actor{Project: projA.Path}, memory.Input{Text: "projA 记忆 " + string(rune('A'+i%26)) + string(rune('a'+i/26)), Scope: memory.ScopeProject})
	}
	_, _ = svc.Save(ctx, memory.Actor{Project: projA.Path}, memory.Input{Text: secretMemA + " 重复", Scope: memory.ScopeProject})
	_, _ = svc.Save(ctx, memory.Actor{Project: projA.Path}, memory.Input{Text: secretMemA + "重复。", Scope: memory.ScopeProject})

	runsBefore, err := svc.ListDreams(ctx)
	memTestMust(t, err == nil, "list dreams before: %v", err)

	var mu sync.Mutex
	scopeACalls, scopeBCalls := 0, 0
	mock.Handler = func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		mu.Lock()
		isA, isB := strings.Contains(req.Prompt, secretMemA), strings.Contains(req.Prompt, secretMemB)
		if isA {
			scopeACalls++
		}
		if isB {
			scopeBCalls++
		}
		mu.Unlock()
		if isA {
			select {
			case <-time.After(20 * time.Millisecond):
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: mockServerDreamProposals(req.Prompt, secretMemA)})
			case <-runCtx.Done():
			}
			return
		}
		<-runCtx.Done()
		emit(runtime.Event{Kind: runtime.EventError, Err: secretRunnerErr + " " + secretMemB})
	}
	rec = postDream(ctx)
	body := rec.Body.String()
	memTestMust(t, rec.Code == 504 && strings.Contains(body, `"memory consolidation timed out"`) && strings.Contains(body, `"memory_dream_timeout"`),
		"expected 504 on dream timeout, got %d %s", rec.Code, body)
	for _, forbidden := range []string{secretMemA, secretMemB, secretRunnerErr, "internal error"} {
		memTestMust(t, !strings.Contains(body, forbidden), "504 leaked %q: %s", forbidden, body)
	}
	mu.Lock()
	gotA, gotB := scopeACalls, scopeBCalls
	mu.Unlock()
	memTestMust(t, gotA == 1 && gotB == 1, "scope replayed unexpectedly: A=%d B=%d", gotA, gotB)
	runsAfter, err := svc.ListDreams(ctx)
	memTestMust(t, err == nil && len(runsAfter) == len(runsBefore)+1, "expected 1 new committed run, before=%d after=%d err=%v", len(runsBefore), len(runsAfter), err)
	itemsAfterA, err := svc.ListItems(ctx, secretMemA, memory.ScopeProject)
	memTestMust(t, err == nil && len(itemsAfterA) == 1, "committed scope A lost: %+v %v", itemsAfterA, err)
	itemsAfterB, err := svc.ListItems(ctx, secretMemB, memory.ScopeProject)
	memTestMust(t, err == nil && len(itemsAfterB) == 2, "timed out scope B mutated: %+v %v", itemsAfterB, err)

	// 3) Shorter caller deadline (< 300ms dream budget) triggers 504 promptly.
	mock.Handler = func(runCtx context.Context, _ runtime.RunRequest, _ func(runtime.Event)) { <-runCtx.Done() }
	shortCtx, shortCancel := context.WithTimeout(ctx, 70*time.Millisecond)
	defer shortCancel()
	start := time.Now()
	rec = postDream(shortCtx)
	elapsed := time.Since(start)
	memTestMust(t, rec.Code == 504 && strings.Contains(rec.Body.String(), `"memory_dream_timeout"`), "short caller deadline: %d %s", rec.Code, rec.Body.String())
	memTestMust(t, elapsed < 220*time.Millisecond, "short caller deadline took too long: %v", elapsed)

	// 4) Second request conflicts (409) without disturbing first caller's cancellation (499).
	runnerStarted, runnerCanceled := make(chan struct{}, 1), make(chan struct{}, 1)
	mock.Handler = func(runCtx context.Context, _ runtime.RunRequest, _ func(runtime.Event)) {
		runnerStarted <- struct{}{}
		<-runCtx.Done()
		select {
		case runnerCanceled <- struct{}{}:
		default:
		}
	}
	cancelCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	pending := make(chan *httptest.ResponseRecorder, 1)
	go func() { pending <- postDream(cancelCtx) }()
	select {
	case <-runnerStarted:
	case <-time.After(time.Second):
		t.Fatal("runner did not start")
	}
	busy := postDream(ctx)
	cancel()
	rec = <-pending
	memTestMust(t, busy.Code == 409 && strings.Contains(busy.Body.String(), `"memory_dream_busy"`) && !strings.Contains(busy.Body.String(), secretMemB), "concurrent dream: %d %s", busy.Code, busy.Body.String())
	memTestMust(t, rec.Code == 499 && strings.Contains(rec.Body.String(), `"request_canceled"`) && !strings.Contains(rec.Body.String(), secretMemB), "caller cancel: %d %s", rec.Code, rec.Body.String())
	select {
	case <-runnerCanceled:
	case <-time.After(time.Second):
		t.Fatal("runner did not observe caller cancellation")
	}
}

func TestMemoryDreamDetailAndRollbackHTTP(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, _, _, dbPath := newTestServer(t)
	root := filepath.Dir(dbPath)
	srv.SetMemoryDir(root)
	h := srv.Handler()

	svc := srv.memoryService()
	oldMem, err := svc.Save(ctx, memory.Actor{}, memory.Input{Text: "旧版本记忆", Kind: memory.KindRule, Scope: memory.ScopeGlobal, Key: "ui.rule"})
	memTestMust(t, err == nil, "save old: %v", err)
	newMem, err := svc.Save(ctx, memory.Actor{}, memory.Input{Text: "新版本记忆", Kind: memory.KindRule, Scope: memory.ScopeGlobal, Key: "ui.rule"})
	memTestMust(t, err == nil, "save new: %v", err)

	after := oldMem
	after.Archived, after.Version, after.Updated = "superseded", oldMem.Version+1, oldMem.Updated+1
	relMem := newMem
	changesJSON, err := json.Marshal([]struct {
		Before  memory.Memory  `json:"before"`
		After   memory.Memory  `json:"after"`
		Related *memory.Memory `json:"related,omitempty"`
		Action  string         `json:"action"`
	}{{Before: oldMem, After: after, Related: &relMem, Action: "superseded"}})
	memTestMust(t, err == nil, "marshal legacy changes: %v", err)
	afterPayload, err := json.Marshal(after)
	memTestMust(t, err == nil, "marshal legacy after payload: %v", err)
	rawDB, err := sql.Open("sqlite", filepath.Join(root, "memory.db"))
	memTestMust(t, err == nil, "open raw memory.db: %v", err)
	defer func() { _ = rawDB.Close() }()
	_, err = rawDB.ExecContext(ctx, `UPDATE memories SET archived=?, updated=?, version=?, payload=? WHERE id=?`,
		after.Archived, after.Updated, after.Version, string(afterPayload), oldMem.ID)
	memTestMust(t, err == nil, "archive legacy old row: %v", err)
	_, err = rawDB.ExecContext(ctx, `INSERT INTO dream_runs(id,scope,owner,at,reason,summary,changes,rolled_back) VALUES('legacy-correction','global','',1700000000001,'correction','冲突消解 1 条',?,0)`, string(changesJSON))
	memTestMust(t, err == nil, "seed legacy correction run: %v", err)

	var listResp struct {
		Runs []memory.DreamRunView `json:"runs"`
	}
	getJSON(t, h, "/api/v1/memory/dreams", &listResp, withLocal)
	memTestMust(t, len(listResp.Runs) == 1, "runs: %+v", listResp.Runs)
	run := listResp.Runs[0]
	memTestMust(t, run.Reason == "correction" && run.ChangeCount == 1 && strings.Contains(run.Preview, "旧版本记忆"), "run: %+v", run)

	doJSON(t, h, http.MethodGet, "/api/v1/memory/dreams/does-not-exist", nil, http.StatusNotFound, nil, withLocal)
	var detail memory.DreamDetailView
	getJSON(t, h, "/api/v1/memory/dreams/"+run.ID, &detail, withLocal)
	memTestMust(t, len(detail.Changes) == 1 && detail.Changes[0].Before != nil && detail.Changes[0].Related != nil && detail.Changes[0].Restorable, "detail change: %+v", detail.Changes)

	var rb memory.DreamRollbackResult
	postJSON(t, h, "/api/v1/memory/dreams/"+run.ID+"/rollback", nil, http.StatusOK, &rb, withLocal)
	memTestMust(t, rb.Restored == 1 && rb.Skipped == 0 && rb.RolledBack, "rb: %+v", rb)

	for _, q := range []string{"旧版本记忆", "新版本记忆"} {
		rec := doJSON(t, h, http.MethodGet, "/api/v1/memory/items?scope=global&q="+url.QueryEscape(q)+"&limit=50", nil, http.StatusOK, nil, withLocal)
		memTestMust(t, strings.Contains(rec.Body.String(), q), "memory %q missing after rollback: %s", q, rec.Body.String())
	}
}

func TestMemoryAutoExtractUsesResolvedLocale(t *testing.T) {
	t.Parallel()
	root, ctx := t.TempDir(), context.Background()
	st, err := store.OpenTest(filepath.Join(root, "clowder.db"))
	memTestMust(t, err == nil, "open: %v", err)
	defer st.Close()
	projDir := filepath.Join(root, "proj")
	memTestMust(t, os.MkdirAll(projDir, 0o755) == nil, "mkdir proj")
	proj, err := st.EnsureProject(ctx, "proj-locale", projDir)
	memTestMust(t, err == nil, "project: %v", err)
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "记忆语言"}, []string{proj.ID})
	memTestMust(t, err == nil, "topic: %v", err)
	_, err = st.CreateAgent(ctx, store.Agent{ID: "cat-locale", Name: "cat-locale", DisplayName: "cat-locale", Adapter: "mock", Model: "mock-model-x", ReasoningEffort: "high", Available: true})
	memTestMust(t, err == nil, "agent: %v", err)
	reg := runtime.NewDefaultRegistry()
	mock := runtime.NewMockRunner()
	reg.Register("mock", mock)
	var mu sync.Mutex
	var extractPrompts []string
	reply := `{"facts":[]}`
	mock.Handler = func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if strings.Contains(req.SystemPrompt, `"facts"`) {
			mu.Lock()
			extractPrompts = append(extractPrompts, req.SystemPrompt)
			out := reply
			mu.Unlock()
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: out})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "收到"})
	}
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	srv.SetMemoryDir(filepath.Join(root, "memory"))
	defer srv.Close()
	svc := srv.memoryService()
	_, err = svc.SetConfig(ctx, memory.Config{Enabled: true, DreamIntervalMinutes: 60, AgentID: "cat-locale"})
	memTestMust(t, err == nil, "enable memory: %v", err)

	check := func(pref i18n.LocalePref, fact, marker string) {
		t.Helper()
		memTestMust(t, st.SetLocalePref(ctx, pref) == nil, "set locale %s", pref)
		mu.Lock()
		reply = `{"facts":[{"text":"` + fact + `","kind":"fact"}]}`
		mu.Unlock()
		_, err := eng.PostUserMessage(ctx, engine.PostInput{TopicID: topic.ID, Content: "@cat-locale " + marker + strings.Repeat("。", 2000)})
		memTestMust(t, err == nil, "post %s: %v", pref, err)
		eng.Wait()
		var items []memory.ItemView
		for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(25 * time.Millisecond) {
			items, err = svc.ListItems(ctx, fact, memory.ScopeProject)
			if err == nil && len(items) == 1 {
				break
			}
		}
		memTestMust(t, err == nil && len(items) == 1, "fact %q not extracted: %+v %v", fact, items, err)
		mu.Lock()
		last := ""
		if n := len(extractPrompts); n > 0 {
			last = extractPrompts[n-1]
		}
		mu.Unlock()
		if pref == i18n.PrefEn {
			memTestMust(t, strings.Contains(last, "English") && !strings.Contains(last, "简体中文"), "expected English extract prompt, got %q", last)
		} else {
			memTestMust(t, strings.Contains(last, "简体中文") && !strings.Contains(last, "English"), "expected zh-CN extract prompt, got %q", last)
		}
	}
	check(i18n.PrefEn, "english extraction prompt fact", "请记住第一条")
	check(i18n.PrefZhCN, "中文提炼界面语言事实", "请记住第二条")
}

func TestMemoryArchiveHTTP(t *testing.T) {
	t.Parallel()
	srv, _ := newTestSecurityServer(t)
	srv.SetMemoryDir(t.TempDir())
	h := srv.Handler()
	const items = "/api/v1/memory/items"
	const archived = items + "?archived=true"
	request := func(method, path, body, header, value string, status int) []byte {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Host, req.RemoteAddr = "127.0.0.1:3030", "127.0.0.1:54321"
		req.Header.Set("Content-Type", "application/json")
		if header != "" {
			req.Header.Set(header, value)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != status {
			t.Fatalf("%s %s %s got %d want %d: %s", method, path, header, rec.Code, status, rec.Body)
		}
		return rec.Body.Bytes()
	}
	list := func(path string, n int) []memory.ItemView {
		t.Helper()
		var v struct {
			Items []memory.ItemView `json:"items"`
		}
		if err := json.Unmarshal(request("GET", path, "", "", "", 200), &v); err != nil || len(v.Items) != n {
			t.Fatalf("list %s %+v %v", path, v, err)
		}
		return v.Items
	}
	request("POST", items, `{"scope":"global","kind":"fact","text":"SQLite archive contract"}`, "", "", 200)
	m := list(items, 1)[0]
	if m.Version <= 0 {
		t.Fatal("missing version")
	}
	path := items + "/" + m.ID
	body := func(v int64) string { b, _ := json.Marshal(map[string]int64{"version": v}); return string(b) }
	for k, v := range map[string]string{"X-Clowder-CLI": "1", "X-Clowder-Actor": "agent", memory.HeaderAgentID: "cat", memory.HeaderTopicID: "missing-topic"} {
		request("GET", archived, "", k, v, 403)
		for _, url := range []string{path + "/archive", path + "/restore", "/api/v1/memory/dreams/run/rollback"} {
			request("POST", url, body(m.Version), k, v, 403)
		}
	}
	for _, invalid := range []string{"{}", body(0), body(-1)} {
		request("POST", path+"/archive", invalid, "", "", 400)
	}
	request("POST", path+"/archive", body(m.Version), "", "", 200)
	list(items, 0)
	saved := list(archived, 1)[0]
	if saved.ID != m.ID || saved.Version <= m.Version {
		t.Fatalf("archived %+v", saved)
	}
	var conflict struct{ Code string }
	if err := json.Unmarshal(request("POST", path+"/restore", body(m.Version), "", "", 409), &conflict); err != nil || conflict.Code != "memory_version_conflict" {
		t.Fatalf("conflict %+v %v", conflict, err)
	}
	request("POST", path+"/restore", body(saved.Version), "", "", 200)
	restored := list(items, 1)[0]
	if restored.Text != m.Text || restored.Version <= saved.Version {
		t.Fatalf("restored %+v", restored)
	}
	request("DELETE", path, "", "", "", 200)
	request("POST", path+"/restore", body(restored.Version+1), "", "", 404)
}
