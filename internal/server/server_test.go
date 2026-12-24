package server

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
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
	st, err := store.Open(filepath.Join(t.TempDir(), "http.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	_, err = st.CreateAgent(ctx, store.Agent{
		ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Aliases: []string{"claude"}, Available: true,
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Create multi-project topic.
	repoA := t.TempDir()
	repoB := t.TempDir()
	topicBody, _ := json.Marshal(map[string]any{
		"title":        "跨仓测试",
		"projectPaths": []string{repoA, repoB},
	})
	resp, err := http.Post(ts.URL+"/api/v1/topics", "application/json", strings.NewReader(string(topicBody)))
	if err != nil || resp.StatusCode != http.StatusCreated {
		t.Fatalf("create topic failed: err=%v status=%v", err, resp.StatusCode)
	}
	var tp store.Topic
	_ = json.NewDecoder(resp.Body).Decode(&tp)
	_ = resp.Body.Close()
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
	postBody, _ := json.Marshal(map[string]string{"content": "@claude 你好", "senderName": "政东"})
	postResp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/messages", "application/json", bytes.NewReader(postBody))
	if err != nil || postResp.StatusCode != http.StatusCreated {
		t.Fatalf("post message failed: err=%v status=%v", err, postResp.StatusCode)
	}
	_ = postResp.Body.Close()

	select {
	case <-gotDone:
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for SSE message_done")
	}
	eng.Wait()

	// 4. Verify activeAgents serializes as JSON [] (never null) when idle.
	msgResp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/messages")
	if err != nil {
		t.Fatalf("get messages: %v", err)
	}
	var raw map[string]any
	_ = json.NewDecoder(msgResp.Body).Decode(&raw)
	_ = msgResp.Body.Close()
	if _, ok := raw["activeAgents"].([]any); !ok {
		t.Fatalf("expected activeAgents to be JSON array, got %#v", raw["activeAgents"])
	}
}

func TestHTTPPeerDMEndpoint(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "dm.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	_, _ = st.CreateAgent(ctx, store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true})
	_, _ = st.CreateAgent(ctx, store.Agent{ID: "codex", Name: "codex", DisplayName: "Codex", Adapter: "mock", Available: true})

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "DM HTTP"}, nil)
	dmResp, err := http.Post(
		ts.URL+"/api/v1/topics/"+tp.ID+"/dm",
		"application/json",
		strings.NewReader(`{"fromAgentId":"claude","toAgentId":"codex","content":"字段名用 user_id"}`),
	)
	if err != nil || dmResp.StatusCode != http.StatusCreated {
		t.Fatalf("post dm failed: err=%v status=%v", err, dmResp.StatusCode)
	}
	var out engine.PeerDMResult
	_ = json.NewDecoder(dmResp.Body).Decode(&out)
	_ = dmResp.Body.Close()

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
	st, err := store.Open(filepath.Join(t.TempDir(), "ping.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	_, _ = st.CreateAgent(ctx, store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true})

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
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
	postResp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/messages", "application/json", strings.NewReader(`{"content":"@claude 查一下"}`))
	if err != nil || postResp.StatusCode != http.StatusCreated {
		t.Fatalf("post message failed: err=%v status=%v", err, postResp.StatusCode)
	}
	_ = postResp.Body.Close()
	eng.Wait()

	afterReply, _ := st.GetTopic(ctx, tp.ID)
	if afterReply.Status != store.TopicIdle || afterReply.UnreadCount != 1 {
		t.Fatalf("expected idle + unread=1 after normal reply, got status=%q unread=%d", afterReply.Status, afterReply.UnreadCount)
	}

	// Mark read -> unread=0.
	readResp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/read", "application/json", strings.NewReader(`{}`))
	if err != nil || readResp.StatusCode != http.StatusOK {
		t.Fatalf("mark read failed: err=%v status=%v", err, readResp.StatusCode)
	}
	var readTopic store.Topic
	_ = json.NewDecoder(readResp.Body).Decode(&readTopic)
	_ = readResp.Body.Close()
	if readTopic.UnreadCount != 0 {
		t.Fatalf("expected unread=0 after /read, got %d", readTopic.UnreadCount)
	}

	// Ping human -> needs_reply + global SSE topic_updated.
	pingResp, err := http.Post(
		ts.URL+"/api/v1/topics/"+tp.ID+"/ping",
		"application/json",
		strings.NewReader(`{"fromAgentId":"claude","reason":"请确认上线窗口"}`),
	)
	if err != nil || pingResp.StatusCode != http.StatusOK {
		t.Fatalf("ping failed: err=%v status=%v", err, pingResp.StatusCode)
	}
	var pingRes engine.PingHumanResult
	_ = json.NewDecoder(pingResp.Body).Decode(&pingRes)
	_ = pingResp.Body.Close()
	if pingRes.Topic.Status != store.TopicNeedsReply || !strings.Contains(pingRes.Topic.NeedsReplyNote, "请确认上线窗口") {
		t.Fatalf("unexpected ping result: %+v", pingRes)
	}

	select {
	case <-gotTopicEvent:
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for global SSE topic_updated")
	}

	// Dismiss -> idle.
	dismissResp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/dismiss", "application/json", nil)
	if err != nil || dismissResp.StatusCode != http.StatusOK {
		t.Fatalf("dismiss failed: err=%v status=%v", err, dismissResp.StatusCode)
	}
	var dismissed store.Topic
	_ = json.NewDecoder(dismissResp.Body).Decode(&dismissed)
	_ = dismissResp.Body.Close()
	if dismissed.Status != store.TopicIdle || dismissed.NeedsReplyNote != "" {
		t.Fatalf("expected idle after /dismiss, got %+v", dismissed)
	}
}

func TestHTTPFSTreeAndPickEndpoints(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "fs.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Build a sample repo dir with ignored entries and mixed files/dirs.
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
	badResp, err := http.Get(ts.URL + "/api/v1/fs/tree")
	if err != nil || badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 on missing path, got err=%v status=%v", err, badResp.StatusCode)
	}
	_ = badResp.Body.Close()

	// Valid dir returns dirs first then files, excluding ignored names.
	treeResp, err := http.Get(ts.URL + "/api/v1/fs/tree?path=" + url.QueryEscape(root))
	if err != nil || treeResp.StatusCode != http.StatusOK {
		t.Fatalf("get tree failed: err=%v status=%v", err, treeResp.StatusCode)
	}
	var tree struct {
		Entries []struct {
			Name  string `json:"name"`
			IsDir bool   `json:"isDir"`
		} `json:"entries"`
	}
	_ = json.NewDecoder(treeResp.Body).Decode(&tree)
	_ = treeResp.Body.Close()
	if len(tree.Entries) != 4 {
		t.Fatalf("expected 4 filtered entries, got %+v", tree.Entries)
	}
	if tree.Entries[0].Name != "cmd" || !tree.Entries[0].IsDir ||
		tree.Entries[1].Name != "web" || !tree.Entries[1].IsDir ||
		tree.Entries[2].Name != "AGENTS.md" || tree.Entries[2].IsDir ||
		tree.Entries[3].Name != "README.md" || tree.Entries[3].IsDir {
		t.Fatalf("unexpected tree order/entries: %+v", tree.Entries)
	}

	// Pick endpoint: picked path, canceled, unsupported.
	srv.osHooks.pickDir = func(_ context.Context) (string, error) {
		return root + "/", nil
	}
	p1, err := http.Post(ts.URL+"/api/v1/fs/pick", "application/json", nil)
	if err != nil || p1.StatusCode != http.StatusOK {
		t.Fatalf("pick failed: err=%v status=%v", err, p1.StatusCode)
	}
	var pickOut map[string]any
	_ = json.NewDecoder(p1.Body).Decode(&pickOut)
	_ = p1.Body.Close()
	if pickOut["path"] != filepath.Clean(root) {
		t.Fatalf("expected cleaned path %q, got %#v", filepath.Clean(root), pickOut)
	}

	srv.osHooks.pickDir = func(_ context.Context) (string, error) { return "", errFolderPickerCanceled }
	p2, _ := http.Post(ts.URL+"/api/v1/fs/pick", "application/json", nil)
	var cancelOut map[string]any
	_ = json.NewDecoder(p2.Body).Decode(&cancelOut)
	_ = p2.Body.Close()
	if cancelOut["canceled"] != true {
		t.Fatalf("expected canceled=true, got %#v", cancelOut)
	}

	srv.osHooks.pickDir = func(_ context.Context) (string, error) { return "", errFolderPickerUnsupported }
	p3, _ := http.Post(ts.URL+"/api/v1/fs/pick", "application/json", nil)
	var unsupOut map[string]any
	_ = json.NewDecoder(p3.Body).Decode(&unsupOut)
	_ = p3.Body.Close()
	if unsupOut["unsupported"] != true {
		t.Fatalf("expected unsupported=true, got %#v", unsupOut)
	}
}

func TestSearchEndpoint(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	proj, err := st.EnsureProject(ctx, "clowder", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "搜索能力讨论"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID:    topic.ID,
		Channel:    store.ChannelPublic,
		SenderType: store.SenderUser,
		SenderName: "你",
		Content:    "按切法1给猫咖加上 Cmd+K 全局搜索",
		Status:     store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}

	resp, err := http.Get(ts.URL + "/api/v1/search?q=" + url.QueryEscape("切法1"))
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("search failed: err=%v status=%v", err, resp.StatusCode)
	}
	var out store.SearchResult
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if len(out.Messages) != 1 || out.Messages[0].TopicID != topic.ID {
		t.Fatalf("expected 1 message hit, got %+v", out)
	}
}

func TestUpdateAgentReasoningEffort(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "effort.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	ag, err := st.CreateAgent(ctx, store.Agent{
		ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "claude", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	patch := func(model, effort string) store.Agent {
		t.Helper()
		body, _ := json.Marshal(map[string]any{
			"name":            ag.Name,
			"displayName":     ag.DisplayName,
			"adapter":         ag.Adapter,
			"model":           model,
			"reasoningEffort": effort,
			"aliases":         []string{},
			"available":       true,
		})
		req, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/agents/"+ag.ID, bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil || resp.StatusCode != http.StatusOK {
			t.Fatalf("patch failed: err=%v status=%v", err, resp.StatusCode)
		}
		defer resp.Body.Close()
		var out store.Agent
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		return out
	}

	got1 := patch("fable", "xhigh")
	if got1.Model != "fable" || got1.ReasoningEffort != "xhigh" {
		t.Fatalf("expected fable/xhigh, got %+v", got1)
	}
	// Clearing model & reasoningEffort back to CLI default must persist as empty strings.
	got2 := patch("", "")
	if got2.Model != "" || got2.ReasoningEffort != "" {
		t.Fatalf("expected cleared model/effort, got %+v", got2)
	}
}

func TestTopicAgentEffortsAPI(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "topic-efforts-api.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "codex", Available: true,
	}); err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	createResp, err := http.Post(ts.URL+"/api/v1/topics", "application/json", bytes.NewReader([]byte(`{
		"title": "话题强度API",
		"agentEfforts": {"codex": "xhigh"}
	}`)))
	if err != nil || createResp.StatusCode != http.StatusCreated {
		t.Fatalf("create topic failed: err=%v status=%v", err, createResp.StatusCode)
	}
	defer createResp.Body.Close()
	var created store.Topic
	if err := json.NewDecoder(createResp.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}
	if created.AgentEfforts["codex"] != "xhigh" {
		t.Fatalf("expected codex=xhigh on create, got %+v", created.AgentEfforts)
	}

	// Patching title alone must keep agentEfforts intact.
	patchTopic := func(payload string) store.Topic {
		req, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/topics/"+created.ID, bytes.NewReader([]byte(payload)))
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil || resp.StatusCode != http.StatusOK {
			t.Fatalf("patch topic failed: err=%v status=%v", err, resp.StatusCode)
		}
		defer resp.Body.Close()
		var out store.Topic
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		return out
	}

	renamed := patchTopic(`{"title": "新标题"}`)
	if renamed.AgentEfforts["codex"] != "xhigh" {
		t.Fatalf("expected agentEfforts preserved after rename, got %+v", renamed.AgentEfforts)
	}

	clearedByEmptyVal := patchTopic(`{"agentEfforts": {"codex": ""}}`)
	if len(clearedByEmptyVal.AgentEfforts) != 0 {
		t.Fatalf("expected agentEfforts cleared via empty string, got %+v", clearedByEmptyVal.AgentEfforts)
	}

	reset := patchTopic(`{"agentEfforts": {"codex": "high"}}`)
	if reset.AgentEfforts["codex"] != "high" {
		t.Fatalf("expected codex=high after patch, got %+v", reset.AgentEfforts)
	}

	cleared := patchTopic(`{"agentEfforts": {}}`)
	if len(cleared.AgentEfforts) != 0 {
		t.Fatalf("expected agentEfforts cleared, got %+v", cleared.AgentEfforts)
	}
}

func TestTopicArchiveLifecycle(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "archive.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "mock1", Name: "Mock1", DisplayName: "Mock1", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "mock2", Name: "Mock2", DisplayName: "Mock2", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	proj, err := st.EnsureProject(ctx, "clowder", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{
		Title:          "归档生命周期测试",
		Status:         store.TopicNeedsReply,
		StatusNote:     "Mock1 @了你：请确认",
		NeedsReplyNote: "Mock1 @了你：请确认",
		Pinned:         true,
	}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	otherTopic, err := st.CreateTopic(ctx, store.Topic{Title: "其他活跃话题"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID:    tp.ID,
		Channel:    store.ChannelPublic,
		SenderType: store.SenderAgent,
		AgentID:    "mock1",
		SenderName: "Mock1",
		Content:    "这是一条归档后依然要被搜索到的历史记录关键词XYZ",
		Status:     store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}

	// 1. Archive via PATCH: clears pin, needs_reply, unread, hides from default list, keeps in ?archived=only.
	patchTopic := func(payload map[string]any) store.Topic {
		t.Helper()
		b, _ := json.Marshal(payload)
		req, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/topics/"+tp.ID, bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil || resp.StatusCode != http.StatusOK {
			t.Fatalf("patch topic failed: err=%v status=%v", err, resp.StatusCode)
		}
		defer resp.Body.Close()
		var out store.Topic
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		return out
	}

	archived := patchTopic(map[string]any{"archived": true})
	if !archived.Archived || archived.ArchivedAt == nil {
		t.Fatalf("expected archived=true with archivedAt, got %+v", archived)
	}
	if archived.Pinned || archived.Status != store.TopicIdle || archived.NeedsReplyNote != "" || archived.UnreadCount != 0 {
		t.Fatalf("expected archive to clear pin/status/needsReply/unread, got %+v", archived)
	}

	// Default list excludes archived topic; ?archived=only includes it.
	listTopics := func(qs string) []store.Topic {
		t.Helper()
		resp, err := http.Get(ts.URL + "/api/v1/topics" + qs)
		if err != nil || resp.StatusCode != http.StatusOK {
			t.Fatalf("list topics %s failed: err=%v status=%v", qs, err, resp.StatusCode)
		}
		defer resp.Body.Close()
		var wrap struct {
			Topics []store.Topic `json:"topics"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&wrap); err != nil {
			t.Fatal(err)
		}
		return wrap.Topics
	}

	activeList := listTopics("")
	if len(activeList) != 1 || activeList[0].ID != otherTopic.ID {
		t.Fatalf("expected only otherTopic in active list, got %+v", activeList)
	}
	archivedList := listTopics("?archived=only")
	if len(archivedList) != 1 || archivedList[0].ID != tp.ID {
		t.Fatalf("expected tp in archived list, got %+v", archivedList)
	}

	// 2. Archived topic remains searchable in /api/v1/search with archived=true tag.
	searchResp, err := http.Get(ts.URL + "/api/v1/search?q=" + url.QueryEscape("关键词XYZ"))
	if err != nil || searchResp.StatusCode != http.StatusOK {
		t.Fatalf("search failed: err=%v status=%v", err, searchResp.StatusCode)
	}
	var sr store.SearchResult
	if err := json.NewDecoder(searchResp.Body).Decode(&sr); err != nil {
		t.Fatal(err)
	}
	_ = searchResp.Body.Close()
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
		FromTopicID: otherTopic.ID,
		TopicID:     tp.ID,
		FromAgentID: "mock1",
		ToAgentID:   "mock2",
		Content:     "ping archived",
	}); err == nil {
		t.Fatalf("expected SendPeerDM to archived topic to fail")
	}

	// 4. Sending a human message to an archived topic automatically unarchives it.
	postBody, _ := json.Marshal(map[string]any{"content": "继续这个话题"})
	postResp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/messages", "application/json", bytes.NewReader(postBody))
	if err != nil || postResp.StatusCode != http.StatusCreated {
		t.Fatalf("post message failed: err=%v status=%v", err, postResp.StatusCode)
	}
	_ = postResp.Body.Close()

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
	_ = patchTopic(map[string]any{"archived": true})
	delReq, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/v1/topics/"+tp.ID, nil)
	delResp, err := http.DefaultClient.Do(delReq)
	if err != nil || delResp.StatusCode != http.StatusNoContent {
		t.Fatalf("permanent delete failed: err=%v status=%v", err, delResp.StatusCode)
	}
	_ = delResp.Body.Close()
	if _, err := st.GetTopic(ctx, tp.ID); err != store.ErrNotFound {
		t.Fatalf("expected ErrNotFound after permanent delete, got %v", err)
	}
}

func TestSyncDetectedAgentsAPI(t *testing.T) {
	binDir := t.TempDir()
	homeDir := t.TempDir()
	ext := ""
	stub := "#!/bin/sh\n"
	if goruntime.GOOS == "windows" {
		ext = ".cmd"
		stub = "@echo off\r\n"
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
	t.Setenv("PATH", binDir)
	t.Setenv("HOME", homeDir)
	t.Setenv("USERPROFILE", homeDir)
	t.Setenv("APPDATA", filepath.Join(homeDir, "AppData", "Roaming"))
	t.Setenv("LOCALAPPDATA", filepath.Join(homeDir, "AppData", "Local"))
	t.Setenv("DSH_HOME", dshDir)
	t.Setenv("GROK_HOME", filepath.Join(homeDir, ".grok"))
	t.Setenv("DEEPSEEK_API_KEY", "")
	t.Setenv("XAI_API_KEY", "")
	t.Setenv("npm_config_cache", "")

	st, err := store.Open(filepath.Join(t.TempDir(), "sync.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	type syncResp struct {
		Created                []store.Agent `json:"created"`
		Agents                 []store.Agent `json:"agents"`
		InstalledAdapters      []string      `json:"installedAdapters"`
		ReadyAdapters          []string      `json:"readyAdapters"`
		SkippedUnauthenticated []string      `json:"skippedUnauthenticated"`
	}
	postSync := func(body string) syncResp {
		t.Helper()
		resp, err := http.Post(ts.URL+"/api/v1/agents/sync-detected", "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatalf("POST sync-detected: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("POST sync-detected status = %d", resp.StatusCode)
		}
		var out syncResp
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatalf("decode response: %v", err)
		}
		return out
	}

	// 1. Auto-sync only provisions ready CLIs (skips unauthenticated grok).
	r1 := postSync(`{}`)
	if len(r1.Created) != 3 || len(r1.Agents) != 3 || len(r1.InstalledAdapters) != 4 || len(r1.SkippedUnauthenticated) != 1 || r1.SkippedUnauthenticated[0] != "grok" {
		t.Fatalf("expected 3 ready synced agents and 1 skipped (grok), got %+v", r1)
	}
	// dsh has DEEPSEEK_API_KEY (logged_in), so it precedes unknown claude/codex.
	if r1.Created[0].Adapter != "deepseek" || r1.Created[1].Adapter != "claude" || r1.Created[2].Adapter != "codex" {
		t.Fatalf("unexpected adapter order: %+v", r1.Created)
	}

	// 2. Second sync is idempotent.
	r2 := postSync(`{}`)
	if len(r2.Created) != 0 || len(r2.Agents) != 3 {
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
	st, err := store.Open(filepath.Join(t.TempDir(), "title-source.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Creating with empty title marks titleSource=auto.
	resp, err := http.Post(ts.URL+"/api/v1/topics", "application/json", strings.NewReader(`{"title":""}`))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201, got %d", resp.StatusCode)
	}
	var created store.Topic
	if err := json.NewDecoder(resp.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}
	if created.Title != "新话题" || created.TitleSource != store.TitleSourceAuto {
		t.Fatalf("expected default auto topic title, got %+v", created)
	}

	// Patching title marks titleSource=manual.
	req, err := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/topics/"+created.ID, strings.NewReader(`{"title":"手动命名话题"}`))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	patchResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer patchResp.Body.Close()
	if patchResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", patchResp.StatusCode)
	}
	var updated store.Topic
	if err := json.NewDecoder(patchResp.Body).Decode(&updated); err != nil {
		t.Fatal(err)
	}
	if updated.Title != "手动命名话题" || updated.TitleSource != store.TitleSourceManual {
		t.Fatalf("expected manual titleSource after PATCH, got %+v", updated)
	}
}

func TestPatchTopicTitleValidation(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "patch-title-validation.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	patchTopic := func(id, payload string) (*http.Response, []byte) {
		t.Helper()
		req, err := http.NewRequest(http.MethodPatch, ts.URL+"/api/v1/topics/"+id, strings.NewReader(payload))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		raw, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return resp, raw
	}

	// Create topic with explicit title.
	createResp, err := http.Post(ts.URL+"/api/v1/topics", "application/json", strings.NewReader(`{"title":"空白测试"}`))
	if err != nil {
		t.Fatal(err)
	}
	defer createResp.Body.Close()
	if createResp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201, got %d", createResp.StatusCode)
	}
	var created store.Topic
	if err := json.NewDecoder(createResp.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}

	// Empty and whitespace-only titles must be rejected with 400 and leave persisted title untouched.
	for _, tc := range []struct {
		name    string
		payload string
	}{
		{name: "empty", payload: `{"title":""}`},
		{name: "whitespace", payload: `{"title":"   \t\n  "}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			resp, raw := patchTopic(created.ID, tc.payload)
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("expected 400 for %s title, got %d (%s)", tc.name, resp.StatusCode, string(raw))
			}
			var errBody struct {
				Error string `json:"error"`
			}
			if err := json.Unmarshal(raw, &errBody); err != nil || strings.TrimSpace(errBody.Error) == "" {
				t.Fatalf("expected error message JSON, got %s", string(raw))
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
	resp, raw := patchTopic(created.ID, `{"pinned":true}`)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for PATCH without title, got %d (%s)", resp.StatusCode, string(raw))
	}
	var pinned store.Topic
	if err := json.Unmarshal(raw, &pinned); err != nil {
		t.Fatal(err)
	}
	if !pinned.Pinned || pinned.Title != "空白测试" || pinned.TitleSource != store.TitleSourceManual {
		t.Fatalf("unexpected topic after pin PATCH: %+v", pinned)
	}

	// Valid rename trims surrounding whitespace and sets titleSource=manual.
	resp, raw = patchTopic(created.ID, `{"title":"  正式标题  "}`)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for valid title PATCH, got %d (%s)", resp.StatusCode, string(raw))
	}
	var renamed store.Topic
	if err := json.Unmarshal(raw, &renamed); err != nil {
		t.Fatal(err)
	}
	if renamed.Title != "正式标题" || renamed.TitleSource != store.TitleSourceManual {
		t.Fatalf("expected trimmed manual title, got %+v", renamed)
	}
}

func TestHTTPListMessagesHydratesActiveStreamAndRev(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "hydrate-http.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	_, err = st.CreateAgent(ctx, store.Agent{
		ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Aliases: []string{"claude"}, Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	midTurn := make(chan struct{})
	release := make(chan struct{})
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

	postBody, _ := json.Marshal(map[string]string{"content": "@claude 开始干活", "senderName": "政东"})
	postResp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/messages", "application/json", bytes.NewReader(postBody))
	if err != nil || postResp.StatusCode != http.StatusCreated {
		t.Fatalf("post failed: err=%v status=%v", err, postResp.StatusCode)
	}
	_ = postResp.Body.Close()

	select {
	case <-midTurn:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for mid-turn")
	}

	// Wait until the engine has processed and broadcast all 3 mid-turn events
	// (emit writes to an async channel, so closing midTurn can race ahead of engine consumption).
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

	// Simulate user switching to another topic and switching back: GET /messages mid-turn.
	msgResp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/messages")
	if err != nil {
		t.Fatalf("get messages: %v", err)
	}
	var payload struct {
		Messages []store.Message `json:"messages"`
	}
	if err := json.NewDecoder(msgResp.Body).Decode(&payload); err != nil {
		t.Fatalf("decode messages: %v", err)
	}
	_ = msgResp.Body.Close()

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

	// Drain any additional SSE revs and verify monotonic rev values match.
	for len(lastSSERev) > 0 {
		r := <-lastSSERev
		if r > maxRev {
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
	st, err := store.Open(filepath.Join(t.TempDir(), "reorder-api.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if err := st.SeedDefaultAgents(context.Background()); err != nil {
		t.Fatal(err)
	}
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	initial, err := st.ListAgents(context.Background())
	if err != nil || len(initial) < 3 {
		t.Fatalf("expected seeded agents, got %d err=%v", len(initial), err)
	}

	// Empty ids rejected with 400.
	badReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/agents/order", strings.NewReader(`{"ids":[]}`))
	badResp, err := http.DefaultClient.Do(badReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 on empty ids, got %d", badResp.StatusCode)
	}

	// Reverse order via PUT /api/v1/agents/order.
	subCh, cancel := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer cancel()

	want := []string{initial[2].ID, initial[0].ID, initial[1].ID}
	bodyBytes, _ := json.Marshal(map[string]any{"ids": want})
	req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/agents/order", bytes.NewReader(bodyBytes))
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT /api/v1/agents/order status = %d", resp.StatusCode)
	}
	var putOut struct {
		Agents []store.Agent `json:"agents"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&putOut); err != nil {
		t.Fatal(err)
	}
	if len(putOut.Agents) != 3 || putOut.Agents[0].ID != want[0] || putOut.Agents[1].ID != want[1] || putOut.Agents[2].ID != want[2] {
		t.Fatalf("unexpected PUT order: %+v", putOut.Agents)
	}

	// GET /api/v1/agents persists the new order.
	getResp, err := http.Get(ts.URL + "/api/v1/agents")
	if err != nil {
		t.Fatal(err)
	}
	defer getResp.Body.Close()
	var getOut struct {
		Agents []store.Agent `json:"agents"`
	}
	if err := json.NewDecoder(getResp.Body).Decode(&getOut); err != nil {
		t.Fatal(err)
	}
	if len(getOut.Agents) != 3 || getOut.Agents[0].ID != want[0] || getOut.Agents[1].ID != want[1] || getOut.Agents[2].ID != want[2] {
		t.Fatalf("unexpected GET order: %+v", getOut.Agents)
	}

	// Verify SSE broadcast agents_changed.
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
	st, err := store.Open(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", runtime.NewMockRunner())
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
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

	// Wait briefly for SSE subscription registration.
	time.Sleep(40 * time.Millisecond)

	body, _ := json.Marshal(map[string]any{"topicIds": []string{a.ID, c.ID, b.ID}})
	req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/topics/reorder", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT /api/v1/topics/reorder failed: err=%v status=%v", err, resp.StatusCode)
	}
	var out struct {
		Topics []store.Topic `json:"topics"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()

	want := []string{a.ID, c.ID, b.ID, uNew.ID, uOld.ID}
	if len(out.Topics) != len(want) {
		t.Fatalf("expected %d topics, got %d", len(want), len(out.Topics))
	}
	for i := range want {
		if out.Topics[i].ID != want[i] {
			t.Fatalf("response[%d] = %q, want %q", i, out.Topics[i].ID, want[i])
		}
	}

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

	// Verify persisted via GET /api/v1/topics.
	listResp, err := http.Get(ts.URL + "/api/v1/topics")
	if err != nil {
		t.Fatal(err)
	}
	defer listResp.Body.Close()
	var listWrap struct {
		Topics []store.Topic `json:"topics"`
	}
	if err := json.NewDecoder(listResp.Body).Decode(&listWrap); err != nil {
		t.Fatal(err)
	}
	for i := range want {
		if listWrap.Topics[i].ID != want[i] {
			t.Fatalf("GET /api/v1/topics[%d] = %q, want %q", i, listWrap.Topics[i].ID, want[i])
		}
	}

	// Posting a public message to uOld floats uOld directly below pinned [a, c, b].
	time.Sleep(2 * time.Millisecond)
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID:    uOld.ID,
		Channel:    store.ChannelPublic,
		SenderType: store.SenderUser,
		Content:    "唤醒旧会话",
		Status:     store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	listResp2, err := http.Get(ts.URL + "/api/v1/topics")
	if err != nil {
		t.Fatal(err)
	}
	defer listResp2.Body.Close()
	var listWrap2 struct {
		Topics []store.Topic `json:"topics"`
	}
	if err := json.NewDecoder(listResp2.Body).Decode(&listWrap2); err != nil {
		t.Fatal(err)
	}
	wantFloated := []string{a.ID, c.ID, b.ID, uOld.ID, uNew.ID}
	for i := range wantFloated {
		if listWrap2.Topics[i].ID != wantFloated[i] {
			t.Fatalf("after interaction GET /api/v1/topics[%d] = %q, want %q", i, listWrap2.Topics[i].ID, wantFloated[i])
		}
	}
}

func TestCreateTopicPinned(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", runtime.NewMockRunner())
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	postTopic := func(payload map[string]any) store.Topic {
		t.Helper()
		raw, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		resp, err := http.Post(ts.URL+"/api/v1/topics", "application/json", bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("POST /api/v1/topics status = %d, want 201", resp.StatusCode)
		}
		var out store.Topic
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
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

	listResp, err := http.Get(ts.URL + "/api/v1/topics")
	if err != nil {
		t.Fatal(err)
	}
	defer listResp.Body.Close()
	var listWrap struct {
		Topics []store.Topic `json:"topics"`
	}
	if err := json.NewDecoder(listResp.Body).Decode(&listWrap); err != nil {
		t.Fatal(err)
	}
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
	st, err := store.Open(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", runtime.NewMockRunner())
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	raw, err := json.Marshal(map[string]any{
		"title":      "失效项目兜底",
		"projectIds": []string{"deleted-project-id"},
	})
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.Post(ts.URL+"/api/v1/topics", "application/json", bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/v1/topics status = %d, want 201", resp.StatusCode)
	}
	var out store.Topic
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}
	if len(out.Projects) != 0 {
		t.Fatalf("expected stale projectIds ignored, got %+v", out.Projects)
	}
}

func TestServerCloseCancelsAndReapsAsyncHarnessRefresh(t *testing.T) {
	t.Setenv("PATH", t.TempDir())

	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)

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

type blockingMockHandle struct {
	ch <-chan runtime.Event
}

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

	runner := &blockingMockRunner{
		started: make(chan struct{}, 1),
		release: make(chan struct{}),
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", runner)
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	if _, err := eng.PostUserMessage(ctx, engine.PostInput{
		TopicID: tp.ID,
		Content: "@Worker 干活",
	}); err != nil {
		t.Fatalf("PostUserMessage: %v", err)
	}

	select {
	case <-runner.started:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for worker slot to start")
	}

	resp, err := http.Get(ts.URL + "/api/v1/topics")
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/topics failed: err=%v status=%v", err, resp.StatusCode)
	}
	var listWrap struct {
		Topics []store.Topic `json:"topics"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&listWrap); err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()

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
