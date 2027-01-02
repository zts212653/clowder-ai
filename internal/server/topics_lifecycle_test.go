package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
	_ "modernc.org/sqlite"
)

func TestDeleteActiveTopicCleansStateDetachesChildrenAndKeepsWorkspaceFiles(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, _ := newTestServer(t)
	h := srv.Handler()

	workspaceDir := t.TempDir()
	keepFile := filepath.Join(workspaceDir, "README.md")
	if err := os.WriteFile(keepFile, []byte("keep me"), 0o644); err != nil {
		t.Fatal(err)
	}
	proj, err := st.EnsureProject(ctx, "demo", workspaceDir)
	if err != nil {
		t.Fatal(err)
	}
	parent, err := st.CreateTopic(ctx, store.Topic{Title: "活跃父话题", Status: store.TopicWorking}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	child, err := st.CreateTopic(ctx, store.Topic{
		Title: "活跃子话题", SourceTopicID: parent.ID, SpawnDepth: 1, ReturnTopicID: parent.ID, ReturnAgentID: "claude",
	}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	grandChild, err := st.CreateTopic(ctx, store.Topic{
		Title: "活跃孙话题", SourceTopicID: child.ID, SpawnDepth: 2,
	}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	if _, _, err := st.EnqueueTopicEntry(ctx, store.QueueEntry{
		TopicID: parent.ID, SourceType: store.QueueSourceUser, Content: "排队中的消息", PendingTargets: []string{"claude"}, Mode: "execute",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateApproval(ctx, store.Approval{
		TopicID: parent.ID, Kind: "decision", ActionType: "decision", Title: "待拍板事项", Status: "pending",
	}); err != nil {
		t.Fatal(err)
	}

	subCh, unsub := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer unsub()

	delReq(t, h, "/api/v1/topics/"+parent.ID, http.StatusNoContent)

	if _, err := st.GetTopic(ctx, parent.ID); err != store.ErrNotFound {
		t.Fatalf("expected parent ErrNotFound, got %v", err)
	}
	if _, err := st.GetTopicQueueState(ctx, parent.ID); err != store.ErrNotFound {
		t.Fatalf("expected queue ErrNotFound, got %v", err)
	}
	pending, err := st.ListApprovals(ctx, store.ApprovalFilter{Status: "pending", Limit: 20})
	if err != nil {
		t.Fatal(err)
	}
	for _, ap := range pending {
		if ap.TopicID == parent.ID {
			t.Fatalf("expected approvals cascade-deleted, found %+v", ap)
		}
	}

	gotChild, err := st.GetTopic(ctx, child.ID)
	if err != nil || gotChild.SourceTopicID != "" || gotChild.SpawnDepth != 0 || gotChild.ReturnTopicID != "" || gotChild.ReturnAgentID != "" {
		t.Fatalf("expected child detached cleanly, got %+v err=%v", gotChild, err)
	}
	gotGrand, err := st.GetTopic(ctx, grandChild.ID)
	if err != nil || gotGrand.SourceTopicID != child.ID || gotGrand.SpawnDepth != 1 {
		t.Fatalf("expected grandchild depth=1 under child, got %+v err=%v", gotGrand, err)
	}
	if b, err := os.ReadFile(keepFile); err != nil || string(b) != "keep me" {
		t.Fatalf("workspace file must remain intact: err=%v content=%q", err, string(b))
	}

	sawDeleted, sawChildUpdated := false, false
	for i := 0; i < 8; i++ {
		select {
		case ev := <-subCh:
			if ev.Type == "topic_deleted" {
				if m, ok := ev.Data.(map[string]string); ok && m["topicId"] == parent.ID {
					sawDeleted = true
				}
			}
			if ev.Type == "topic_updated" {
				if tp, ok := ev.Data.(store.Topic); ok && tp.ID == child.ID && tp.SourceTopicID == "" {
					sawChildUpdated = true
				}
			}
		default:
		}
	}
	if !sawDeleted || !sawChildUpdated {
		t.Fatalf("expected global SSE events sawDeleted=%v sawChildUpdated=%v", sawDeleted, sawChildUpdated)
	}
}

func TestArchiveRefreshesDirectChild(t *testing.T) {
	t.Parallel()
	srv, st, eng, _ := newTestServer(t)
	parent, err := st.CreateTopic(context.Background(), store.Topic{Title: "root"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	child, err := st.CreateTopic(context.Background(), store.Topic{Title: "child", SourceTopicID: parent.ID}, nil)
	if err != nil {
		t.Fatal(err)
	}
	ch, stop := eng.Broker().Subscribe(child.ID)
	defer stop()
	for _, archived := range []bool{true, false} {
		patchJSON(t, srv.Handler(), "/api/v1/topics/"+parent.ID, map[string]bool{"archived": archived}, nil)
		select {
		case ev := <-ch:
			if ev.Type != "topic_updated" || ev.Data.(store.Topic).IsSubtopic == archived {
				t.Fatal(ev)
			}
		default:
			t.Fatal("missing child refresh", archived)
		}
	}
}

func TestDeleteProtectedCompanionDailyTopicRejected(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t)

	daily, err := st.CreateTopic(ctx, store.Topic{Title: "伙伴日常", ExternalKey: store.CompanionTopicExternalKey}, nil)
	if err != nil {
		t.Fatal(err)
	}
	delReq(t, srv.Handler(), "/api/v1/topics/"+daily.ID, http.StatusBadRequest)
	if _, err := st.GetTopic(ctx, daily.ID); err != nil {
		t.Fatalf("companion daily topic must remain intact: %v", err)
	}
}

func TestListTopicsPaginationAndArchivedCount(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _ := newTestServer(t)
	h := srv.Handler()

	for i := 0; i < 7; i++ {
		if _, err := st.CreateTopic(ctx, store.Topic{Title: fmt.Sprintf("Active %02d", i)}, nil); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 3; i++ {
		if _, err := st.CreateTopic(ctx, store.Topic{Title: fmt.Sprintf("Archived %02d", i), Archived: true}, nil); err != nil {
			t.Fatal(err)
		}
	}

	type listResp struct {
		Topics        []store.Topic `json:"topics"`
		ArchivedCount int           `json:"archivedCount"`
	}
	fetchOK := func(qs string) listResp {
		t.Helper()
		var out listResp
		getJSON(t, h, "/api/v1/topics"+qs, &out)
		return out
	}

	// 1. Default returns all active topics + archivedCount.
	allActive := fetchOK("")
	if len(allActive.Topics) != 7 || allActive.ArchivedCount != 3 {
		t.Fatalf("default list: len=%d archivedCount=%d", len(allActive.Topics), allActive.ArchivedCount)
	}

	// 2. Non-divisible pagination (3 + 3 + 1 + 0).
	var collected []string
	for offset := 0; offset < 12; offset += 3 {
		page := fetchOK(fmt.Sprintf("?limit=3&offset=%d", offset))
		if page.ArchivedCount != 3 {
			t.Fatalf("page offset=%d archivedCount=%d", offset, page.ArchivedCount)
		}
		for _, tp := range page.Topics {
			collected = append(collected, tp.ID)
		}
	}
	if len(collected) != len(allActive.Topics) {
		t.Fatalf("collected %d want %d", len(collected), len(allActive.Topics))
	}
	for i, tp := range allActive.Topics {
		if collected[i] != tp.ID {
			t.Fatalf("order mismatch at %d: got %s want %s", i, collected[i], tp.ID)
		}
	}

	// 3. Limit-only and offset-only queries.
	if r := fetchOK("?limit=2"); len(r.Topics) != 2 || r.Topics[0].ID != allActive.Topics[0].ID || r.Topics[1].ID != allActive.Topics[1].ID {
		t.Fatalf("limit-only mismatch: %+v", r.Topics)
	}
	if r := fetchOK("?offset=5"); len(r.Topics) != 2 || r.Topics[0].ID != allActive.Topics[5].ID || r.Topics[1].ID != allActive.Topics[6].ID {
		t.Fatalf("offset-only mismatch: %+v", r.Topics)
	}

	// 4. archived=only and archived=all with pagination keep accurate archivedCount.
	allArchived := fetchOK("?archived=only")
	if len(allArchived.Topics) != 3 || allArchived.ArchivedCount != 3 {
		t.Fatalf("archived=only: len=%d archivedCount=%d", len(allArchived.Topics), allArchived.ArchivedCount)
	}
	if r := fetchOK("?archived=only&limit=2&offset=1"); len(r.Topics) != 2 || r.ArchivedCount != 3 || r.Topics[0].ID != allArchived.Topics[1].ID || r.Topics[1].ID != allArchived.Topics[2].ID {
		t.Fatalf("archived=only paged mismatch: %+v", r)
	}
	if r := fetchOK("?archived=all&limit=4&offset=0"); len(r.Topics) != 4 || r.ArchivedCount != 3 {
		t.Fatalf("archived=all paged mismatch: %+v", r)
	}

	// 5. Invalid limit/offset parameters fail cleanly with 400.
	for _, qs := range []string{"?limit=0", "?limit=-1", "?limit=1001", "?limit=abc", "?limit=1.5", "?offset=-1", "?offset=xyz", "?limit=10&offset=-3"} {
		doJSON(t, h, http.MethodGet, "/api/v1/topics"+qs, nil, http.StatusBadRequest, nil)
	}
}

func TestTopicAutoArchiveEndpoints(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, dbPath := newTestServer(t)
	h := srv.Handler()

	proj, err := st.EnsureProject(ctx, "clowder", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	oldTopic, err := st.CreateTopic(ctx, store.Topic{Title: "40天未活跃"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	pinnedOld, err := st.CreateTopic(ctx, store.Topic{Title: "40天置顶", Pinned: true}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	freshTopic, err := st.CreateTopic(ctx, store.Topic{Title: "刚刚活跃"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer rawDB.Close()
	fortyDaysAgo := time.Now().UTC().Add(-40 * 24 * time.Hour).Format(time.RFC3339Nano)
	if _, err := rawDB.Exec(`UPDATE topics SET updated_at = ? WHERE id IN (?, ?)`, fortyDaysAgo, oldTopic.ID, pinnedOld.ID); err != nil {
		t.Fatal(err)
	}

	var initial, updatedPolicy topicAutoArchiveResponse
	getJSON(t, h, "/api/v1/topics/auto-archive", &initial)
	if !initial.Enabled || initial.Days != 120 || initial.EligibleCount != 0 {
		t.Fatalf("unexpected initial policy: %+v", initial)
	}

	doJSON(t, h, http.MethodPut, "/api/v1/topics/auto-archive", map[string]any{"enabled": true, "days": 0}, http.StatusBadRequest, nil)

	putJSON(t, h, "/api/v1/topics/auto-archive", map[string]any{"enabled": true, "days": 30}, &updatedPolicy)
	if !updatedPolicy.Enabled || updatedPolicy.Days != 30 || updatedPolicy.EligibleCount != 1 {
		t.Fatalf("unexpected updated policy: %+v", updatedPolicy)
	}

	var runOut struct {
		ArchivedCount int      `json:"archivedCount"`
		ArchivedIDs   []string `json:"archivedIds"`
		EligibleCount int      `json:"eligibleCount"`
	}
	postJSON(t, h, "/api/v1/topics/auto-archive/run", nil, http.StatusOK, &runOut)
	if runOut.ArchivedCount != 1 || len(runOut.ArchivedIDs) != 1 || runOut.ArchivedIDs[0] != oldTopic.ID || runOut.EligibleCount != 0 {
		t.Fatalf("unexpected sweep output: %+v", runOut)
	}

	active, err := st.ListTopics(ctx)
	if err != nil || len(active) != 2 || (active[0].ID != pinnedOld.ID && active[1].ID != pinnedOld.ID) || (active[0].ID != freshTopic.ID && active[1].ID != freshTopic.ID) {
		t.Fatalf("unexpected active topics: %+v err=%v", active, err)
	}
	if archived, err := st.ListArchivedTopics(ctx); err != nil || len(archived) != 1 || archived[0].ID != oldTopic.ID {
		t.Fatalf("expected oldTopic in archived list, got %+v err=%v", archived, err)
	}
}

func TestTopicAutoPinEndpoints(t *testing.T) {
	t.Parallel()
	srv, st, _, _ := newTestServer(t)
	h := srv.Handler()
	const topics = "/api/v1/topics"
	const config = topics + "/auto-pin"

	checkCfg := func(method, body string, want bool) {
		t.Helper()
		var cfg map[string]bool
		doJSON(t, h, method, config, body, http.StatusOK, &cfg)
		if got, ok := cfg["enabled"]; !ok || got != want {
			t.Fatalf("config %v, want enabled=%v", cfg, want)
		}
	}
	create := func(body string, wantPinned bool) store.Topic {
		t.Helper()
		var tp store.Topic
		postJSON(t, h, topics, body, http.StatusCreated, &tp)
		if tp.ID == "" || tp.Pinned != wantPinned {
			t.Fatalf("create %s: %+v want pinned=%v", body, tp, wantPinned)
		}
		return tp
	}
	get := func(id string) store.Topic {
		t.Helper()
		tp, err := st.GetTopic(context.Background(), id)
		if err != nil {
			t.Fatal(err)
		}
		return tp
	}

	checkCfg(http.MethodGet, "", false)
	for _, bad := range []string{`{}`, `{"enabled":null}`, `{"enabled":"true"}`, `{`, `{"enabled":true}{}`} {
		doJSON(t, h, http.MethodPut, config, bad, http.StatusBadRequest, nil)
	}

	// Explicit pinned=true ordering while auto-pin is off: newest pinned first, then unpinned.
	old := create("{}", false)
	time.Sleep(2 * time.Millisecond)
	a := create(`{"pinned":true}`, true)
	time.Sleep(2 * time.Millisecond)
	a2 := create(`{"pinned":true}`, true)
	var listed struct {
		Topics []store.Topic `json:"topics"`
	}
	getJSON(t, h, topics, &listed)
	if len(listed.Topics) != 3 || listed.Topics[0].ID != a2.ID || listed.Topics[1].ID != a.ID || listed.Topics[2].ID != old.ID {
		t.Fatalf("explicit pinned creation order mismatch: %+v", listed.Topics)
	}

	checkCfg(http.MethodPut, `{"enabled":true}`, true)
	checkCfg(http.MethodGet, "", true)
	b := create("{}", true)
	if b.SortOrder >= a2.SortOrder || get(old.ID).Pinned {
		t.Fatal("unexpected order or retroactive pin")
	}
	create(`{"pinned":false}`, false)
	create(fmt.Sprintf(`{"sourceTopicId":%q}`, a.ID), false)
	putJSON(t, h, topics+"/reorder", fmt.Sprintf(`{"topicIds":[%q,%q]}`, a.ID, b.ID), nil)
	c := create("{}", true)
	if c.SortOrder >= get(a.ID).SortOrder || c.SortOrder >= get(b.ID).SortOrder {
		t.Fatal("new topic not first after reorder")
	}
	patchJSON(t, h, topics+"/"+c.ID, `{"pinned":false}`, nil)
	if get(c.ID).Pinned {
		t.Fatal("manual unpin failed")
	}
	checkCfg(http.MethodPut, `{"enabled":false}`, false)
	create("{}", false)
	if !get(b.ID).Pinned {
		t.Fatal("disabling changed existing pin")
	}
}

func TestRetryAgentHTTPArchivedAndLifecycle(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, mock, _ := newMockTestServer(t, store.Agent{
		ID: "mock-a", Name: "MockA", DisplayName: "MockA", Adapter: "mock", Available: true,
	})
	h := srv.Handler()

	var calls atomic.Int32
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		n := calls.Add(1)
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: fmt.Sprintf("agent reply #%d", n)})
	}

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "Retry 归档回归测试", LeadAgentID: "mock-a"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	// 1. Initial user message triggers agent reply (2 messages total).
	postJSON(t, h, "/api/v1/topics/"+tp.ID+"/messages", map[string]any{"content": "你好"}, http.StatusCreated, nil)
	eng.Wait()
	if got := calls.Load(); got != 1 {
		t.Fatalf("expected 1 call after initial message, got %d", got)
	}

	// 2. Archive topic via archive-subtree (#246 repro path).
	postJSON(t, h, "/api/v1/topics/"+tp.ID+"/archive-subtree", map[string]any{}, http.StatusOK, nil)

	// 3. Retry on archived topic returns 400 and neither runs agent nor appends messages.
	var errOut map[string]any
	postJSON(t, h, "/api/v1/topics/"+tp.ID+"/retry", map[string]any{"agentId": "mock-a"}, http.StatusBadRequest, &errOut)
	if msg, _ := errOut["error"].(string); !strings.Contains(msg, "已归档") {
		t.Fatalf("expected archived error message, got %q", msg)
	}
	eng.Wait()
	if calls.Load() != 1 {
		t.Fatalf("archived retry invoked runner: calls=%d", calls.Load())
	}
	if msgs, err := st.ListMessages(ctx, tp.ID, 0); err != nil || len(msgs) != 2 {
		t.Fatalf("archived retry mutated messages: len=%d err=%v", len(msgs), err)
	}
	if gotTopic, err := st.GetTopic(ctx, tp.ID); err != nil || !gotTopic.Archived {
		t.Fatalf("topic must remain archived, got %+v err=%v", gotTopic, err)
	}

	// 4. Missing topic returns 404.
	postJSON(t, h, "/api/v1/topics/nonexistent-topic/retry", map[string]any{"agentId": "mock-a"}, http.StatusNotFound, nil)

	// 5. Unarchive, verify unknown agent returns 400 and valid retry succeeds.
	patchJSON(t, h, "/api/v1/topics/"+tp.ID, map[string]any{"archived": false}, nil)
	postJSON(t, h, "/api/v1/topics/"+tp.ID+"/retry", map[string]any{"agentId": "unknown-agent"}, http.StatusBadRequest, nil)

	var okOut map[string]any
	postJSON(t, h, "/api/v1/topics/"+tp.ID+"/retry", map[string]any{"agentId": "mock-a"}, http.StatusOK, &okOut)
	if okOut["ok"] != true {
		t.Fatalf("unarchived retry expected ok=true, got %v", okOut)
	}
	eng.Wait()
	if calls.Load() != 2 {
		t.Fatalf("expected 2 calls after unarchived retry, got %d", calls.Load())
	}
	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil || len(msgs) != 3 || msgs[2].Status != store.StatusComplete || !strings.Contains(msgs[2].Content, "agent reply #2") {
		t.Fatalf("unexpected messages after retry: %+v err=%v", msgs, err)
	}
	if gotTopic, err := st.GetTopic(ctx, tp.ID); err != nil || gotTopic.Archived {
		t.Fatalf("topic should stay active after unarchived retry: %+v err=%v", gotTopic, err)
	}
}

func TestTopicMuteToggleRemoteAndInboxFilter(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, _ := newTestServer(t)
	h := srv.Handler()

	tpWait, err := st.CreateTopic(ctx, store.Topic{Title: "待回复话题", Status: store.TopicNeedsReply, NeedsReplyNote: "请确认"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	tpErr, err := st.CreateTopic(ctx, store.Topic{Title: "报错话题", Status: store.TopicError, StatusNote: "boom"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateApproval(ctx, store.Approval{
		TopicID: tpWait.ID, Kind: "decision", ActionType: "decision", Title: "保留审批卡", Status: "pending",
	}); err != nil {
		t.Fatal(err)
	}

	subCh, unsub := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer unsub()

	// Toggle mute via restricted remote tunnel (mobile E2EE) preserves lastActivityAt and emits SSE.
	var mutedTP store.Topic
	doJSON(t, h, http.MethodPatch, "/api/v1/topics/"+tpWait.ID, map[string]bool{"muted": true}, http.StatusOK, &mutedTP, withRemoteTunnel)
	if !mutedTP.Muted || !mutedTP.LastActivityAt.Equal(tpWait.LastActivityAt) {
		t.Fatalf("expected muted=true with unchanged lastActivityAt, got %+v (orig=%v)", mutedTP, tpWait.LastActivityAt)
	}
	select {
	case ev := <-subCh:
		if ev.Type != "topic_updated" || !ev.Data.(store.Topic).Muted {
			t.Fatalf("unexpected SSE event: %+v", ev)
		}
	default:
		t.Fatal("expected topic_updated SSE event on mute toggle")
	}

	patchJSON(t, h, "/api/v1/topics/"+tpErr.ID, map[string]bool{"muted": true}, nil)

	// Inbox excludes muted topics from attentionTopics while keeping pendingApprovals intact.
	var inbox struct {
		PendingApprovals []store.Approval `json:"pendingApprovals"`
		AttentionTopics  []store.Topic    `json:"attentionTopics"`
	}
	getJSON(t, h, "/api/v1/inbox", &inbox)
	if len(inbox.AttentionTopics) != 0 {
		t.Fatalf("expected muted topics excluded from attentionTopics, got %+v", inbox.AttentionTopics)
	}
	if len(inbox.PendingApprovals) != 1 || inbox.PendingApprovals[0].TopicID != tpWait.ID || !inbox.PendingApprovals[0].TopicMuted {
		t.Fatalf("expected pending approval retained with TopicMuted=true, got %+v", inbox.PendingApprovals)
	}

	// Unmuting restores attentionTopics.
	patchJSON(t, h, "/api/v1/topics/"+tpErr.ID, map[string]bool{"muted": false}, nil)
	getJSON(t, h, "/api/v1/inbox", &inbox)
	if len(inbox.AttentionTopics) != 1 || inbox.AttentionTopics[0].ID != tpErr.ID {
		t.Fatalf("expected unmuted error topic restored in attentionTopics, got %+v", inbox.AttentionTopics)
	}
}

func TestTopicListAndGetReflectCrossTopicDMWorkingOrder(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	started, release := make(chan struct{}), make(chan struct{})
	var startOnce sync.Once
	srv, st, eng, mock, _ := newMockTestServer(t,
		store.Agent{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		store.Agent{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true},
	)
	mock.Handler = func(rctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if strings.Contains(req.Prompt, "ping-old-topic") {
			startOnce.Do(func() { close(started) })
			select {
			case <-release:
			case <-rctx.Done():
				return
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	}
	h := srv.Handler()

	oldTP, err := st.CreateTopic(ctx, store.Topic{Title: "旧话题"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	midTP, err := st.CreateTopic(ctx, store.Topic{Title: "中间话题"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{TopicID: midTP.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser, Content: "middle", Status: store.StatusComplete}); err != nil {
		t.Fatal(err)
	}
	newTP, err := st.CreateTopic(ctx, store.Topic{Title: "新话题"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{TopicID: newTP.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser, Content: "hello", Status: store.StatusComplete}); err != nil {
		t.Fatal(err)
	}

	if _, err := eng.SendPeerDM(ctx, engine.PeerDMInput{
		TopicID: oldTP.ID, FromTopicID: newTP.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "ping-old-topic",
	}); err != nil {
		t.Fatalf("SendPeerDM: %v", err)
	}
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for cross-topic DM turn")
	}

	var listDuring struct {
		Topics []store.Topic `json:"topics"`
	}
	getJSON(t, h, "/api/v1/topics", &listDuring)
	if len(listDuring.Topics) < 3 || listDuring.Topics[0].ID != oldTP.ID || listDuring.Topics[0].Status != store.TopicWorking || !listDuring.Topics[0].CrossTopicDMWorking {
		t.Fatalf("expected woken topic first & working in /api/v1/topics, got %+v", listDuring.Topics)
	}

	var getResp struct {
		Topic store.Topic `json:"topic"`
	}
	getJSON(t, h, "/api/v1/topics/"+oldTP.ID, &getResp)
	if getResp.Topic.Status != store.TopicWorking || !getResp.Topic.CrossTopicDMWorking {
		t.Fatalf("expected working projection in /api/v1/topics/{id}, got %+v", getResp.Topic)
	}

	close(release)
	eng.Wait()

	var listAfter struct {
		Topics []store.Topic `json:"topics"`
	}
	getJSON(t, h, "/api/v1/topics", &listAfter)
	if len(listAfter.Topics) < 3 || listAfter.Topics[0].ID != newTP.ID || listAfter.Topics[1].ID != oldTP.ID || listAfter.Topics[2].ID != midTP.ID {
		t.Fatalf("expected originator & woken topic ranked above untouched middle topic after DM reply, got %+v", listAfter.Topics)
	}
	if listAfter.Topics[1].Status != store.TopicIdle || listAfter.Topics[1].CrossTopicDMWorking {
		t.Fatalf("expected woken topic back to idle after DM completes, got %+v", listAfter.Topics[1])
	}
}

func TestTopicShortPrefixHTTPMiddlewareAndConflict(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, _ := newTestServer(t)
	eng.SetCLIEnv("", "", filepath.Join(t.TempDir(), "test.db"))
	ag, err := st.CreateAgent(ctx, store.Agent{Name: "Claude", Adapter: "mock", Available: true})
	if err != nil {
		t.Fatal(err)
	}
	h := srv.Handler()

	legacy, err := st.CreateTopic(ctx, store.Topic{ID: "0303603c-1be7-4a00-b9e7-386dcac07408", Title: "旧长话题"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	child, err := st.CreateTopic(ctx, store.Topic{ID: "aabbcc1122", Title: "新短话题"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateTopic(ctx, store.Topic{ID: "cafe123401", Title: "冲突一"}, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateTopic(ctx, store.Topic{ID: "cafe123402", Title: "冲突二"}, nil); err != nil {
		t.Fatal(err)
	}

	// 1. Unique prefix works across /api/v1/topics/{id}, /api/v1/peers/topics/{id}, title update, and body parentTopicId.
	var gotTopic struct {
		Topic store.Topic `json:"topic"`
	}
	getJSON(t, h, "/api/v1/topics/0303603c", &gotTopic)
	if gotTopic.Topic.ID != legacy.ID {
		t.Fatalf("GET by prefix returned %q, want %q", gotTopic.Topic.ID, legacy.ID)
	}

	var peekResp struct {
		TopicID string `json:"topicId"`
	}
	getJSON(t, h, "/api/v1/peers/topics/030360", &peekResp)
	if peekResp.TopicID != legacy.ID {
		t.Fatalf("peer peek by prefix returned %q, want %q", peekResp.TopicID, legacy.ID)
	}

	putReq := httptest.NewRequest(http.MethodPut, "/api/v1/topics/aabbcc/title", strings.NewReader(`{"title":"短前缀改名"}`))
	putReq.Header.Set("Content-Type", "application/json")
	putRec := httptest.NewRecorder()
	h.ServeHTTP(putRec, putReq)
	if putRec.Code != http.StatusOK {
		t.Fatalf("PUT title by prefix failed: %d %s", putRec.Code, putRec.Body.String())
	}

	parentReq := httptest.NewRequest(http.MethodPut, "/api/v1/topics/aabbcc/parent", strings.NewReader(`{"parentTopicId":"0303603c"}`))
	parentReq.Header.Set("Content-Type", "application/json")
	parentRec := httptest.NewRecorder()
	h.ServeHTTP(parentRec, parentReq)
	if parentRec.Code != http.StatusOK {
		t.Fatalf("PUT parent by prefix failed: %d %s", parentRec.Code, parentRec.Body.String())
	}
	updatedChild, err := st.GetTopic(ctx, child.ID)
	if err != nil || updatedChild.Title != "短前缀改名" || updatedChild.SourceTopicID != legacy.ID {
		t.Fatalf("unexpected updated child: %+v err=%v", updatedChild, err)
	}

	// 2. Static sibling route under /api/v1/topics/ is unaffected.
	autoPinRec := httptest.NewRecorder()
	h.ServeHTTP(autoPinRec, httptest.NewRequest(http.MethodGet, "/api/v1/topics/auto-pin", nil))
	if autoPinRec.Code != http.StatusOK {
		t.Fatalf("static /api/v1/topics/auto-pin returned %d", autoPinRec.Code)
	}

	// 3. Ambiguous prefix returns 409 Conflict with candidate details; too-short/missing prefix returns 404.
	conflictRec := httptest.NewRecorder()
	h.ServeHTTP(conflictRec, httptest.NewRequest(http.MethodGet, "/api/v1/topics/cafe1234", nil))
	if conflictRec.Code != http.StatusConflict {
		t.Fatalf("ambiguous prefix got %d, want 409 (%s)", conflictRec.Code, conflictRec.Body.String())
	}
	var errPayload struct {
		Error string `json:"error"`
	}
	_ = json.Unmarshal(conflictRec.Body.Bytes(), &errPayload)
	if !strings.Contains(errPayload.Error, "cafe123401") || !strings.Contains(errPayload.Error, "cafe123402") {
		t.Fatalf("409 error missing candidates: %q", errPayload.Error)
	}

	shortRec := httptest.NewRecorder()
	h.ServeHTTP(shortRec, httptest.NewRequest(http.MethodGet, "/api/v1/topics/03036", nil))
	if shortRec.Code != http.StatusNotFound {
		t.Fatalf("too-short prefix got %d, want 404", shortRec.Code)
	}

	// 4. Query-param and JSON-body topicId entries: works publish/list, approvals list/propose, schedule.create payload, and POST /topics sourceTopicId.
	localWork := filepath.Join(t.TempDir(), "report.md")
	if err := os.WriteFile(localWork, []byte("# hi\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	workBody, _ := json.Marshal(map[string]any{"topicId": "0303603c", "path": localWork, "title": "短前缀交稿"})
	workReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:3030/api/v1/works/from-local", strings.NewReader(string(workBody)))
	workReq.RemoteAddr = "127.0.0.1:12345"
	workRec := httptest.NewRecorder()
	h.ServeHTTP(workRec, workReq)
	if workRec.Code != http.StatusCreated {
		t.Fatalf("POST /api/v1/works/from-local by prefix got %d %s", workRec.Code, workRec.Body.String())
	}

	var worksResp struct {
		Works []store.Work `json:"works"`
	}
	getJSON(t, h, "/api/v1/works?topicId=0303603c", &worksResp)
	if len(worksResp.Works) != 1 || worksResp.Works[0].TopicID != legacy.ID {
		t.Fatalf("GET /api/v1/works?topicId=prefix got %+v", worksResp.Works)
	}

	// schedule.create approval with short topic prefix in both top-level topicId and payload.topicId.
	schedApprReq := fmt.Sprintf(`{"topicId":"0303603c","fromAgentId":%q,"kind":"action","actionType":"schedule.create","payload":{"name":"巡检","cronExpr":"0 9 * * *","prompt":"检查","topicMode":"reuse","topicId":"0303603c"}}`, ag.ID)
	schedApprRec := httptest.NewRecorder()
	h.ServeHTTP(schedApprRec, httptest.NewRequest(http.MethodPost, "/api/v1/approvals", strings.NewReader(schedApprReq)))
	if schedApprRec.Code != http.StatusCreated {
		t.Fatalf("POST /api/v1/approvals schedule.create by prefix got %d %s", schedApprRec.Code, schedApprRec.Body.String())
	}
	var createdAppr store.Approval
	_ = json.Unmarshal(schedApprRec.Body.Bytes(), &createdAppr)
	if createdAppr.TopicID != legacy.ID || !strings.Contains(createdAppr.PayloadJSON, legacy.ID) {
		t.Fatalf("expected canonical topic ID persisted in approval & payload, got topicId=%q payload=%s", createdAppr.TopicID, createdAppr.PayloadJSON)
	}

	var apprListResp struct {
		Approvals []store.Approval `json:"approvals"`
	}
	getJSON(t, h, "/api/v1/approvals?topicId=0303603c", &apprListResp)
	if len(apprListResp.Approvals) != 1 || apprListResp.Approvals[0].TopicID != legacy.ID {
		t.Fatalf("GET /api/v1/approvals?topicId=prefix got %+v", apprListResp.Approvals)
	}

	// POST /api/v1/topics with short sourceTopicId.
	createRec := httptest.NewRecorder()
	h.ServeHTTP(createRec, httptest.NewRequest(http.MethodPost, "/api/v1/topics", strings.NewReader(`{"title":"关联子话题","sourceTopicId":"0303603c"}`)))
	if createRec.Code != http.StatusCreated {
		t.Fatalf("POST /api/v1/topics sourceTopicId by prefix got %d %s", createRec.Code, createRec.Body.String())
	}
	var createdTP store.Topic
	_ = json.Unmarshal(createRec.Body.Bytes(), &createdTP)
	if createdTP.SourceTopicID != legacy.ID {
		t.Fatalf("expected canonical sourceTopicId=%q, got %q", legacy.ID, createdTP.SourceTopicID)
	}

	// Ambiguous prefix returns 409 Conflict across all newly wired query and body entries.
	ambigWorkBody, _ := json.Marshal(map[string]any{"topicId": "cafe1234", "path": localWork})
	for _, tc := range []struct {
		name   string
		method string
		url    string
		body   string
	}{
		{"works list", http.MethodGet, "/api/v1/works?topicId=cafe1234", ""},
		{"approvals list", http.MethodGet, "/api/v1/approvals?topicId=cafe1234", ""},
		{"works from-local", http.MethodPost, "/api/v1/works/from-local", string(ambigWorkBody)},
		{"schedule.create payload", http.MethodPost, "/api/v1/approvals", fmt.Sprintf(`{"topicId":"0303603c","fromAgentId":%q,"kind":"action","actionType":"schedule.create","payload":{"name":"巡检","cronExpr":"0 9 * * *","prompt":"检查","topicMode":"reuse","topicId":"cafe1234"}}`, ag.ID)},
		{"approval top topicId", http.MethodPost, "/api/v1/approvals", fmt.Sprintf(`{"topicId":"cafe1234","fromAgentId":%q,"kind":"decision","title":"拍板","options":[{"id":"a","label":"A"}]}`, ag.ID)},
		{"create topic sourceTopicId", http.MethodPost, "/api/v1/topics", `{"title":"冲突","sourceTopicId":"cafe1234"}`},
	} {
		req := httptest.NewRequest(tc.method, "http://127.0.0.1:3030"+tc.url, strings.NewReader(tc.body))
		req.RemoteAddr = "127.0.0.1:12345"
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusConflict {
			t.Errorf("%s ambiguous prefix got %d, want 409 (%s)", tc.name, rec.Code, rec.Body.String())
		}
	}

	// 5. Multipart attachment upload handles short prefixes regardless of whether topicId precedes or trails file.
	uploadAttachment := func(topicFirst bool, tid string) *httptest.ResponseRecorder {
		var buf bytes.Buffer
		mw := multipart.NewWriter(&buf)
		writeTopic := func() { _ = mw.WriteField("topicId", tid) }
		writeFile := func() {
			fw, _ := mw.CreateFormFile("file", "note.txt")
			_, _ = fw.Write([]byte("hello"))
		}
		if topicFirst {
			writeTopic()
			writeFile()
		} else {
			writeFile()
			writeTopic()
		}
		_ = mw.Close()
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:3030/api/v1/attachments", &buf)
		req.RemoteAddr = "127.0.0.1:12345"
		req.Header.Set("Content-Type", mw.FormDataContentType())
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	for _, topicFirst := range []bool{true, false} {
		rec := uploadAttachment(topicFirst, "0303603c")
		if rec.Code != http.StatusCreated {
			t.Fatalf("POST /api/v1/attachments topicFirst=%v unique prefix got %d %s", topicFirst, rec.Code, rec.Body.String())
		}
		var att map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &att)
		gotURL, _ := att["url"].(string)
		if !strings.HasPrefix(gotURL, "/api/v1/topics/"+legacy.ID+"/attachments/") {
			t.Fatalf("POST /api/v1/attachments topicFirst=%v returned url=%q, want prefix /api/v1/topics/%s/attachments/", topicFirst, gotURL, legacy.ID)
		}
		ambRec := uploadAttachment(topicFirst, "cafe1234")
		if ambRec.Code != http.StatusConflict {
			t.Fatalf("POST /api/v1/attachments topicFirst=%v ambiguous prefix got %d, want 409 (%s)", topicFirst, ambRec.Code, ambRec.Body.String())
		}
	}
}
