package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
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
	st, err := store.Open(filepath.Join(t.TempDir(), "delete-active.db"))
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

	// Create a real workspace directory with a file that must never be touched on topic deletion.
	workspaceDir := t.TempDir()
	keepFile := filepath.Join(workspaceDir, "README.md")
	if err := os.WriteFile(keepFile, []byte("keep me"), 0o644); err != nil {
		t.Fatalf("write workspace file: %v", err)
	}
	proj, err := st.EnsureProject(ctx, "demo", workspaceDir)
	if err != nil {
		t.Fatalf("ensure project: %v", err)
	}

	parent, err := st.CreateTopic(ctx, store.Topic{Title: "活跃父话题", Status: store.TopicWorking}, []string{proj.ID})
	if err != nil {
		t.Fatalf("create parent: %v", err)
	}
	child, err := st.CreateTopic(ctx, store.Topic{
		Title:         "活跃子话题",
		SourceTopicID: parent.ID,
		SpawnDepth:    1,
		ReturnTopicID: parent.ID,
		ReturnAgentID: "claude",
	}, []string{proj.ID})
	if err != nil {
		t.Fatalf("create child: %v", err)
	}
	grandChild, err := st.CreateTopic(ctx, store.Topic{
		Title:         "活跃孙话题",
		SourceTopicID: child.ID,
		SpawnDepth:    2,
	}, []string{proj.ID})
	if err != nil {
		t.Fatalf("create grandchild: %v", err)
	}

	// Attach queued item and pending approval to the active parent topic.
	if _, _, err := st.EnqueueTopicEntry(ctx, store.QueueEntry{
		TopicID:        parent.ID,
		SourceType:     store.QueueSourceUser,
		Content:        "排队中的消息",
		PendingTargets: []string{"claude"},
		Mode:           "execute",
	}); err != nil {
		t.Fatalf("enqueue: %v", err)
	}
	if _, err := st.CreateApproval(ctx, store.Approval{
		TopicID:    parent.ID,
		Kind:       "decision",
		ActionType: "decision",
		Title:      "待拍板事项",
		Status:     "pending",
	}); err != nil {
		t.Fatalf("create approval: %v", err)
	}

	// Subscribe to global SSE events to confirm both topic_deleted and child topic_updated fire.
	subCh, unsub := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer unsub()

	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, ts.URL+"/api/v1/topics/"+parent.ID, nil)
	if err != nil {
		t.Fatalf("new delete request: %v", err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("DELETE active topic: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("DELETE active topic status = %d, want 204", resp.StatusCode)
	}

	if _, err := st.GetTopic(ctx, parent.ID); err != store.ErrNotFound {
		t.Fatalf("expected deleted parent topic to return ErrNotFound, got %v", err)
	}

	// Pending queue and approvals must be cleaned up.
	if _, err := st.GetTopicQueueState(ctx, parent.ID); err != store.ErrNotFound {
		t.Fatalf("expected GetTopicQueueState for deleted topic to return ErrNotFound, got %v", err)
	}
	pending, err := st.ListApprovals(ctx, store.ApprovalFilter{Status: "pending", Limit: 20})
	if err != nil {
		t.Fatalf("ListApprovals: %v", err)
	}
	for _, ap := range pending {
		if ap.TopicID == parent.ID {
			t.Fatalf("expected approvals for deleted topic to cascade-delete, still found %+v", ap)
		}
	}

	// Direct child is cleanly detached as a root topic, and grandchild depth is recomputed.
	gotChild, err := st.GetTopic(ctx, child.ID)
	if err != nil {
		t.Fatalf("get child: %v", err)
	}
	if gotChild.SourceTopicID != "" || gotChild.SpawnDepth != 0 || gotChild.ReturnTopicID != "" || gotChild.ReturnAgentID != "" {
		t.Fatalf("expected child detached cleanly, got source=%q depth=%d returnTopic=%q returnAgent=%q",
			gotChild.SourceTopicID, gotChild.SpawnDepth, gotChild.ReturnTopicID, gotChild.ReturnAgentID)
	}
	gotGrand, err := st.GetTopic(ctx, grandChild.ID)
	if err != nil {
		t.Fatalf("get grandchild: %v", err)
	}
	if gotGrand.SourceTopicID != child.ID || gotGrand.SpawnDepth != 1 {
		t.Fatalf("expected grandchild under child with depth=1, got source=%q depth=%d", gotGrand.SourceTopicID, gotGrand.SpawnDepth)
	}

	// Workspace files remain intact.
	if b, err := os.ReadFile(keepFile); err != nil || string(b) != "keep me" {
		t.Fatalf("workspace file must remain intact after topic deletion: err=%v content=%q", err, string(b))
	}

	// Global broker received topic_deleted for parent and topic_updated for detached child.
	sawDeleted := false
	sawChildUpdated := false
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

func TestDeleteProtectedCompanionDailyTopicRejected(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "delete-companion.db"))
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

	daily, err := st.CreateTopic(ctx, store.Topic{
		Title:       "伙伴日常",
		ExternalKey: store.CompanionTopicExternalKey,
	}, nil)
	if err != nil {
		t.Fatalf("create companion daily topic: %v", err)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, ts.URL+"/api/v1/topics/"+daily.ID, nil)
	if err != nil {
		t.Fatalf("new delete request: %v", err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("DELETE companion topic: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("DELETE companion daily topic status = %d, want 400", resp.StatusCode)
	}
	if _, err := st.GetTopic(ctx, daily.ID); err != nil {
		t.Fatalf("companion daily topic must remain intact after rejected delete: %v", err)
	}
}

func TestListTopicsPaginationAndArchivedCount(t *testing.T) {
	t.Parallel()
	srv, _ := setupIngressTestServer(t)
	h := srv.Handler()
	ctx := context.Background()

	// Seed 7 active topics and 3 archived topics.
	for i := 0; i < 7; i++ {
		if _, err := srv.store.CreateTopic(ctx, store.Topic{
			Title: fmt.Sprintf("Active %02d", i),
		}, nil); err != nil {
			t.Fatalf("create active %d: %v", i, err)
		}
	}
	for i := 0; i < 3; i++ {
		if _, err := srv.store.CreateTopic(ctx, store.Topic{
			Title:    fmt.Sprintf("Archived %02d", i),
			Archived: true,
		}, nil); err != nil {
			t.Fatalf("create archived %d: %v", i, err)
		}
	}

	fetch := func(qs string) (int, []store.Topic, int, string) {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, "/api/v1/topics"+qs, nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			return rec.Code, nil, 0, rec.Body.String()
		}
		var payload struct {
			Topics        []store.Topic `json:"topics"`
			ArchivedCount int           `json:"archivedCount"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
			t.Fatalf("decode %q response: %v body=%s", qs, err, rec.Body.String())
		}
		return rec.Code, payload.Topics, payload.ArchivedCount, rec.Body.String()
	}

	// 1. Default (no limit/offset) stays backward-compatible and returns all active topics + archivedCount.
	code, allActive, archCount, _ := fetch("")
	if code != http.StatusOK || len(allActive) != 7 || archCount != 3 {
		t.Fatalf("default list: code=%d len=%d archivedCount=%d", code, len(allActive), archCount)
	}

	// 2. Paginate active topics across non-divisible page sizes (3 + 3 + 1 + 0).
	var collected []string
	for offset := 0; offset < 12; offset += 3 {
		code, page, cnt, _ := fetch(fmt.Sprintf("?limit=3&offset=%d", offset))
		if code != http.StatusOK || cnt != 3 {
			t.Fatalf("page offset=%d: code=%d archivedCount=%d", offset, code, cnt)
		}
		for _, tp := range page {
			collected = append(collected, tp.ID)
		}
	}
	if len(collected) != len(allActive) {
		t.Fatalf("collected %d topics across pages, want %d", len(collected), len(allActive))
	}
	for i, tp := range allActive {
		if collected[i] != tp.ID {
			t.Fatalf("page order mismatch at %d: got %s want %s", i, collected[i], tp.ID)
		}
	}

	// 3. Limit-only and offset-only queries.
	code, firstTwo, _, _ := fetch("?limit=2")
	if code != http.StatusOK || len(firstTwo) != 2 || firstTwo[0].ID != allActive[0].ID || firstTwo[1].ID != allActive[1].ID {
		t.Fatalf("limit-only mismatch: code=%d got=%v", code, firstTwo)
	}
	code, afterFive, _, _ := fetch("?offset=5")
	if code != http.StatusOK || len(afterFive) != 2 || afterFive[0].ID != allActive[5].ID || afterFive[1].ID != allActive[6].ID {
		t.Fatalf("offset-only mismatch: code=%d got=%v", code, afterFive)
	}

	// 4. archived=only and archived=all with pagination keep accurate archivedCount.
	code, allArchived, archCnt, _ := fetch("?archived=only")
	if code != http.StatusOK || len(allArchived) != 3 || archCnt != 3 {
		t.Fatalf("archived=only full: code=%d len=%d archivedCount=%d", code, len(allArchived), archCnt)
	}
	code, archPage, archCnt, _ := fetch("?archived=only&limit=2&offset=1")
	if code != http.StatusOK || len(archPage) != 2 || archCnt != 3 || archPage[0].ID != allArchived[1].ID || archPage[1].ID != allArchived[2].ID {
		t.Fatalf("archived=only paged: code=%d len=%d archivedCount=%d", code, len(archPage), archCnt)
	}
	code, allCombinedPage, archCnt, _ := fetch("?archived=all&limit=4&offset=0")
	if code != http.StatusOK || len(allCombinedPage) != 4 || archCnt != 3 {
		t.Fatalf("archived=all paged: code=%d len=%d archivedCount=%d", code, len(allCombinedPage), archCnt)
	}

	// 5. Invalid limit/offset parameters must fail cleanly with 400.
	invalidQueries := []string{
		"?limit=0",
		"?limit=-1",
		"?limit=1001",
		"?limit=abc",
		"?limit=1.5",
		"?offset=-1",
		"?offset=xyz",
		"?limit=10&offset=-3",
	}
	for _, qs := range invalidQueries {
		code, _, _, body := fetch(qs)
		if code != http.StatusBadRequest {
			t.Fatalf("query %q: expected 400, got %d body=%s", qs, code, body)
		}
	}
}

func TestTopicAutoArchiveEndpoints(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "server-auto-archive.db")
	st, err := store.Open(dbPath)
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

	ctx := context.Background()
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

	// Backdate oldTopic and pinnedOld to 40 days ago directly in SQLite.
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer rawDB.Close()
	fortyDaysAgo := time.Now().UTC().Add(-40 * 24 * time.Hour).Format(time.RFC3339Nano)
	if _, err := rawDB.Exec(`UPDATE topics SET updated_at = ? WHERE id IN (?, ?)`, fortyDaysAgo, oldTopic.ID, pinnedOld.ID); err != nil {
		t.Fatal(err)
	}

	getPolicy := func() topicAutoArchiveResponse {
		t.Helper()
		resp, err := http.Get(ts.URL + "/api/v1/topics/auto-archive")
		if err != nil || resp.StatusCode != http.StatusOK {
			t.Fatalf("GET auto-archive failed: err=%v status=%v", err, resp.StatusCode)
		}
		defer resp.Body.Close()
		var out topicAutoArchiveResponse
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		return out
	}

	// Default is 120d enabled -> 40d old topic is not eligible yet.
	initial := getPolicy()
	if !initial.Enabled || initial.Days != 120 || initial.EligibleCount != 0 {
		t.Fatalf("unexpected initial policy: %+v", initial)
	}

	// Invalid days -> 400.
	badBody, _ := json.Marshal(map[string]any{"enabled": true, "days": 0})
	badReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/topics/auto-archive", bytes.NewReader(badBody))
	badReq.Header.Set("Content-Type", "application/json")
	badResp, err := http.DefaultClient.Do(badReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid days, got %d", badResp.StatusCode)
	}

	// Update threshold to 30 days -> 1 eligible topic (oldTopic; pinnedOld is exempt).
	putBody, _ := json.Marshal(map[string]any{"enabled": true, "days": 30})
	putReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/topics/auto-archive", bytes.NewReader(putBody))
	putReq.Header.Set("Content-Type", "application/json")
	putResp, err := http.DefaultClient.Do(putReq)
	if err != nil || putResp.StatusCode != http.StatusOK {
		t.Fatalf("PUT auto-archive failed: err=%v status=%v", err, putResp.StatusCode)
	}
	var updatedPolicy topicAutoArchiveResponse
	if err := json.NewDecoder(putResp.Body).Decode(&updatedPolicy); err != nil {
		t.Fatal(err)
	}
	_ = putResp.Body.Close()
	if !updatedPolicy.Enabled || updatedPolicy.Days != 30 || updatedPolicy.EligibleCount != 1 {
		t.Fatalf("unexpected updated policy: %+v", updatedPolicy)
	}

	// Run sweep immediately -> archives oldTopic only.
	runResp, err := http.Post(ts.URL+"/api/v1/topics/auto-archive/run", "application/json", nil)
	if err != nil || runResp.StatusCode != http.StatusOK {
		t.Fatalf("POST auto-archive/run failed: err=%v status=%v", err, runResp.StatusCode)
	}
	var runOut struct {
		ArchivedCount int      `json:"archivedCount"`
		ArchivedIDs   []string `json:"archivedIds"`
		EligibleCount int      `json:"eligibleCount"`
	}
	if err := json.NewDecoder(runResp.Body).Decode(&runOut); err != nil {
		t.Fatal(err)
	}
	_ = runResp.Body.Close()
	if runOut.ArchivedCount != 1 || len(runOut.ArchivedIDs) != 1 || runOut.ArchivedIDs[0] != oldTopic.ID || runOut.EligibleCount != 0 {
		t.Fatalf("unexpected sweep output: %+v", runOut)
	}

	// Verify active list contains pinnedOld and freshTopic, while oldTopic is in archived list.
	active, err := st.ListTopics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(active) != 2 {
		t.Fatalf("expected 2 active topics, got %d", len(active))
	}
	if active[0].ID != pinnedOld.ID && active[1].ID != pinnedOld.ID {
		t.Fatalf("expected pinnedOld in active topics")
	}
	if active[0].ID != freshTopic.ID && active[1].ID != freshTopic.ID {
		t.Fatalf("expected freshTopic in active topics")
	}
	archived, err := st.ListArchivedTopics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(archived) != 1 || archived[0].ID != oldTopic.ID {
		t.Fatalf("expected oldTopic in archived list, got %+v", archived)
	}
}

func TestTopicAutoPinEndpoints(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "auto-pin.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	const topics = "/api/v1/topics"
	const config = topics + "/auto-pin"
	request := func(method, path, body string, status int) []byte {
		t.Helper()
		w := httptest.NewRecorder()
		srv.Handler().ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader(body)))
		if w.Code != status {
			t.Fatalf("%s %s: %d %s", method, path, w.Code, w.Body.String())
		}
		return w.Body.Bytes()
	}
	check := func(method, body string, want bool) {
		t.Helper()
		var cfg map[string]bool
		if err := json.Unmarshal(request(method, config, body, 200), &cfg); err != nil {
			t.Fatal(err)
		}
		if got, ok := cfg["enabled"]; !ok || got != want {
			t.Fatalf("config %v, want enabled=%v", cfg, want)
		}
	}
	create := func(body string, want bool) store.Topic {
		t.Helper()
		var topic store.Topic
		if err := json.Unmarshal(request("POST", topics, body, 201), &topic); err != nil || topic.ID == "" || topic.Pinned != want {
			t.Fatalf("create %s: %+v %v", body, topic, err)
		}
		return topic
	}
	get := func(id string) store.Topic {
		t.Helper()
		topic, err := st.GetTopic(context.Background(), id)
		if err != nil {
			t.Fatal(err)
		}
		return topic
	}
	check("GET", "", false)
	for _, bad := range []string{`{}`, `{"enabled":null}`, `{"enabled":"true"}`, `{`, `{"enabled":true}{}`} {
		request("PUT", config, bad, 400)
	}
	old := create("{}", false)
	a := create(`{"pinned":true}`, true)
	check("PUT", `{"enabled":true}`, true)
	check("GET", "", true)
	b := create("{}", true)
	if b.SortOrder >= a.SortOrder || get(old.ID).Pinned {
		t.Fatal("unexpected order or retroactive pin")
	}
	create(`{"pinned":false}`, false)
	create(fmt.Sprintf(`{"sourceTopicId":%q}`, a.ID), false)
	request("PUT", topics+"/reorder", fmt.Sprintf(`{"topicIds":[%q,%q]}`, a.ID, b.ID), 200)
	c := create("{}", true)
	if c.SortOrder >= get(a.ID).SortOrder || c.SortOrder >= get(b.ID).SortOrder {
		t.Fatal("new topic not first after reorder")
	}
	request("PATCH", topics+"/"+c.ID, `{"pinned":false}`, 200)
	if get(c.ID).Pinned {
		t.Fatal("manual unpin failed")
	}
	check("PUT", `{"enabled":false}`, false)
	create("{}", false)
	if !get(b.ID).Pinned {
		t.Fatal("disabling changed existing pin")
	}
}

func TestRetryAgentHTTPArchivedAndLifecycle(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	var calls atomic.Int32
	mock := runtime.NewMockRunner()
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		n := calls.Add(1)
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: fmt.Sprintf("agent reply #%d", n)})
	}

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID:          "mock-a",
		Name:        "MockA",
		DisplayName: "MockA",
		Adapter:     "mock",
		Available:   true,
	}); err != nil {
		t.Fatalf("create agent: %v", err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{
		Title:       "Retry 归档回归测试",
		LeadAgentID: "mock-a",
	}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	doJSON := func(method, path string, payload any) (int, map[string]any) {
		t.Helper()
		var bodyBytes []byte
		if payload != nil {
			var mErr error
			bodyBytes, mErr = json.Marshal(payload)
			if mErr != nil {
				t.Fatalf("marshal payload: %v", mErr)
			}
		}
		req, err := http.NewRequest(method, ts.URL+path, bytes.NewReader(bodyBytes))
		if err != nil {
			t.Fatalf("new request: %v", err)
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s failed: %v", method, path, err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	// 1. Initial user message triggers agent reply (2 messages total).
	code, _ := doJSON(http.MethodPost, "/api/v1/topics/"+tp.ID+"/messages", map[string]any{
		"content": "你好",
	})
	if code != http.StatusCreated {
		t.Fatalf("post message status=%d want 201", code)
	}
	eng.Wait()
	if got := calls.Load(); got != 1 {
		t.Fatalf("expected 1 call after initial message, got %d", got)
	}

	// 2. Archive topic via archive-subtree (exact repro path from #246).
	code, _ = doJSON(http.MethodPost, "/api/v1/topics/"+tp.ID+"/archive-subtree", map[string]any{})
	if code != http.StatusOK {
		t.Fatalf("archive-subtree status=%d want 200", code)
	}

	// 3. Retry on archived topic must return 400 and must NOT execute agent or create messages.
	code, out := doJSON(http.MethodPost, "/api/v1/topics/"+tp.ID+"/retry", map[string]any{
		"agentId": "mock-a",
	})
	if code != http.StatusBadRequest {
		t.Fatalf("archived retry status=%d want 400, body=%v", code, out)
	}
	errMsg, _ := out["error"].(string)
	if !strings.Contains(errMsg, "已归档") {
		t.Fatalf("expected archived error message, got %q", errMsg)
	}
	eng.Wait()

	if got := calls.Load(); got != 1 {
		t.Fatalf("archived retry must not invoke runner, got %d calls", got)
	}
	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
	if len(msgs) != 2 {
		t.Fatalf("archived retry must not append messages, got %d", len(msgs))
	}
	gotTopic, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatalf("GetTopic: %v", err)
	}
	if !gotTopic.Archived {
		t.Fatalf("topic must remain archived after rejected retry")
	}

	// 4. Missing topic returns 404.
	code, out = doJSON(http.MethodPost, "/api/v1/topics/nonexistent-topic/retry", map[string]any{
		"agentId": "mock-a",
	})
	if code != http.StatusNotFound {
		t.Fatalf("missing topic retry status=%d want 404, body=%v", code, out)
	}

	// 5. Unarchive topic via PATCH, verify unknown agent returns 400 and valid retry succeeds.
	code, out = doJSON(http.MethodPatch, "/api/v1/topics/"+tp.ID, map[string]any{
		"archived": false,
	})
	if code != http.StatusOK {
		t.Fatalf("unarchive status=%d want 200, body=%v", code, out)
	}

	code, out = doJSON(http.MethodPost, "/api/v1/topics/"+tp.ID+"/retry", map[string]any{
		"agentId": "unknown-agent",
	})
	if code != http.StatusBadRequest {
		t.Fatalf("unknown agent retry status=%d want 400, body=%v", code, out)
	}

	code, out = doJSON(http.MethodPost, "/api/v1/topics/"+tp.ID+"/retry", map[string]any{
		"agentId": "mock-a",
	})
	if code != http.StatusOK || out["ok"] != true {
		t.Fatalf("unarchived retry status=%d body=%v want 200 {ok:true}", code, out)
	}
	eng.Wait()

	if got := calls.Load(); got != 2 {
		t.Fatalf("expected 2 calls after unarchived retry, got %d", got)
	}
	msgs, err = st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatalf("ListMessages after retry: %v", err)
	}
	if len(msgs) != 3 {
		t.Fatalf("expected 3 messages after unarchived retry, got %d", len(msgs))
	}
	if last := msgs[len(msgs)-1]; last.Status != store.StatusComplete || !strings.Contains(last.Content, "agent reply #2") {
		t.Fatalf("unexpected retry reply: %+v", last)
	}
	gotTopic, err = st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatalf("GetTopic after retry: %v", err)
	}
	if gotTopic.Archived {
		t.Fatalf("topic should stay active after unarchived retry")
	}
}
