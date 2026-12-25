package server

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestHTTPTopicSSEAndDecisionEndToEnd(t *testing.T) {
	t.Parallel()
	srv, _, eng, _ := newTestServer(t, store.Agent{
		ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Aliases: []string{"claude"}, Available: true,
	})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Create multi-project topic.
	var tp store.Topic
	postJSON(t, srv.Handler(), "/api/v1/topics", map[string]any{
		"title": "跨仓测试", "projectPaths": []string{t.TempDir(), t.TempDir()},
	}, http.StatusCreated, &tp)
	if len(tp.Projects) != 2 {
		t.Fatalf("expected 2 attached projects, got %+v", tp.Projects)
	}

	// 2. Subscribe to SSE before posting message.
	sseCtx, sseCancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer sseCancel()
	sseReq, _ := http.NewRequestWithContext(sseCtx, http.MethodGet, ts.URL+"/api/v1/topics/"+tp.ID+"/events", nil)
	sseResp, err := http.DefaultClient.Do(sseReq)
	if err != nil {
		t.Fatalf("sse connect: %v", err)
	}
	defer sseResp.Body.Close()

	gotDone := make(chan bool, 1)
	go func() {
		scanner := bufio.NewScanner(sseResp.Body)
		for scanner.Scan() {
			if strings.HasPrefix(scanner.Text(), "event: message_done") {
				gotDone <- true
				return
			}
		}
	}()

	// 3. Post message.
	postJSON(t, srv.Handler(), "/api/v1/topics/"+tp.ID+"/messages", map[string]string{"content": "@claude 你好", "senderName": "政东"}, http.StatusCreated, nil)
	select {
	case <-gotDone:
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for SSE message_done")
	}
	eng.Wait()

	// 4. Verify activeAgents serializes as JSON [] (never null) when idle.
	var raw map[string]any
	getJSON(t, srv.Handler(), "/api/v1/topics/"+tp.ID+"/messages", &raw)
	if _, ok := raw["activeAgents"].([]any); !ok {
		t.Fatalf("expected activeAgents to be JSON array, got %#v", raw["activeAgents"])
	}
}

func TestHTTPPeerDMEndpoint(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, _ := newTestServer(t,
		store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		store.Agent{ID: "codex", Name: "codex", DisplayName: "Codex", Adapter: "mock", Available: true},
	)
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "DM HTTP"}, nil)

	var out engine.PeerDMResult
	postJSON(t, srv.Handler(), "/api/v1/topics/"+tp.ID+"/dm", `{"fromAgentId":"claude","toAgentId":"codex","content":"字段名用 user_id"}`, http.StatusCreated, &out)
	if out.Delivered != "woken" || out.Message.Channel != store.ChannelDM || out.Message.RecipientAgentID != "codex" {
		t.Fatalf("unexpected dm result: %+v", out)
	}
	eng.Wait()

	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	if len(msgs) < 2 || msgs[0].Channel != store.ChannelDM || msgs[1].Channel != store.ChannelDM {
		t.Fatalf("expected DM + quiet DM reply in dm channel, got %+v", msgs)
	}
}

func TestHTTPPingReadDismissAndGlobalEvents(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, _ := newTestServer(t, store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Subscribe to global topic events stream.
	sseCtx, sseCancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer sseCancel()
	sseReq, _ := http.NewRequestWithContext(sseCtx, http.MethodGet, ts.URL+"/api/v1/events", nil)
	sseResp, err := http.DefaultClient.Do(sseReq)
	if err != nil {
		t.Fatalf("global sse connect: %v", err)
	}
	defer sseResp.Body.Close()

	gotTopicEvent := make(chan bool, 4)
	go func() {
		scanner := bufio.NewScanner(sseResp.Body)
		for scanner.Scan() {
			if strings.HasPrefix(scanner.Text(), "event: topic_updated") {
				select {
				case gotTopicEvent <- true:
				default:
				}
			}
		}
	}()

	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "Ping HTTP"}, nil)
	if tp.Status != store.TopicIdle {
		t.Fatalf("expected new topic idle, got %q", tp.Status)
	}

	// Normal agent reply -> idle + unread=1.
	postJSON(t, srv.Handler(), "/api/v1/topics/"+tp.ID+"/messages", `{"content":"@claude 查一下"}`, http.StatusCreated, nil)
	eng.Wait()
	if afterReply, _ := st.GetTopic(ctx, tp.ID); afterReply.Status != store.TopicIdle || afterReply.UnreadCount != 1 {
		t.Fatalf("expected idle + unread=1 after normal reply, got status=%q unread=%d", afterReply.Status, afterReply.UnreadCount)
	}

	// Mark read -> unread=0.
	var readTopic store.Topic
	postJSON(t, srv.Handler(), "/api/v1/topics/"+tp.ID+"/read", `{}`, http.StatusOK, &readTopic)
	if readTopic.UnreadCount != 0 {
		t.Fatalf("expected unread=0 after /read, got %d", readTopic.UnreadCount)
	}

	// Ping human -> needs_reply + global SSE topic_updated.
	var pingRes engine.PingHumanResult
	postJSON(t, srv.Handler(), "/api/v1/topics/"+tp.ID+"/ping", `{"fromAgentId":"claude","reason":"请确认上线窗口"}`, http.StatusOK, &pingRes)
	if pingRes.Topic.Status != store.TopicNeedsReply || !strings.Contains(pingRes.Topic.NeedsReplyNote, "请确认上线窗口") {
		t.Fatalf("unexpected ping result: %+v", pingRes)
	}
	select {
	case <-gotTopicEvent:
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for global SSE topic_updated")
	}

	// Dismiss -> idle.
	var dismissed store.Topic
	postJSON(t, srv.Handler(), "/api/v1/topics/"+tp.ID+"/dismiss", nil, http.StatusOK, &dismissed)
	if dismissed.Status != store.TopicIdle || dismissed.NeedsReplyNote != "" {
		t.Fatalf("expected idle after /dismiss, got %+v", dismissed)
	}
}

func TestHTTPFSTreeAndPickEndpoints(t *testing.T) {
	t.Parallel()
	srv, _, _, _ := newTestServer(t)

	root := t.TempDir()
	for _, d := range []string{".git", "node_modules", "web", "cmd"} {
		if err := os.MkdirAll(filepath.Join(root, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for _, f := range []string{".DS_Store", "README.md", "AGENTS.md"} {
		if err := os.WriteFile(filepath.Join(root, f), []byte("ok"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	// Missing path returns 400.
	doJSON(t, srv.Handler(), http.MethodGet, "/api/v1/fs/tree", nil, http.StatusBadRequest, nil, withLocal)

	// Valid dir returns dirs first then files, excluding ignored names.
	var tree struct {
		Entries []struct {
			Name  string `json:"name"`
			IsDir bool   `json:"isDir"`
		} `json:"entries"`
	}
	getJSON(t, srv.Handler(), "/api/v1/fs/tree?path="+url.QueryEscape(root), &tree, withLocal)
	if len(tree.Entries) != 4 ||
		tree.Entries[0].Name != "cmd" || !tree.Entries[0].IsDir ||
		tree.Entries[1].Name != "web" || !tree.Entries[1].IsDir ||
		tree.Entries[2].Name != "AGENTS.md" || tree.Entries[2].IsDir ||
		tree.Entries[3].Name != "README.md" || tree.Entries[3].IsDir {
		t.Fatalf("unexpected tree order/entries: %+v", tree.Entries)
	}

	// Pick endpoint: picked path, canceled, unsupported.
	for _, tc := range []struct {
		fn   func(context.Context) (string, error)
		key  string
		want any
	}{
		{func(context.Context) (string, error) { return root + "/", nil }, "path", filepath.Clean(root)},
		{func(context.Context) (string, error) { return "", errFolderPickerCanceled }, "canceled", true},
		{func(context.Context) (string, error) { return "", errFolderPickerUnsupported }, "unsupported", true},
	} {
		srv.osHooks.pickDir = tc.fn
		var out map[string]any
		postJSON(t, srv.Handler(), "/api/v1/fs/pick", nil, http.StatusOK, &out, withLocal)
		if out[tc.key] != tc.want {
			t.Fatalf("pick %s: got %#v want %#v", tc.key, out, tc.want)
		}
	}
}

func TestSearchEndpoint(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t)

	proj, err := st.EnsureProject(ctx, "clowder", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "搜索能力讨论"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID: topic.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser,
		SenderName: "你", Content: "按切法1给猫咖加上 Cmd+K 全局搜索", Status: store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}

	var out store.SearchResult
	getJSON(t, srv.Handler(), "/api/v1/search?q="+url.QueryEscape("切法1"), &out)
	if len(out.Messages) != 1 || out.Messages[0].TopicID != topic.ID {
		t.Fatalf("expected 1 message hit, got %+v", out)
	}
}

func TestUpdateAgentReasoningEffort(t *testing.T) {
	t.Parallel()
	srv, _, _, _ := newTestServer(t, store.Agent{
		ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "claude", Available: true,
	})

	patch := func(model, effort string) store.Agent {
		t.Helper()
		var out store.Agent
		patchJSON(t, srv.Handler(), "/api/v1/agents/claude", map[string]any{
			"name": "Claude", "displayName": "Claude", "adapter": "claude",
			"model": model, "reasoningEffort": effort, "aliases": []string{}, "available": true,
		}, &out)
		return out
	}

	if got := patch("fable", "xhigh"); got.Model != "fable" || got.ReasoningEffort != "xhigh" {
		t.Fatalf("expected fable/xhigh, got %+v", got)
	}
	// Clearing model & reasoningEffort back to CLI default must persist as empty strings.
	if got := patch("", ""); got.Model != "" || got.ReasoningEffort != "" {
		t.Fatalf("expected cleared model/effort, got %+v", got)
	}
}

func TestTopicAgentEffortsAPI(t *testing.T) {
	t.Parallel()
	srv, _, _, _ := newTestServer(t, store.Agent{
		ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "codex", Available: true,
	})

	var created store.Topic
	postJSON(t, srv.Handler(), "/api/v1/topics", `{"title":"话题强度API","agentEfforts":{"codex":"xhigh"}}`, http.StatusCreated, &created)
	if created.AgentEfforts["codex"] != "xhigh" {
		t.Fatalf("expected codex=xhigh on create, got %+v", created.AgentEfforts)
	}

	patchTopic := func(payload string) store.Topic {
		t.Helper()
		var out store.Topic
		patchJSON(t, srv.Handler(), "/api/v1/topics/"+created.ID, payload, &out)
		return out
	}
	if renamed := patchTopic(`{"title": "新标题"}`); renamed.AgentEfforts["codex"] != "xhigh" {
		t.Fatalf("expected agentEfforts preserved after rename, got %+v", renamed.AgentEfforts)
	}
	if cleared := patchTopic(`{"agentEfforts": {"codex": ""}}`); len(cleared.AgentEfforts) != 0 {
		t.Fatalf("expected agentEfforts cleared via empty string, got %+v", cleared.AgentEfforts)
	}
	if reset := patchTopic(`{"agentEfforts": {"codex": "high"}}`); reset.AgentEfforts["codex"] != "high" {
		t.Fatalf("expected codex=high after patch, got %+v", reset.AgentEfforts)
	}
	if cleared := patchTopic(`{"agentEfforts": {}}`); len(cleared.AgentEfforts) != 0 {
		t.Fatalf("expected agentEfforts cleared, got %+v", cleared.AgentEfforts)
	}
}

func TestTopicArchiveLifecycle(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, _ := newTestServer(t,
		store.Agent{ID: "mock1", Name: "Mock1", DisplayName: "Mock1", Adapter: "mock", Available: true},
		store.Agent{ID: "mock2", Name: "Mock2", DisplayName: "Mock2", Adapter: "mock", Available: true},
	)

	proj, err := st.EnsureProject(ctx, "clowder", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{
		Title: "归档生命周期测试", Status: store.TopicNeedsReply,
		StatusNote: "Mock1 @了你：请确认", NeedsReplyNote: "Mock1 @了你：请确认", Pinned: true,
	}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	otherTopic, err := st.CreateTopic(ctx, store.Topic{Title: "其他活跃话题"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, Channel: store.ChannelPublic, SenderType: store.SenderAgent,
		AgentID: "mock1", SenderName: "Mock1", Content: "这是一条归档后依然要被搜索到的历史记录关键词XYZ", Status: store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}

	// 1. Archive via PATCH: clears pin, needs_reply, unread, hides from default list, keeps in ?archived=only.
	var archived store.Topic
	patchJSON(t, srv.Handler(), "/api/v1/topics/"+tp.ID, map[string]any{"archived": true}, &archived)
	if !archived.Archived || archived.ArchivedAt == nil {
		t.Fatalf("expected archived=true with archivedAt, got %+v", archived)
	}
	if archived.Pinned || archived.Status != store.TopicIdle || archived.NeedsReplyNote != "" || archived.UnreadCount != 0 {
		t.Fatalf("expected archive to clear pin/status/needsReply/unread, got %+v", archived)
	}

	listTopics := func(qs string) []store.Topic {
		t.Helper()
		var wrap struct {
			Topics []store.Topic `json:"topics"`
		}
		getJSON(t, srv.Handler(), "/api/v1/topics"+qs, &wrap)
		return wrap.Topics
	}
	if activeList := listTopics(""); len(activeList) != 1 || activeList[0].ID != otherTopic.ID {
		t.Fatalf("expected only otherTopic in active list, got %+v", activeList)
	}
	if archivedList := listTopics("?archived=only"); len(archivedList) != 1 || archivedList[0].ID != tp.ID {
		t.Fatalf("expected tp in archived list, got %+v", archivedList)
	}

	// 2. Archived topic remains searchable in /api/v1/search with archived=true tag.
	var sr store.SearchResult
	getJSON(t, srv.Handler(), "/api/v1/search?q="+url.QueryEscape("关键词XYZ"), &sr)
	if len(sr.Messages) != 1 || sr.Messages[0].TopicID != tp.ID || !sr.Messages[0].Archived {
		t.Fatalf("expected archived search hit, got %+v", sr)
	}

	// 3. Peer list excludes archived topic; cross-topic DM targeting archived topic is rejected.
	peers, err := eng.ListPeerTopics(ctx, engine.ListPeerTopicsOptions{CurrentTopicID: otherTopic.ID})
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range peers {
		if p.TopicID == tp.ID {
			t.Fatalf("archived topic should not appear in ListPeerTopics")
		}
	}
	if _, err := eng.SendPeerDM(ctx, engine.PeerDMInput{
		FromTopicID: otherTopic.ID, TopicID: tp.ID, FromAgentID: "mock1", ToAgentID: "mock2", Content: "ping archived",
	}); err == nil {
		t.Fatalf("expected SendPeerDM to archived topic to fail")
	}

	// 4. Sending a human message to an archived topic automatically unarchives it.
	postJSON(t, srv.Handler(), "/api/v1/topics/"+tp.ID+"/messages", map[string]any{"content": "继续这个话题"}, http.StatusCreated, nil)
	afterMsg, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterMsg.Archived || afterMsg.ArchivedAt != nil {
		t.Fatalf("expected human reply to auto-unarchive topic, got %+v", afterMsg)
	}
	if len(listTopics("")) != 2 {
		t.Fatalf("expected both topics active after auto-unarchive")
	}

	// 5. Re-archive then permanently delete via DELETE /api/v1/topics/{id}.
	patchJSON(t, srv.Handler(), "/api/v1/topics/"+tp.ID, map[string]any{"archived": true}, nil)
	delReq(t, srv.Handler(), "/api/v1/topics/"+tp.ID, http.StatusNoContent)
	if _, err := st.GetTopic(ctx, tp.ID); err != store.ErrNotFound {
		t.Fatalf("expected ErrNotFound after permanent delete, got %v", err)
	}
}

func TestSyncDetectedAgentsAPI(t *testing.T) {
	binDir, homeDir := t.TempDir(), t.TempDir()
	ext, stub := "", "#!/bin/sh\n"
	if goruntime.GOOS == "windows" {
		ext, stub = ".cmd", "@echo off\r\n"
	}
	for _, bin := range []string{"claude", "codex", "dsh", "grok"} {
		if err := os.WriteFile(filepath.Join(binDir, bin+ext), []byte(stub), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	dshDir := filepath.Join(homeDir, ".dsh")
	if err := os.MkdirAll(dshDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dshDir, ".env"), []byte("DEEPSEEK_API_KEY=sk-sync-test\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for k, v := range map[string]string{
		"PATH": binDir, "HOME": homeDir, "USERPROFILE": homeDir,
		"APPDATA": filepath.Join(homeDir, "AppData", "Roaming"), "LOCALAPPDATA": filepath.Join(homeDir, "AppData", "Local"),
		"DSH_HOME": dshDir, "GROK_HOME": filepath.Join(homeDir, ".grok"),
		"DEEPSEEK_API_KEY": "", "XAI_API_KEY": "", "npm_config_cache": "",
	} {
		t.Setenv(k, v)
	}

	srv, _, _, _ := newTestServer(t)
	type syncResp struct {
		Created                []store.Agent `json:"created"`
		Agents                 []store.Agent `json:"agents"`
		InstalledAdapters      []string      `json:"installedAdapters"`
		ReadyAdapters          []string      `json:"readyAdapters"`
		SkippedUnauthenticated []string      `json:"skippedUnauthenticated"`
	}
	postSync := func(body string) syncResp {
		t.Helper()
		var out syncResp
		postJSON(t, srv.Handler(), "/api/v1/agents/sync-detected", body, http.StatusOK, &out)
		return out
	}

	// 1. Auto-sync only provisions ready CLIs (skips unauthenticated grok).
	r1 := postSync(`{}`)
	if len(r1.Created) != 3 || len(r1.Agents) != 3 || len(r1.InstalledAdapters) != 4 || len(r1.SkippedUnauthenticated) != 1 || r1.SkippedUnauthenticated[0] != "grok" {
		t.Fatalf("expected 3 ready synced agents and 1 skipped (grok), got %+v", r1)
	}
	if r1.Created[0].Adapter != "deepseek" || r1.Created[1].Adapter != "claude" || r1.Created[2].Adapter != "codex" {
		t.Fatalf("unexpected adapter order: %+v", r1.Created)
	}

	// 2. Second sync is idempotent.
	if r2 := postSync(`{}`); len(r2.Created) != 0 || len(r2.Agents) != 3 {
		t.Fatalf("expected idempotent sync, got created=%d agents=%d", len(r2.Created), len(r2.Agents))
	}

	// 3. Install kimi later and sync selectively (explicit user pick is allowed even before login).
	if err := os.WriteFile(filepath.Join(binDir, "kimi"+ext), []byte(stub), 0o755); err != nil {
		t.Fatal(err)
	}
	r3 := postSync(`{"adapters":["kimi"]}`)
	if len(r3.Created) != 1 || r3.Created[0].Adapter != "kimi" || len(r3.Agents) != 4 || len(r3.InstalledAdapters) != 5 {
		t.Fatalf("expected selective kimi sync, got created=%+v agents=%d installed=%v", r3.Created, len(r3.Agents), r3.InstalledAdapters)
	}
}

func TestTopicTitleSourceAPI(t *testing.T) {
	t.Parallel()
	srv, _, _, _ := newTestServer(t)

	// Creating with empty title marks titleSource=auto.
	var created, updated store.Topic
	postJSON(t, srv.Handler(), "/api/v1/topics", `{"title":""}`, http.StatusCreated, &created)
	if created.Title != "新话题" || created.TitleSource != store.TitleSourceAuto {
		t.Fatalf("expected default auto topic title, got %+v", created)
	}

	// Patching title marks titleSource=manual.
	patchJSON(t, srv.Handler(), "/api/v1/topics/"+created.ID, `{"title":"手动命名话题"}`, &updated)
	if updated.Title != "手动命名话题" || updated.TitleSource != store.TitleSourceManual {
		t.Fatalf("expected manual titleSource after PATCH, got %+v", updated)
	}
}

func TestPatchTopicTitleValidation(t *testing.T) {
	t.Parallel()
	srv, st, _, _ := newTestServer(t)

	var created store.Topic
	postJSON(t, srv.Handler(), "/api/v1/topics", `{"title":"空白测试"}`, http.StatusCreated, &created)

	// Empty and whitespace-only titles must be rejected with 400 and leave persisted title untouched.
	for _, tc := range []struct{ name, payload string }{
		{"empty", `{"title":""}`},
		{"whitespace", `{"title":"   \t\n  "}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var errBody struct {
				Error string `json:"error"`
			}
			doJSON(t, srv.Handler(), http.MethodPatch, "/api/v1/topics/"+created.ID, tc.payload, http.StatusBadRequest, &errBody)
			if strings.TrimSpace(errBody.Error) == "" {
				t.Fatalf("expected non-empty error message")
			}
			after, err := st.GetTopic(context.Background(), created.ID)
			if err != nil {
				t.Fatal(err)
			}
			if after.Title != "空白测试" || after.TitleSource != store.TitleSourceManual {
				t.Fatalf("expected topic title unchanged after rejected PATCH, got %+v", after)
			}
		})
	}

	// Regular PATCH omitting title succeeds without altering title or titleSource.
	var pinned, renamed store.Topic
	patchJSON(t, srv.Handler(), "/api/v1/topics/"+created.ID, `{"pinned":true}`, &pinned)
	if !pinned.Pinned || pinned.Title != "空白测试" || pinned.TitleSource != store.TitleSourceManual {
		t.Fatalf("unexpected topic after pin PATCH: %+v", pinned)
	}

	// Valid rename trims surrounding whitespace and sets titleSource=manual.
	patchJSON(t, srv.Handler(), "/api/v1/topics/"+created.ID, `{"title":"  正式标题  "}`, &renamed)
	if renamed.Title != "正式标题" || renamed.TitleSource != store.TitleSourceManual {
		t.Fatalf("expected trimmed manual title, got %+v", renamed)
	}
}

func TestHTTPListMessagesHydratesActiveStreamAndRev(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "hydrate-http.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Aliases: []string{"claude"}, Available: true,
	}); err != nil {
		t.Fatal(err)
	}

	midTurn, release := make(chan struct{}), make(chan struct{})
	mock := runtime.NewMockRunner()
	mock.Handler = func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventThinkingDelta, Text: "分析结构"})
		emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "u1", ToolName: "Bash", ToolInput: "go test"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已完成一半"})
		close(midTurn)
		select {
		case <-release:
		case <-runCtx.Done():
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "，全部通过。"})
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "切换恢复"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	sseCtx, sseCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer sseCancel()
	sseReq, _ := http.NewRequestWithContext(sseCtx, http.MethodGet, ts.URL+"/api/v1/topics/"+tp.ID+"/events", nil)
	sseResp, err := http.DefaultClient.Do(sseReq)
	if err != nil {
		t.Fatalf("sse connect: %v", err)
	}
	defer sseResp.Body.Close()

	type revFrame struct {
		Rev int64 `json:"rev"`
	}
	lastSSERev := make(chan int64, 16)
	doneSSE := make(chan struct{})
	go func() {
		scanner := bufio.NewScanner(sseResp.Body)
		var evType string
		for scanner.Scan() {
			line := scanner.Text()
			if strings.HasPrefix(line, "event: ") {
				evType = strings.TrimPrefix(line, "event: ")
			} else if strings.HasPrefix(line, "data: ") && (evType == "delta" || evType == "tool_event") {
				var f revFrame
				if json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &f) == nil && f.Rev > 0 {
					lastSSERev <- f.Rev
				}
			} else if evType == "message_done" {
				close(doneSSE)
				return
			}
		}
	}()

	postJSON(t, srv.Handler(), "/api/v1/topics/"+tp.ID+"/messages", map[string]string{"content": "@claude 开始干活", "senderName": "政东"}, http.StatusCreated, nil)
	select {
	case <-midTurn:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for mid-turn")
	}

	var maxRev int64
	revDeadline := time.After(3 * time.Second)
	for maxRev < 3 {
		select {
		case r := <-lastSSERev:
			if r > maxRev {
				maxRev = r
			}
		case <-revDeadline:
			t.Fatalf("timed out waiting for SSE rev >= 3, got %d", maxRev)
		}
	}

	var payload struct {
		Messages []store.Message `json:"messages"`
	}
	getJSON(t, srv.Handler(), "/api/v1/topics/"+tp.ID+"/messages", &payload)
	if len(payload.Messages) != 2 {
		t.Fatalf("expected 2 messages, got %d", len(payload.Messages))
	}
	live := payload.Messages[1]
	if live.Status != store.StatusStreaming || live.Content != "已完成一半" || live.Thinking != "分析结构" || len(live.ToolEvents) != 2 {
		t.Fatalf("expected hydrated mid-turn streaming state, got %+v", live)
	}
	if live.StreamRev < 3 {
		t.Fatalf("expected streamRev >= 3, got %d", live.StreamRev)
	}
	for len(lastSSERev) > 0 {
		if r := <-lastSSERev; r > maxRev {
			maxRev = r
		}
	}
	if maxRev != live.StreamRev {
		t.Fatalf("expected SSE rev (%d) to match REST streamRev (%d)", maxRev, live.StreamRev)
	}

	close(release)
	select {
	case <-doneSSE:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for message_done")
	}
	eng.Wait()
}

func TestReorderAgentsAPI(t *testing.T) {
	t.Parallel()
	srv, st, eng, _ := newTestServer(t)
	if err := st.SeedDefaultAgents(context.Background()); err != nil {
		t.Fatal(err)
	}
	initial, err := st.ListAgents(context.Background())
	if err != nil || len(initial) < 3 {
		t.Fatalf("expected seeded agents, got %d err=%v", len(initial), err)
	}

	// Empty ids rejected with 400.
	doJSON(t, srv.Handler(), http.MethodPut, "/api/v1/agents/order", `{"ids":[]}`, http.StatusBadRequest, nil)

	// Reverse order via PUT /api/v1/agents/order.
	subCh, cancel := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer cancel()
	want := []string{initial[2].ID, initial[0].ID, initial[1].ID}
	var putOut, getOut struct {
		Agents []store.Agent `json:"agents"`
	}
	doJSON(t, srv.Handler(), http.MethodPut, "/api/v1/agents/order", map[string]any{"ids": want}, http.StatusOK, &putOut)
	if len(putOut.Agents) != 3 || putOut.Agents[0].ID != want[0] || putOut.Agents[1].ID != want[1] || putOut.Agents[2].ID != want[2] {
		t.Fatalf("unexpected PUT order: %+v", putOut.Agents)
	}

	// GET /api/v1/agents persists the new order.
	getJSON(t, srv.Handler(), "/api/v1/agents", &getOut)
	if len(getOut.Agents) != 3 || getOut.Agents[0].ID != want[0] || getOut.Agents[1].ID != want[1] || getOut.Agents[2].ID != want[2] {
		t.Fatalf("unexpected GET order: %+v", getOut.Agents)
	}

	select {
	case ev := <-subCh:
		if ev.Type != "agents_changed" {
			t.Fatalf("expected agents_changed SSE event, got %q", ev.Type)
		}
	case <-time.After(time.Second):
		t.Fatalf("timed out waiting for agents_changed SSE event")
	}
}

func TestReorderTopicsAPIAndSSE(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	a, _ := st.CreateTopic(ctx, store.Topic{Title: "置顶A", Pinned: true}, nil)
	time.Sleep(2 * time.Millisecond)
	b, _ := st.CreateTopic(ctx, store.Topic{Title: "置顶B", Pinned: true}, nil)
	time.Sleep(2 * time.Millisecond)
	c, _ := st.CreateTopic(ctx, store.Topic{Title: "置顶C", Pinned: true}, nil)
	time.Sleep(2 * time.Millisecond)
	uOld, _ := st.CreateTopic(ctx, store.Topic{Title: "普通旧"}, nil)
	time.Sleep(2 * time.Millisecond)
	uNew, _ := st.CreateTopic(ctx, store.Topic{Title: "普通新"}, nil)

	sseCtx, cancelSSE := context.WithCancel(ctx)
	defer cancelSSE()
	sseReq, _ := http.NewRequestWithContext(sseCtx, http.MethodGet, ts.URL+"/api/v1/events", nil)
	sseResp, err := http.DefaultClient.Do(sseReq)
	if err != nil {
		t.Fatal(err)
	}
	defer sseResp.Body.Close()

	reorderedCh := make(chan []string, 1)
	go func() {
		sc := bufio.NewScanner(sseResp.Body)
		var evType string
		for sc.Scan() {
			line := sc.Text()
			if strings.HasPrefix(line, "event: ") {
				evType = strings.TrimPrefix(line, "event: ")
			} else if strings.HasPrefix(line, "data: ") && evType == "topics_reordered" {
				var wrap struct {
					Topics []store.Topic `json:"topics"`
				}
				if json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &wrap) == nil {
					ids := make([]string, len(wrap.Topics))
					for i, tp := range wrap.Topics {
						ids[i] = tp.ID
					}
					select {
					case reorderedCh <- ids:
					default:
					}
					return
				}
			}
		}
	}()
	time.Sleep(40 * time.Millisecond)

	assertOrder := func(label string, got []store.Topic, want []string) {
		t.Helper()
		if len(got) != len(want) {
			t.Fatalf("%s: got %d topics, want %d", label, len(got), len(want))
		}
		for i := range want {
			if got[i].ID != want[i] {
				t.Fatalf("%s[%d] = %q, want %q", label, i, got[i].ID, want[i])
			}
		}
	}

	var out struct {
		Topics []store.Topic `json:"topics"`
	}
	doJSON(t, srv.Handler(), http.MethodPut, "/api/v1/topics/reorder", map[string]any{"topicIds": []string{a.ID, c.ID, b.ID}}, http.StatusOK, &out)
	want := []string{a.ID, c.ID, b.ID, uNew.ID, uOld.ID}
	assertOrder("PUT response", out.Topics, want)

	select {
	case sseIDs := <-reorderedCh:
		for i := range want {
			if sseIDs[i] != want[i] {
				t.Fatalf("SSE topics_reordered[%d] = %q, want %q", i, sseIDs[i], want[i])
			}
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for topics_reordered SSE event")
	}

	var listWrap struct {
		Topics []store.Topic `json:"topics"`
	}
	getJSON(t, srv.Handler(), "/api/v1/topics", &listWrap)
	assertOrder("GET /api/v1/topics", listWrap.Topics, want)

	// Posting a public message to uOld floats uOld directly below pinned [a, c, b].
	time.Sleep(2 * time.Millisecond)
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID: uOld.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser, Content: "唤醒旧会话", Status: store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	listWrap.Topics = nil
	getJSON(t, srv.Handler(), "/api/v1/topics", &listWrap)
	assertOrder("after interaction GET /api/v1/topics", listWrap.Topics, []string{a.ID, c.ID, b.ID, uOld.ID, uNew.ID})
}

func TestCreateTopicPinned(t *testing.T) {
	t.Parallel()
	srv, _, _, _ := newTestServer(t)

	postTopic := func(payload map[string]any) store.Topic {
		t.Helper()
		var out store.Topic
		postJSON(t, srv.Handler(), "/api/v1/topics", payload, http.StatusCreated, &out)
		return out
	}
	normal := postTopic(map[string]any{"title": "普通新会话"})
	if normal.Pinned {
		t.Fatalf("expected default topic pinned=false, got true")
	}
	time.Sleep(2 * time.Millisecond)
	pinned1 := postTopic(map[string]any{"title": "置顶新会话1", "pinned": true})
	if !pinned1.Pinned {
		t.Fatalf("expected pinned1 pinned=true, got false")
	}
	time.Sleep(2 * time.Millisecond)
	pinned2 := postTopic(map[string]any{"title": "置顶新会话2", "pinned": true})
	if !pinned2.Pinned {
		t.Fatalf("expected pinned2 pinned=true, got false")
	}

	var listWrap struct {
		Topics []store.Topic `json:"topics"`
	}
	getJSON(t, srv.Handler(), "/api/v1/topics", &listWrap)
	want := []string{pinned2.ID, pinned1.ID, normal.ID}
	if len(listWrap.Topics) != len(want) {
		t.Fatalf("got %d topics, want %d", len(listWrap.Topics), len(want))
	}
	for i := range want {
		if listWrap.Topics[i].ID != want[i] {
			t.Fatalf("GET /api/v1/topics[%d] = %q, want %q", i, listWrap.Topics[i].ID, want[i])
		}
	}
}

func TestCreateTopicIgnoresStaleProjectID(t *testing.T) {
	t.Parallel()
	srv, _, _, _ := newTestServer(t)
	var out store.Topic
	postJSON(t, srv.Handler(), "/api/v1/topics", map[string]any{
		"title": "失效项目兜底", "projectIds": []string{"deleted-project-id"},
	}, http.StatusCreated, &out)
	if len(out.Projects) != 0 {
		t.Fatalf("expected stale projectIds ignored, got %+v", out.Projects)
	}
}

func TestServerCloseCancelsAndReapsAsyncHarnessRefresh(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	srv, _, _, _ := newTestServer(t)

	srv.triggerAsyncHarnessRefresh(true, 10*time.Second)
	srv.WarmHarnesses(context.Background())
	if err := srv.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	// Post-close refresh triggers must be no-ops and getHarnesses must fail fast with context.Canceled.
	srv.triggerAsyncHarnessRefresh(true, 10*time.Second)
	srv.WarmHarnesses(context.Background())
	if _, err := srv.getHarnesses(context.Background(), true); err == nil {
		t.Fatalf("expected getHarnesses after Close to fail with cancellation error")
	}
	srv.harnessState.mu.Lock()
	inFlight := srv.harnessState.inFlight
	srv.harnessState.mu.Unlock()
	if inFlight != nil {
		t.Fatalf("expected harnessesInFlight to be cleared after Close")
	}
}

type blockingMockHandle struct{ ch <-chan runtime.Event }

func (h blockingMockHandle) Events() <-chan runtime.Event { return h.ch }
func (h blockingMockHandle) Steer(_ context.Context, _ string, _ ...runtime.Attachment) error {
	return runtime.ErrSteerUnsupported
}

type blockingMockRunner struct {
	started chan struct{}
	release chan struct{}
}

func (r *blockingMockRunner) Run(ctx context.Context, _ runtime.RunRequest) (runtime.RunHandle, error) {
	ch := make(chan runtime.Event, 2)
	go func() {
		defer close(ch)
		select {
		case r.started <- struct{}{}:
		default:
		}
		select {
		case <-r.release:
			ch <- runtime.Event{Kind: runtime.EventTextDelta, Text: "done"}
			ch <- runtime.Event{Kind: runtime.EventDone}
		case <-ctx.Done():
			ch <- runtime.Event{Kind: runtime.EventError, Err: ctx.Err().Error()}
		}
	}()
	return blockingMockHandle{ch: ch}, nil
}

func TestListTopicsIncludesActiveAgentIDs(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "worker", Name: "Worker", DisplayName: "Worker", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "并发干活话题"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	runner := &blockingMockRunner{started: make(chan struct{}, 1), release: make(chan struct{})}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", runner)
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	if _, err := eng.PostUserMessage(ctx, engine.PostInput{TopicID: tp.ID, Content: "@Worker 干活"}); err != nil {
		t.Fatalf("PostUserMessage: %v", err)
	}
	select {
	case <-runner.started:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for worker slot to start")
	}

	var listWrap struct {
		Topics []store.Topic `json:"topics"`
	}
	getJSON(t, srv.Handler(), "/api/v1/topics", &listWrap)
	var found *store.Topic
	for i := range listWrap.Topics {
		if listWrap.Topics[i].ID == tp.ID {
			found = &listWrap.Topics[i]
			break
		}
	}
	if found == nil {
		t.Fatalf("topic %q not found in list", tp.ID)
	}
	if len(found.ActiveAgentIDs) != 1 || found.ActiveAgentIDs[0] != "worker" {
		t.Fatalf("expected activeAgentIds=[worker], got %v", found.ActiveAgentIDs)
	}
	close(runner.release)
}
