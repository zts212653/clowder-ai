package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestSessionCLISearchDedupPrivacyAndRead(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "clowder.db")

	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	if err := st.SeedDefaultAgents(ctx); err != nil {
		t.Fatalf("seed agents: %v", err)
	}
	proj, err := st.EnsureProject(ctx, "demo", t.TempDir())
	if err != nil {
		t.Fatalf("proj: %v", err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "猫咖历史联调"}, []string{proj.ID})
	if err != nil {
		t.Fatalf("topic: %v", err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID:    topic.ID,
		Channel:    store.ChannelPublic,
		SenderType: store.SenderUser,
		SenderName: "你",
		Content:    "我们今天敲定了 cross-cli-keyword 方案",
		Status:     store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID:          topic.ID,
		Channel:          store.ChannelDM,
		SenderType:       store.SenderAgent,
		SenderName:       "Claude",
		AgentID:          "claude",
		RecipientAgentID: "codex",
		Content:          "私聊口令 dm-only-cross-cli-keyword",
		Status:           store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	// Mark sess-dup as already tracked by Clowder so external scan deduplicates it.
	if err := st.UpsertAgentSession(ctx, store.AgentSession{
		TopicID:      topic.ID,
		AgentID:      "claude",
		CLISessionID: "sess-dup",
		LastSeenSeq:  1,
	}); err != nil {
		t.Fatal(err)
	}
	_ = st.Close()

	claudeDir := filepath.Join(tmp, "claude", "-tmp-other")
	if err := os.MkdirAll(claudeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	// Duplicate session (should be skipped)
	if err := os.WriteFile(filepath.Join(claudeDir, "sess-dup.jsonl"), []byte(
		`{"type":"user","cwd":"/tmp/demo-repo","sessionId":"sess-dup","timestamp":"2026-12-14T10:00:00Z","message":{"role":"user","content":"cross-cli-keyword dup"}}`+"\n",
	), 0o644); err != nil {
		t.Fatal(err)
	}
	// External standalone session in another repo (should be found by default full-machine search)
	if err := os.WriteFile(filepath.Join(claudeDir, "sess-ext.jsonl"), []byte(
		`{"type":"user","cwd":"/tmp/other-repo","sessionId":"sess-ext","timestamp":"2026-12-14T10:05:00Z","message":{"role":"user","content":"外部终端里的 cross-cli-keyword 讨论"}}`+"\n"+
			`{"type":"assistant","cwd":"/tmp/other-repo","sessionId":"sess-ext","timestamp":"2026-12-14T10:06:00Z","message":{"role":"assistant","content":[{"type":"text","text":"记录下来了第二轮回复"}]}}`+"\n",
	), 0o644); err != nil {
		t.Fatal(err)
	}

	dirs := runtime.SessionScanDirs{
		ClaudeDir:      filepath.Join(tmp, "claude"),
		CodexDir:       filepath.Join(tmp, "codex-empty"),
		AntigravityDir: filepath.Join(tmp, "agy-empty"),
		GeminiDir:      filepath.Join(tmp, "gemini-empty"),
	}

	// Simulate an unrelated agent ("gemini") running search with flags placed AFTER positional query.
	t.Setenv("CLOWDER_DATA_PATH", dbPath)
	t.Setenv("CLOWDER_AGENT_ID", "gemini")

	var out bytes.Buffer
	if err := runSessionCLIWithDirs([]string{"search", "cross-cli-keyword", "--json", "--limit", "10"}, dbPath, dirs, &out); err != nil {
		t.Fatalf("search failed: %v", err)
	}
	var payload struct {
		Hits []unifiedSessionHit `json:"hits"`
	}
	if err := json.Unmarshal(out.Bytes(), &payload); err != nil {
		t.Fatalf("unmarshal json: %v\nraw: %s", err, out.String())
	}
	if len(payload.Hits) != 2 {
		t.Fatalf("expected 2 hits (1 clowder public + 1 external claude, excluding dup & unrelated dm), got %d: %+v", len(payload.Hits), payload.Hits)
	}
	for _, h := range payload.Hits {
		if strings.Contains(h.Ref, "sess-dup") {
			t.Fatalf("duplicate claude session was not excluded: %+v", h)
		}
		if strings.Contains(h.Snippet, "dm-only-cross-cli-keyword") {
			t.Fatalf("unrelated agent saw private DM: %+v", h)
		}
	}

	// Read external claude session with --turns 1-2
	out.Reset()
	if err := runSessionCLIWithDirs([]string{"read", "claude:sess-ext", "--turns", "1-2"}, dbPath, dirs, &out); err != nil {
		t.Fatalf("read external failed: %v", err)
	}
	if !strings.Contains(out.String(), "外部终端里的 cross-cli-keyword 讨论") || !strings.Contains(out.String(), "记录下来了第二轮回复") {
		t.Fatalf("unexpected external read output:\n%s", out.String())
	}

	// Read clowder topic as unrelated agent "gemini" must hide claude<->codex DM.
	out.Reset()
	if err := runSessionCLIWithDirs([]string{"read", "clowder:" + topic.ID}, dbPath, dirs, &out); err != nil {
		t.Fatalf("read clowder failed: %v", err)
	}
	if !strings.Contains(out.String(), "cross-cli-keyword 方案") {
		t.Fatalf("expected public message in clowder read:\n%s", out.String())
	}
	if strings.Contains(out.String(), "dm-only-cross-cli-keyword") {
		t.Fatalf("unrelated agent read private DM:\n%s", out.String())
	}
}

func TestSessionClowderEvidence(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "clowder.db")
	st, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "Evidence"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	add := func(m store.Message) store.Message {
		m.TopicID = topic.ID
		saved, e := st.CreateMessage(ctx, m)
		if e != nil {
			t.Fatal(e)
		}
		return saved
	}
	add(store.Message{SenderType: store.SenderUser, Content: "review request"})
	code := 1
	add(store.Message{SenderType: store.SenderAgent, ToolEvents: []store.ToolEvent{
		{ID: "c1", Type: "tool_use", ToolName: "shell", Input: "hidden input", Status: "pending"},
		{ID: "c1", Type: "tool_result", ToolName: "shell", Status: "error", ExitCode: &code, DurationMS: 2954, Output: "test failed\nhidden output"},
		{Type: "thinking", Output: "hidden thought"},
	}})
	add(store.Message{SenderType: store.SenderAgent, Status: store.StatusInterrupted, ErrorText: "probe stopped"})
	add(store.Message{SenderType: store.SenderAgent, Content: "ordinary reply"})
	a, err := st.CreateApproval(ctx, store.Approval{TopicID: topic.ID, Kind: store.ApprovalKindDecision, ActionType: "decision.choice", Title: "Next step", Status: store.ApprovalSteered, DecisionReason: "review previous sessions", PayloadJSON: `{"private":"hidden payload"}`})
	if err != nil {
		t.Fatal(err)
	}
	card := add(store.Message{SenderType: store.SenderSystem, ApprovalID: a.ID})
	if err := st.SetApprovalCardMessage(ctx, a.ID, card.ID); err != nil {
		t.Fatal(err)
	}
	add(store.Message{SenderType: store.SenderSystem, TriggerMessageID: card.ID, Content: "decision receipt"})
	add(store.Message{SenderType: store.SenderAgent, Channel: store.ChannelDM, AgentID: "claude", RecipientAgentID: "codex", PingReason: "hidden ping"})
	add(store.Message{SenderType: store.SenderAgent, Action: &store.ActionIntent{Action: "parallel", Dispatches: []store.ActionDispatch{{Target: "codex"}}}})
	read := func(args ...string) string {
		t.Helper()
		var out bytes.Buffer
		if err := runSessionCLIWithDirs(append([]string{"read", "clowder:" + topic.ID, "--data", path}, args...), path, runtime.SessionScanDirs{}, &out); err != nil {
			t.Fatal(err)
		}
		return out.String()
	}
	plain := read("--turns", "2-3")
	if !strings.Contains(plain, "无输出正文") || !strings.Contains(plain, "probe stopped") || strings.Contains(plain, "shell") {
		t.Fatal(plain)
	}
	limited := read("--signals", "--json", "--max-chars", "6")
	if !strings.Contains(limited, "review…") || strings.Contains(limited, "shell") {
		t.Fatal(limited)
	}
	full := read("--signals", "--json")
	if strings.Contains(full, "hidden") || strings.Contains(full, "ordinary reply") {
		t.Fatal(full)
	}
	var result struct{ Turns []runtime.SessionTurn }
	if err := json.Unmarshal([]byte(full), &result); err != nil || len(result.Turns) != 6 {
		t.Fatalf("%v %s", err, full)
	}
	turns := result.Turns
	if turns[1].Index != 2 || len(turns[1].Tools) != 1 {
		t.Fatal(full)
	}
	tool := turns[1].Tools[0]
	if tool.ExitCode == nil || *tool.ExitCode != 1 || tool.DurationMS != 2954 || tool.Error != "test failed" || tool.Status != "error" {
		t.Fatal(full)
	}
	if turns[4].Index != 6 || !strings.Contains(turns[4].Text, "自定义回复") || !strings.Contains(turns[4].Text, a.DecisionReason) || !strings.Contains(turns[5].Text, "codex") {
		t.Fatal(full)
	}
	detail := read("--include-tools", "--turns", "2")
	if !strings.Contains(detail, "shell [error] exit=1 2954ms") || strings.Contains(detail, "hidden") {
		t.Fatal(detail)
	}
}

func TestSessionSearchKindsReadTargetsAndAttachments(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")

	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	myIDKey, err := relay.GenerateIdentityKey()
	if err != nil {
		t.Fatal(err)
	}
	myDevID := myIDKey.DeviceID()
	if raw, err := json.Marshal(relay.Config{
		IdentityD: relay.B64U(myIDKey.PrivateBytes()),
		Nodes: []relay.OwnedNode{
			{DeviceID: "dev_ggb", Name: "ggb-win"},
			{DeviceID: "dev_work_box", Name: "工作电脑"},
			{DeviceID: "dev_dup_m1", Name: "同名机"},
			{DeviceID: "dev_dup_m2", Name: "同名机"},
		},
	}); err != nil || os.WriteFile(relay.DefaultConfigPathForDB(dbPath), raw, 0o600) != nil {
		t.Fatalf("write relay.json: %v", err)
	}
	if raw, err := json.Marshal(friends.FileState{
		Friends: []friends.Friend{
			{DeviceID: "dev_alice", Name: "Alice"},
			{DeviceID: "dev_work_friend", Name: "工作好友"},
			{DeviceID: "dev_dup1", Name: "重名好友"},
			{DeviceID: "dev_dup2", Name: "重名好友"},
		},
	}); err != nil || os.WriteFile(friends.DefaultConfigPathForDB(dbPath), raw, 0o600) != nil {
		t.Fatalf("write friends.json: %v", err)
	}

	mustTopic := func(tp store.Topic) store.Topic {
		t.Helper()
		got, err := st.CreateTopic(ctx, tp, nil)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	mustMsg := func(m store.Message) {
		t.Helper()
		if _, err := st.CreateMessage(ctx, m); err != nil {
			t.Fatal(err)
		}
	}

	workTp := mustTopic(store.Topic{Title: "架构评审"})
	mustMsg(store.Message{TopicID: workTp.ID, SenderType: store.SenderUser, SenderName: "你", Content: "shared-tok 工作讨论", Status: store.StatusComplete})
	// Work-topic friend & device DM exchanges (no dedicated friend/device topic for these two peers).
	mustMsg(store.Message{
		TopicID: workTp.ID, Channel: store.ChannelDM, SenderType: store.SenderEvent, SenderName: "工作好友 · 小橘",
		RecipientAgentID: "antigravity", PeerTopicID: "friend:dev_work_friend", PeerDirection: store.PeerDirIn,
		Content: "work-peer-tok 好友回信结论", Status: store.StatusComplete,
	})
	mustMsg(store.Message{
		TopicID: workTp.ID, Channel: store.ChannelDM, SenderType: store.SenderEvent, SenderName: "工作电脑 · 派派",
		RecipientAgentID: "antigravity", PeerTopicID: "device:dev_work_box", PeerDirection: store.PeerDirIn,
		Content: "work-dev-tok 设备回执结论", Status: store.StatusComplete,
	})
	// Also attach a work-topic friend DM to Alice so session read friend:Alice links workTp in related.
	mustMsg(store.Message{
		TopicID: workTp.ID, Channel: store.ChannelDM, SenderType: store.SenderAgent, SenderName: "斑斑",
		AgentID: "antigravity", PeerTopicID: "friend:dev_alice", PeerDirection: store.PeerDirOut,
		Content: "顺手问一下 Alice", Status: store.StatusComplete,
	})

	friendP2P := mustTopic(store.Topic{Title: "好友 · Alice", ExternalKey: store.FriendTopicExternalKey("dev_alice")})
	mustMsg(store.Message{TopicID: friendP2P.ID, SenderType: store.SenderEvent, SenderName: "Alice", Content: "shared-tok P2P 老消息", Status: store.StatusComplete, CreatedAt: time.Now().Add(-2 * time.Hour)})

	directRoomTp := mustTopic(store.Topic{Title: "好友对话", ExternalKey: store.GroupTopicExternalKey("rg_direct_alice")})
	if _, err := st.UpsertCatGroup(ctx, store.CatGroup{ID: "rg_direct_alice", TopicID: directRoomTp.ID, Name: "好友对话", DirectPeerID: "dev_alice"}); err != nil {
		t.Fatal(err)
	}
	_ = st.UpsertCatGroupMember(ctx, store.CatGroupMember{GroupID: "rg_direct_alice", DeviceID: myDevID, DisplayName: "我"})
	_ = st.UpsertCatGroupMember(ctx, store.CatGroupMember{GroupID: "rg_direct_alice", DeviceID: "dev_alice", DisplayName: "Alice"})
	mustMsg(store.Message{TopicID: directRoomTp.ID, SenderType: store.SenderEvent, SenderName: "Alice", Content: "shared-tok 1v1 房间消息", Status: store.StatusComplete, CreatedAt: time.Now().Add(-10 * time.Minute)})

	threadTp := mustTopic(store.Topic{Title: "Alice · 排查单", ExternalKey: store.FriendThreadTopicExternalKey("dev_alice", "thr_42")})
	mustMsg(store.Message{TopicID: threadTp.ID, SenderType: store.SenderEvent, SenderName: "Alice", Content: "shared-tok 好友线程消息", Status: store.StatusComplete})

	multiGroupTp := mustTopic(store.Topic{Title: "联调大群", ExternalKey: store.GroupTopicExternalKey("rg_multi")})
	if _, err := st.UpsertCatGroup(ctx, store.CatGroup{ID: "rg_multi", TopicID: multiGroupTp.ID, Name: "联调大群", DirectPeerID: store.CatGroupModeMulti}); err != nil {
		t.Fatal(err)
	}
	mustMsg(store.Message{TopicID: multiGroupTp.ID, SenderType: store.SenderEvent, SenderName: "老王", Content: "shared-tok 群聊消息", Status: store.StatusComplete})
	// Attachment-only turn with: (1) web-uploaded local file (non-group URL), (2) cached group file, (3) undownloaded lazy group file.
	reportPath := filepath.Join(dir, "report.md")
	if err := os.WriteFile(reportPath, []byte("# report"), 0o600); err != nil {
		t.Fatal(err)
	}
	cachedPath, err := friends.GroupFileLocalPath(dbPath+".attachments", multiGroupTp.ID, "rf_cached02", "cached.txt")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(cachedPath), 0o700); err != nil || os.WriteFile(cachedPath, []byte("ok"), 0o600) != nil {
		t.Fatal(err)
	}
	mustMsg(store.Message{
		TopicID:    multiGroupTp.ID,
		SenderType: store.SenderEvent,
		SenderName: "老王",
		Content:    "",
		Attachments: []store.Attachment{
			{ID: "local-uuid-1", Name: "report.md", MimeType: "text/markdown", Size: 2048, Path: reportPath, URL: "/api/v1/topics/" + multiGroupTp.ID + "/attachments/local-uuid-1"},
			{ID: "rf_cached02", Name: "cached.txt", MimeType: "text/plain", Size: 2, URL: "/api/v1/groups/rg_multi/files/rf_cached02"},
			{ID: "rf_lazy01", Name: "spec.pdf", MimeType: "application/pdf", Size: 12288, URL: "/api/v1/groups/rg_multi/files/rf_lazy01"},
		},
		Status: store.StatusComplete,
	})

	devTp := mustTopic(store.Topic{Title: "跨机协同 · ggb-win", ExternalKey: store.DeviceTopicExternalKey("dev_ggb")})
	mustMsg(store.Message{TopicID: devTp.ID, SenderType: store.SenderEvent, SenderName: "ggb-win", Content: "shared-tok 设备任务", Status: store.StatusComplete})

	// Ambiguous duplicate entries (friend, group, device).
	for _, id := range []string{"dev_dup1", "dev_dup2"} {
		tp := mustTopic(store.Topic{Title: "好友 · 重名好友", ExternalKey: store.FriendTopicExternalKey(id)})
		mustMsg(store.Message{TopicID: tp.ID, SenderType: store.SenderEvent, SenderName: "重名好友", Content: "hello " + id, Status: store.StatusComplete})
	}
	for _, gid := range []string{"rg_dup1", "rg_dup2"} {
		tp := mustTopic(store.Topic{Title: "同名群", ExternalKey: store.GroupTopicExternalKey(gid)})
		_, _ = st.UpsertCatGroup(ctx, store.CatGroup{ID: gid, TopicID: tp.ID, Name: "同名群", DirectPeerID: store.CatGroupModeMulti})
		mustMsg(store.Message{TopicID: tp.ID, SenderType: store.SenderUser, SenderName: "你", Content: "hi " + gid, Status: store.StatusComplete})
	}
	for _, did := range []string{"dev_dup_m1", "dev_dup_m2"} {
		tp := mustTopic(store.Topic{Title: "跨机协同 · 同名机", ExternalKey: store.DeviceTopicExternalKey(did)})
		mustMsg(store.Message{TopicID: tp.ID, SenderType: store.SenderEvent, SenderName: "同名机", Content: "hi " + did, Status: store.StatusComplete})
	}
	_ = st.Close()

	emptyDirs := runtime.SessionScanDirs{
		ClaudeDir: filepath.Join(dir, "c"), CodexDir: filepath.Join(dir, "x"),
		AntigravityDir: filepath.Join(dir, "a"), GeminiDir: filepath.Join(dir, "g"),
	}
	t.Setenv("CLOWDER_DATA_PATH", dbPath)
	t.Setenv("CLOWDER_AGENT_ID", "")

	// 1. Table-driven --kind filtering & kind metadata verification.
	kindCases := []struct {
		kind     string
		wantRefs []string
		wantKind map[string]string
	}{
		{
			kind:     "topic",
			wantRefs: []string{"clowder:" + workTp.ID},
			wantKind: map[string]string{"clowder:" + workTp.ID: "topic"},
		},
		{
			kind:     "friend",
			wantRefs: []string{"clowder:" + friendP2P.ID, "clowder:" + directRoomTp.ID, "clowder:" + threadTp.ID},
			wantKind: map[string]string{
				"clowder:" + friendP2P.ID:    "friend",
				"clowder:" + directRoomTp.ID: "friend",
				"clowder:" + threadTp.ID:     "friend_thread",
			},
		},
		{
			kind:     "friend_thread",
			wantRefs: []string{"clowder:" + threadTp.ID},
			wantKind: map[string]string{"clowder:" + threadTp.ID: "friend_thread"},
		},
		{
			kind:     "group",
			wantRefs: []string{"clowder:" + multiGroupTp.ID},
			wantKind: map[string]string{"clowder:" + multiGroupTp.ID: "group"},
		},
		{
			kind:     "device",
			wantRefs: []string{"clowder:" + devTp.ID},
			wantKind: map[string]string{"clowder:" + devTp.ID: "device"},
		},
	}
	for _, tc := range kindCases {
		var out bytes.Buffer
		if err := runSessionCLIWithDirs([]string{"search", "shared-tok", "--kind", tc.kind, "--json"}, dbPath, emptyDirs, &out); err != nil {
			t.Fatalf("search --kind %s failed: %v", tc.kind, err)
		}
		var payload struct {
			Hits []unifiedSessionHit `json:"hits"`
		}
		if err := json.Unmarshal(out.Bytes(), &payload); err != nil {
			t.Fatalf("decode search json (%s): %v", tc.kind, err)
		}
		if len(payload.Hits) != len(tc.wantRefs) {
			t.Fatalf("kind=%s got %d hits (%+v), want %d (%v)", tc.kind, len(payload.Hits), payload.Hits, len(tc.wantRefs), tc.wantRefs)
		}
		gotRefs := map[string]unifiedSessionHit{}
		for _, h := range payload.Hits {
			gotRefs[h.Ref] = h
		}
		for _, wantRef := range tc.wantRefs {
			h, ok := gotRefs[wantRef]
			if !ok {
				t.Fatalf("kind=%s missing expected ref %s in %+v", tc.kind, wantRef, payload.Hits)
			}
			if h.Kind != tc.wantKind[wantRef] || h.KindLabel == "" {
				t.Fatalf("kind=%s ref=%s bad metadata: %+v", tc.kind, wantRef, h)
			}
		}
	}
	if err := runSessionCLIWithDirs([]string{"search", "shared-tok", "--kind", "invalid-kind"}, dbPath, emptyDirs, &bytes.Buffer{}); err == nil {
		t.Fatal("expected error for invalid --kind")
	}

	// 1b. Searching by friend remark name matches 1v1 room even with generic DB title ("好友对话");
	// empty-query listing respects --kind filter.
	var remarkOut bytes.Buffer
	if err := runSessionCLIWithDirs([]string{"search", "Alice", "--kind", "friend", "--json"}, dbPath, emptyDirs, &remarkOut); err != nil {
		t.Fatalf("search by remark failed: %v", err)
	}
	if !strings.Contains(remarkOut.String(), "clowder:"+directRoomTp.ID) {
		t.Fatalf("expected friend remark search to include 1v1 room %s:\n%s", directRoomTp.ID, remarkOut.String())
	}
	var listGroupOut bytes.Buffer
	if err := runSessionCLIWithDirs([]string{"search", "--kind", "group", "--json"}, dbPath, emptyDirs, &listGroupOut); err != nil {
		t.Fatalf("empty-query group listing failed: %v", err)
	}
	if !strings.Contains(listGroupOut.String(), "clowder:"+multiGroupTp.ID) || strings.Contains(listGroupOut.String(), "clowder:"+directRoomTp.ID) {
		t.Fatalf("empty-query --kind group should list multi-person groups only:\n%s", listGroupOut.String())
	}

	// 2. session read friend:Alice converges 1v1 morphologies and lists related P2P, friend-thread, and work-topic refs.
	var friendOut bytes.Buffer
	if err := runSessionCLIWithDirs([]string{"read", "friend:Alice"}, dbPath, emptyDirs, &friendOut); err != nil {
		t.Fatalf("read friend:Alice failed: %v", err)
	}
	ftxt := friendOut.String()
	if !strings.Contains(ftxt, "1v1 房间消息") || !strings.Contains(ftxt, "clowder:"+friendP2P.ID) || !strings.Contains(ftxt, "clowder:"+threadTp.ID) || !strings.Contains(ftxt, "clowder:"+workTp.ID) {
		t.Fatalf("expected 1v1 room primary + related P2P, friend-thread, and work-topic hints, got:\n%s", ftxt)
	}

	// 2b. Work-topic friend & device exchanges: visible to owner/participating agent, hidden from unrelated agent.
	t.Setenv("CLOWDER_AGENT_ID", "antigravity")
	for _, tc := range []struct {
		args []string
		want string
	}{
		{[]string{"search", "work-peer-tok", "--kind", "friend_thread"}, "clowder:" + workTp.ID},
		{[]string{"search", "work-peer-tok", "--kind", "friend"}, "clowder:" + workTp.ID},
		{[]string{"search", "work-dev-tok", "--kind", "device"}, "clowder:" + workTp.ID},
		{[]string{"search", "--kind", "friend_thread"}, "clowder:" + workTp.ID},
		{[]string{"search", "--kind", "device"}, "clowder:" + workTp.ID},
		{[]string{"read", "friend:工作好友"}, "好友回信结论"},
		{[]string{"read", "device:工作电脑"}, "设备回执结论"},
	} {
		var buf bytes.Buffer
		if err := runSessionCLIWithDirs(tc.args, dbPath, emptyDirs, &buf); err != nil {
			t.Fatalf("antigravity %v failed: %v", tc.args, err)
		}
		if !strings.Contains(buf.String(), tc.want) {
			t.Fatalf("antigravity %v missing %q:\n%s", tc.args, tc.want, buf.String())
		}
	}
	// Unrelated agent ("codex") must NOT discover or read antigravity's private work-topic friend/device DMs.
	t.Setenv("CLOWDER_AGENT_ID", "codex")
	for _, args := range [][]string{
		{"search", "work-peer-tok", "--kind", "friend_thread"},
		{"search", "work-dev-tok", "--kind", "device"},
	} {
		var buf bytes.Buffer
		if err := runSessionCLIWithDirs(args, dbPath, emptyDirs, &buf); err != nil {
			t.Fatalf("codex %v failed: %v", args, err)
		}
		if strings.Contains(buf.String(), workTp.ID) {
			t.Fatalf("unrelated agent saw private work-topic DM via %v:\n%s", args, buf.String())
		}
	}
	for _, ref := range []string{"friend:工作好友", "device:工作电脑"} {
		if err := runSessionCLIWithDirs([]string{"read", ref}, dbPath, emptyDirs, &bytes.Buffer{}); err == nil {
			t.Fatalf("unrelated agent unexpectedly read private work-topic DM via %s", ref)
		}
	}
	t.Setenv("CLOWDER_AGENT_ID", "")

	// 3. session read group:联调大群 preserves attachment-only turn, web upload omits fake pull hint,
	// and deleting cached group file immediately flips status back to 未下载.
	var groupOut bytes.Buffer
	if err := runSessionCLIWithDirs([]string{"read", "group:联调大群"}, dbPath, emptyDirs, &groupOut); err != nil {
		t.Fatalf("read group:联调大群 failed: %v", err)
	}
	gtxt := groupOut.String()
	for _, want := range []string{"report.md", reportPath, "cached.txt", cachedPath, "spec.pdf", "fileId=rf_lazy01", "clowder group pull rg_multi rf_lazy01"} {
		if !strings.Contains(gtxt, want) {
			t.Fatalf("group read missing %q:\n%s", want, gtxt)
		}
	}
	if strings.Contains(gtxt, "local-uuid-1") {
		t.Fatalf("web-uploaded local attachment UUID leaked as group fileId:\n%s", gtxt)
	}
	_ = os.Remove(cachedPath)
	groupOut.Reset()
	if err := runSessionCLIWithDirs([]string{"read", "group:联调大群"}, dbPath, emptyDirs, &groupOut); err != nil {
		t.Fatalf("read group after cache removal failed: %v", err)
	}
	if !strings.Contains(groupOut.String(), "clowder group pull rg_multi rf_cached02") {
		t.Fatalf("expected deleted group cache to report undownloaded + pull hint:\n%s", groupOut.String())
	}

	// 4. session read device:ggb-win resolves owned-device topic.
	var devOut bytes.Buffer
	if err := runSessionCLIWithDirs([]string{"read", "device:ggb-win"}, dbPath, emptyDirs, &devOut); err != nil {
		t.Fatalf("read device:ggb-win failed: %v", err)
	}
	if !strings.Contains(devOut.String(), "设备任务") {
		t.Fatalf("unexpected device read output:\n%s", devOut.String())
	}

	// 5. Ambiguous names fail explicitly listing candidate IDs; exact IDs succeed.
	ambigCases := []struct {
		ref    string
		wantID []string
		okRef  string
	}{
		{"friend:重名好友", []string{"dev_dup1", "dev_dup2"}, "friend:dev_dup1"},
		{"group:同名群", []string{"rg_dup1", "rg_dup2"}, "group:rg_dup1"},
		{"device:同名机", []string{"dev_dup_m1", "dev_dup_m2"}, "device:dev_dup_m1"},
	}
	for _, tc := range ambigCases {
		err := runSessionCLIWithDirs([]string{"read", tc.ref}, dbPath, emptyDirs, &bytes.Buffer{})
		if err == nil {
			t.Fatalf("expected ambiguity error for %s", tc.ref)
		}
		for _, id := range tc.wantID {
			if !strings.Contains(err.Error(), id) {
				t.Fatalf("ambiguity error for %s missing candidate %s: %v", tc.ref, id, err)
			}
		}
		if err := runSessionCLIWithDirs([]string{"read", tc.okRef}, dbPath, emptyDirs, &bytes.Buffer{}); err != nil {
			t.Fatalf("exact ref %s failed: %v", tc.okRef, err)
		}
	}

	// 6. Offline DB-only fallback (without friends.json / relay.json) still resolves friend/group/device.
	_ = os.Remove(friends.DefaultConfigPathForDB(dbPath))
	_ = os.Remove(relay.DefaultConfigPathForDB(dbPath))
	for _, ref := range []string{"friend:Alice", "group:联调大群", "device:ggb-win"} {
		if err := runSessionCLIWithDirs([]string{"read", ref}, dbPath, emptyDirs, &bytes.Buffer{}); err != nil {
			t.Fatalf("offline DB-only read %s failed: %v", ref, err)
		}
	}
}

func TestSessionReadClowderShortPrefix(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	for _, seed := range []struct {
		id, title, body string
	}{
		{"0303603c-1be7-4a00-b9e7-386dcac07408", "旧长话题", "legacy-unique-marker"},
		{"beef123401", "撞前缀一", "body-1"},
		{"beef123402", "撞前缀二", "body-2"},
	} {
		if _, err := st.CreateTopic(ctx, store.Topic{ID: seed.id, Title: seed.title}, nil); err != nil {
			t.Fatalf("seed topic %s: %v", seed.id, err)
		}
		if _, err := st.CreateMessage(ctx, store.Message{
			TopicID: seed.id, SenderType: store.SenderUser, SenderName: "你", Content: seed.body, Status: store.StatusComplete,
		}); err != nil {
			t.Fatalf("seed msg %s: %v", seed.id, err)
		}
	}
	_ = st.Close()

	emptyDirs := runtime.SessionScanDirs{
		ClaudeDir: filepath.Join(dir, "c"), CodexDir: filepath.Join(dir, "x"),
		AntigravityDir: filepath.Join(dir, "a"), GeminiDir: filepath.Join(dir, "g"),
	}
	t.Setenv("CLOWDER_DATA_PATH", dbPath)
	t.Setenv("CLOWDER_AGENT_ID", "")

	var out bytes.Buffer
	if err := runSessionCLIWithDirs([]string{"read", "clowder:0303603c"}, dbPath, emptyDirs, &out); err != nil {
		t.Fatalf("read by short prefix failed: %v", err)
	}
	if !strings.Contains(out.String(), "legacy-unique-marker") {
		t.Fatalf("expected legacy topic body in output:\n%s", out.String())
	}

	err = runSessionCLIWithDirs([]string{"read", "clowder:beef1234"}, dbPath, emptyDirs, &bytes.Buffer{})
	if err == nil || !strings.Contains(err.Error(), "beef123401") || !strings.Contains(err.Error(), "beef123402") {
		t.Fatalf("expected ambiguity error with candidates, got: %v", err)
	}
}
