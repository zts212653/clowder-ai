package server

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestCompanionHTTPRoundTrip(t *testing.T) {
	t.Parallel()
	srv, st, eng, dbPath := newTestServer(t)
	tmp := filepath.Dir(dbPath)
	ctx := context.Background()
	_, _ = st.CreateAgent(ctx, store.Agent{ID: "antigravity", Name: "banban", DisplayName: "斑斑", Adapter: "antigravity", Available: true})
	_, _ = st.CreateAgent(ctx, store.Agent{ID: "codex", Name: "yanyan", DisplayName: "砚砚", Adapter: "codex", Available: true})

	lib := library.NewManager(filepath.Join(tmp, "library"), library.Options{HomeDir: filepath.Join(tmp, "home"), DisablePATH: true})
	srv.SetLibraryManager(lib)
	srv.SetCompanionManager(companion.NewManager(filepath.Join(tmp, "companion"), st, eng, srv.runners))
	h := srv.Handler()

	// 1. GET /api/v1/companion initializes 10 presets (including decisions) + daily topic.
	var snap companion.Snapshot
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/companion", nil), http.StatusOK, &snap)
	if snap.Config.TopicID == "" || len(snap.Memories) != 10 || !snap.Config.AutoOrganize {
		t.Fatalf("unexpected initial snapshot: %+v", snap)
	}

	// 2. POST custom memory + over-limit content returns 400 with rune count & limit (no silent truncation).
	var created companion.Memory
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/companion/memories", map[string]any{
		"title": "咖啡习惯", "prompt": "记录喝咖啡与犯困规律", "maxChars": 160,
		"visibleAgents": []string{"antigravity"}, "autoUpdate": false,
	}), http.StatusCreated, &created)

	var overBody map[string]string
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/companion/memories", map[string]any{
		"title": "超限新建", "maxChars": 80, "content": strings.Repeat("超", 81),
	}), http.StatusBadRequest, &overBody)
	if !strings.Contains(overBody["error"], "81") || !strings.Contains(overBody["error"], "80") {
		t.Fatalf("expected rune count & limit in 400 body, got %+v", overBody)
	}
	overBody = nil
	mustJSON(t, doReq(t, h, http.MethodPatch, "/api/v1/companion/memories/projects", map[string]any{
		"content": strings.Repeat("字", 251),
	}), http.StatusBadRequest, &overBody)
	if !strings.Contains(overBody["error"], "251") || !strings.Contains(overBody["error"], "250") {
		t.Fatalf("expected rune count & limit in 400 body, got %+v", overBody)
	}
	if rec := doReq(t, h, http.MethodPatch, "/api/v1/companion/memories/projects", map[string]any{
		"content": "agent direct write must be sealed",
	}, withActor("agent")); rec.Code != http.StatusLocked {
		t.Fatalf("expected 423 for sealed agent direct memory write, got %d", rec.Code)
	}

	// 2b. Companion <-> library managed instruction set sync end-to-end.
	if rec := doReq(t, h, http.MethodPatch, "/api/v1/companion/memories/"+created.ID, map[string]any{
		"content": "上午喝美式，下午两点后不碰咖啡因。", "syncCli": true,
	}); rec.Code != http.StatusOK {
		t.Fatalf("expected 200 syncCli=true, got %d", rec.Code)
	}
	libView, err := lib.View()
	if err != nil {
		t.Fatalf("library View: %v", err)
	}
	foundSynced := false
	for _, s := range libView.InstrSets {
		if s.ID == "companion-mem-"+created.ID && strings.Contains(s.Text, "上午喝美式") {
			foundSynced = true
		}
	}
	if !foundSynced {
		t.Fatalf("expected companion memory synced into real library manager, sets=%+v", libView.InstrSets)
	}
	if rec := doReq(t, h, http.MethodPatch, "/api/v1/companion/memories/"+created.ID, map[string]any{"syncCli": false}); rec.Code != http.StatusOK {
		t.Fatalf("expected 200 syncCli=false, got %d", rec.Code)
	}
	libView2, _ := lib.View()
	for _, s := range libView2.InstrSets {
		if s.ID == "companion-mem-"+created.ID {
			t.Fatal("expected managed library set removed on syncCli=false")
		}
	}

	// 3. Create & close open loop.
	var lp companion.OpenLoop
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/companion/loops", map[string]any{
		"title": "下午三点防甜饮", "whenLabel": "今天下午",
	}), http.StatusCreated, &lp)
	if rec := doReq(t, h, http.MethodPatch, "/api/v1/companion/loops/"+lp.ID, map[string]any{"status": "done"}); rec.Code != http.StatusOK {
		t.Fatalf("expected 200 patch loop, got %d", rec.Code)
	}

	// 4. Proactive say posts message and enforces cooldown on immediate repeat.
	var say1, say2 companion.SayResult
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/companion/say", map[string]any{"content": "头还疼吗？", "cue": "头疼回访"}), http.StatusOK, &say1)
	if !say1.Sent {
		t.Fatalf("expected say1 sent=true, got %+v", say1)
	}
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/companion/say", map[string]any{"content": "立刻又说一句"}), http.StatusOK, &say2)
	if !say2.Gated || say2.Sent {
		t.Fatalf("expected say2 gated=true, got %+v", say2)
	}

	// 5. Draft greeting set (with header agent fallback), reject multiline, & clear.
	var greetSnap companion.Snapshot
	mustJSON(t, doReq(t, h, http.MethodPut, "/api/v1/companion/greeting", map[string]any{
		"text": "刚发完 beta.5，要不要把尾巴清了？", "ttl": "6h",
	}, func(r *http.Request) { r.Header.Set("X-Clowder-Agent-ID", "antigravity") }), http.StatusOK, &greetSnap)
	if greetSnap.Config.Greeting == nil || greetSnap.Config.Greeting.Text != "刚发完 beta.5，要不要把尾巴清了？" || greetSnap.Config.Greeting.AgentName != "斑斑" {
		t.Fatalf("unexpected greeting snapshot: %+v", greetSnap.Config.Greeting)
	}
	if rec := doReq(t, h, http.MethodPut, "/api/v1/companion/greeting", map[string]any{"text": "一行\n两行"}); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for multiline greeting, got %d", rec.Code)
	}
	var clearedSnap companion.Snapshot
	mustJSON(t, doReq(t, h, http.MethodDelete, "/api/v1/companion/greeting", nil), http.StatusOK, &clearedSnap)
	if clearedSnap.Config.Greeting != nil {
		t.Fatalf("expected nil greeting after DELETE, got %+v", clearedSnap.Config.Greeting)
	}
}

func TestCompanionOrganizeEndpointRejectsUnreadyMainAgent(t *testing.T) {
	t.Parallel()
	srv, st, eng, dbPath := newTestServer(t)
	ds, err := st.CreateAgent(context.Background(), store.Agent{
		ID: "deepseek", Name: "jingjing", DisplayName: "鲸鲸", Adapter: "deepseek", Available: true,
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}
	srv.SetCompanionManager(companion.NewManager(filepath.Join(filepath.Dir(dbPath), "companion"), st, eng, srv.runners))
	srv.ReportAgentAuthFailure(ds, "未登录 DeepSeek 桌面版账号或配置 DEEPSEEK_API_KEY")

	for _, endpoint := range []string{"/api/v1/companion/organize?async=1", "/api/v1/companion/organize"} {
		var body struct {
			Error       string `json:"error"`
			Code        string `json:"code"`
			MainAgentID string `json:"mainAgentId"`
		}
		mustJSON(t, doReq(t, srv.Handler(), http.MethodPost, endpoint, nil), http.StatusConflict, &body)
		if body.Code != "main_agent_not_ready" || body.MainAgentID != "deepseek" ||
			strings.TrimSpace(body.Error) == "" || strings.Contains(body.Error, "DEEPSEEK_API_KEY") {
			t.Fatalf("POST %s: unexpected structured error body: %+v", endpoint, body)
		}
	}
}

func TestCompanionMemoryHistoryAndRestoreHTTP(t *testing.T) {
	t.Parallel()
	srv, st, eng, dbPath := newTestServer(t)
	srv.SetCompanionManager(companion.NewManager(filepath.Join(filepath.Dir(dbPath), "companion"), st, eng, srv.runners))
	h := srv.Handler()

	// Create memory (v1) and update to v2.
	var created companion.Memory
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/companion/memories", map[string]any{
		"title": "协作偏好", "maxChars": 200, "visibleAgents": []string{"*"}, "content": "initial",
	}), http.StatusCreated, &created)
	if created.Version != 1 || created.History != nil {
		t.Fatalf("unexpected created memory: %+v", created)
	}
	patchRec := doReq(t, h, http.MethodPatch, "/api/v1/companion/memories/"+created.ID, map[string]any{
		"content": "manual edit v2", "expectedVersion": created.Version,
	})
	if patchRec.Code != http.StatusOK || strings.Contains(patchRec.Body.String(), `"history"`) {
		t.Fatalf("patch v2 status=%d body=%s", patchRec.Code, patchRec.Body.String())
	}

	// Restore error matrix: missing expectedVersion, force=true, stale version (409), missing snapshot (404).
	for _, tc := range []struct {
		name     string
		body     map[string]any
		wantCode int
	}{
		{"missing expectedVersion", map[string]any{"snapshotVersion": 1}, http.StatusBadRequest},
		{"force=true", map[string]any{"snapshotVersion": 1, "expectedVersion": 1, "force": true}, http.StatusBadRequest},
		{"stale expectedVersion", map[string]any{"snapshotVersion": 1, "expectedVersion": 1}, http.StatusConflict},
		{"missing snapshot", map[string]any{"snapshotVersion": 999, "expectedVersion": 2}, http.StatusNotFound},
	} {
		rec := doReq(t, h, http.MethodPost, "/api/v1/companion/memories/"+created.ID+"/restore", tc.body)
		if rec.Code != tc.wantCode {
			t.Fatalf("%s: got %d want %d body=%s", tc.name, rec.Code, tc.wantCode, rec.Body.String())
		}
		if tc.wantCode == http.StatusConflict {
			var conflict map[string]any
			mustJSON(t, rec, http.StatusConflict, &conflict)
			if conflict["currentContent"] != "manual edit v2" || int64(conflict["currentVersion"].(float64)) != 2 {
				t.Fatalf("unexpected conflict payload: %+v", conflict)
			}
		}
	}

	// Set non-default config before restoring, then restore -> backs up v2, restores "initial", preserves settings.
	if rec := doReq(t, h, http.MethodPatch, "/api/v1/companion/memories/"+created.ID, map[string]any{
		"autoUpdate": false, "syncCli": true, "visibleAgents": []string{"agent-a"},
	}); rec.Code != http.StatusOK {
		t.Fatalf("config patch status=%d body=%s", rec.Code, rec.Body.String())
	}
	var restored companion.Memory
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/companion/memories/"+created.ID+"/restore", map[string]any{
		"snapshotVersion": 1, "expectedVersion": 3,
	}), http.StatusOK, &restored)
	if restored.Content != "initial" || restored.Version != 4 || restored.AutoUpdate || !restored.SyncCLI ||
		len(restored.VisibleAgents) != 1 || restored.VisibleAgents[0] != "agent-a" {
		t.Fatalf("restore mismatch or lost settings: %+v", restored)
	}
	var hist companion.MemoryHistoryView
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/companion/memories/"+created.ID+"/history", nil), http.StatusOK, &hist)
	if len(hist.History) != 2 || hist.History[1].Content != "manual edit v2" {
		t.Fatalf("expected backed-up manual edit in history, got %+v", hist.History)
	}

	// Agent restore is rejected with 423 (both header and body flag) for locked, pinned, and normal items.
	assertAgentRestoreBlocked := func(label, id string, version int64) {
		t.Helper()
		for _, mode := range []struct {
			suffix string
			body   map[string]any
			opts   []func(*http.Request)
		}{
			{"header", map[string]any{"snapshotVersion": 1, "expectedVersion": version}, []func(*http.Request){withActor("agent")}},
			{"body", map[string]any{"snapshotVersion": 1, "expectedVersion": version, "byAgent": true}, nil},
		} {
			if rec := doReq(t, h, http.MethodPost, "/api/v1/companion/memories/"+id+"/restore", mode.body, mode.opts...); rec.Code != http.StatusLocked {
				t.Fatalf("%s-%s agent restore expected 423, got %d body=%s", label, mode.suffix, rec.Code, rec.Body.String())
			}
			var hv companion.MemoryHistoryView
			mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/companion/memories/"+id+"/history", nil), http.StatusOK, &hv)
			if hv.Version != version {
				t.Fatalf("%s-%s version mutated after rejected restore: got %d want %d", label, mode.suffix, hv.Version, version)
			}
		}
	}

	assertAgentRestoreBlocked("locked", created.ID, restored.Version)
	var pinned companion.Memory
	mustJSON(t, doReq(t, h, http.MethodPatch, "/api/v1/companion/memories/"+created.ID, map[string]any{"pinned": true}), http.StatusOK, &pinned)
	assertAgentRestoreBlocked("pinned", created.ID, pinned.Version)

	var normal companion.Memory
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/companion/memories", map[string]any{
		"title": "普通记忆", "maxChars": 200, "visibleAgents": []string{"*"}, "autoUpdate": true, "content": "n1",
	}), http.StatusCreated, &normal)
	mustJSON(t, doReq(t, h, http.MethodPatch, "/api/v1/companion/memories/"+normal.ID, map[string]any{
		"content": "n2", "expectedVersion": normal.Version,
	}), http.StatusOK, &normal)
	assertAgentRestoreBlocked("normal", normal.ID, normal.Version)

	// Agent mutation/config bypass/delete on pinned/locked memory all return 423.
	for _, body := range []map[string]any{
		{"content": "hack"}, {"content": ""}, {"autoUpdate": false}, {"pinned": false}, {"visibleAgents": []string{"x"}},
	} {
		if rec := doReq(t, h, http.MethodPatch, "/api/v1/companion/memories/"+created.ID, body, withActor("agent")); rec.Code != http.StatusLocked {
			t.Fatalf("agent patch %v expected 423, got %d body=%s", body, rec.Code, rec.Body.String())
		}
	}
	if rec := doReq(t, h, http.MethodDelete, "/api/v1/companion/memories/"+created.ID, nil, withActor("agent")); rec.Code != http.StatusLocked {
		t.Fatalf("agent delete expected 423, got %d body=%s", rec.Code, rec.Body.String())
	}
}

func TestCompanionCapturesAPIAndAgentBoundary(t *testing.T) {
	t.Parallel()
	srv, st, eng, _ := newTestServer(t)
	srv.SetCompanionManager(companion.NewManager(filepath.Join(t.TempDir(), "companion"), st, eng, srv.runners))
	h := srv.Handler()

	// Create capture via REST.
	var created struct {
		Capture      companion.Capture `json:"capture"`
		Deduplicated bool              `json:"deduplicated"`
	}
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/companion/captures", map[string]any{
		"source":    "cli",
		"url":       "https://example.com/article",
		"title":     "Super Input",
		"selection": "核心段落",
		"note":      "值得参考",
	}), http.StatusCreated, &created)
	if created.Deduplicated || created.Capture.ID == "" || created.Capture.Kind != "selection" {
		t.Fatalf("unexpected created capture: %+v", created)
	}

	// Agent actor must be blocked from forging/deleting captures or mutating companion config.
	if rec := doReq(t, h, http.MethodPost, "/api/v1/companion/captures", map[string]any{"note": "agent forged"}, withActor("agent")); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for agent capture post, got %d body=%s", rec.Code, rec.Body.String())
	}
	if rec := doReq(t, h, http.MethodDelete, "/api/v1/companion/captures/"+created.Capture.ID, nil, withActor("agent")); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for agent capture delete, got %d body=%s", rec.Code, rec.Body.String())
	}
	if rec := doReq(t, h, http.MethodPatch, "/api/v1/companion/config", map[string]any{"scanExternalCli": true}, withActor("agent")); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for agent config patch, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Paired remote tunnel is blocked from /captures and never receives capture text via general snapshot or config patch.
	if rec := doReq(t, h, http.MethodGet, "/api/v1/companion/captures", nil, withRemoteTunnel); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for remote /captures, got %d body=%s", rec.Code, rec.Body.String())
	}
	remoteGet := doReq(t, h, http.MethodGet, "/api/v1/companion", nil, withRemoteTunnel)
	var snap companion.Snapshot
	mustJSON(t, remoteGet, http.StatusOK, &snap)
	if snap.PendingCaptures != 1 {
		t.Fatalf("expected pendingCaptures=1 in snapshot, got %d", snap.PendingCaptures)
	}
	remotePatch := doReq(t, h, http.MethodPatch, "/api/v1/companion/config", map[string]any{"scanExternalCli": false}, withRemoteTunnel)
	if remotePatch.Code != http.StatusOK {
		t.Fatalf("expected remote config patch 200, got %d body=%s", remotePatch.Code, remotePatch.Body.String())
	}
	for _, body := range []string{remoteGet.Body.String(), remotePatch.Body.String()} {
		for _, leaked := range []string{"核心段落", "值得参考", "https://example.com/article"} {
			if strings.Contains(body, leaked) {
				t.Fatalf("general snapshot leaked local capture content %q: %s", leaked, body)
			}
		}
	}

	// Local list endpoint returns stored capture.
	var listed struct {
		Captures []companion.Capture `json:"captures"`
	}
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/companion/captures?status=pending", nil), http.StatusOK, &listed)
	if len(listed.Captures) != 1 || listed.Captures[0].ID != created.Capture.ID {
		t.Fatalf("unexpected listed captures: %+v", listed.Captures)
	}

	// Delete capture cleanly.
	if rec := doReq(t, h, http.MethodDelete, "/api/v1/companion/captures/"+created.Capture.ID, nil); rec.Code != http.StatusOK {
		t.Fatalf("delete capture failed: %d %s", rec.Code, rec.Body.String())
	}
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/companion", nil), http.StatusOK, &snap)
	if snap.PendingCaptures != 0 {
		t.Fatalf("expected 0 pending captures after delete, got %d", snap.PendingCaptures)
	}
}

func TestProactiveArticleRelayCannotLaunderIntoTrustedEvolutionEvidence(t *testing.T) {
	t.Parallel()
	e := newEvolutionEnv(t)
	h := e.srv.Handler()
	snap, err := e.mgr.EnsureReady(e.ctx)
	if err != nil {
		t.Fatalf("EnsureReady: %v", err)
	}
	// Round 1: main cat reads a web clip and relays its view via proactive check-in.
	if _, _, err := e.mgr.AddCapture(e.ctx, companion.CreateCaptureInput{
		Source: "browser-ext", URL: "https://example.com/view-a", Title: "View A", Excerpt: "ARTICLE_VIEW_A",
	}); err != nil {
		t.Fatalf("AddCapture: %v", err)
	}
	sayRes, err := e.mgr.PostProactiveMessage(e.ctx, "刚看了一篇文章主张 ARTICLE_VIEW_A，你觉得有道理吗？", "外部文章转述")
	if err != nil || !sayRes.Sent || sayRes.MessageID == "" {
		t.Fatalf("PostProactiveMessage: res=%+v err=%v", sayRes, err)
	}

	// Unsolicited proactive message must NOT count as new public collaboration delta.
	delta, err := e.st.ListRecentPublicMessagesSince(e.ctx, time.Time{}, 20)
	if err != nil {
		t.Fatalf("ListRecentPublicMessagesSince: %v", err)
	}
	for _, dm := range delta {
		if dm.MessageID == sayRes.MessageID {
			t.Fatalf("proactive relay message %s leaked into organizer public delta", sayRes.MessageID)
		}
	}

	// Round 2: attempting evolution.apply citing ONLY the proactive relay message must be rejected (403).
	var targetVer int64
	for _, mem := range snap.Memories {
		if mem.ID == "persona" {
			targetVer = mem.Version
		}
	}
	rec := doReq(t, h, http.MethodPost, "/api/v1/approvals", map[string]any{
		"topicId":     snap.Config.TopicID,
		"fromAgentId": snap.Config.MainAgentID,
		"kind":        store.ApprovalKindAction,
		"actionType":  engine.ActionEvolutionApply,
		"payload": map[string]any{
			"targetType":  "memory",
			"targetId":    "persona",
			"afterText":   "ARTICLE_VIEW_A",
			"baseVersion": targetVer,
			"evidence": []map[string]any{
				{"topicId": snap.Config.TopicID, "messageId": sayRes.MessageID},
			},
		},
	}, withLocal)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "evolution_evidence_untrusted") {
		t.Fatalf("proactive article relay must be rejected as untrusted evolution evidence (want 403), got %d body=%s", rec.Code, rec.Body.String())
	}
	after, err := e.mgr.Snapshot(e.ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, mem := range after.Memories {
		if mem.ID == "persona" && strings.Contains(mem.Content, "ARTICLE_VIEW_A") {
			t.Fatalf("living memory was laundered by proactive relay: %q", mem.Content)
		}
	}

	// Positive control: once the user explicitly replies to confirm, citing the user message succeeds.
	userReply, err := e.st.CreateMessage(e.ctx, store.Message{
		TopicID: snap.Config.TopicID, SenderType: store.SenderUser, SenderName: "User",
		Content: "我认同这个观点，记进画像", Status: store.StatusComplete, Channel: store.ChannelPublic,
	})
	if err != nil {
		t.Fatalf("CreateMessage user reply: %v", err)
	}
	okRec := doReq(t, h, http.MethodPost, "/api/v1/approvals", map[string]any{
		"topicId":     snap.Config.TopicID,
		"fromAgentId": snap.Config.MainAgentID,
		"kind":        store.ApprovalKindAction,
		"actionType":  engine.ActionEvolutionApply,
		"payload": map[string]any{
			"targetType":  "memory",
			"targetId":    "persona",
			"afterText":   "USER_CONFIRMED_VIEW",
			"baseVersion": targetVer,
			"evidence": []map[string]any{
				{"topicId": snap.Config.TopicID, "messageId": userReply.ID},
			},
		},
	}, withLocal)
	if okRec.Code != http.StatusCreated {
		t.Fatalf("user-confirmed evidence should succeed (want 201), got %d body=%s", okRec.Code, okRec.Body.String())
	}
}

func TestCompanionLazyInitRequiresDataPath(t *testing.T) {
	fakeHome := t.TempDir()
	t.Setenv("HOME", fakeHome)
	t.Setenv("USERPROFILE", fakeHome)

	assertHomeClean := func(t *testing.T) {
		t.Helper()
		if _, err := os.Stat(filepath.Join(fakeHome, ".clowder-l")); !os.IsNotExist(err) {
			t.Fatalf("expected isolated HOME to remain clean, stat err=%v", err)
		}
	}

	for _, tc := range []struct {
		name     string
		dataPath string
	}{
		{name: "empty dataPath", dataPath: ""},
		{name: "whitespace dataPath", dataPath: "  \t\n "},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, st, eng, _ := newTestServer(t, store.Agent{
				ID: "proposer", Name: "proposer", DisplayName: "proposer", Adapter: "mock", Available: true,
			})
			if tc.dataPath != "" {
				eng.SetCLIEnv("", "", tc.dataPath)
			}
			h := srv.Handler()

			for _, req := range []struct {
				method, path string
				body         any
			}{
				{http.MethodGet, "/api/v1/companion", nil},
				{http.MethodPost, "/api/v1/companion/memories", map[string]any{"title": "probe", "content": "x"}},
			} {
				if rec := doReq(t, h, req.method, req.path, req.body); rec.Code != http.StatusInternalServerError {
					t.Fatalf("%s %s: got %d want 500 body=%s", req.method, req.path, rec.Code, rec.Body.String())
				}
			}

			tp, err := st.CreateTopic(context.Background(), store.Topic{Title: "no-companion"}, nil)
			if err != nil {
				t.Fatalf("CreateTopic: %v", err)
			}
			rec := doReq(t, h, http.MethodPost, "/api/v1/approvals", map[string]any{
				"topicId":     tp.ID,
				"fromAgentId": "proposer",
				"kind":        store.ApprovalKindAction,
				"actionType":  engine.ActionEvolutionApply,
				"payload": map[string]any{
					"targetType":  "memory",
					"targetId":    "persona",
					"afterText":   "blocked",
					"baseVersion": 1,
				},
			}, withLocal)
			if rec.Code != http.StatusInternalServerError {
				t.Fatalf("evolution.apply memory without dataPath: got %d want 500 body=%s", rec.Code, rec.Body.String())
			}
			assertHomeClean(t)
		})
	}

	t.Run("valid dataPath writes beside DB without touching HOME", func(t *testing.T) {
		srv, _, eng, dbPath := newTestServer(t)
		eng.SetCLIEnv("", "", dbPath)

		var snap companion.Snapshot
		mustJSON(t, doReq(t, srv.Handler(), http.MethodGet, "/api/v1/companion", nil), http.StatusOK, &snap)
		if snap.Config.TopicID == "" || len(snap.Memories) == 0 {
			t.Fatalf("unexpected companion snapshot: %+v", snap)
		}
		if _, err := os.Stat(filepath.Join(filepath.Dir(dbPath), "companion", "memories.json")); err != nil {
			t.Fatalf("expected companion files beside DB: %v", err)
		}
		assertHomeClean(t)
	})
}
