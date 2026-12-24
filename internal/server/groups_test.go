package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupGroupServerNode(t *testing.T, relayURL, catID, catName string) (*Server, *store.Store, *relay.Manager, *friends.GroupManager) {
	t.Helper()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	eng.SetCLIEnv("", "", dbPath)
	srv := New(st, eng, reg)
	if _, err := st.CreateAgent(context.Background(), store.Agent{
		ID:        catID,
		Name:      catName,
		Adapter:   "mock",
		Available: true,
	}); err != nil {
		if _, gerr := st.GetAgent(context.Background(), catID); gerr != nil {
			t.Fatal(err)
		}
	}

	rm, err := relay.NewManager(filepath.Join(dir, "relay.json"), srv.Handler(), "test")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := rm.UpdateConfig(nil, &relayURL, nil, nil); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		rm.Close()
		_ = srv.Close()
	})
	srv.SetRelayManager(rm)

	gm := friends.NewGroupManager(st, rm, dbPath+".attachments")
	srv.SetGroupsManager(gm)
	return srv, st, rm, gm
}

func seedTrustedFriendOnServer(t *testing.T, srv *Server, st *store.Store, rm, peerRM *relay.Manager, peerName string) {
	t.Helper()
	cfgPath := filepath.Join(t.TempDir(), "friends.json")
	state := friends.FileState{
		Friends: []friends.Friend{{
			DeviceID: peerRM.Identity().DeviceID(),
			SignPub:  relay.B64U(peerRM.Identity().PublicBytes()),
			Name:     peerName,
		}},
	}
	raw, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cfgPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	fm, err := friends.NewManager(cfgPath, rm, st.ListAgents)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(fm.Close)
	srv.SetFriendsManager(fm)
}

func TestServerCatGroupsHTTPAndEncryptedFileFlow(t *testing.T) {
	t.Parallel()

	hub := relay.NewHub("", nil, "test-hub")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	srvA, stA, rmA, gmA := setupGroupServerNode(t, hubSrv.URL, "banban", "斑斑·丰")
	srvB, stB, rmB, gmB := setupGroupServerNode(t, hubSrv.URL, "xiaoju", "小橘")

	// Register A as a trusted friend on B (with pinned SignPub) so B accepts A's sealed invite.
	aDevID := rmA.Identity().DeviceID()
	aPub := relay.B64U(rmA.Identity().PublicBytes())
	gmB.SetFriendSignPubProvider(func(deviceID string) (string, bool) {
		if deviceID == aDevID {
			return aPub, true
		}
		return "", false
	})
	// Wire B's friend check via a real friends.Manager or provider override.
	fmB, err := friends.NewManager(filepath.Join(t.TempDir(), "friends.json"), rmB, stB.ListAgents)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(fmB.Close)
	srvB.SetFriendsManager(fmB)
	gmB.SetProviders(
		func(ctx context.Context) (string, string, []store.CatGroupCat, error) {
			return "老王", "", []store.CatGroupCat{{ID: "xiaoju", Name: "小橘"}}, nil
		},
		func(deviceID string) bool { return deviceID == aDevID },
		func(ctx context.Context, groupID, name string) (store.Topic, error) {
			return srvB.engine.EnsureGroupTopic(ctx, groupID, name)
		},
		func(ctx context.Context, topicID, name string) error { return nil },
		func(ctx context.Context, topicID string) error { return stB.DeleteTopic(ctx, topicID) },
		func(ctx context.Context, ev friends.IncomingMessageEvent) error {
			return srvB.handleIncomingGroupMessage(ctx, gmB, ev)
		},
	)
	gmB.SetFriendSignPubProvider(func(deviceID string) (string, bool) {
		if deviceID == aDevID {
			return aPub, true
		}
		return "", false
	})

	// 1. A creates group via HTTP API.
	rec := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/groups", strings.NewReader(`{"name":"后端联调群"}`)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("create group status=%d body=%s", rec.Code, rec.Body.String())
	}
	var created friends.GroupView
	if err := json.NewDecoder(rec.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}
	if created.TopicID == "" || created.Name != "后端联调群" {
		t.Fatalf("unexpected created group: %+v", created)
	}

	// 2. Invite B directly via manager (sealed invite) and sync B via HTTP.
	if err := gmA.InviteMember(context.Background(), created.ID, friends.InviteTarget{
		DeviceID:    rmB.Identity().DeviceID(),
		SignPub:     relay.B64U(rmB.Identity().PublicBytes()),
		DisplayName: "老王",
		Cats:        []store.CatGroupCat{{ID: "xiaoju", Name: "小橘"}},
	}); err != nil {
		t.Fatal(err)
	}

	// 3. A sends a CLI message with an encrypted file attachment.
	tmpFile := filepath.Join(t.TempDir(), "patch.diff")
	wantBytes := []byte("diff --git a/hub.go b/hub.go\n+retry()\n")
	if err := os.WriteFile(tmpFile, wantBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	sendBody, _ := json.Marshal(map[string]any{
		"text":      "这份 diff 帮忙看看",
		"filePaths": []string{tmpFile},
	})
	recSend := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recSend, httptest.NewRequest(http.MethodPost, "/api/v1/groups/"+created.ID+"/messages", bytes.NewReader(sendBody)))
	if recSend.Code != http.StatusCreated {
		t.Fatalf("send group msg status=%d body=%s", recSend.Code, recSend.Body.String())
	}

	// 4. B syncs via HTTP, receives message + lazy file attachment, and downloads decrypted bytes via HTTP.
	recSync := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recSync, httptest.NewRequest(http.MethodPost, "/api/v1/groups/sync", strings.NewReader("{}")))
	if recSync.Code != http.StatusOK {
		t.Fatalf("sync B status=%d body=%s", recSync.Code, recSync.Body.String())
	}
	snapB := gmB.Snapshot(context.Background())
	if len(snapB.Groups) != 1 || snapB.Groups[0].TopicID == "" {
		t.Fatalf("expected B to join group with topic, got %+v", snapB.Groups)
	}
	msgsB, err := stB.ListMessages(context.Background(), snapB.Groups[0].TopicID, 0)
	if err != nil {
		t.Fatal(err)
	}
	var fileURL string
	for _, m := range msgsB {
		if len(m.Attachments) > 0 {
			fileURL = m.Attachments[0].URL
		}
	}
	if fileURL == "" {
		t.Fatalf("expected lazy file attachment on B timeline, msgs=%+v", msgsB)
	}
	recFile := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recFile, httptest.NewRequest(http.MethodGet, fileURL, nil))
	if recFile.Code != http.StatusOK || !bytes.Equal(recFile.Body.Bytes(), wantBytes) {
		t.Fatalf("GET group file status=%d got=%q want=%q", recFile.Code, recFile.Body.String(), string(wantBytes))
	}

	// 5. Verify A's topic has the sent message too.
	msgsA, _ := stA.ListMessages(context.Background(), created.TopicID, 0)
	if len(msgsA) == 0 {
		t.Fatalf("expected message recorded in A topic")
	}
}

func TestServerCatGroupCatCafeAliasWakeAndPreview(t *testing.T) {
	t.Parallel()

	hub := relay.NewHub("", nil, "test-hub")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	srv, st, _, _ := setupGroupServerNode(t, hubSrv.URL, "antigravity", "Antigravity")
	ctx := context.Background()
	if _, err := st.UpdateAgent(ctx, store.Agent{
		ID:          "antigravity",
		Name:        "Antigravity",
		DisplayName: "Antigravity",
		Adapter:     "antigravity",
		CustomName:  false,
		Available:   true,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID:          "codex",
		Name:        "Codex",
		DisplayName: "Codex",
		Adapter:     "codex",
		CustomName:  false,
		Available:   true,
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.SetUIStyle(ctx, store.UIStyleCatCafe); err != nil {
		t.Fatal(err)
	}
	if err := st.SetLocalePref(ctx, i18n.PrefZhCN); err != nil {
		t.Fatal(err)
	}

	// Create group bringing only antigravity (which resolves to "斑斑" in catcafe zh-CN).
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/groups", strings.NewReader(`{"name":"猫猫观察局","myCatIds":["antigravity"]}`)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("create group status=%d body=%s", rec.Code, rec.Body.String())
	}
	var created friends.GroupView
	if err := json.NewDecoder(rec.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}
	if len(created.Members) != 1 || len(created.Members[0].Cats) != 1 || created.Members[0].Cats[0].Name != "斑斑" {
		t.Fatalf("expected resolved catcafe nickname 斑斑 in group member, got %+v", created.Members)
	}

	// 1. Routing preview: plain chat does NOT fallback to any cat; @斑斑 matches antigravity; @砚砚 (not in group) returns empty.
	previewCheck := func(text string) []string {
		body, _ := json.Marshal(map[string]string{"content": text})
		r := httptest.NewRecorder()
		srv.Handler().ServeHTTP(r, httptest.NewRequest(http.MethodPost, "/api/v1/topics/"+created.TopicID+"/routing/preview", bytes.NewReader(body)))
		if r.Code != http.StatusOK {
			t.Fatalf("preview(%q) status=%d body=%s", text, r.Code, r.Body.String())
		}
		var dec struct {
			TargetAgentIDs []string `json:"targetAgentIds"`
		}
		if err := json.NewDecoder(r.Body).Decode(&dec); err != nil {
			t.Fatal(err)
		}
		return dec.TargetAgentIDs
	}
	if ids := previewCheck("大家好呀"); len(ids) != 0 {
		t.Fatalf("plain group chat should not wake any cat, got %+v", ids)
	}
	if ids := previewCheck("@砚砚 帮看看"); len(ids) != 0 {
		t.Fatalf("uninvited cat @砚砚 should not wake, got %+v", ids)
	}
	if ids := previewCheck("@斑斑 在嘛？"); len(ids) != 1 || ids[0] != "antigravity" {
		t.Fatalf("expected @斑斑 to route to antigravity, got %+v", ids)
	}

	// 2. Posting @斑斑 to the group topic actually routes to antigravity.
	postBody, _ := json.Marshal(map[string]any{"content": "@斑斑 在嘛？"})
	recPost := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recPost, httptest.NewRequest(http.MethodPost, "/api/v1/topics/"+created.TopicID+"/messages", bytes.NewReader(postBody)))
	if recPost.Code != http.StatusCreated {
		t.Fatalf("post group message status=%d body=%s", recPost.Code, recPost.Body.String())
	}
	var postRes struct {
		Routing struct {
			TargetAgentIDs []string `json:"targetAgentIds"`
			Explicit       bool     `json:"explicit"`
		} `json:"routing"`
	}
	if err := json.NewDecoder(recPost.Body).Decode(&postRes); err != nil {
		t.Fatal(err)
	}
	if !postRes.Routing.Explicit || len(postRes.Routing.TargetAgentIDs) != 1 || postRes.Routing.TargetAgentIDs[0] != "antigravity" {
		t.Fatalf("expected post routing to wake antigravity, got %+v", postRes.Routing)
	}
}

func TestLeaveGroupCleansTopicDirsAndPublishesTopicDeletedContract(t *testing.T) {
	t.Parallel()

	hub := relay.NewHub("", nil, "test-hub")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	srvA, _, rmA, gmA := setupGroupServerNode(t, hubSrv.URL, "banban", "斑斑·丰")
	srvB, stB, rmB, gmB := setupGroupServerNode(t, hubSrv.URL, "xiaoju", "小橘")
	seedTrustedFriendOnServer(t, srvB, stB, rmB, rmA, "A")

	// 1. A creates group and invites B.
	rec := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/groups", strings.NewReader(`{"name":"退群清理测试群"}`)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("create group status=%d body=%s", rec.Code, rec.Body.String())
	}
	var created friends.GroupView
	if err := json.NewDecoder(rec.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}
	if err := gmA.InviteMember(context.Background(), created.ID, friends.InviteTarget{
		DeviceID:    rmB.Identity().DeviceID(),
		SignPub:     relay.B64U(rmB.Identity().PublicBytes()),
		DisplayName: "老王",
		Cats:        []store.CatGroupCat{{ID: "xiaoju", Name: "小橘"}},
	}); err != nil {
		t.Fatal(err)
	}

	// 2. A sends a message with an encrypted file; B syncs and downloads it to disk.
	tmpFile := filepath.Join(t.TempDir(), "secret.txt")
	wantBytes := []byte("top secret group plaintext")
	if err := os.WriteFile(tmpFile, wantBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	sendBody, _ := json.Marshal(map[string]any{
		"text":      "带附件消息",
		"filePaths": []string{tmpFile},
	})
	recSend := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recSend, httptest.NewRequest(http.MethodPost, "/api/v1/groups/"+created.ID+"/messages", bytes.NewReader(sendBody)))
	if recSend.Code != http.StatusCreated {
		t.Fatalf("send group msg status=%d body=%s", recSend.Code, recSend.Body.String())
	}

	recSync := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recSync, httptest.NewRequest(http.MethodPost, "/api/v1/groups/sync", strings.NewReader("{}")))
	if recSync.Code != http.StatusOK {
		t.Fatalf("sync B status=%d body=%s", recSync.Code, recSync.Body.String())
	}
	snapB := gmB.Snapshot(context.Background())
	if len(snapB.Groups) != 1 || snapB.Groups[0].TopicID == "" {
		t.Fatalf("expected B to have joined group, got %+v", snapB.Groups)
	}
	topicIDB := snapB.Groups[0].TopicID
	msgsB, err := stB.ListMessages(context.Background(), topicIDB, 0)
	if err != nil {
		t.Fatal(err)
	}
	var fileURL string
	for _, m := range msgsB {
		if len(m.Attachments) > 0 {
			fileURL = m.Attachments[0].URL
		}
	}
	if fileURL == "" {
		t.Fatalf("expected lazy file attachment on B, msgs=%+v", msgsB)
	}
	recFile := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recFile, httptest.NewRequest(http.MethodGet, fileURL, nil))
	if recFile.Code != http.StatusOK || !bytes.Equal(recFile.Body.Bytes(), wantBytes) {
		t.Fatalf("GET group file status=%d got=%q", recFile.Code, recFile.Body.String())
	}

	// Verify decrypted plaintext file and .group_files.json exist on disk before leaving.
	topicAttDir, err := srvB.engine.TopicAttachmentsDir(topicIDB)
	if err != nil {
		t.Fatalf("TopicAttachmentsDir: %v", err)
	}
	if _, err := os.Stat(filepath.Join(topicAttDir, ".group_files.json")); err != nil {
		t.Fatalf("expected .group_files.json to exist before leave: %v", err)
	}
	entriesBefore, err := os.ReadDir(topicAttDir)
	if err != nil || len(entriesBefore) < 2 {
		t.Fatalf("expected decrypted file and key index before leave, got entries=%v err=%v", entriesBefore, err)
	}

	// 3. Subscribe to both topic channel and GlobalTopicKey SSE before leaving.
	globalCh, unsubGlobal := srvB.engine.Broker().Subscribe(engine.GlobalTopicKey)
	defer unsubGlobal()
	topicCh, unsubTopic := srvB.engine.Broker().Subscribe(topicIDB)
	defer unsubTopic()

	// 4. B leaves the group.
	recLeave := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recLeave, httptest.NewRequest(http.MethodPost, "/api/v1/groups/"+created.ID+"/leave", strings.NewReader("{}")))
	if recLeave.Code != http.StatusOK {
		t.Fatalf("leave group status=%d body=%s", recLeave.Code, recLeave.Body.String())
	}

	// Topic row is deleted.
	if _, err := stB.GetTopic(context.Background(), topicIDB); err != store.ErrNotFound {
		t.Fatalf("expected group topic deleted after leave, got %v", err)
	}

	// Attachment dir (decrypted files + .group_files.json) is completely removed.
	if _, err := os.Stat(topicAttDir); !os.IsNotExist(err) {
		t.Fatalf("expected topic attachment dir %s to be deleted after leave, stat err=%v", topicAttDir, err)
	}

	// Both GlobalTopicKey and topic channel received topic_deleted with {"topicId": topicIDB} (no legacy "id" field).
	assertTopicDeleted := func(label string, ch <-chan engine.SSEEvent) {
		t.Helper()
		for i := 0; i < 8; i++ {
			select {
			case ev := <-ch:
				if ev.Type != "topic_deleted" {
					continue
				}
				payload, ok := ev.Data.(map[string]string)
				if !ok {
					t.Fatalf("%s topic_deleted unexpected data type %T: %#v", label, ev.Data, ev.Data)
				}
				if payload["topicId"] != topicIDB {
					t.Fatalf("%s topic_deleted topicId=%q, want %q (full=%#v)", label, payload["topicId"], topicIDB, payload)
				}
				if _, hasLegacyID := payload["id"]; hasLegacyID {
					t.Fatalf("%s topic_deleted must not use legacy 'id' key: %#v", label, payload)
				}
				return
			default:
			}
		}
		t.Fatalf("%s did not receive topic_deleted event", label)
	}
	assertTopicDeleted("global", globalCh)
	assertTopicDeleted("topic", topicCh)
}

func TestDeleteActiveGroupTopicRejectedWhileLeaveSucceeds(t *testing.T) {
	t.Parallel()

	hub := relay.NewHub("", nil, "test-hub")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	srv, st, _, _ := setupGroupServerNode(t, hubSrv.URL, "banban", "斑斑·丰")

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/groups", strings.NewReader(`{"name":"受保护群话题"}`)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("create group status=%d body=%s", rec.Code, rec.Body.String())
	}
	var created friends.GroupView
	if err := json.NewDecoder(rec.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}

	// Direct DELETE /api/v1/topics/{id} must be rejected while the group is active.
	recDel := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recDel, httptest.NewRequest(http.MethodDelete, "/api/v1/topics/"+created.TopicID, nil))
	if recDel.Code != http.StatusBadRequest {
		t.Fatalf("DELETE active group topic status=%d, want 400 (body=%s)", recDel.Code, recDel.Body.String())
	}
	if !strings.Contains(recDel.Body.String(), "退出猫猫群") {
		t.Fatalf("expected error hint to leave cat group, got %q", recDel.Body.String())
	}
	if _, err := st.GetTopic(context.Background(), created.TopicID); err != nil {
		t.Fatalf("active group topic must stay intact after rejected delete: %v", err)
	}

	// Leaving the group must still delete the bound topic cleanly.
	recLeave := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recLeave, httptest.NewRequest(http.MethodPost, "/api/v1/groups/"+created.ID+"/leave", strings.NewReader("{}")))
	if recLeave.Code != http.StatusOK {
		t.Fatalf("leave group status=%d body=%s", recLeave.Code, recLeave.Body.String())
	}
	if _, err := st.GetTopic(context.Background(), created.TopicID); err != store.ErrNotFound {
		t.Fatalf("expected group topic deleted after leave, got %v", err)
	}
}

func TestEnsureGroupTopicSelfHealsDanglingBindingAndRestoresCatReplyUpload(t *testing.T) {
	t.Parallel()

	hub := relay.NewHub("", nil, "test-hub")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	srvA, stA, rmA, gmA := setupGroupServerNode(t, hubSrv.URL, "banban", "斑斑·丰")
	srvB, stB, rmB, gmB := setupGroupServerNode(t, hubSrv.URL, "xiaoju", "小橘")
	seedTrustedFriendOnServer(t, srvB, stB, rmB, rmA, "A")
	ctx := context.Background()

	// 1. A creates group bringing banban and invites B.
	rec := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/groups", strings.NewReader(`{"name":"自愈绑定测试群","myCatIds":["banban"]}`)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("create group status=%d body=%s", rec.Code, rec.Body.String())
	}
	var created friends.GroupView
	if err := json.NewDecoder(rec.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}
	oldTopicID := created.TopicID
	if err := gmA.InviteMember(ctx, created.ID, friends.InviteTarget{
		DeviceID:    rmB.Identity().DeviceID(),
		SignPub:     relay.B64U(rmB.Identity().PublicBytes()),
		DisplayName: "老王",
		Cats:        []store.CatGroupCat{{ID: "xiaoju", Name: "小橘"}},
	}); err != nil {
		t.Fatal(err)
	}
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}

	// 2. Simulate legacy dangling cat_groups.topic_id by deleting the old topic row directly.
	if err := stA.DeleteTopic(ctx, oldTopicID); err != nil {
		t.Fatalf("simulate legacy dangling topic: %v", err)
	}

	globalChA, unsubGlobalA := srvA.engine.Broker().Subscribe(engine.GlobalTopicKey)
	defer unsubGlobalA()

	// 3. B sends a group message; A syncs -> EnsureGroupTopic recreates topic and self-heals cat_groups.topic_id.
	if _, _, err := gmB.SendHumanMessage(ctx, created.ID, "触发自愈恢复", nil); err != nil {
		t.Fatal(err)
	}
	recSyncA := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recSyncA, httptest.NewRequest(http.MethodPost, "/api/v1/groups/sync", strings.NewReader("{}")))
	if recSyncA.Code != http.StatusOK {
		t.Fatalf("sync A status=%d body=%s", recSyncA.Code, recSyncA.Body.String())
	}

	snapA := gmA.Snapshot(ctx)
	if len(snapA.Groups) != 1 {
		t.Fatalf("expected 1 group on A, got %+v", snapA.Groups)
	}
	newTopicID := snapA.Groups[0].TopicID
	if newTopicID == "" || newTopicID == oldTopicID {
		t.Fatalf("expected cat_groups.topic_id rebound to new topic, old=%q got=%q", oldTopicID, newTopicID)
	}
	if _, err := stA.GetTopic(ctx, newTopicID); err != nil {
		t.Fatalf("rebound topic %q should exist: %v", newTopicID, err)
	}
	if gByTopic, err := stA.GetCatGroupByTopicID(ctx, newTopicID); err != nil || gByTopic.ID != created.ID {
		t.Fatalf("GetCatGroupByTopicID(%q) failed: g=%+v err=%v", newTopicID, gByTopic, err)
	}

	// Verify groups_updated SSE carried the rebound topicId.
	sawGroupsUpdated := false
	for i := 0; i < 16; i++ {
		select {
		case ev := <-globalChA:
			if ev.Type != "groups_updated" {
				continue
			}
			if snap, ok := ev.Data.(friends.GroupSnapshotView); ok && len(snap.Groups) == 1 && snap.Groups[0].TopicID == newTopicID {
				sawGroupsUpdated = true
			}
		default:
		}
	}
	if !sawGroupsUpdated {
		t.Fatalf("expected groups_updated SSE event with rebound topicId=%q", newTopicID)
	}

	// 4. A posts @斑斑·丰 in the rebound topic; local mock cat replies and reply-upload hook syncs it to B.
	postBody, _ := json.Marshal(map[string]any{"content": "@斑斑·丰 恢复后打个招呼"})
	recPost := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recPost, httptest.NewRequest(http.MethodPost, "/api/v1/topics/"+newTopicID+"/messages", bytes.NewReader(postBody)))
	if recPost.Code != http.StatusCreated {
		t.Fatalf("post to rebound topic status=%d body=%s", recPost.Code, recPost.Body.String())
	}

	snapB := gmB.Snapshot(ctx)
	topicIDB := snapB.Groups[0].TopicID
	deadline := time.Now().Add(8 * time.Second)
	sawCatReplyOnB := false
	for time.Now().Before(deadline) {
		_ = gmB.SyncAll(ctx)
		msgsB, _ := stB.ListMessages(ctx, topicIDB, 0)
		for _, m := range msgsB {
			if m.EventMeta != nil && strings.Contains(m.EventMeta.Title, "kind=cat|") && strings.Contains(m.EventMeta.Title, "cat=斑斑·丰|") {
				sawCatReplyOnB = true
				break
			}
		}
		if sawCatReplyOnB {
			break
		}
		time.Sleep(80 * time.Millisecond)
	}
	if !sawCatReplyOnB {
		msgsB, _ := stB.ListMessages(ctx, topicIDB, 0)
		t.Fatalf("expected B to receive local cat reply after topic self-heal, B msgs=%+v", msgsB)
	}
}

func TestPatchGroupEmptyMyCatIDsClearsPeerCatsOverHTTP(t *testing.T) {
	t.Parallel()

	hub := relay.NewHub("", nil, "test-hub")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	srvA, stA, rmA, gmA := setupGroupServerNode(t, hubSrv.URL, "catA", "CatA")
	srvB, stB, rmB, _ := setupGroupServerNode(t, hubSrv.URL, "catB", "CatB")
	seedTrustedFriendOnServer(t, srvB, stB, rmB, rmA, "A")
	ctx := context.Background()
	if _, err := stA.CreateAgent(ctx, store.Agent{ID: "catA2", Name: "CatA2", Adapter: "mock", Available: true}); err != nil {
		t.Fatal(err)
	}

	// 1. A creates group with [catA, catA2] and invites B.
	recCreate := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recCreate, httptest.NewRequest(http.MethodPost, "/api/v1/groups", strings.NewReader(`{"name":"HTTP清空猫测试","myCatIds":["catA","catA2"]}`)))
	if recCreate.Code != http.StatusCreated {
		t.Fatalf("create group status=%d body=%s", recCreate.Code, recCreate.Body.String())
	}
	var created friends.GroupView
	if err := json.NewDecoder(recCreate.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}
	if err := gmA.InviteMember(ctx, created.ID, friends.InviteTarget{
		DeviceID:    rmB.Identity().DeviceID(),
		SignPub:     relay.B64U(rmB.Identity().PublicBytes()),
		DisplayName: "Bob",
		Cats:        []store.CatGroupCat{{ID: "catB", Name: "CatB"}},
	}); err != nil {
		t.Fatal(err)
	}

	// 2. B syncs and sees [CatA, CatA2].
	recSync1 := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recSync1, httptest.NewRequest(http.MethodPost, "/api/v1/groups/sync", strings.NewReader("{}")))
	if recSync1.Code != http.StatusOK {
		t.Fatalf("sync1 B status=%d body=%s", recSync1.Code, recSync1.Body.String())
	}

	// 3. A PATCHes myCatIds to [].
	recPatch := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recPatch, httptest.NewRequest(http.MethodPatch, "/api/v1/groups/"+created.ID, strings.NewReader(`{"myCatIds":[]}`)))
	if recPatch.Code != http.StatusOK {
		t.Fatalf("PATCH myCatIds=[] status=%d body=%s", recPatch.Code, recPatch.Body.String())
	}

	// 4. B syncs and reads GET /api/v1/groups -> A's cats must be empty.
	recSync2 := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recSync2, httptest.NewRequest(http.MethodPost, "/api/v1/groups/sync", strings.NewReader("{}")))
	if recSync2.Code != http.StatusOK {
		t.Fatalf("sync2 B status=%d body=%s", recSync2.Code, recSync2.Body.String())
	}
	recGetB := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recGetB, httptest.NewRequest(http.MethodGet, "/api/v1/groups", nil))
	if recGetB.Code != http.StatusOK {
		t.Fatalf("GET groups B status=%d body=%s", recGetB.Code, recGetB.Body.String())
	}
	var snapB friends.GroupSnapshotView
	if err := json.NewDecoder(recGetB.Body).Decode(&snapB); err != nil {
		t.Fatal(err)
	}
	if len(snapB.Groups) != 1 {
		t.Fatalf("expected 1 group on B, got %+v", snapB.Groups)
	}
	foundA := false
	for _, m := range snapB.Groups[0].Members {
		if m.DeviceID == rmA.Identity().DeviceID() {
			foundA = true
			if len(m.Cats) != 0 {
				t.Fatalf("expected A's cats cleared on B after PATCH myCatIds=[], got %+v", m.Cats)
			}
		}
	}
	if !foundA {
		t.Fatalf("expected A in B's member list, got %+v", snapB.Groups[0].Members)
	}
}

func TestSendGroupMessageCLIAgentBranchMirrorsToLocalTopicWithAttachment(t *testing.T) {
	t.Parallel()

	hub := relay.NewHub("", nil, "test-hub")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	srvA, stA, rmA, gmA := setupGroupServerNode(t, hubSrv.URL, "banban", "斑斑·丰")
	srvB, stB, rmB, gmB := setupGroupServerNode(t, hubSrv.URL, "xiaoju", "小橘")
	seedTrustedFriendOnServer(t, srvB, stB, rmB, rmA, "A")
	ctx := context.Background()

	// 1. A creates group and invites B.
	recCreate := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recCreate, httptest.NewRequest(http.MethodPost, "/api/v1/groups", strings.NewReader(`{"name":"CLI猫发消息测试群","myCatIds":["banban"]}`)))
	if recCreate.Code != http.StatusCreated {
		t.Fatalf("create group status=%d body=%s", recCreate.Code, recCreate.Body.String())
	}
	var created friends.GroupView
	if err := json.NewDecoder(recCreate.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}
	if err := gmA.InviteMember(ctx, created.ID, friends.InviteTarget{
		DeviceID:    rmB.Identity().DeviceID(),
		SignPub:     relay.B64U(rmB.Identity().PublicBytes()),
		DisplayName: "老王",
		Cats:        []store.CatGroupCat{{ID: "xiaoju", Name: "小橘"}},
	}); err != nil {
		t.Fatal(err)
	}

	// 2. A sends a CLI cat message (agentId branch) with an attachment and a self-mention.
	tmpFile := filepath.Join(t.TempDir(), "report.md")
	wantBytes := []byte("# report\ncat cli mirror ok\n")
	if err := os.WriteFile(tmpFile, wantBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	msgText := "cat-cli-message @斑斑·丰"
	sendBody, _ := json.Marshal(map[string]any{
		"text":      msgText,
		"agentId":   "banban",
		"filePaths": []string{tmpFile},
	})
	recSend := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recSend, httptest.NewRequest(http.MethodPost, "/api/v1/groups/"+created.ID+"/messages", bytes.NewReader(sendBody)))
	if recSend.Code != http.StatusCreated {
		t.Fatalf("send CLI cat msg status=%d body=%s", recSend.Code, recSend.Body.String())
	}
	var sendRes struct {
		OK    bool  `json:"ok"`
		Seq   int64 `json:"seq"`
		Files int   `json:"files"`
	}
	if err := json.NewDecoder(recSend.Body).Decode(&sendRes); err != nil {
		t.Fatal(err)
	}
	if !sendRes.OK || sendRes.Seq <= 0 || sendRes.Files != 1 {
		t.Fatalf("unexpected CLI cat send response: %+v", sendRes)
	}

	// 3. A's local group topic immediately mirrors the cat message and its viewable attachment.
	msgsA, err := stA.ListMessages(ctx, created.TopicID, 0)
	if err != nil {
		t.Fatal(err)
	}
	var mirrored *store.Message
	for i := range msgsA {
		if msgsA[i].Content == msgText {
			mirrored = &msgsA[i]
			break
		}
	}
	if mirrored == nil {
		t.Fatalf("expected CLI cat message mirrored in A local topic, msgs=%+v", msgsA)
	}
	if mirrored.EventMeta == nil || !strings.Contains(mirrored.EventMeta.Title, "kind=cat|") || !strings.Contains(mirrored.EventMeta.Title, "cat=斑斑·丰|") {
		t.Fatalf("unexpected EventMeta on mirrored CLI cat message: %+v", mirrored.EventMeta)
	}
	if len(mirrored.Attachments) != 1 || mirrored.Attachments[0].URL == "" {
		t.Fatalf("expected 1 viewable attachment on mirrored CLI cat message, got %+v", mirrored.Attachments)
	}

	// Attachment is downloadable on A.
	recFileA := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recFileA, httptest.NewRequest(http.MethodGet, mirrored.Attachments[0].URL, nil))
	if recFileA.Code != http.StatusOK || !bytes.Equal(recFileA.Body.Bytes(), wantBytes) {
		t.Fatalf("GET attachment on A status=%d got=%q want=%q", recFileA.Code, recFileA.Body.String(), string(wantBytes))
	}

	// 4. Re-syncing A and giving time for any stray hook must not duplicate the message or trigger a loop.
	if err := gmA.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	time.Sleep(150 * time.Millisecond)
	msgsAAfter, err := stA.ListMessages(ctx, created.TopicID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(msgsAAfter) != len(msgsA) {
		t.Fatalf("expected no duplicate or loop messages on A after sync, before=%d after=%d msgs=%+v", len(msgsA), len(msgsAAfter), msgsAAfter)
	}

	// 5. B syncs and sees exactly one copy of the cat message (no duplicate relay upload) and can download the file.
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	snapB := gmB.Snapshot(ctx)
	msgsB, err := stB.ListMessages(ctx, snapB.Groups[0].TopicID, 0)
	if err != nil {
		t.Fatal(err)
	}
	catMsgCountB := 0
	var fileURLB string
	for _, m := range msgsB {
		if m.Content == msgText {
			catMsgCountB++
			if len(m.Attachments) == 1 {
				fileURLB = m.Attachments[0].URL
			}
		}
	}
	if catMsgCountB != 1 || fileURLB == "" {
		t.Fatalf("expected exactly 1 cat CLI message with attachment on B, count=%d fileURL=%q msgs=%+v", catMsgCountB, fileURLB, msgsB)
	}
	recFileB := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recFileB, httptest.NewRequest(http.MethodGet, fileURLB, nil))
	if recFileB.Code != http.StatusOK || !bytes.Equal(recFileB.Body.Bytes(), wantBytes) {
		t.Fatalf("GET attachment on B status=%d got=%q want=%q", recFileB.Code, recFileB.Body.String(), string(wantBytes))
	}
}

func TestGroupFileDownloadBlocksStoredXSSAndSniffsMagic(t *testing.T) {
	t.Parallel()

	hub := relay.NewHub("", nil, "test-hub")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	srv, st, _, gm := setupGroupServerNode(t, hubSrv.URL, "banban", "斑斑·丰")

	// Create group so we have a valid groupID + topicID.
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/groups", strings.NewReader(`{"name":"安全测试群"}`)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("create group status=%d body=%s", rec.Code, rec.Body.String())
	}
	var created friends.GroupView
	if err := json.NewDecoder(rec.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}

	attTopicDir := filepath.Join(gm.AttachmentsDir(), created.TopicID)
	if err := os.MkdirAll(attTopicDir, 0o700); err != nil {
		t.Fatal(err)
	}

	// Minimal valid 1x1 PNG bytes.
	validPNG := []byte{
		0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
		0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
		0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
		0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
		0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41,
		0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
		0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
		0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
		0x42, 0x60, 0x82,
	}

	// Seed local file index and cached decrypted files simulating malicious remote WireMessage.Files metadata.
	index := map[string]friends.GroupFileRef{
		"rf_html_spoof": {
			FileID:   "rf_html_spoof",
			Name:     "innocent.html",
			MimeType: "text/html",
			IsImage:  true,
		},
		"rf_svg_spoof": {
			FileID:   "rf_svg_spoof",
			Name:     "icon.svg",
			MimeType: "image/svg+xml",
			IsImage:  true,
		},
		"rf_fake_png": {
			FileID:   "rf_fake_png",
			Name:     "fake.png",
			MimeType: "image/png",
			IsImage:  true,
		},
		"rf_real_png": {
			FileID:   "rf_real_png",
			Name:     "real.png",
			MimeType: "application/octet-stream",
			IsImage:  false,
		},
	}
	idxBytes, _ := json.Marshal(index)
	if err := os.WriteFile(filepath.Join(attTopicDir, ".group_files.json"), idxBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	filesToWrite := map[string][]byte{
		"gf_rf_html_spoof_innocent.html": []byte("<html><script>alert('xss')</script></html>"),
		"gf_rf_svg_spoof_icon.svg":       []byte("<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/>"),
		"gf_rf_fake_png_fake.png":        []byte("<html><script>alert('spoof')</script></html>"),
		"gf_rf_real_png_real.png":        validPNG,
	}
	for fname, data := range filesToWrite {
		if err := os.WriteFile(filepath.Join(attTopicDir, fname), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	// Non-allowlisted / spoofed files must force application/octet-stream + attachment + strict sandbox CSP.
	for _, fid := range []string{"rf_html_spoof", "rf_svg_spoof", "rf_fake_png"} {
		r := httptest.NewRecorder()
		srv.Handler().ServeHTTP(r, httptest.NewRequest(http.MethodGet, "/api/v1/groups/"+created.ID+"/files/"+fid, nil))
		if r.Code != http.StatusOK {
			t.Fatalf("GET %s status=%d", fid, r.Code)
		}
		if ct := r.Header().Get("Content-Type"); ct != "application/octet-stream" {
			t.Fatalf("%s Content-Type = %q, want application/octet-stream", fid, ct)
		}
		if cd := r.Header().Get("Content-Disposition"); !strings.HasPrefix(cd, "attachment;") {
			t.Fatalf("%s Content-Disposition = %q, want attachment", fid, cd)
		}
		if csp := r.Header().Get("Content-Security-Policy"); csp != attachmentSandboxCSP {
			t.Fatalf("%s CSP = %q, want %q", fid, csp, attachmentSandboxCSP)
		}
		if nosniff := r.Header().Get("X-Content-Type-Options"); nosniff != "nosniff" {
			t.Fatalf("%s X-Content-Type-Options = %q, want nosniff", fid, nosniff)
		}
	}

	// Genuine PNG magic bytes may render inline under sandboxed image CSP, and ?download=1 forces attachment.
	rPNG := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rPNG, httptest.NewRequest(http.MethodGet, "/api/v1/groups/"+created.ID+"/files/rf_real_png", nil))
	if rPNG.Code != http.StatusOK {
		t.Fatalf("GET rf_real_png status=%d", rPNG.Code)
	}
	if ct := rPNG.Header().Get("Content-Type"); ct != "image/png" {
		t.Fatalf("real png Content-Type = %q, want image/png", ct)
	}
	if cd := rPNG.Header().Get("Content-Disposition"); !strings.HasPrefix(cd, "inline;") {
		t.Fatalf("real png Content-Disposition = %q, want inline", cd)
	}
	if csp := rPNG.Header().Get("Content-Security-Policy"); csp != attachmentImageSandboxCSP {
		t.Fatalf("real png CSP = %q, want %q", csp, attachmentImageSandboxCSP)
	}
	rPNGDl := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rPNGDl, httptest.NewRequest(http.MethodGet, "/api/v1/groups/"+created.ID+"/files/rf_real_png?download=1", nil))
	if cd := rPNGDl.Header().Get("Content-Disposition"); !strings.HasPrefix(cd, "attachment;") {
		t.Fatalf("real png ?download=1 Content-Disposition = %q, want attachment", cd)
	}

	// Invalid fileId/groupId returns 400.
	rBad := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rBad, httptest.NewRequest(http.MethodGet, "/api/v1/groups/"+created.ID+"/files/x", nil))
	if rBad.Code != http.StatusBadRequest {
		t.Fatalf("invalid fileId status = %d, want 400", rBad.Code)
	}
	_ = st
}

func TestServerGroupCLIUploadEnforcesAgentBoundary(t *testing.T) {
	// Isolate OS temp dir so we can construct a clean "outside" directory that is neither workspace, attachments, nor TempDir.
	sandboxRoot := t.TempDir()
	customTmp := filepath.Join(sandboxRoot, "tmp")
	workspaceDir := filepath.Join(sandboxRoot, "workspace")
	outsideDir := filepath.Join(sandboxRoot, "outside")
	for _, d := range []string{customTmp, workspaceDir, outsideDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("TMPDIR", customTmp)
	t.Setenv("TEMP", customTmp)
	t.Setenv("TMP", customTmp)

	hub := relay.NewHub("", nil, "test-hub")
	if err := hub.EnableRooms(filepath.Join(sandboxRoot, "rooms")); err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	srv, st, _, gm := setupGroupServerNode(t, hubSrv.URL, "banban", "斑斑·丰")

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/groups", strings.NewReader(`{"name":"边界测试群"}`)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("create group status=%d body=%s", rec.Code, rec.Body.String())
	}
	var created friends.GroupView
	if err := json.NewDecoder(rec.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}

	// Associate workspaceDir with a work topic to test caller topic workspace allowance.
	proj, err := st.EnsureProject(context.Background(), "proj1", workspaceDir)
	if err != nil {
		t.Fatal(err)
	}
	workTopic, err := st.CreateTopic(context.Background(), store.Topic{Title: "work"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	outsideFile := filepath.Join(outsideDir, "private.txt")
	workspaceFile := filepath.Join(workspaceDir, "artifact.txt")
	sensitiveFile := filepath.Join(gm.DataDir(), "relay.json")
	for _, p := range []string{outsideFile, workspaceFile} {
		if err := os.WriteFile(p, []byte("hello"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	sendCLI := func(agentID, topicID, filePath string) *httptest.ResponseRecorder {
		body, _ := json.Marshal(map[string]any{
			"text":      "upload test",
			"filePaths": []string{filePath},
			"agentId":   agentID,
			"topicId":   topicID,
		})
		r := httptest.NewRecorder()
		srv.Handler().ServeHTTP(r, httptest.NewRequest(http.MethodPost, "/api/v1/groups/"+created.ID+"/messages", bytes.NewReader(body)))
		return r
	}

	// 1. Agent uploading file outside allowed roots must be blocked (400).
	if r := sendCLI("banban", workTopic.ID, outsideFile); r.Code != http.StatusBadRequest {
		t.Fatalf("agent upload outside boundary status=%d body=%s, want 400", r.Code, r.Body.String())
	}
	// 2. Agent uploading file inside topic workspace must succeed (201).
	if r := sendCLI("banban", workTopic.ID, workspaceFile); r.Code != http.StatusCreated {
		t.Fatalf("agent upload workspace file status=%d body=%s, want 201", r.Code, r.Body.String())
	}
	// 3. Agent uploading sensitive file inside dataDir must be blocked (400).
	if r := sendCLI("banban", workTopic.ID, sensitiveFile); r.Code != http.StatusBadRequest {
		t.Fatalf("agent upload sensitive file status=%d body=%s, want 400", r.Code, r.Body.String())
	}
	// 4. Human uploading non-sensitive outside file succeeds (does not break normal human flow),
	//    while human uploading sensitive dataDir file is still blocked (400).
	if r := sendCLI("", "", outsideFile); r.Code != http.StatusCreated {
		t.Fatalf("human upload regular outside file status=%d body=%s, want 201", r.Code, r.Body.String())
	}
	if r := sendCLI("", "", sensitiveFile); r.Code != http.StatusBadRequest {
		t.Fatalf("human upload sensitive file status=%d body=%s, want 400", r.Code, r.Body.String())
	}
}

func TestEnsureFriendTopicUnifiesOntoTwoPersonCatGroup(t *testing.T) {
	t.Parallel()

	hub := relay.NewHub("", nil, "test-hub")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	srvA, stA, rmA, _ := setupGroupServerNode(t, hubSrv.URL, "banban", "斑斑")
	srvB, stB, rmB, gmB := setupGroupServerNode(t, hubSrv.URL, "xiaoju", "小橘")
	_, _, rmC, _ := setupGroupServerNode(t, hubSrv.URL, "mimi", "咪咪")

	nameA := "政东"
	_, _ = stA.SetUserProfile(context.Background(), &nameA, nil)
	nameB := "Felix"
	_, _ = stB.SetUserProfile(context.Background(), &nameB, nil)

	// Wire bidirectional trust between A and B, plus A trusts C (for 3-person invite check).
	seedTrustedFriends := func(srv *Server, st *store.Store, rm *relay.Manager, peers ...struct {
		rm   *relay.Manager
		name string
	}) {
		cfgPath := filepath.Join(t.TempDir(), "friends.json")
		list := make([]friends.Friend, 0, len(peers))
		for _, p := range peers {
			list = append(list, friends.Friend{
				DeviceID: p.rm.Identity().DeviceID(),
				SignPub:  relay.B64U(p.rm.Identity().PublicBytes()),
				Name:     p.name,
			})
		}
		raw, err := json.Marshal(friends.FileState{Friends: list})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(cfgPath, raw, 0o600); err != nil {
			t.Fatal(err)
		}
		fm, err := friends.NewManager(cfgPath, rm, st.ListAgents)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(fm.Close)
		srv.SetFriendsManager(fm)
	}

	seedTrustedFriends(srvA, stA, rmA,
		struct {
			rm   *relay.Manager
			name string
		}{rmB, "Felix"},
		struct {
			rm   *relay.Manager
			name string
		}{rmC, "阿澈"},
	)
	seedTrustedFriends(srvB, stB, rmB,
		struct {
			rm   *relay.Manager
			name string
		}{rmA, "政东"},
	)

	devA := rmA.Identity().DeviceID()
	devB := rmB.Identity().DeviceID()
	devC := rmC.Identity().DeviceID()

	// 1) A opens chat with B -> creates a standard 2-person cat group (externalKey = clowder:group:*).
	rec1 := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(rec1, httptest.NewRequest(http.MethodPost, "/api/v1/friends/"+devB+"/topic", strings.NewReader("{}")))
	if rec1.Code != http.StatusOK {
		t.Fatalf("first ensure friend topic status=%d body=%s", rec1.Code, rec1.Body.String())
	}
	var tp1 store.Topic
	if err := json.NewDecoder(rec1.Body).Decode(&tp1); err != nil {
		t.Fatal(err)
	}
	if !store.IsGroupTopicExternalKey(tp1.ExternalKey) {
		t.Fatalf("expected group topic externalKey, got %q", tp1.ExternalKey)
	}
	if tp1.Title != "政东 的好友对话" {
		t.Fatalf("expected default 2-person group title '政东 的好友对话', got %q", tp1.Title)
	}
	groupID1 := store.GroupIDFromExternalKey(tp1.ExternalKey)

	// 2) Calling again on A reuses the exact same 2-person group without creating duplicates.
	rec2 := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(rec2, httptest.NewRequest(http.MethodPost, "/api/v1/friends/"+devB+"/topic", strings.NewReader("{}")))
	if rec2.Code != http.StatusOK {
		t.Fatalf("second ensure friend topic status=%d body=%s", rec2.Code, rec2.Body.String())
	}
	var tp2 store.Topic
	if err := json.NewDecoder(rec2.Body).Decode(&tp2); err != nil {
		t.Fatal(err)
	}
	if tp2.ID != tp1.ID {
		t.Fatalf("expected idempotent reuse of topic %s, got %s", tp1.ID, tp2.ID)
	}

	// 3) B opens chat with A (without manual SyncAll) -> SyncRoomsStrict pulls A's invite and converges onto groupID1.
	recB := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recB, httptest.NewRequest(http.MethodPost, "/api/v1/friends/"+devA+"/topic", strings.NewReader("{}")))
	if recB.Code != http.StatusOK {
		t.Fatalf("peer B ensure friend topic status=%d body=%s", recB.Code, recB.Body.String())
	}
	var tpB store.Topic
	if err := json.NewDecoder(recB.Body).Decode(&tpB); err != nil {
		t.Fatal(err)
	}
	if store.GroupIDFromExternalKey(tpB.ExternalKey) != groupID1 {
		t.Fatalf("expected B to converge onto room %s, got %q", groupID1, tpB.ExternalKey)
	}

	// 4) Remote peer B invites C into groupID1 (expanding it to 3 members) while A has NOT manually synced.
	//    When A opens chat with B, SyncRoomsStrict MUST discover the 3rd member before matching so A creates
	//    a fresh 2-person room and NEVER leaks a message to C.
	_, _, rmBExtra, _ := srvB, stB, rmB, gmB
	_ = rmBExtra
	seedTrustedFriends(srvB, stB, rmB,
		struct {
			rm   *relay.Manager
			name string
		}{rmA, "政东"},
		struct {
			rm   *relay.Manager
			name string
		}{rmC, "阿澈"},
	)
	inviteBody, _ := json.Marshal(map[string]any{"friendDeviceIds": []string{devC}})
	recInv := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recInv, httptest.NewRequest(http.MethodPost, "/api/v1/groups/"+groupID1+"/invite", bytes.NewReader(inviteBody)))
	if recInv.Code != http.StatusOK {
		t.Fatalf("B invite C status=%d body=%s", recInv.Code, recInv.Body.String())
	}

	rec3 := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(rec3, httptest.NewRequest(http.MethodPost, "/api/v1/friends/"+devB+"/topic", strings.NewReader("{}")))
	if rec3.Code != http.StatusOK {
		t.Fatalf("ensure 2-person topic after B invited C status=%d body=%s", rec3.Code, rec3.Body.String())
	}
	var tp3 store.Topic
	if err := json.NewDecoder(rec3.Body).Decode(&tp3); err != nil {
		t.Fatal(err)
	}
	if store.GroupIDFromExternalKey(tp3.ExternalKey) == groupID1 {
		t.Fatalf("SECURITY REGRESSION: A reused expanded 3-member group %s without discovering C", groupID1)
	}

	// 5) Mobile remote tunnel can open a confirmed friend's 2-person chat while generic /api/v1/groups stays local-only.
	remoteReq := httptest.NewRequest(http.MethodPost, "/api/v1/friends/"+devB+"/topic", strings.NewReader("{}"))
	remoteReq = remoteReq.WithContext(relay.WithRemoteTunnel(remoteReq.Context()))
	recRemote := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recRemote, remoteReq)
	if recRemote.Code != http.StatusOK {
		t.Fatalf("remote mobile ensure friend topic status=%d body=%s", recRemote.Code, recRemote.Body.String())
	}
	var tpRemote store.Topic
	if err := json.NewDecoder(recRemote.Body).Decode(&tpRemote); err != nil {
		t.Fatal(err)
	}
	if tpRemote.ID != tp3.ID {
		t.Fatalf("expected remote mobile open to reuse 2-person group topic %s, got %s", tp3.ID, tpRemote.ID)
	}
	remoteGenericGroup := httptest.NewRequest(http.MethodPost, "/api/v1/groups", strings.NewReader(`{"name":"blocked"}`))
	remoteGenericGroup = remoteGenericGroup.WithContext(relay.WithRemoteTunnel(remoteGenericGroup.Context()))
	recGeneric := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recGeneric, remoteGenericGroup)
	if recGeneric.Code != http.StatusForbidden {
		t.Fatalf("expected remote POST /api/v1/groups to stay 403 local-only, got %d %s", recGeneric.Code, recGeneric.Body.String())
	}
}

func TestDirectFriendGroupPrivacyAliasCollisionAndInviteRollback(t *testing.T) {
	t.Parallel()

	hub := relay.NewHub("", nil, "test-hub")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer hub.Close()

	// Wrap hub handler so we can inject a 503 failure specifically on room member invitation.
	var failInvite atomic.Bool
	hubSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if failInvite.Load() && r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/members") {
			http.Error(w, "invite service unavailable", http.StatusServiceUnavailable)
			return
		}
		hub.Handler().ServeHTTP(w, r)
	}))
	defer hubSrv.Close()

	srvA, stA, rmA, _ := setupGroupServerNode(t, hubSrv.URL, "catA", "隐藏猫A")
	srvB, stB, rmB, gmB := setupGroupServerNode(t, hubSrv.URL, "catB", "隐藏猫B")
	_, stC, rmC, _ := setupGroupServerNode(t, hubSrv.URL, "catC", "猫C")
	_ = stC

	nameA := "政东"
	_, _ = stA.SetUserProfile(context.Background(), &nameA, nil)
	nameB := "Felix"
	_, _ = stB.SetUserProfile(context.Background(), &nameB, nil)

	devA := rmA.Identity().DeviceID()
	devB := rmB.Identity().DeviceID()
	devC := rmC.Identity().DeviceID()

	// Seed A with:
	// - friend C listed FIRST whose local alias equals devB (alias collision attack!)
	// - friend B with local-only alias "LOCAL_ONLY_SECRET" and an empty exposed-cat intersection
	//   (global exposed=["catA"], friend-specific exposed=["nonexistent_cat"]).
	cfgA := filepath.Join(t.TempDir(), "friends.json")
	stateA := friends.FileState{
		Profile: friends.ProfileConfig{
			DisplayName:   "政东",
			ExposedCatIDs: []string{"catA"},
		},
		Friends: []friends.Friend{
			{
				DeviceID: devC,
				SignPub:  relay.B64U(rmC.Identity().PublicBytes()),
				Name:     devB, // malicious/accidental alias colliding with B's DeviceID
			},
			{
				DeviceID:      devB,
				SignPub:       relay.B64U(rmB.Identity().PublicBytes()),
				Name:          "LOCAL_ONLY_SECRET",
				ExposedCatIDs: []string{"nonexistent_cat"}, // empty intersection with global ["catA"]
			},
		},
	}
	rawA, _ := json.Marshal(stateA)
	if err := os.WriteFile(cfgA, rawA, 0o600); err != nil {
		t.Fatal(err)
	}
	fmA, err := friends.NewManager(cfgA, rmA, stA.ListAgents)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(fmA.Close)
	srvA.SetFriendsManager(fmA)

	// Seed B trusting A with an empty exposed-cat intersection as well.
	cfgB := filepath.Join(t.TempDir(), "friends.json")
	stateB := friends.FileState{
		Profile: friends.ProfileConfig{
			DisplayName:   "Felix",
			ExposedCatIDs: []string{"catB"},
		},
		Friends: []friends.Friend{
			{
				DeviceID:      devA,
				SignPub:       relay.B64U(rmA.Identity().PublicBytes()),
				Name:          "B_PRIVATE_ALIAS",
				ExposedCatIDs: []string{"nonexistent_cat_b"}, // empty intersection with global ["catB"]
			},
		},
	}
	rawB, _ := json.Marshal(stateB)
	if err := os.WriteFile(cfgB, rawB, 0o600); err != nil {
		t.Fatal(err)
	}
	fmB, err := friends.NewManager(cfgB, rmB, stB.ListAgents)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(fmB.Close)
	srvB.SetFriendsManager(fmB)

	// 1) Inject 503 on invite -> endpoint MUST fail (502) and roll back without leaving an orphan 1-person group.
	failInvite.Store(true)
	recFail := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recFail, httptest.NewRequest(http.MethodPost, "/api/v1/friends/"+devB+"/topic", strings.NewReader("{}")))
	if recFail.Code == http.StatusOK {
		t.Fatalf("expected failure when hub invite returns 503, got 200 body=%s", recFail.Body.String())
	}
	if groupsAfterFail, err := stA.ListCatGroups(context.Background()); err != nil || len(groupsAfterFail) != 0 {
		t.Fatalf("expected 0 orphan local groups after failed invite rollback, got len=%d err=%v", len(groupsAfterFail), err)
	}
	failInvite.Store(false)

	// 2) Normal open for B succeeds despite C's alias colliding with devB.
	recOK := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recOK, httptest.NewRequest(http.MethodPost, "/api/v1/friends/"+devB+"/topic", strings.NewReader("{}")))
	if recOK.Code != http.StatusOK {
		t.Fatalf("open friend B status=%d body=%s", recOK.Code, recOK.Body.String())
	}
	var tpA store.Topic
	if err := json.NewDecoder(recOK.Body).Decode(&tpA); err != nil {
		t.Fatal(err)
	}
	gid := store.GroupIDFromExternalKey(tpA.ExternalKey)

	// Verify exact members are {A, B} (never hijacked to C).
	membersA, err := stA.ListCatGroupMembers(context.Background(), gid)
	if err != nil {
		t.Fatal(err)
	}
	memberIDs := map[string]bool{}
	for _, m := range membersA {
		memberIDs[m.DeviceID] = true
	}
	if len(memberIDs) != 2 || !memberIDs[devA] || !memberIDs[devB] || memberIDs[devC] {
		t.Fatalf("expected exact members {A, B}, got %+v", memberIDs)
	}

	// Verify A exposed 0 cats (honoring empty intersection, never leaking "catA").
	gA, err := stA.GetCatGroup(context.Background(), gid)
	if err != nil {
		t.Fatal(err)
	}
	if len(gA.MyCatIDs) != 0 {
		t.Fatalf("expected A to expose 0 cats for empty intersection, got %v", gA.MyCatIDs)
	}

	// 3) B syncs and joins -> verify B also exposes 0 cats AND never sees A's local alias "LOCAL_ONLY_SECRET".
	if err := gmB.SyncAll(context.Background()); err != nil {
		t.Fatalf("gmB.SyncAll: %v", err)
	}
	gB, err := stB.GetCatGroup(context.Background(), gid)
	if err != nil {
		t.Fatalf("B did not receive group %s: %v", gid, err)
	}
	if len(gB.MyCatIDs) != 0 {
		t.Fatalf("expected B to expose 0 cats on auto-join for empty intersection, got %v", gB.MyCatIDs)
	}
	if strings.Contains(gB.Name, "LOCAL_ONLY_SECRET") {
		t.Fatalf("local-only alias leaked into remote group name: %q", gB.Name)
	}
	msgsB, err := stB.ListMessages(context.Background(), gB.TopicID, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range msgsB {
		if strings.Contains(m.Content, "LOCAL_ONLY_SECRET") {
			t.Fatalf("local-only alias leaked into remote message: %q", m.Content)
		}
	}
	membersB, err := stB.ListCatGroupMembers(context.Background(), gid)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range membersB {
		if strings.Contains(m.DisplayName, "LOCAL_ONLY_SECRET") {
			t.Fatalf("local-only alias leaked into remote member roster: %+v", m)
		}
		if len(m.Cats) != 0 {
			t.Fatalf("expected 0 leaked cats on member %s, got %+v", m.DeviceID, m.Cats)
		}
	}
}

func TestDirectFriendGroupRevokePartialInviteAndStaleDBTruth(t *testing.T) {
	t.Parallel()

	ctx := context.Background()

	// 1) Friend removed mid-sync must fail with 404 without creating a room or exposing hidden cats.
	t.Run("revoke_during_sync", func(t *testing.T) {
		hub := relay.NewHub("", nil, "test-hub")
		if err := hub.EnableRooms(t.TempDir()); err != nil {
			t.Fatal(err)
		}
		defer hub.Close()

		syncEntered := make(chan struct{}, 1)
		resumeSync := make(chan struct{})
		var gateOnce atomic.Bool
		hubSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet && r.URL.Path == "/relay/rooms/mine" && gateOnce.CompareAndSwap(false, true) {
				syncEntered <- struct{}{}
				<-resumeSync
			}
			hub.Handler().ServeHTTP(w, r)
		}))
		defer hubSrv.Close()

		srvA, stA, rmA, _ := setupGroupServerNode(t, hubSrv.URL, "catA", "隐藏猫A")
		srvB, stB, rmB, gmB := setupGroupServerNode(t, hubSrv.URL, "catB", "猫B")
		devB := rmB.Identity().DeviceID()

		cfgA := filepath.Join(t.TempDir(), "friends.json")
		rawA, _ := json.Marshal(friends.FileState{
			Profile: friends.ProfileConfig{DisplayName: "A", ExposedCatIDs: []string{"catA"}},
			Friends: []friends.Friend{{
				DeviceID:      devB,
				SignPub:       relay.B64U(rmB.Identity().PublicBytes()),
				Name:          "B",
				ExposedCatIDs: []string{"none"},
			}},
		})
		_ = os.WriteFile(cfgA, rawA, 0o600)
		fmA, err := friends.NewManager(cfgA, rmA, stA.ListAgents)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(fmA.Close)
		srvA.SetFriendsManager(fmA)
		seedTrustedFriendOnServer(t, srvB, stB, rmB, rmA, "A")

		statusCh := make(chan int, 1)
		go func() {
			req := httptest.NewRequest(http.MethodPost, "/api/v1/friends/"+devB+"/topic", strings.NewReader("{}"))
			req = req.WithContext(relay.WithRemoteTunnel(ctx))
			rec := httptest.NewRecorder()
			srvA.Handler().ServeHTTP(rec, req)
			statusCh <- rec.Code
		}()

		select {
		case <-syncEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for hub sync to start")
		}
		recDel := httptest.NewRecorder()
		srvA.Handler().ServeHTTP(recDel, httptest.NewRequest(http.MethodDelete, "/api/v1/friends/"+devB, nil))
		if recDel.Code != http.StatusOK {
			t.Fatalf("DELETE friend status=%d body=%s", recDel.Code, recDel.Body.String())
		}
		close(resumeSync)

		if gotStatus := <-statusCh; gotStatus != http.StatusNotFound {
			t.Fatalf("expected 404 after friend removed during sync, got %d", gotStatus)
		}
		_ = gmB.SyncAll(ctx)
		if roomsB, _ := stB.ListCatGroups(ctx); len(roomsB) != 0 {
			t.Fatalf("expected 0 rooms created for removed friend B, got %d", len(roomsB))
		}
	})

	// 2) Multi-friend CreateGroup with partial 503 preserves the formed room for creator + invited peer.
	t.Run("partial_multi_invite_preserves_group", func(t *testing.T) {
		hub := relay.NewHub("", nil, "test-hub")
		if err := hub.EnableRooms(t.TempDir()); err != nil {
			t.Fatal(err)
		}
		defer hub.Close()

		var inviteHits atomic.Int32
		hubSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/members") {
				if inviteHits.Add(1) == 2 {
					http.Error(w, "second invite unavailable", http.StatusServiceUnavailable)
					return
				}
			}
			hub.Handler().ServeHTTP(w, r)
		}))
		defer hubSrv.Close()

		srvA, stA, rmA, _ := setupGroupServerNode(t, hubSrv.URL, "catA", "猫A")
		srvB, stB, rmB, gmB := setupGroupServerNode(t, hubSrv.URL, "catB", "猫B")
		_, _, rmC, _ := setupGroupServerNode(t, hubSrv.URL, "catC", "猫C")
		devB := rmB.Identity().DeviceID()
		devC := rmC.Identity().DeviceID()

		cfgA := filepath.Join(t.TempDir(), "friends.json")
		rawA, _ := json.Marshal(friends.FileState{
			Friends: []friends.Friend{
				{DeviceID: devB, SignPub: relay.B64U(rmB.Identity().PublicBytes()), Name: "B"},
				{DeviceID: devC, SignPub: relay.B64U(rmC.Identity().PublicBytes()), Name: "C"},
			},
		})
		_ = os.WriteFile(cfgA, rawA, 0o600)
		fmA, err := friends.NewManager(cfgA, rmA, stA.ListAgents)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(fmA.Close)
		srvA.SetFriendsManager(fmA)
		seedTrustedFriendOnServer(t, srvB, stB, rmB, rmA, "A")

		body, _ := json.Marshal(map[string]any{"name": "三人测试群", "friendDeviceIds": []string{devB, devC}})
		rec := httptest.NewRecorder()
		srvA.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/groups", bytes.NewReader(body)))
		if rec.Code != http.StatusCreated {
			t.Fatalf("expected 201 when first invite succeeded and second returned 503, got %d body=%s", rec.Code, rec.Body.String())
		}
		var view friends.GroupView
		if err := json.NewDecoder(rec.Body).Decode(&view); err != nil {
			t.Fatal(err)
		}
		if len(view.FailedInviteDeviceIDs) != 1 || view.FailedInviteDeviceIDs[0] != devC {
			t.Fatalf("expected failedInviteDeviceIds=[%s], got %v", devC, view.FailedInviteDeviceIDs)
		}
		groupsA, _ := stA.ListCatGroups(ctx)
		_ = gmB.SyncAll(ctx)
		groupsB, _ := stB.ListCatGroups(ctx)
		if len(groupsA) != 1 || len(groupsB) != 1 {
			t.Fatalf("expected creator and peer B both in preserved room, got A=%d B=%d", len(groupsA), len(groupsB))
		}
	})

	// 3) Even if local SQLite member cache write fails, hub truth prevents reusing an expanded 3-member room.
	t.Run("hub_truth_prevents_stale_member_db_reuse", func(t *testing.T) {
		hub := relay.NewHub("", nil, "test-hub")
		if err := hub.EnableRooms(t.TempDir()); err != nil {
			t.Fatal(err)
		}
		defer hub.Close()
		hubSrv := httptest.NewServer(hub.Handler())
		defer hubSrv.Close()

		srvA, stA, rmA, _ := setupGroupServerNode(t, hubSrv.URL, "catA", "猫A")
		srvB, stB, rmB, gmB := setupGroupServerNode(t, hubSrv.URL, "catB", "猫B")
		_, _, rmC, _ := setupGroupServerNode(t, hubSrv.URL, "catC", "猫C")
		devB := rmB.Identity().DeviceID()
		devC := rmC.Identity().DeviceID()

		seedTrustedFriendOnServer(t, srvA, stA, rmA, rmB, "B")
		seedTrustedFriendOnServer(t, srvB, stB, rmB, rmA, "A")

		rec1 := httptest.NewRecorder()
		srvA.Handler().ServeHTTP(rec1, httptest.NewRequest(http.MethodPost, "/api/v1/friends/"+devB+"/topic", strings.NewReader("{}")))
		if rec1.Code != http.StatusOK {
			t.Fatalf("initial open status=%d body=%s", rec1.Code, rec1.Body.String())
		}
		var tp1 store.Topic
		_ = json.NewDecoder(rec1.Body).Decode(&tp1)
		gid1 := store.GroupIDFromExternalKey(tp1.ExternalKey)

		if err := gmB.SyncAll(ctx); err != nil {
			t.Fatal(err)
		}
		if err := gmB.InviteMember(ctx, gid1, friends.InviteTarget{
			DeviceID: devC,
			SignPub:  relay.B64U(rmC.Identity().PublicBytes()),
		}); err != nil {
			t.Fatal(err)
		}

		// Simulate local SQLite failure when persisting C into A's cat_group_members table.
		rawDB, err := sql.Open("sqlite", stA.Path())
		if err != nil {
			t.Fatal(err)
		}
		defer rawDB.Close()
		if _, err := rawDB.Exec("CREATE TRIGGER fail_insert_c BEFORE INSERT ON cat_group_members WHEN NEW.device_id='" + devC + "' BEGIN SELECT RAISE(ABORT, 'simulated write error'); END"); err != nil {
			t.Fatal(err)
		}

		rec2 := httptest.NewRecorder()
		srvA.Handler().ServeHTTP(rec2, httptest.NewRequest(http.MethodPost, "/api/v1/friends/"+devB+"/topic", strings.NewReader("{}")))
		if rec2.Code != http.StatusOK {
			t.Fatalf("second open status=%d body=%s", rec2.Code, rec2.Body.String())
		}
		var tp2 store.Topic
		_ = json.NewDecoder(rec2.Body).Decode(&tp2)
		if store.GroupIDFromExternalKey(tp2.ExternalKey) == gid1 {
			t.Fatalf("SECURITY REGRESSION: reused expanded room %s despite hub reporting 3 members", gid1)
		}
	})
}
