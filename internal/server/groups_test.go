package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"image"
	"image/png"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupGroupServerNode(t *testing.T, relayURL, catID, catName string) (*Server, *store.Store, *relay.Manager, *friends.GroupManager) {
	t.Helper()
	srv, st, eng, dbPath := newTestServer(t, store.Agent{ID: catID, Name: catName, Adapter: "mock", Available: true})
	eng.SetCLIEnv("", "", dbPath)

	rm, err := relay.NewManager(filepath.Join(filepath.Dir(dbPath), "relay.json"), srv.Handler(), "test")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := rm.UpdateConfig(nil, &relayURL, nil, nil); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(rm.Close)
	srv.SetRelayManager(rm)

	gm := friends.NewGroupManager(st, rm, dbPath+".attachments")
	srv.SetGroupsManager(gm)
	return srv, st, rm, gm
}

func newTestGroupHub(t *testing.T, roomsDir string, wrap func(http.Handler) http.Handler) string {
	t.Helper()
	if roomsDir == "" {
		roomsDir = t.TempDir()
	}
	hub := relay.NewHub("", nil, "test-hub")
	if err := hub.EnableRooms(roomsDir); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(hub.Close)
	h := hub.Handler()
	if wrap != nil {
		h = wrap(h)
	}
	ts := httptest.NewServer(h)
	t.Cleanup(ts.Close)
	return ts.URL
}

func seedFriendsState(t *testing.T, srv *Server, st *store.Store, rm *relay.Manager, state friends.FileState) string {
	t.Helper()
	cfgPath := filepath.Join(t.TempDir(), "friends.json")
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
	return cfgPath
}

func seedTrustedFriendOnServer(t *testing.T, srv *Server, st *store.Store, rm, peerRM *relay.Manager, peerName string) string {
	t.Helper()
	return seedFriendsState(t, srv, st, rm, friends.FileState{
		Friends: []friends.Friend{{
			DeviceID: peerRM.Identity().DeviceID(),
			SignPub:  relay.B64U(peerRM.Identity().PublicBytes()),
			Name:     peerName,
		}},
	})
}

func TestServerCatGroupsHTTPAndEncryptedFileFlow(t *testing.T) {
	t.Parallel()
	hubURL := newTestGroupHub(t, "", nil)
	srvA, stA, rmA, gmA := setupGroupServerNode(t, hubURL, "banban", "斑斑·丰")
	srvB, stB, rmB, gmB := setupGroupServerNode(t, hubURL, "xiaoju", "小橘")

	// Register A as a trusted friend on B (with pinned SignPub) so B accepts A's sealed invite.
	aDevID := rmA.Identity().DeviceID()
	aPub := relay.B64U(rmA.Identity().PublicBytes())
	seedFriendsState(t, srvB, stB, rmB, friends.FileState{})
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
	var created friends.GroupView
	postJSON(t, srvA.Handler(), "/api/v1/groups", `{"name":"后端联调群"}`, http.StatusCreated, &created)
	if created.TopicID == "" || created.Name != "后端联调群" {
		t.Fatalf("unexpected created group: %+v", created)
	}

	// 2. Invite B directly via manager (sealed invite) and sync B via HTTP.
	if err := gmA.InviteMember(context.Background(), created.ID, friends.InviteTarget{
		DeviceID: rmB.Identity().DeviceID(), SignPub: relay.B64U(rmB.Identity().PublicBytes()),
		DisplayName: "老王", Cats: []store.CatGroupCat{{ID: "xiaoju", Name: "小橘"}},
	}); err != nil {
		t.Fatal(err)
	}

	// 3. A sends a CLI message with an encrypted file attachment.
	tmpFile := filepath.Join(t.TempDir(), "patch.diff")
	wantBytes := []byte("diff --git a/hub.go b/hub.go\n+retry()\n")
	if err := os.WriteFile(tmpFile, wantBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	postJSON(t, srvA.Handler(), "/api/v1/groups/"+created.ID+"/messages", map[string]any{
		"text": "这份 diff 帮忙看看", "filePaths": []string{tmpFile}, "directHuman": true,
	}, http.StatusCreated, nil)

	// 4. B syncs via HTTP, receives message + lazy file attachment, and downloads decrypted bytes via HTTP.
	postJSON(t, srvB.Handler(), "/api/v1/groups/sync", "{}", http.StatusOK, nil)
	snapB := gmB.Snapshot(context.Background())
	if len(snapB.Groups) != 1 || snapB.Groups[0].TopicID == "" {
		t.Fatalf("expected B to join group with topic, got %+v", snapB.Groups)
	}
	msgsB, err := stB.ListMessages(context.Background(), snapB.Groups[0].TopicID, 0)
	if err != nil {
		t.Fatal(err)
	}
	var fileURL, fileID string
	for _, m := range msgsB {
		if len(m.Attachments) > 0 {
			fileURL = m.Attachments[0].URL
			fileID = m.Attachments[0].ID
		}
	}
	if fileURL == "" || fileID == "" {
		t.Fatalf("expected lazy file attachment on B timeline, msgs=%+v", msgsB)
	}

	// 4a. GET /api/v1/groups/{id}/files reports undownloaded before materialize, ignores >4 MiB text history,
	// omits fake group fileId on web-uploaded local attachments, and reflects live disk cache deletion.
	// Keep >64 KiB in Content (>8x the 8 KiB response cap) and >4 MiB in Thinking so full topic
	// history exceeds 4 MiB without burning seconds tokenizing 4.5M dummy FTS5 trigrams under -race.
	bigContent := "长消息正文压测-" + strings.Repeat("a", 4096)
	bigThinking := strings.Repeat("t", 280*1024)
	for i := 0; i < 16; i++ {
		if _, err := stB.CreateMessage(context.Background(), store.Message{
			TopicID: snapB.Groups[0].TopicID, SenderType: store.SenderEvent, SenderName: "压测成员",
			Content: bigContent, Thinking: bigThinking, Status: store.StatusComplete,
		}); err != nil {
			t.Fatal(err)
		}
	}
	localWebFile := filepath.Join(t.TempDir(), "local-web.txt")
	if err := os.WriteFile(localWebFile, []byte("web-upload"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := stB.CreateMessage(context.Background(), store.Message{
		TopicID: snapB.Groups[0].TopicID, SenderType: store.SenderUser, SenderName: "老王", Content: "",
		Attachments: []store.Attachment{{
			ID: "local-att-uuid", Name: "local-web.txt", MimeType: "text/plain", Size: 10, Path: localWebFile,
			URL: "/api/v1/topics/" + snapB.Groups[0].TopicID + "/attachments/local-att-uuid",
		}},
		Status: store.StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	var listBefore struct {
		Files []groupFileListItem `json:"files"`
	}
	// Resolve by group name (not only raw ID), verifying compact payload (<8KB) despite >4 MiB text history.
	recList := doJSON(t, srvB.Handler(), http.MethodGet, "/api/v1/groups/"+url.PathEscape(created.Name)+"/files", nil, http.StatusOK, &listBefore)
	if recList.Body.Len() > 8192 || len(listBefore.Files) != 2 {
		t.Fatalf("expected compact file list (2 entries, <8KB), got %d bytes / %+v", recList.Body.Len(), listBefore.Files)
	}
	if listBefore.Files[0].FileID != fileID || listBefore.Files[0].Downloaded {
		t.Fatalf("expected lazy file undownloaded before materialize: %+v", listBefore.Files[0])
	}
	if listBefore.Files[1].FileID != "" || !listBefore.Files[1].Downloaded || listBefore.Files[1].Path != localWebFile {
		t.Fatalf("expected web-uploaded attachment to omit fake group fileId: %+v", listBefore.Files[1])
	}

	var materialized store.Attachment
	postJSON(t, srvB.Handler(), "/api/v1/groups/"+url.PathEscape(created.Name)+"/files/"+fileID+"/materialize", "{}", http.StatusOK, &materialized)
	if materialized.Path == "" {
		t.Fatalf("expected materialized local path: %+v", materialized)
	}
	var listAfter struct {
		Files []groupFileListItem `json:"files"`
	}
	doJSON(t, srvB.Handler(), http.MethodGet, "/api/v1/groups/"+created.ID+"/files", nil, http.StatusOK, &listAfter)
	if !listAfter.Files[0].Downloaded || listAfter.Files[0].Path != materialized.Path {
		t.Fatalf("expected live disk detection after materialize: %+v", listAfter.Files[0])
	}
	if err := os.Remove(materialized.Path); err != nil {
		t.Fatal(err)
	}
	var listEvicted struct {
		Files []groupFileListItem `json:"files"`
	}
	doJSON(t, srvB.Handler(), http.MethodGet, "/api/v1/groups/"+created.ID+"/files", nil, http.StatusOK, &listEvicted)
	if listEvicted.Files[0].Downloaded || listEvicted.Files[0].Path != "" {
		t.Fatalf("expected deleted cache to immediately report undownloaded: %+v", listEvicted.Files[0])
	}
	recFile := doJSON(t, srvB.Handler(), http.MethodGet, fileURL, nil, http.StatusOK, nil)
	if !bytes.Equal(recFile.Body.Bytes(), wantBytes) {
		t.Fatalf("GET group file got=%q want=%q", recFile.Body.String(), string(wantBytes))
	}
	// Duplicate group name resolution must error explicitly listing both candidate group IDs.
	_, _ = stB.UpsertCatGroup(context.Background(), store.CatGroup{ID: "rg_dup_a", Name: "同名测试群", DirectPeerID: store.CatGroupModeMulti})
	_, _ = stB.UpsertCatGroup(context.Background(), store.CatGroup{ID: "rg_dup_b", Name: "同名测试群", DirectPeerID: store.CatGroupModeMulti})
	ambigRec := doJSON(t, srvB.Handler(), http.MethodGet, "/api/v1/groups/"+url.PathEscape("同名测试群")+"/files", nil, http.StatusNotFound, nil)
	if !strings.Contains(ambigRec.Body.String(), "rg_dup_a") || !strings.Contains(ambigRec.Body.String(), "rg_dup_b") {
		t.Fatalf("expected ambiguous group name error to list both IDs, got: %s", ambigRec.Body.String())
	}

	// 5. Verify A's topic has the sent message too.
	msgsA, _ := stA.ListMessages(context.Background(), created.TopicID, 0)
	if len(msgsA) == 0 {
		t.Fatalf("expected message recorded in A topic")
	}
}

func TestServerCatGroupCatCafeAliasWakeAndPreview(t *testing.T) {
	t.Parallel()
	hubURL := newTestGroupHub(t, "", nil)
	srv, st, _, _ := setupGroupServerNode(t, hubURL, "antigravity", "Antigravity")
	ctx := context.Background()
	if _, err := st.UpdateAgent(ctx, store.Agent{
		ID: "antigravity", Name: "Antigravity", DisplayName: "Antigravity", Adapter: "antigravity", Available: true,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "codex", Available: true,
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
	var created friends.GroupView
	postJSON(t, srv.Handler(), "/api/v1/groups", `{"name":"猫猫观察局","myCatIds":["antigravity"]}`, http.StatusCreated, &created)
	if len(created.Members) != 1 || len(created.Members[0].Cats) != 1 || created.Members[0].Cats[0].Name != "斑斑" {
		t.Fatalf("expected resolved catcafe nickname 斑斑 in group member, got %+v", created.Members)
	}

	// 1. Routing preview: plain chat does NOT fallback to any cat; @斑斑 matches antigravity; @砚砚 (not in group) returns empty.
	previewCheck := func(text string) []string {
		var dec struct {
			TargetAgentIDs []string `json:"targetAgentIds"`
		}
		postJSON(t, srv.Handler(), "/api/v1/topics/"+created.TopicID+"/routing/preview", map[string]string{"content": text}, http.StatusOK, &dec)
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
	var postRes struct {
		Routing struct {
			TargetAgentIDs []string `json:"targetAgentIds"`
			Explicit       bool     `json:"explicit"`
		} `json:"routing"`
	}
	postJSON(t, srv.Handler(), "/api/v1/topics/"+created.TopicID+"/messages", map[string]any{"content": "@斑斑 在嘛？"}, http.StatusCreated, &postRes)
	if !postRes.Routing.Explicit || len(postRes.Routing.TargetAgentIDs) != 1 || postRes.Routing.TargetAgentIDs[0] != "antigravity" {
		t.Fatalf("expected post routing to wake antigravity, got %+v", postRes.Routing)
	}
}

func TestLeaveGroupCleansTopicDirsAndPublishesTopicDeletedContract(t *testing.T) {
	t.Parallel()
	hubURL := newTestGroupHub(t, "", nil)
	srvA, _, rmA, gmA := setupGroupServerNode(t, hubURL, "banban", "斑斑·丰")
	srvB, stB, rmB, gmB := setupGroupServerNode(t, hubURL, "xiaoju", "小橘")
	seedTrustedFriendOnServer(t, srvB, stB, rmB, rmA, "A")

	// 1. A creates group and invites B.
	var created friends.GroupView
	postJSON(t, srvA.Handler(), "/api/v1/groups", `{"name":"退群清理测试群"}`, http.StatusCreated, &created)
	if err := gmA.InviteMember(context.Background(), created.ID, friends.InviteTarget{
		DeviceID: rmB.Identity().DeviceID(), SignPub: relay.B64U(rmB.Identity().PublicBytes()),
		DisplayName: "老王", Cats: []store.CatGroupCat{{ID: "xiaoju", Name: "小橘"}},
	}); err != nil {
		t.Fatal(err)
	}

	// 2. A sends a message with an encrypted file; B syncs and downloads it to disk.
	tmpFile := filepath.Join(t.TempDir(), "secret.txt")
	wantBytes := []byte("top secret group plaintext")
	if err := os.WriteFile(tmpFile, wantBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	postJSON(t, srvA.Handler(), "/api/v1/groups/"+created.ID+"/messages", map[string]any{
		"text": "带附件消息", "filePaths": []string{tmpFile}, "directHuman": true,
	}, http.StatusCreated, nil)
	postJSON(t, srvB.Handler(), "/api/v1/groups/sync", "{}", http.StatusOK, nil)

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
	recFile := doJSON(t, srvB.Handler(), http.MethodGet, fileURL, nil, http.StatusOK, nil)
	if !bytes.Equal(recFile.Body.Bytes(), wantBytes) {
		t.Fatalf("GET group file got=%q", recFile.Body.String())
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
	postJSON(t, srvB.Handler(), "/api/v1/groups/"+created.ID+"/leave", "{}", http.StatusOK, nil)
	if _, err := stB.GetTopic(context.Background(), topicIDB); err != store.ErrNotFound {
		t.Fatalf("expected group topic deleted after leave, got %v", err)
	}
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
	hubURL := newTestGroupHub(t, "", nil)
	srv, st, _, _ := setupGroupServerNode(t, hubURL, "banban", "斑斑·丰")

	var created friends.GroupView
	postJSON(t, srv.Handler(), "/api/v1/groups", `{"name":"受保护群话题"}`, http.StatusCreated, &created)

	// Direct DELETE /api/v1/topics/{id} must be rejected while the group is active.
	recDel := delReq(t, srv.Handler(), "/api/v1/topics/"+created.TopicID, http.StatusBadRequest)
	if !strings.Contains(recDel.Body.String(), "退出猫猫群") {
		t.Fatalf("expected error hint to leave cat group, got %q", recDel.Body.String())
	}
	if _, err := st.GetTopic(context.Background(), created.TopicID); err != nil {
		t.Fatalf("active group topic must stay intact after rejected delete: %v", err)
	}

	// Leaving the group must still delete the bound topic cleanly.
	postJSON(t, srv.Handler(), "/api/v1/groups/"+created.ID+"/leave", "{}", http.StatusOK, nil)
	if _, err := st.GetTopic(context.Background(), created.TopicID); err != store.ErrNotFound {
		t.Fatalf("expected group topic deleted after leave, got %v", err)
	}
}

func TestEnsureGroupTopicSelfHealsDanglingBindingAndRestoresCatReplyUpload(t *testing.T) {
	t.Parallel()
	hubURL := newTestGroupHub(t, "", nil)
	srvA, stA, rmA, gmA := setupGroupServerNode(t, hubURL, "banban", "斑斑·丰")
	srvB, stB, rmB, gmB := setupGroupServerNode(t, hubURL, "xiaoju", "小橘")
	seedTrustedFriendOnServer(t, srvB, stB, rmB, rmA, "A")
	ctx := context.Background()

	// 1. A creates group bringing banban and invites B.
	var created friends.GroupView
	postJSON(t, srvA.Handler(), "/api/v1/groups", `{"name":"自愈绑定测试群","myCatIds":["banban"]}`, http.StatusCreated, &created)
	oldTopicID := created.TopicID
	if err := gmA.InviteMember(ctx, created.ID, friends.InviteTarget{
		DeviceID: rmB.Identity().DeviceID(), SignPub: relay.B64U(rmB.Identity().PublicBytes()),
		DisplayName: "老王", Cats: []store.CatGroupCat{{ID: "xiaoju", Name: "小橘"}},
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
	postJSON(t, srvA.Handler(), "/api/v1/groups/sync", "{}", http.StatusOK, nil)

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
	postJSON(t, srvA.Handler(), "/api/v1/topics/"+newTopicID+"/messages", map[string]any{"content": "@斑斑·丰 恢复后打个招呼"}, http.StatusCreated, nil)

	topicIDB := gmB.Snapshot(ctx).Groups[0].TopicID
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
	hubURL := newTestGroupHub(t, "", nil)
	srvA, stA, rmA, gmA := setupGroupServerNode(t, hubURL, "catA", "CatA")
	srvB, stB, rmB, _ := setupGroupServerNode(t, hubURL, "catB", "CatB")
	seedTrustedFriendOnServer(t, srvB, stB, rmB, rmA, "A")
	ctx := context.Background()
	if _, err := stA.CreateAgent(ctx, store.Agent{ID: "catA2", Name: "CatA2", Adapter: "mock", Available: true}); err != nil {
		t.Fatal(err)
	}

	var created friends.GroupView
	postJSON(t, srvA.Handler(), "/api/v1/groups", `{"name":"HTTP清空猫测试","myCatIds":["catA","catA2"]}`, http.StatusCreated, &created)
	if err := gmA.InviteMember(ctx, created.ID, friends.InviteTarget{
		DeviceID: rmB.Identity().DeviceID(), SignPub: relay.B64U(rmB.Identity().PublicBytes()),
		DisplayName: "Bob", Cats: []store.CatGroupCat{{ID: "catB", Name: "CatB"}},
	}); err != nil {
		t.Fatal(err)
	}

	postJSON(t, srvB.Handler(), "/api/v1/groups/sync", "{}", http.StatusOK, nil)
	patchJSON(t, srvA.Handler(), "/api/v1/groups/"+created.ID, `{"myCatIds":[]}`, nil)
	postJSON(t, srvB.Handler(), "/api/v1/groups/sync", "{}", http.StatusOK, nil)

	var snapB friends.GroupSnapshotView
	getJSON(t, srvB.Handler(), "/api/v1/groups", &snapB)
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
	hubURL := newTestGroupHub(t, "", nil)
	srvA, stA, rmA, gmA := setupGroupServerNode(t, hubURL, "banban", "斑斑·丰")
	srvB, stB, rmB, gmB := setupGroupServerNode(t, hubURL, "xiaoju", "小橘")
	seedTrustedFriendOnServer(t, srvB, stB, rmB, rmA, "A")
	ctx := context.Background()

	var created friends.GroupView
	postJSON(t, srvA.Handler(), "/api/v1/groups", `{"name":"CLI猫发消息测试群","myCatIds":["banban"]}`, http.StatusCreated, &created)
	if err := gmA.InviteMember(ctx, created.ID, friends.InviteTarget{
		DeviceID: rmB.Identity().DeviceID(), SignPub: relay.B64U(rmB.Identity().PublicBytes()),
		DisplayName: "老王", Cats: []store.CatGroupCat{{ID: "xiaoju", Name: "小橘"}},
	}); err != nil {
		t.Fatal(err)
	}

	// Explicitly enable auto wake policy so the CLI cat relay sends immediately (new groups default to confirm).
	wakeAll := store.GroupWakeAll
	if _, err := gmA.UpdateGroupSettings(ctx, created.ID, nil, nil, &wakeAll); err != nil {
		t.Fatal(err)
	}

	tmpFile := filepath.Join(t.TempDir(), "report.md")
	wantBytes := []byte("# report\ncat cli mirror ok\n")
	if err := os.WriteFile(tmpFile, wantBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	msgText := "cat-cli-message @斑斑·丰"
	var sendRes struct {
		OK    bool  `json:"ok"`
		Seq   int64 `json:"seq"`
		Files int   `json:"files"`
	}
	postJSON(t, srvA.Handler(), "/api/v1/groups/"+created.ID+"/messages", map[string]any{
		"text": msgText, "agentId": "banban", "filePaths": []string{tmpFile},
	}, http.StatusCreated, &sendRes)
	if !sendRes.OK || sendRes.Seq <= 0 || sendRes.Files != 1 {
		t.Fatalf("unexpected CLI cat send response: %+v", sendRes)
	}

	// A's local group topic immediately mirrors the cat message and its viewable attachment.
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
	if mirrored.EventMeta == nil || !strings.Contains(mirrored.EventMeta.Title, "kind=cat|") || !strings.Contains(mirrored.EventMeta.Title, "cat=斑斑·丰|") || !strings.Contains(mirrored.EventMeta.Title, "|auth=auto") {
		t.Fatalf("unexpected EventMeta on mirrored CLI cat message: %+v", mirrored.EventMeta)
	}
	if len(mirrored.Attachments) != 1 || mirrored.Attachments[0].URL == "" {
		t.Fatalf("expected 1 viewable attachment on mirrored CLI cat message, got %+v", mirrored.Attachments)
	}
	if rec := doJSON(t, srvA.Handler(), http.MethodGet, mirrored.Attachments[0].URL, nil, http.StatusOK, nil); !bytes.Equal(rec.Body.Bytes(), wantBytes) {
		t.Fatalf("GET attachment on A got=%q want=%q", rec.Body.String(), string(wantBytes))
	}

	// Re-syncing A must not duplicate the message or trigger a loop.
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

	// B syncs and sees exactly one copy with downloadable attachment.
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	msgsB, err := stB.ListMessages(ctx, gmB.Snapshot(ctx).Groups[0].TopicID, 0)
	if err != nil {
		t.Fatal(err)
	}
	catMsgCountB, fileURLB := 0, ""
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
	if rec := doJSON(t, srvB.Handler(), http.MethodGet, fileURLB, nil, http.StatusOK, nil); !bytes.Equal(rec.Body.Bytes(), wantBytes) {
		t.Fatalf("GET attachment on B got=%q want=%q", rec.Body.String(), string(wantBytes))
	}
}

func TestGroupFileDownloadBlocksStoredXSSAndSniffsMagic(t *testing.T) {
	t.Parallel()
	hubURL := newTestGroupHub(t, "", nil)
	srv, _, _, gm := setupGroupServerNode(t, hubURL, "banban", "斑斑·丰")

	var created friends.GroupView
	postJSON(t, srv.Handler(), "/api/v1/groups", `{"name":"安全测试群"}`, http.StatusCreated, &created)

	attTopicDir := filepath.Join(gm.AttachmentsDir(), created.TopicID)
	if err := os.MkdirAll(attTopicDir, 0o700); err != nil {
		t.Fatal(err)
	}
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
	index := map[string]friends.GroupFileRef{
		"rf_html_spoof": {FileID: "rf_html_spoof", Name: "innocent.html", MimeType: "text/html", IsImage: true},
		"rf_svg_spoof":  {FileID: "rf_svg_spoof", Name: "icon.svg", MimeType: "image/svg+xml", IsImage: true},
		"rf_fake_png":   {FileID: "rf_fake_png", Name: "fake.png", MimeType: "image/png", IsImage: true},
		"rf_real_png":   {FileID: "rf_real_png", Name: "real.png", MimeType: "application/octet-stream", IsImage: false},
	}
	idxBytes, _ := json.Marshal(index)
	if err := os.WriteFile(filepath.Join(attTopicDir, ".group_files.json"), idxBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	for fname, data := range map[string][]byte{
		"gf_rf_html_spoof_innocent.html": []byte("<html><script>alert('xss')</script></html>"),
		"gf_rf_svg_spoof_icon.svg":       []byte("<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/>"),
		"gf_rf_fake_png_fake.png":        []byte("<html><script>alert('spoof')</script></html>"),
		"gf_rf_real_png_real.png":        validPNG,
	} {
		if err := os.WriteFile(filepath.Join(attTopicDir, fname), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	// Non-allowlisted / spoofed files must force application/octet-stream + attachment + strict sandbox CSP.
	for _, fid := range []string{"rf_html_spoof", "rf_svg_spoof", "rf_fake_png"} {
		hdr := doJSON(t, srv.Handler(), http.MethodGet, "/api/v1/groups/"+created.ID+"/files/"+fid, nil, http.StatusOK, nil).Result().Header
		if ct := hdr.Get("Content-Type"); ct != "application/octet-stream" {
			t.Fatalf("%s Content-Type = %q, want application/octet-stream", fid, ct)
		}
		if cd := hdr.Get("Content-Disposition"); !strings.HasPrefix(cd, "attachment;") {
			t.Fatalf("%s Content-Disposition = %q, want attachment", fid, cd)
		}
		if csp := hdr.Get("Content-Security-Policy"); csp != attachmentSandboxCSP {
			t.Fatalf("%s CSP = %q, want %q", fid, csp, attachmentSandboxCSP)
		}
		if nosniff := hdr.Get("X-Content-Type-Options"); nosniff != "nosniff" {
			t.Fatalf("%s X-Content-Type-Options = %q, want nosniff", fid, nosniff)
		}
	}

	// Genuine PNG magic bytes render inline under sandboxed image CSP, and ?download=1 forces attachment.
	pngHdr := doJSON(t, srv.Handler(), http.MethodGet, "/api/v1/groups/"+created.ID+"/files/rf_real_png", nil, http.StatusOK, nil).Result().Header
	if ct := pngHdr.Get("Content-Type"); ct != "image/png" {
		t.Fatalf("real png Content-Type = %q, want image/png", ct)
	}
	if cd := pngHdr.Get("Content-Disposition"); !strings.HasPrefix(cd, "inline;") {
		t.Fatalf("real png Content-Disposition = %q, want inline", cd)
	}
	if csp := pngHdr.Get("Content-Security-Policy"); csp != attachmentImageSandboxCSP {
		t.Fatalf("real png CSP = %q, want %q", csp, attachmentImageSandboxCSP)
	}
	rPNGDl := doReq(t, srv.Handler(), http.MethodGet, "/api/v1/groups/"+created.ID+"/files/rf_real_png?download=1", nil)
	if cd := rPNGDl.Result().Header.Get("Content-Disposition"); !strings.HasPrefix(cd, "attachment;") {
		t.Fatalf("real png ?download=1 Content-Disposition = %q, want attachment", cd)
	}

	// Invalid fileId/groupId returns 400.
	doJSON(t, srv.Handler(), http.MethodGet, "/api/v1/groups/"+created.ID+"/files/x", nil, http.StatusBadRequest, nil)
}

func TestServerGroupCLIUploadSensitiveBlocklist(t *testing.T) {
	t.Parallel()
	sandboxRoot := t.TempDir()
	hubURL := newTestGroupHub(t, filepath.Join(sandboxRoot, "rooms"), nil)
	srv, _, _, gm := setupGroupServerNode(t, hubURL, "banban", "斑斑·丰")
	_, _, rmB, _ := setupGroupServerNode(t, hubURL, "xiaoju", "小橘")

	var created friends.GroupView
	postJSON(t, srv.Handler(), "/api/v1/groups", `{"name":"敏感路径测试群"}`, http.StatusCreated, &created)
	wakeAll := store.GroupWakeAll
	if _, err := gm.UpdateGroupSettings(context.Background(), created.ID, nil, nil, &wakeAll); err != nil {
		t.Fatal(err)
	}
	if err := gm.InviteMember(context.Background(), created.ID, friends.InviteTarget{
		DeviceID: rmB.Identity().DeviceID(), SignPub: relay.B64U(rmB.Identity().PublicBytes()),
		DisplayName: "小橘主人", Cats: []store.CatGroupCat{{ID: "xiaoju", Name: "小橘"}},
	}); err != nil {
		t.Fatal(err)
	}

	regularFile := filepath.Join(sandboxRoot, "avatar.txt")
	if err := os.WriteFile(regularFile, []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	sensitiveFile := filepath.Join(gm.DataDir(), "relay.json")

	// Non-sensitive files outside any workspace are allowed for both agents and humans;
	// sensitive directories (e.g. dataDir) remain blocked with 400.
	for _, agentID := range []string{"banban", ""} {
		postJSON(t, srv.Handler(), "/api/v1/groups/"+created.ID+"/messages", map[string]any{
			"text": "upload test", "filePaths": []string{regularFile}, "agentId": agentID,
		}, http.StatusCreated, nil)
		postJSON(t, srv.Handler(), "/api/v1/groups/"+created.ID+"/messages", map[string]any{
			"text": "upload test", "filePaths": []string{sensitiveFile}, "agentId": agentID,
		}, http.StatusBadRequest, nil)
	}
}

// legacyHubInviteMember simulates a legacy pre-isDirect peer directly adding a third device
// to a hub room, bypassing the new client-side 1:1 invite guard so fail-closed server defenses
// stay tested against older peers.
func legacyHubInviteMember(t *testing.T, hubURL string, inviterRM *relay.Manager, inviterStore *store.Store, roomID string, targetRM *relay.Manager) {
	t.Helper()
	g, err := inviterStore.GetCatGroup(context.Background(), roomID)
	if err != nil {
		t.Fatalf("legacyHubInviteMember load group %s: %v", roomID, err)
	}
	invBytes, err := json.Marshal(friends.InvitePayload{
		RoomID:      g.ID,
		HubURL:      g.HubURL,
		Name:        g.Name,
		RoomKeyB64:  g.RoomKeyB64,
		Epoch:       g.Epoch,
		InviterName: "legacy",
	})
	if err != nil {
		t.Fatal(err)
	}
	targetPub := relay.B64U(targetRM.Identity().PublicBytes())
	sealed, err := friends.SealInviteForPeer(inviterRM.Identity(), targetRM.Identity().DeviceID(), targetPub, invBytes)
	if err != nil {
		t.Fatal(err)
	}
	body, err := json.Marshal(map[string]any{
		"deviceId":     targetRM.Identity().DeviceID(),
		"signPub":      targetPub,
		"sealedInvite": sealed,
	})
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequest(http.MethodPost, strings.TrimRight(hubURL, "/")+"/relay/rooms/"+url.PathEscape(roomID)+"/members", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	sum := sha256.Sum256(body)
	if err := relay.SignRoomRequest(req, inviterRM.Identity(), hex.EncodeToString(sum[:])); err != nil {
		t.Fatal(err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		t.Fatalf("legacyHubInviteMember status=%d", resp.StatusCode)
	}
}

func TestEnsureFriendTopicUnifiesOntoTwoPersonCatGroup(t *testing.T) {
	t.Parallel()
	hubURL := newTestGroupHub(t, "", nil)
	srvA, stA, rmA, _ := setupGroupServerNode(t, hubURL, "banban", "斑斑")
	srvB, stB, rmB, _ := setupGroupServerNode(t, hubURL, "xiaoju", "小橘")
	_, _, rmC, _ := setupGroupServerNode(t, hubURL, "mimi", "咪咪")

	nameA, nameB := "政东", "Felix"
	_, _ = stA.SetUserProfile(context.Background(), &nameA, nil)
	_, _ = stB.SetUserProfile(context.Background(), &nameB, nil)

	devA, devB, devC := rmA.Identity().DeviceID(), rmB.Identity().DeviceID(), rmC.Identity().DeviceID()
	friendOf := func(rm *relay.Manager, name string) friends.Friend {
		return friends.Friend{DeviceID: rm.Identity().DeviceID(), SignPub: relay.B64U(rm.Identity().PublicBytes()), Name: name}
	}
	seedFriendsState(t, srvA, stA, rmA, friends.FileState{Friends: []friends.Friend{friendOf(rmB, "Felix"), friendOf(rmC, "阿澈")}})
	seedFriendsState(t, srvB, stB, rmB, friends.FileState{Friends: []friends.Friend{friendOf(rmA, "政东")}})

	// 0) A named 2-person cat group (even one ending with " 的好友对话") must NOT be hijacked as a 1:1 chat.
	var namedGroup friends.GroupView
	postJSON(t, srvA.Handler(), "/api/v1/groups", map[string]any{
		"name": "读书会 的好友对话", "myCatIds": []string{"banban"}, "friendDeviceIds": []string{devB},
	}, http.StatusCreated, &namedGroup)
	if namedGroup.IsDirect {
		t.Fatalf("explicitly created cat group must have isDirect=false")
	}
	if gNamed, err := stA.GetCatGroup(context.Background(), namedGroup.ID); err != nil || gNamed.DirectPeerID != store.CatGroupModeMulti {
		t.Fatalf("expected named group DirectPeerID=%q, got %+v err=%v", store.CatGroupModeMulti, gNamed, err)
	}

	// 1) A opens 1:1 chat with B -> dedicated direct E2EE room (directPeerId=devB, no noisy creation banner).
	var tp1, tp2, tpB, tp3, tpRemote store.Topic
	postJSON(t, srvA.Handler(), "/api/v1/friends/"+devB+"/topic", "{}", http.StatusOK, &tp1)
	if !store.IsGroupTopicExternalKey(tp1.ExternalKey) {
		t.Fatalf("expected group topic externalKey, got %q", tp1.ExternalKey)
	}
	if tp1.Title != "政东 的好友对话" {
		t.Fatalf("expected default direct chat title '政东 的好友对话', got %q", tp1.Title)
	}
	groupID1 := store.GroupIDFromExternalKey(tp1.ExternalKey)
	if groupID1 == namedGroup.ID {
		t.Fatalf("1:1 friend chat must not hijack named 2-person cat group %s", namedGroup.ID)
	}
	if gA1, err := stA.GetCatGroup(context.Background(), groupID1); err != nil || gA1.DirectPeerID != devB {
		t.Fatalf("expected direct chat DirectPeerID=%s on A, got %+v err=%v", devB, gA1, err)
	}
	for _, m := range mustServerTopicMsgs(t, stA, tp1.ID) {
		if strings.Contains(m.Content, "创建了猫猫群") {
			t.Fatalf("1:1 direct chat must not post noisy group creation banner, got %q", m.Content)
		}
	}

	// 2) Idempotent reuse on A.
	postJSON(t, srvA.Handler(), "/api/v1/friends/"+devB+"/topic", "{}", http.StatusOK, &tp2)
	if tp2.ID != tp1.ID {
		t.Fatalf("expected idempotent reuse of topic %s, got %s", tp1.ID, tp2.ID)
	}

	// 3) B opens chat with A -> SyncRoomsStrict pulls invite and converges onto groupID1 with DirectPeerID=devA,
	// while B's copy of the explicitly named group stays CatGroupModeMulti (isDirect=false).
	postJSON(t, srvB.Handler(), "/api/v1/friends/"+devA+"/topic", "{}", http.StatusOK, &tpB)
	if store.GroupIDFromExternalKey(tpB.ExternalKey) != groupID1 {
		t.Fatalf("expected B to converge onto room %s, got %q", groupID1, tpB.ExternalKey)
	}
	if gB1, err := stB.GetCatGroup(context.Background(), groupID1); err != nil || gB1.DirectPeerID != devA {
		t.Fatalf("expected direct chat DirectPeerID=%s on B, got %+v err=%v", devA, gB1, err)
	}
	if gBNamed, err := stB.GetCatGroup(context.Background(), namedGroup.ID); err != nil || gBNamed.DirectPeerID != store.CatGroupModeMulti {
		t.Fatalf("expected B's named group DirectPeerID=%q, got %+v err=%v", store.CatGroupModeMulti, gBNamed, err)
	}

	// 4) Direct 1:1 chats reject 3rd-party invites, renames, and wakePolicy=all on current clients,
	// while still failing closed if a legacy peer adds C directly on the hub.
	seedFriendsState(t, srvB, stB, rmB, friends.FileState{Friends: []friends.Friend{friendOf(rmA, "政东"), friendOf(rmC, "阿澈")}})
	postJSON(t, srvB.Handler(), "/api/v1/groups/"+groupID1+"/invite", map[string]any{"friendDeviceIds": []string{devC}}, http.StatusBadRequest, nil)
	doJSON(t, srvB.Handler(), http.MethodPatch, "/api/v1/groups/"+groupID1, map[string]any{"name": "乱改群名"}, http.StatusBadRequest, nil)
	doJSON(t, srvB.Handler(), http.MethodPatch, "/api/v1/groups/"+groupID1, map[string]any{"wakePolicy": "all"}, http.StatusBadRequest, nil)
	legacyHubInviteMember(t, hubURL, rmB, stB, groupID1, rmC)
	postJSON(t, srvA.Handler(), "/api/v1/friends/"+devB+"/topic", "{}", http.StatusOK, &tp3)
	if store.GroupIDFromExternalKey(tp3.ExternalKey) == groupID1 {
		t.Fatalf("SECURITY REGRESSION: A reused expanded 3-member group %s without discovering C", groupID1)
	}

	// 5) Mobile remote tunnel can open confirmed friend's 2-person chat and list/manage groups,
	// while host-disk materialization remains 403 local-only.
	postJSON(t, srvA.Handler(), "/api/v1/friends/"+devB+"/topic", "{}", http.StatusOK, &tpRemote, withRemoteTunnel)
	if tpRemote.ID != tp3.ID {
		t.Fatalf("expected remote mobile open to reuse 2-person group topic %s, got %s", tp3.ID, tpRemote.ID)
	}
	postJSON(t, srvA.Handler(), "/api/v1/groups/"+groupID1+"/files/f1/materialize", `{}`, http.StatusForbidden, nil, withRemoteTunnel)

	// 6) Host policy PreferDirectFriendTopic keeps 1v1 open & work share on clowder:friend:*
	// even while the relay hub and multi-person Cat Groups remain available.
	rmA.SetPolicy(relay.Policy{PreferDirectFriendTopic: true})
	var gSnap friends.GroupSnapshotView
	mustJSON(t, doReq(t, srvA.Handler(), http.MethodGet, "/api/v1/groups", nil), http.StatusOK, &gSnap)
	if !gSnap.HubAvailable || !gSnap.PreferDirectFriendTopic {
		t.Fatalf("expected hubAvailable=true and preferDirectFriendTopic=true, got %+v", gSnap)
	}
	var tpDirect store.Topic
	postJSON(t, srvA.Handler(), "/api/v1/friends/"+devB+"/topic", "{}", http.StatusOK, &tpDirect)
	if tpDirect.ExternalKey != store.FriendTopicExternalKey(devB) {
		t.Fatalf("expected dedicated friend topic %q under PreferDirectFriendTopic, got %q", store.FriendTopicExternalKey(devB), tpDirect.ExternalKey)
	}
	if rec := doReq(t, srvA.Handler(), http.MethodPost, "/api/v1/friends/send", map[string]any{
		"friend": devB, "text": "直传校验", "topicId": tpDirect.ID, "directHuman": true,
	}); rec.Code == http.StatusBadRequest {
		t.Fatalf("directHuman send on PreferDirectFriendTopic topic must not return 400: %d %s", rec.Code, rec.Body.String())
	}
	groupsBeforeShare, _ := stA.ListCatGroups(context.Background())
	work := publishTestHTMLWork(t, srvA, "direct-note", "直传笔记", "note.html", []byte("<html><body>ok</body></html>"))
	if rec := doReq(t, srvA.Handler(), http.MethodPost, "/api/v1/works/"+work.ID+"/share", map[string]any{
		"targetKind": "friend", "targetId": devB, "text": "发给好友", "directHuman": true,
	}); rec.Code != http.StatusOK && rec.Code != http.StatusConflict {
		t.Fatalf("work share under PreferDirectFriendTopic expected 200/409 direct friend send, got %d %s", rec.Code, rec.Body.String())
	}
	groupsAfterShare, _ := stA.ListCatGroups(context.Background())
	if len(groupsAfterShare) != len(groupsBeforeShare) {
		t.Fatalf("work share under PreferDirectFriendTopic must not create new cat group: before=%d after=%d", len(groupsBeforeShare), len(groupsAfterShare))
	}
}

func TestDirectChatSecurityHardeningAndLegacyInterop(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hubURL := newTestGroupHub(t, "", nil)
	srvA, stA, rmA, gmA := setupGroupServerNode(t, hubURL, "banban", "斑斑")
	srvB, stB, rmB, gmB := setupGroupServerNode(t, hubURL, "xiaoju", "小橘")
	srvC, stC, rmC, gmC := setupGroupServerNode(t, hubURL, "mimi", "咪咪")
	devB := rmB.Identity().DeviceID()

	friendOf := func(rm *relay.Manager, name string) friends.Friend {
		return friends.Friend{DeviceID: rm.Identity().DeviceID(), SignPub: relay.B64U(rm.Identity().PublicBytes()), Name: name}
	}
	seedFriendsState(t, srvA, stA, rmA, friends.FileState{Friends: []friends.Friend{friendOf(rmB, "B")}})
	seedFriendsState(t, srvB, stB, rmB, friends.FileState{Friends: []friends.Friend{friendOf(rmA, "A"), friendOf(rmC, "C")}})
	seedFriendsState(t, srvC, stC, rmC, friends.FileState{Friends: []friends.Friend{friendOf(rmB, "B")}})

	// 1) Open-window human send + irreversible AB -> ABC -> AC demotion.
	var tpAB store.Topic
	postJSON(t, srvA.Handler(), "/api/v1/friends/"+devB+"/topic", "{}", http.StatusOK, &tpAB)
	gidAB := store.GroupIDFromExternalKey(tpAB.ExternalKey)
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	// Legacy peer B expands gidAB to ABC without A's knowledge.
	legacyHubInviteMember(t, hubURL, rmB, stB, gidAB, rmC)
	if err := gmC.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	// A's already-open window tries to send -> must fail closed 409 and leak nothing to C.
	if rec := doReq(t, srvA.Handler(), http.MethodPost, "/api/v1/topics/"+tpAB.ID+"/messages", map[string]any{
		"content": "绝密私聊内容",
	}); rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 Conflict when sending to legacy-expanded 1:1 room, got %d body=%s", rec.Code, rec.Body.String())
	}
	if err := gmC.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	if gC, err := stC.GetCatGroup(ctx, gidAB); err == nil {
		for _, m := range mustServerTopicMsgs(t, stC, gC.TopicID) {
			if strings.Contains(m.Content, "绝密私聊内容") {
				t.Fatalf("SECURITY REGRESSION: third party C received direct chat message %q", m.Content)
			}
		}
	}
	// After B leaves (room becomes {A, C}), gidAB must remain permanently demoted (isDirect=false).
	if _, err := gmB.LeaveGroup(ctx, gidAB); err != nil {
		t.Fatal(err)
	}
	if err := gmA.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	gAAfter, err := stA.GetCatGroup(ctx, gidAB)
	if err != nil {
		t.Fatal(err)
	}
	if gAAfter.DirectPeerID != store.CatGroupModeMulti || gmA.IsDirectChat(ctx, gAAfter) {
		t.Fatalf("AB->ABC->AC must never re-classify as direct chat: group=%+v", gAAfter)
	}

	// 2) Approval Execute path binds original 1:1 pair when legacy peer expands before approve.
	var tpAB2 store.Topic
	postJSON(t, srvA.Handler(), "/api/v1/friends/"+devB+"/topic", "{}", http.StatusOK, &tpAB2)
	gidAB2 := store.GroupIDFromExternalKey(tpAB2.ExternalKey)
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	var aprResp struct {
		ApprovalID string `json:"approvalId"`
	}
	postJSON(t, srvA.Handler(), "/api/v1/groups/"+gidAB2+"/messages", map[string]any{
		"agentId": "banban", "text": "审批私发秘密", "topicId": tpAB2.ID,
	}, http.StatusAccepted, &aprResp)
	legacyHubInviteMember(t, hubURL, rmB, stB, gidAB2, rmC)
	if err := gmC.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	var settled store.Approval
	postJSON(t, srvA.Handler(), "/api/v1/approvals/"+aprResp.ApprovalID+"/resolve", map[string]any{"decision": "approve"}, http.StatusOK, &settled)
	if settled.ExecStatus != store.ApprovalExecFailed {
		t.Fatalf("expected approved 1:1 send to fail closed after legacy expansion, got exec=%s err=%q", settled.ExecStatus, settled.ExecError)
	}
	if err := gmC.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	if gC2, err := stC.GetCatGroup(ctx, gidAB2); err == nil {
		for _, m := range mustServerTopicMsgs(t, stC, gC2.TopicID) {
			if strings.Contains(m.Content, "审批私发秘密") {
				t.Fatalf("SECURITY REGRESSION: C received approved 1:1 message %q", m.Content)
			}
		}
	}

	// 3) Legacy default-named 2-person room with WakePolicy=all tightens on snapshot/authorize/reopen,
	// even when the local profile/hostname is at max length (so default direct suffix must not be truncated),
	// and legacy peer rename wire frames are ignored on 1:1 rooms.
	longName := "sjc20-cw711-e46dd770-95b6-4967-8aa9-a47719a58b15"
	if _, err := stA.SetUserProfile(ctx, &longName, nil); err != nil {
		t.Fatal(err)
	}
	var tpAB3 store.Topic
	postJSON(t, srvA.Handler(), "/api/v1/friends/"+devB+"/topic", "{}", http.StatusOK, &tpAB3)
	if !store.IsDefaultDirectRoomName(tpAB3.Title) || len([]rune(tpAB3.Title)) > friends.MaxGroupNameRunes {
		t.Fatalf("expected bounded default direct room title preserving suffix, got %q", tpAB3.Title)
	}
	gidAB3 := store.GroupIDFromExternalKey(tpAB3.ExternalKey)
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	// Simulate pre-migration legacy DB row (empty direct_peer_id + wake_policy='all').
	rawDB, err := sql.Open("sqlite", stA.Path())
	if err != nil {
		t.Fatal(err)
	}
	defer rawDB.Close()
	if _, err := rawDB.Exec(`UPDATE cat_groups SET direct_peer_id = '', wake_policy = 'all' WHERE id = ?`, gidAB3); err != nil {
		t.Fatal(err)
	}
	snapA := gmA.Snapshot(ctx)
	var legacyView *friends.GroupView
	for i := range snapA.Groups {
		if snapA.Groups[i].ID == gidAB3 {
			legacyView = &snapA.Groups[i]
			break
		}
	}
	if legacyView == nil || !legacyView.IsDirect || legacyView.WakePolicy != store.GroupWakeConfirm {
		t.Fatalf("expected legacy direct row tightened to isDirect=true wakePolicy=confirm, got %+v", legacyView)
	}
	if needApr, _ := srvA.authorizeGroupAutoSend(ctx, gidAB3); !needApr {
		t.Fatalf("legacy 1:1 row with wake_policy=all must require approval, not auto-allow")
	}
	var tpReused store.Topic
	postJSON(t, srvA.Handler(), "/api/v1/friends/"+devB+"/topic", "{}", http.StatusOK, &tpReused)
	if tpReused.ID != tpAB3.ID {
		t.Fatalf("expected reuse of legacy direct room %s, got %s", tpAB3.ID, tpReused.ID)
	}
	gA3, err := stA.GetCatGroup(ctx, gidAB3)
	if err != nil || gA3.DirectPeerID != devB || gA3.WakePolicy != store.GroupWakeConfirm {
		t.Fatalf("expected upgraded legacy room directPeer=%s wakePolicy=confirm, got %+v err=%v", devB, gA3, err)
	}

	// Simulate legacy peer B sending a rename frame in the 1:1 room -> A ignores it completely.
	gB3, err := stB.GetCatGroup(ctx, gidAB3)
	if err != nil {
		t.Fatal(err)
	}
	renamePlain, err := friends.SignGroupWireMessage(rmB.Identity(), gB3.ID, gB3.Epoch, "gm_legacy_ren_1", friends.WireMessage{
		Version: 1, Kind: "rename", SenderName: "B", GroupName: "旧端强改名", Text: "B 将群名修改为「旧端强改名」",
	})
	if err != nil {
		t.Fatal(err)
	}
	ct, err := friends.SealGroupPayload(gB3.RoomKeyB64, gB3.ID, gB3.Epoch, renamePlain)
	if err != nil {
		t.Fatal(err)
	}
	postHubBody, _ := json.Marshal(map[string]any{"msgId": "gm_legacy_ren_1", "epoch": gB3.Epoch, "ct": ct})
	req, _ := http.NewRequest(http.MethodPost, strings.TrimRight(hubURL, "/")+"/relay/rooms/"+url.PathEscape(gidAB3)+"/messages", bytes.NewReader(postHubBody))
	req.Header.Set("Content-Type", "application/json")
	sum := sha256.Sum256(postHubBody)
	if err := relay.SignRoomRequest(req, rmB.Identity(), hex.EncodeToString(sum[:])); err != nil {
		t.Fatal(err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode < 200 || resp.StatusCode >= 300 {
		t.Fatalf("post legacy rename failed: err=%v resp=%v", err, resp)
	}
	resp.Body.Close()

	if err := gmA.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	gA3After, _ := stA.GetCatGroup(ctx, gidAB3)
	if gA3After.Name == "旧端强改名" {
		t.Fatalf("1:1 direct chat must ignore legacy rename wire frame, got name=%q", gA3After.Name)
	}
	for _, m := range mustServerTopicMsgs(t, stA, tpAB3.ID) {
		if strings.Contains(m.Content, "旧端强改名") {
			t.Fatalf("1:1 direct chat must not persist legacy rename system message, got %q", m.Content)
		}
	}
	_ = srvC
}

func TestDirectFriendGroupPrivacyAliasCollisionAndInviteRollback(t *testing.T) {
	t.Parallel()
	var failInvite atomic.Bool
	hubURL := newTestGroupHub(t, "", func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if failInvite.Load() && r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/members") {
				http.Error(w, "invite service unavailable", http.StatusServiceUnavailable)
				return
			}
			next.ServeHTTP(w, r)
		})
	})

	srvA, stA, rmA, _ := setupGroupServerNode(t, hubURL, "catA", "隐藏猫A")
	srvB, stB, rmB, gmB := setupGroupServerNode(t, hubURL, "catB", "隐藏猫B")
	_, _, rmC, _ := setupGroupServerNode(t, hubURL, "catC", "猫C")
	nameA, nameB := "政东", "Felix"
	_, _ = stA.SetUserProfile(context.Background(), &nameA, nil)
	_, _ = stB.SetUserProfile(context.Background(), &nameB, nil)

	devA, devB, devC := rmA.Identity().DeviceID(), rmB.Identity().DeviceID(), rmC.Identity().DeviceID()
	seedFriendsState(t, srvA, stA, rmA, friends.FileState{
		Profile: friends.ProfileConfig{DisplayName: "政东", ExposedCatIDs: []string{"catA"}},
		Friends: []friends.Friend{
			{DeviceID: devC, SignPub: relay.B64U(rmC.Identity().PublicBytes()), Name: devB},
			{DeviceID: devB, SignPub: relay.B64U(rmB.Identity().PublicBytes()), Name: "LOCAL_ONLY_SECRET", ExposedCatIDs: []string{"nonexistent_cat"}},
		},
	})
	seedFriendsState(t, srvB, stB, rmB, friends.FileState{
		Profile: friends.ProfileConfig{DisplayName: "Felix", ExposedCatIDs: []string{"catB"}},
		Friends: []friends.Friend{
			{DeviceID: devA, SignPub: relay.B64U(rmA.Identity().PublicBytes()), Name: "B_PRIVATE_ALIAS", ExposedCatIDs: []string{"nonexistent_cat_b"}},
		},
	})

	// 1) Inject 503 on invite -> fails and rolls back without orphan 1-person group.
	failInvite.Store(true)
	if recFail := doReq(t, srvA.Handler(), http.MethodPost, "/api/v1/friends/"+devB+"/topic", "{}"); recFail.Code == http.StatusOK {
		t.Fatalf("expected failure when hub invite returns 503, got 200 body=%s", recFail.Body.String())
	}
	if groupsAfterFail, err := stA.ListCatGroups(context.Background()); err != nil || len(groupsAfterFail) != 0 {
		t.Fatalf("expected 0 orphan local groups after failed invite rollback, got len=%d err=%v", len(groupsAfterFail), err)
	}
	failInvite.Store(false)

	// 2) Normal open for B succeeds despite C's alias colliding with devB.
	var tpA store.Topic
	postJSON(t, srvA.Handler(), "/api/v1/friends/"+devB+"/topic", "{}", http.StatusOK, &tpA)
	gid := store.GroupIDFromExternalKey(tpA.ExternalKey)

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
	gA, err := stA.GetCatGroup(context.Background(), gid)
	if err != nil {
		t.Fatal(err)
	}
	if len(gA.MyCatIDs) != 0 {
		t.Fatalf("expected A to expose 0 cats for empty intersection, got %v", gA.MyCatIDs)
	}

	// 3) B syncs and joins -> B exposes 0 cats AND never sees A's local alias "LOCAL_ONLY_SECRET".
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
		syncEntered := make(chan struct{}, 1)
		resumeSync := make(chan struct{})
		var gateOnce atomic.Bool
		hubURL := newTestGroupHub(t, "", func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodGet && r.URL.Path == "/relay/rooms/mine" && gateOnce.CompareAndSwap(false, true) {
					syncEntered <- struct{}{}
					<-resumeSync
				}
				next.ServeHTTP(w, r)
			})
		})

		srvA, stA, rmA, _ := setupGroupServerNode(t, hubURL, "catA", "隐藏猫A")
		srvB, stB, rmB, gmB := setupGroupServerNode(t, hubURL, "catB", "猫B")
		devB := rmB.Identity().DeviceID()

		seedFriendsState(t, srvA, stA, rmA, friends.FileState{
			Profile: friends.ProfileConfig{DisplayName: "A", ExposedCatIDs: []string{"catA"}},
			Friends: []friends.Friend{{
				DeviceID: devB, SignPub: relay.B64U(rmB.Identity().PublicBytes()),
				Name: "B", ExposedCatIDs: []string{"none"},
			}},
		})
		seedTrustedFriendOnServer(t, srvB, stB, rmB, rmA, "A")

		statusCh := make(chan int, 1)
		go func() {
			statusCh <- doReq(t, srvA.Handler(), http.MethodPost, "/api/v1/friends/"+devB+"/topic", "{}", withRemoteTunnel).Code
		}()

		select {
		case <-syncEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for hub sync to start")
		}
		delReq(t, srvA.Handler(), "/api/v1/friends/"+devB, http.StatusOK)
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
		var inviteHits atomic.Int32
		hubURL := newTestGroupHub(t, "", func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/members") && inviteHits.Add(1) == 2 {
					http.Error(w, "second invite unavailable", http.StatusServiceUnavailable)
					return
				}
				next.ServeHTTP(w, r)
			})
		})

		srvA, stA, rmA, _ := setupGroupServerNode(t, hubURL, "catA", "猫A")
		srvB, stB, rmB, gmB := setupGroupServerNode(t, hubURL, "catB", "猫B")
		_, _, rmC, _ := setupGroupServerNode(t, hubURL, "catC", "猫C")
		devB, devC := rmB.Identity().DeviceID(), rmC.Identity().DeviceID()

		seedFriendsState(t, srvA, stA, rmA, friends.FileState{
			Friends: []friends.Friend{
				{DeviceID: devB, SignPub: relay.B64U(rmB.Identity().PublicBytes()), Name: "B"},
				{DeviceID: devC, SignPub: relay.B64U(rmC.Identity().PublicBytes()), Name: "C"},
			},
		})
		seedTrustedFriendOnServer(t, srvB, stB, rmB, rmA, "A")

		var view friends.GroupView
		postJSON(t, srvA.Handler(), "/api/v1/groups", map[string]any{"name": "三人测试群", "friendDeviceIds": []string{devB, devC}}, http.StatusCreated, &view)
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
		hubURL := newTestGroupHub(t, "", nil)
		srvA, stA, rmA, _ := setupGroupServerNode(t, hubURL, "catA", "猫A")
		srvB, stB, rmB, gmB := setupGroupServerNode(t, hubURL, "catB", "猫B")
		_, _, rmC, _ := setupGroupServerNode(t, hubURL, "catC", "猫C")
		devB, devC := rmB.Identity().DeviceID(), rmC.Identity().DeviceID()

		seedTrustedFriendOnServer(t, srvA, stA, rmA, rmB, "B")
		seedTrustedFriendOnServer(t, srvB, stB, rmB, rmA, "A")

		var tp1, tp2 store.Topic
		postJSON(t, srvA.Handler(), "/api/v1/friends/"+devB+"/topic", "{}", http.StatusOK, &tp1)
		gid1 := store.GroupIDFromExternalKey(tp1.ExternalKey)

		if err := gmB.SyncAll(ctx); err != nil {
			t.Fatal(err)
		}
		legacyHubInviteMember(t, hubURL, rmB, stB, gid1, rmC)

		// Simulate local SQLite failure when persisting C into A's cat_group_members table.
		rawDB, err := sql.Open("sqlite", stA.Path())
		if err != nil {
			t.Fatal(err)
		}
		defer rawDB.Close()
		if _, err := rawDB.Exec("CREATE TRIGGER fail_insert_c BEFORE INSERT ON cat_group_members WHEN NEW.device_id='" + devC + "' BEGIN SELECT RAISE(ABORT, 'simulated write error'); END"); err != nil {
			t.Fatal(err)
		}

		postJSON(t, srvA.Handler(), "/api/v1/friends/"+devB+"/topic", "{}", http.StatusOK, &tp2)
		if store.GroupIDFromExternalKey(tp2.ExternalKey) == gid1 {
			t.Fatalf("SECURITY REGRESSION: reused expanded room %s despite hub reporting 3 members", gid1)
		}
	})
}

func TestGroupSafetyConfirmWakeApprovalAndCLIGate(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hubURL := newTestGroupHub(t, "", nil)
	srvA, stA, rmA, gmA := setupGroupServerNode(t, hubURL, "banban", "斑斑")
	srvB, stB, rmB, gmB := setupGroupServerNode(t, hubURL, "xiaoju", "小橘")
	seedTrustedFriendOnServer(t, srvA, stA, rmA, rmB, "老王")
	seedTrustedFriendOnServer(t, srvB, stB, rmB, rmA, "政东")
	nameA, nameB := "政东", "老王"
	_, _ = stA.SetUserProfile(ctx, &nameA, nil)
	_, _ = stB.SetUserProfile(ctx, &nameB, nil)

	// 1) New group defaults to confirm.
	var created friends.GroupView
	postJSON(t, srvA.Handler(), "/api/v1/groups", `{"name":"安全闭环群","myCatIds":["banban"]}`, http.StatusCreated, &created)
	if created.WakePolicy != store.GroupWakeConfirm {
		t.Fatalf("new group WakePolicy = %q, want confirm", created.WakePolicy)
	}
	if err := gmA.InviteMember(ctx, created.ID, friends.InviteTarget{
		DeviceID: rmB.Identity().DeviceID(), SignPub: relay.B64U(rmB.Identity().PublicBytes()),
		DisplayName: "老王", Cats: []store.CatGroupCat{{ID: "xiaoju", Name: "小橘"}},
	}); err != nil {
		t.Fatal(err)
	}
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}

	// 2) Under confirm, external @-mention with attachment creates a group.wake approval card instead of auto-waking.
	sampleFile := filepath.Join(t.TempDir(), "spec.txt")
	if err := os.WriteFile(sampleFile, []byte("secret-spec"), 0o600); err != nil {
		t.Fatal(err)
	}
	ref, err := gmB.UploadGroupFile(ctx, created.ID, sampleFile, "spec.txt", "text/plain")
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := gmB.SendHumanMessage(ctx, created.ID, "@政东/斑斑 帮我看下这个文件", []friends.GroupFileRef{ref}); err != nil {
		t.Fatal(err)
	}
	if err := gmA.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}

	waitCond := func(timeout time.Duration, fn func() bool) {
		t.Helper()
		deadline := time.Now().Add(timeout)
		for time.Now().Before(deadline) {
			if fn() {
				return
			}
			time.Sleep(15 * time.Millisecond)
		}
		t.Fatal("timed out waiting for expected condition")
	}

	var wakeApr store.Approval
	waitCond(3*time.Second, func() bool {
		list, _ := stA.ListApprovals(ctx, store.ApprovalFilter{TopicID: created.TopicID, Status: "pending", Limit: 20})
		for _, a := range list {
			if a.ActionType == groupWakeAction {
				wakeApr = a
				return true
			}
		}
		return false
	})

	// Approving group.wake decrypts lazy attachment and wakes local cat WITHOUT auth=auto badge.
	resolved, err := srvA.engine.ResolveApproval(ctx, engine.ResolveApprovalInput{ApprovalID: wakeApr.ID, Decision: "approve"})
	if err != nil || resolved.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("approve group.wake failed: err=%v status=%s execErr=%s", err, resolved.ExecStatus, resolved.ExecError)
	}
	waitCond(5*time.Second, func() bool {
		msgs, _ := stA.ListMessages(ctx, created.TopicID, 0)
		for _, m := range msgs {
			if m.SenderType == store.SenderAgent && m.AgentID == "banban" && m.Status == store.StatusComplete {
				if m.EventMeta != nil && m.EventMeta.TopicKey == "auth=auto" {
					t.Errorf("approved group.wake reply must not be marked auth=auto: %+v", m.EventMeta)
				}
				return true
			}
		}
		return false
	})
	// Trigger message attachment was decrypted during approval execution.
	if srcMsg, gerr := stA.GetMessage(ctx, wakeApr.SourceMessageID); gerr != nil || len(srcMsg.Attachments) != 1 || srcMsg.Attachments[0].Path == "" {
		t.Fatalf("expected decrypted attachment after group.wake approval, got msg=%+v err=%v", srcMsg, gerr)
	}

	// 3) Under confirm, CLI cat send (agentId set) returns 202 pending_approval; approving sends without auth=auto.
	var pending struct {
		Status     string `json:"status"`
		ApprovalID string `json:"approvalId"`
		Delivered  bool   `json:"delivered"`
	}
	postJSON(t, srvA.Handler(), "/api/v1/groups/"+created.ID+"/messages", map[string]any{
		"text": "经审批发出的猫消息", "agentId": "banban",
	}, http.StatusAccepted, &pending)
	if pending.Status != "pending_approval" || pending.Delivered || pending.ApprovalID == "" {
		t.Fatalf("expected 202 pending_approval for confirm group CLI cat send, got %+v", pending)
	}
	resSend, err := srvA.engine.ResolveApproval(ctx, engine.ResolveApprovalInput{ApprovalID: pending.ApprovalID, Decision: "approve"})
	if err != nil || resSend.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("approve group.send failed: err=%v status=%s execErr=%s", err, resSend.ExecStatus, resSend.ExecError)
	}
	msgsAfterApproved, _ := stA.ListMessages(ctx, created.TopicID, 0)
	foundApprovedSend := false
	for _, m := range msgsAfterApproved {
		if m.Content == "经审批发出的猫消息" {
			foundApprovedSend = true
			if m.EventMeta != nil && strings.Contains(m.EventMeta.Title, "auth=auto") {
				t.Fatalf("approved group.send must not carry auth=auto: %+v", m.EventMeta)
			}
		}
	}
	if !foundApprovedSend {
		t.Fatalf("expected approved group.send message in topic")
	}

	// 4) Switching group to friends auto-wakes on friend @-mention and stamps auth=auto on the local cat reply.
	wakeFriends := store.GroupWakeFriends
	if _, err := gmA.UpdateGroupSettings(ctx, created.ID, nil, nil, &wakeFriends); err != nil {
		t.Fatal(err)
	}
	if _, _, err := gmB.SendHumanMessage(ctx, created.ID, "@政东/斑斑 自动唤醒测试", nil); err != nil {
		t.Fatal(err)
	}
	if err := gmA.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	waitCond(5*time.Second, func() bool {
		msgs, _ := stA.ListMessages(ctx, created.TopicID, 0)
		for _, m := range msgs {
			if m.SenderType == store.SenderAgent && m.AgentID == "banban" && m.Status == store.StatusComplete &&
				m.EventMeta != nil && m.EventMeta.EventType == engine.GroupEventType && m.EventMeta.TopicKey == "auth=auto" {
				return true
			}
		}
		return false
	})
}

func TestGroupSafetyAuditRegressions(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hubURL := newTestGroupHub(t, "", nil)
	srvA, stA, rmA, gmA := setupGroupServerNode(t, hubURL, "banban", "斑斑")
	srvB, stB, rmB, gmB := setupGroupServerNode(t, hubURL, "xiaoju", "小橘")
	seedTrustedFriendOnServer(t, srvA, stA, rmA, rmB, "老王")
	seedTrustedFriendOnServer(t, srvB, stB, rmB, rmA, "政东")
	nameA, nameB := "政东", "老王"
	_, _ = stA.SetUserProfile(ctx, &nameA, nil)
	_, _ = stB.SetUserProfile(ctx, &nameB, nil)

	var room1, room2 friends.GroupView
	postJSON(t, srvA.Handler(), "/api/v1/groups", `{"name":"Room1","myCatIds":["banban"]}`, http.StatusCreated, &room1)
	postJSON(t, srvA.Handler(), "/api/v1/groups", `{"name":"Room2","myCatIds":["banban"]}`, http.StatusCreated, &room2)
	for _, gid := range []string{room1.ID, room2.ID} {
		if err := gmA.InviteMember(ctx, gid, friends.InviteTarget{
			DeviceID: rmB.Identity().DeviceID(), SignPub: relay.B64U(rmB.Identity().PublicBytes()),
			DisplayName: "老王", Cats: []store.CatGroupCat{{ID: "xiaoju", Name: "小橘"}},
		}); err != nil {
			t.Fatal(err)
		}
	}
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	hA := srvA.Handler()

	// 1) Confirm-mode bypasses: omitted agentId must gate (202), conflicting directHuman+agentId -> 400, unknown agentId -> 400.
	postJSON(t, hA, "/api/v1/groups/"+room1.ID+"/messages", map[string]any{"text": "no-agent"}, http.StatusAccepted, nil)
	postJSON(t, hA, "/api/v1/groups/"+room1.ID+"/messages", map[string]any{"text": "conflict", "directHuman": true, "agentId": "banban"}, http.StatusBadRequest, nil)
	postJSON(t, hA, "/api/v1/groups/"+room1.ID+"/messages", map[string]any{"text": "bad-agent", "agentId": "no-such-cat"}, http.StatusBadRequest, nil)

	// 2) Rejecting group.send or friend.send inside a group topic must NOT wake the cat to broadcast an extra reply to peer.
	var rejPending struct {
		ApprovalID string `json:"approvalId"`
	}
	postJSON(t, hA, "/api/v1/groups/"+room1.ID+"/messages", map[string]any{"text": "blocked-text", "agentId": "banban"}, http.StatusAccepted, &rejPending)
	if _, err := srvA.engine.ResolveApproval(ctx, engine.ResolveApprovalInput{ApprovalID: rejPending.ApprovalID, Decision: "reject", Reason: "不要发"}); err != nil {
		t.Fatal(err)
	}
	var rejFriendPending struct {
		ApprovalID string `json:"approvalId"`
	}
	postJSON(t, hA, "/api/v1/friends/send", map[string]any{"friend": rmB.Identity().DeviceID(), "text": "blocked-friend-text", "topicId": room1.TopicID, "agentId": "banban"}, http.StatusAccepted, &rejFriendPending)
	if _, err := srvA.engine.ResolveApproval(ctx, engine.ResolveApprovalInput{ApprovalID: rejFriendPending.ApprovalID, Decision: "reject", Reason: "不要发"}); err != nil {
		t.Fatal(err)
	}
	srvA.engine.Wait()
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	if msgsB, _ := stB.ListMessages(ctx, gmB.Snapshot(ctx).Groups[0].TopicID, 0); len(msgsB) > 0 {
		for _, m := range msgsB {
			if m.SenderType == store.SenderEvent && m.EventMeta != nil && strings.Contains(m.EventMeta.Title, "kind=cat|") {
				t.Fatalf("rejecting group.send/friend.send inside group topic triggered unexpected remote cat reply: %+v", m)
			}
		}
	}

	// 3) group.send TOCTOU: mutating an approved attachment before upload must fail inside UploadGroupFileWithSHA256.
	tmpFile := filepath.Join(t.TempDir(), "payload.txt")
	if err := os.WriteFile(tmpFile, []byte("version1"), 0o600); err != nil {
		t.Fatal(err)
	}
	var filePending struct {
		ApprovalID string `json:"approvalId"`
	}
	postJSON(t, hA, "/api/v1/groups/"+room1.ID+"/messages", map[string]any{
		"text": "file-check", "agentId": "banban", "filePaths": []string{tmpFile},
	}, http.StatusAccepted, &filePending)
	if err := os.WriteFile(tmpFile, []byte("version2"), 0o600); err != nil {
		t.Fatal(err)
	}
	resTamper, err := srvA.engine.ResolveApproval(ctx, engine.ResolveApprovalInput{ApprovalID: filePending.ApprovalID, Decision: "approve"})
	if err != nil {
		t.Fatal(err)
	}
	if resTamper.ExecStatus != store.ApprovalExecFailed {
		t.Fatalf("tampered attachment approval must fail, got status=%s err=%s", resTamper.ExecStatus, resTamper.ExecError)
	}

	// 4) 2,001-rune external @ message must still create a group.wake approval card (safely truncated preview).
	longMsg := "@政东/斑斑 " + strings.Repeat("长", 2001)
	if _, _, err := gmB.SendHumanMessage(ctx, room1.ID, longMsg, nil); err != nil {
		t.Fatal(err)
	}
	if err := gmA.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	var longWakeApr store.Approval
	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); time.Sleep(15 * time.Millisecond) {
		list, _ := stA.ListApprovals(ctx, store.ApprovalFilter{TopicID: room1.TopicID, Status: "pending", Limit: 20})
		for _, a := range list {
			if a.ActionType == groupWakeAction {
				longWakeApr = a
				break
			}
		}
		if longWakeApr.ID != "" {
			break
		}
	}
	if longWakeApr.ID == "" {
		t.Fatal("expected group.wake approval card for 2,001-rune external @ message")
	}

	// 5) Agent/CLI resolve guard blocks friend.send, group.send, and group.wake with 403.
	for _, aprID := range []string{longWakeApr.ID} {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/approvals/"+aprID+"/resolve", strings.NewReader(`{"decision":"approve"}`))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Clowder-Actor", "agent")
		req.Header.Set("X-Clowder-CLI", "1")
		rr := httptest.NewRecorder()
		hA.ServeHTTP(rr, req)
		if rr.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for agent-declared resolve on %s, got %d %s", aprID, rr.Code, rr.Body.String())
		}
	}
	for _, action := range []string{friendSendAction, groupSendAction} {
		a, err := stA.CreateApproval(ctx, store.Approval{TopicID: room1.TopicID, ActionType: action, Kind: store.ApprovalKindAction, Title: "guard-test"})
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPost, "/api/v1/approvals/"+a.ID+"/resolve", strings.NewReader(`{"decision":"approve"}`))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Clowder-Actor", "agent")
		rr := httptest.NewRecorder()
		hA.ServeHTTP(rr, req)
		if rr.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for agent-declared resolve on %s, got %d %s", action, rr.Code, rr.Body.String())
		}
	}

	// 6) group.wake binding & removed-cat revocation:
	//    a) Cross-room forged payload (Room2 ID on Room1 topic/message) is rejected.
	forgedPayload, _ := json.Marshal(groupWakePayload{
		GroupID: room2.ID, MessageID: longWakeApr.SourceMessageID, WakeAgentIDs: []string{"banban"}, SenderName: "forged",
	})
	if _, err := srvA.engine.CreateApproval(ctx, engine.CreateApprovalInput{
		TopicID: room1.TopicID, SourceMessageID: longWakeApr.SourceMessageID,
		Kind: store.ApprovalKindAction, ActionType: groupWakeAction, Payload: forgedPayload,
	}); err == nil {
		t.Fatal("expected cross-room group.wake CreateApproval to fail")
	}
	//    b) Non-@ message cannot be turned into a group.wake approval card.
	if _, _, err := gmB.SendHumanMessage(ctx, room1.ID, "普通聊天没有点名", nil); err != nil {
		t.Fatal(err)
	}
	if err := gmA.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	var plainMsgID string
	for _, m := range mustServerTopicMsgs(t, stA, room1.TopicID) {
		if m.Content == "普通聊天没有点名" {
			plainMsgID = m.ID
			break
		}
	}
	nonMentionPayload, _ := json.Marshal(groupWakePayload{
		GroupID: room1.ID, MessageID: plainMsgID, WakeAgentIDs: []string{"banban"},
	})
	if _, err := srvA.engine.CreateApproval(ctx, engine.CreateApprovalInput{
		TopicID: room1.TopicID, SourceMessageID: plainMsgID,
		Kind: store.ApprovalKindAction, ActionType: groupWakeAction, Payload: nonMentionPayload,
	}); err == nil {
		t.Fatal("expected non-@ group.wake CreateApproval to fail")
	}
	//    c) Removing banban from Room1 revokes stale group.wake approval execution.
	emptyCats := []string{}
	if _, err := gmA.UpdateGroupSettings(ctx, room1.ID, nil, &emptyCats, nil); err != nil {
		t.Fatal(err)
	}
	resRemoved, err := srvA.engine.ResolveApproval(ctx, engine.ResolveApprovalInput{ApprovalID: longWakeApr.ID, Decision: "approve"})
	if err != nil {
		t.Fatal(err)
	}
	if resRemoved.ExecStatus != store.ApprovalExecFailed {
		t.Fatalf("removed cat must not be woken by stale group.wake card, got status=%s err=%s", resRemoved.ExecStatus, resRemoved.ExecError)
	}
}

func mustServerTopicMsgs(t *testing.T, st *store.Store, topicID string) []store.Message {
	t.Helper()
	msgs, err := st.ListMessages(context.Background(), topicID, 0)
	if err != nil {
		t.Fatal(err)
	}
	return msgs
}

func TestRemovedFriendCannotAutoWakeExistingGroupUnderFriendsOnlyPolicy(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hubURL := newTestGroupHub(t, "", nil)

	srvA, stA, rmA, _ := setupGroupServerNode(t, hubURL, "banban", "斑斑")
	srvB, stB, rmB, gmB := setupGroupServerNode(t, hubURL, "xiaoju", "小橘")
	nameA, nameB := "政东", "老王"
	_, _ = stA.SetUserProfile(ctx, &nameA, nil)
	_, _ = stB.SetUserProfile(ctx, &nameB, nil)

	devA, devB := rmA.Identity().DeviceID(), rmB.Identity().DeviceID()
	seedFriendsState(t, srvA, stA, rmA, friends.FileState{
		Profile: friends.ProfileConfig{DisplayName: "政东", ExposedCatIDs: []string{"banban"}},
		Friends: []friends.Friend{{
			DeviceID: devB, SignPub: relay.B64U(rmB.Identity().PublicBytes()), Name: "老王",
		}},
	})
	seedFriendsState(t, srvB, stB, rmB, friends.FileState{
		Profile: friends.ProfileConfig{DisplayName: "老王", ExposedCatIDs: []string{"xiaoju"}},
		Friends: []friends.Friend{{
			DeviceID: devA, SignPub: relay.B64U(rmA.Identity().PublicBytes()), Name: "政东",
		}},
	})

	// 1. Establish a 2-person friend group, sync B's published profile back to A, and switch both sides to "friends" (仅我的猫咖好友).
	var tpA store.Topic
	postJSON(t, srvA.Handler(), "/api/v1/friends/"+devB+"/topic", "{}", http.StatusOK, &tpA)
	gid := store.GroupIDFromExternalKey(tpA.ExternalKey)
	postJSON(t, srvB.Handler(), "/api/v1/groups/sync", "{}", http.StatusOK, nil)
	postJSON(t, srvA.Handler(), "/api/v1/groups/sync", "{}", http.StatusOK, nil)

	gB, err := stB.GetCatGroup(ctx, gid)
	if err != nil {
		t.Fatalf("expected B to join group %s: %v", gid, err)
	}
	if len(gB.MyCatIDs) != 1 || gB.MyCatIDs[0] != "xiaoju" {
		t.Fatalf("expected B to bring exposed cat xiaoju into group, got %v", gB.MyCatIDs)
	}
	doJSON(t, srvA.Handler(), http.MethodPatch, "/api/v1/groups/"+gid, map[string]any{"wakePolicy": "friends"}, http.StatusOK, nil)
	var updated friends.GroupView
	doJSON(t, srvB.Handler(), http.MethodPatch, "/api/v1/groups/"+gid, map[string]any{"wakePolicy": "friends"}, http.StatusOK, &updated)
	if updated.WakePolicy != store.GroupWakeFriends {
		t.Fatalf("updated WakePolicy = %q, want %q", updated.WakePolicy, store.GroupWakeFriends)
	}

	countAgentReplies := func() int {
		msgs := mustServerTopicMsgs(t, stB, gB.TopicID)
		n := 0
		for _, m := range msgs {
			if m.SenderType == store.SenderAgent && m.Status == store.StatusComplete {
				n++
			}
		}
		return n
	}

	// 2. Positive control: while A is still a trusted friend, @老王/小橘 directly wakes B's local cat.
	postJSON(t, srvA.Handler(), "/api/v1/topics/"+tpA.ID+"/messages", map[string]any{
		"content": "@老王/小橘 好友状态唤醒自检",
	}, http.StatusCreated, nil)
	postJSON(t, srvB.Handler(), "/api/v1/groups/sync", "{}", http.StatusOK, nil)

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if countAgentReplies() >= 1 && len(srvB.engine.ActiveAgents(gB.TopicID)) == 0 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	beforeCount := countAgentReplies()
	if beforeCount < 1 {
		t.Fatalf("expected trusted friend @-mention to wake B's cat under GroupWakeFriends, got %d replies", beforeCount)
	}

	// 3. B removes A as a friend; existing group stays joined locally, but IsFriend(devA) immediately becomes false.
	delReq(t, srvB.Handler(), "/api/v1/friends/"+devA, http.StatusOK)
	if gmB.IsFriend(devA) {
		t.Fatalf("expected gmB.IsFriend(%s) == false immediately after RemoveFriend", devA)
	}
	if _, err := stB.GetCatGroup(ctx, gid); err != nil {
		t.Fatalf("expected existing group %s to remain joined after RemoveFriend: %v", gid, err)
	}

	// 4. Removed friend A sends both a human @-mention and a cat @-mention (with attachment) in the existing group.
	tmpFile := filepath.Join(t.TempDir(), "after-remove.txt")
	if err := os.WriteFile(tmpFile, []byte("untrusted after remove"), 0o600); err != nil {
		t.Fatal(err)
	}
	postJSON(t, srvA.Handler(), "/api/v1/topics/"+tpA.ID+"/messages", map[string]any{
		"content": "@老王/小橘 移除好友后的人类群唤醒尝试",
	}, http.StatusCreated, nil)
	postJSON(t, srvA.Handler(), "/api/v1/groups/"+gid+"/messages", map[string]any{
		"text": "@老王/小橘 移除好友后的猫群唤醒尝试", "filePaths": []string{tmpFile}, "agentId": "banban",
	}, http.StatusCreated, nil)

	postJSON(t, srvB.Handler(), "/api/v1/groups/sync", "{}", http.StatusOK, nil)
	time.Sleep(200 * time.Millisecond)

	msgsB := mustServerTopicMsgs(t, stB, gB.TopicID)
	var sawHuman, sawCat, attAutoDownloaded bool
	for _, m := range msgsB {
		if strings.Contains(m.Content, "移除好友后的人类群唤醒尝试") {
			sawHuman = true
		}
		if strings.Contains(m.Content, "移除好友后的猫群唤醒尝试") {
			sawCat = true
			for _, att := range m.Attachments {
				if strings.TrimSpace(att.Path) != "" {
					attAutoDownloaded = true
				}
			}
		}
	}
	if !sawHuman || !sawCat {
		t.Fatalf("expected both post-removal group messages on B timeline (sawHuman=%v sawCat=%v)", sawHuman, sawCat)
	}
	if attAutoDownloaded {
		t.Fatalf("expected post-removal group attachment to stay lazy (not auto-downloaded for a blocked wake)")
	}
	if active := srvB.engine.ActiveAgents(gB.TopicID); len(active) != 0 {
		t.Fatalf("expected 0 active local cats after removed friend @-mention, got %v", active)
	}
	if afterCount := countAgentReplies(); afterCount != beforeCount {
		t.Fatalf("SECURITY REGRESSION: removed friend woke B's local cat under GroupWakeFriends (before=%d after=%d)", beforeCount, afterCount)
	}
	// Non-friend @-mentions under GroupWakeFriends downgrade to pending group.wake approval cards instead of silent drop.
	aprs, err := stB.ListApprovals(ctx, store.ApprovalFilter{TopicID: gB.TopicID, Status: "pending", Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	var wakeCardCount int
	for _, a := range aprs {
		if a.ActionType == groupWakeAction && strings.Contains(a.Summary, "不在你的猫咖好友列表中") {
			wakeCardCount++
		}
	}
	if wakeCardCount < 2 {
		t.Fatalf("expected >=2 pending group.wake approval cards for non-friend @-mentions under GroupWakeFriends, got %d (%+v)", wakeCardCount, aprs)
	}
}

func TestGroupSecurityBoundariesFailClosedPreviewAndResize(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hubURL := newTestGroupHub(t, "", nil)
	srvA, stA, rmA, gmA := setupGroupServerNode(t, hubURL, "banban", "斑斑")
	srvB, stB, rmB, gmB := setupGroupServerNode(t, hubURL, "xiaoju", "小橘")
	srvC, stC, rmC, gmC := setupGroupServerNode(t, hubURL, "mimi", "咪咪")
	devA, devB, devC := rmA.Identity().DeviceID(), rmB.Identity().DeviceID(), rmC.Identity().DeviceID()
	seedFriendsState(t, srvA, stA, rmA, friends.FileState{
		Friends: []friends.Friend{
			{DeviceID: devB, SignPub: relay.B64U(rmB.Identity().PublicBytes()), Name: "老王", ReplyPolicy: friends.ReplyPolicyAuto},
			{DeviceID: devC, SignPub: relay.B64U(rmC.Identity().PublicBytes()), Name: "阿澈"},
		},
	})
	seedFriendsState(t, srvB, stB, rmB, friends.FileState{
		Friends: []friends.Friend{
			{DeviceID: devA, SignPub: relay.B64U(rmA.Identity().PublicBytes()), Name: "政东", ReplyPolicy: friends.ReplyPolicyAuto},
		},
	})
	seedTrustedFriendOnServer(t, srvC, stC, rmC, rmA, "政东")

	// 1) Multi-member group creation must NEVER inherit 1:1 friend auto policy for the first invitee (B),
	//    nor allow B's cat to send files without approval to non-friend C.
	var multi friends.GroupView
	postJSON(t, srvA.Handler(), "/api/v1/groups", map[string]any{"name": "三人测试群", "friendDeviceIds": []string{devB, devC}}, http.StatusCreated, &multi)
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	if err := gmC.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	gBMulti, err := stB.GetCatGroup(ctx, multi.ID)
	if err != nil || gBMulti.WakePolicy != store.GroupWakeConfirm {
		t.Fatalf("invitee B in 3-member group must stay confirm, got %q err=%v", gBMulti.WakePolicy, err)
	}
	marker := filepath.Join(t.TempDir(), "sample.txt")
	if err := os.WriteFile(marker, []byte("review sample"), 0o600); err != nil {
		t.Fatal(err)
	}
	postJSON(t, srvB.Handler(), "/api/v1/groups/"+multi.ID+"/messages", map[string]any{
		"agentId": "xiaoju", "text": "sample", "filePaths": []string{marker},
	}, http.StatusAccepted, nil)
	// Even if B explicitly sets this 3-member group to GroupWakeFriends, non-friend C in the room
	// must fail-closed outbound CLI sends AND work-share sends back to 202 pending_approval.
	doJSON(t, srvB.Handler(), http.MethodPatch, "/api/v1/groups/"+multi.ID, map[string]any{"wakePolicy": "friends"}, http.StatusOK, nil)
	workB := publishTestHTMLWork(t, srvB, "sec-share-work", "测试作品", "demo.html", []byte("<h1>review sample</h1>"))
	postJSON(t, srvB.Handler(), "/api/v1/groups/"+multi.ID+"/messages", map[string]any{
		"agentId": "xiaoju", "text": "friends-only-must-gate", "filePaths": []string{marker},
	}, http.StatusAccepted, nil)
	postJSON(t, srvB.Handler(), "/api/v1/works/"+workB.ID+"/share", map[string]any{
		"agentId": "xiaoju", "targetKind": "group", "targetId": multi.ID, "text": "work-share-must-gate",
	}, http.StatusAccepted, nil)
	// Direct human share still passes immediately without approval.
	postJSON(t, srvB.Handler(), "/api/v1/works/"+workB.ID+"/share", map[string]any{
		"directHuman": true, "targetKind": "group", "targetId": multi.ID, "text": "direct-human-ok",
	}, http.StatusOK, nil)

	// 2) Direct 2-person group starts as confirm, rejects invalid/empty wakePolicy with 400 without
	//    mutating friend replyPolicy, and never auto-widens on friend replyPolicy updates.
	var tpA store.Topic
	postJSON(t, srvA.Handler(), "/api/v1/friends/"+devB+"/topic", "{}", http.StatusOK, &tpA)
	gid := store.GroupIDFromExternalKey(tpA.ExternalKey)
	if gA, gerr := stA.GetCatGroup(ctx, gid); gerr != nil || gA.WakePolicy != store.GroupWakeConfirm {
		t.Fatalf("new 2-person group must default to confirm, got %q err=%v", gA.WakePolicy, gerr)
	}
	doJSON(t, srvA.Handler(), http.MethodPatch, "/api/v1/groups/"+gid, map[string]any{"wakePolicy": ""}, http.StatusBadRequest, nil)
	doJSON(t, srvA.Handler(), http.MethodPatch, "/api/v1/groups/"+gid, map[string]any{"wakePolicy": "bogus"}, http.StatusBadRequest, nil)
	doJSON(t, srvA.Handler(), http.MethodPatch, "/api/v1/friends/"+devB, map[string]any{"replyPolicy": "ask_before_send"}, http.StatusOK, nil)
	doJSON(t, srvA.Handler(), http.MethodPatch, "/api/v1/friends/"+devB, map[string]any{"replyPolicy": "auto"}, http.StatusOK, nil)
	if gA, _ := stA.GetCatGroup(ctx, gid); gA.WakePolicy != store.GroupWakeConfirm {
		t.Fatalf("updating friend replyPolicy must never auto-widen group wakePolicy, got %q", gA.WakePolicy)
	}
	_ = gmA

	// 3) Remote HTML preview over BOTH /groups/{id}/files/{fid}?preview=1 and /topics/{id}/file?path=...
	//    must return plain text source, omit host path, omit sandboxUrl, and block ?raw=1&sandbox=1.
	attDir, err := srvA.engine.TopicAttachmentsDir(tpA.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(attDir, 0o700); err != nil {
		t.Fatal(err)
	}
	img := image.NewRGBA(image.Rect(0, 0, 2400, 1400))
	row := make([]byte, img.Stride)
	for x := 0; x < 2400; x++ {
		off := x * 4
		row[off] = uint8((x * 7) & 0xff)
		row[off+1] = uint8((x * 11) & 0xff)
		row[off+2] = uint8((x * 3) & 0xff)
		row[off+3] = 255
	}
	for y := 0; y < 1400; y++ {
		copy(img.Pix[y*img.Stride:(y+1)*img.Stride], row)
	}
	var pngBuf bytes.Buffer
	enc := png.Encoder{CompressionLevel: png.NoCompression}
	if err := enc.Encode(&pngBuf, img); err != nil {
		t.Fatal(err)
	}
	if int64(pngBuf.Len()) <= relay.MaxTunnelRawMediaBytes {
		t.Fatalf("test PNG size = %d, must exceed MaxTunnelRawMediaBytes (%d)", pngBuf.Len(), relay.MaxTunnelRawMediaBytes)
	}
	hugeBin := bytes.Repeat([]byte{0x00, 0x01, 0x02, 0x03}, int(relay.MaxTunnelRawMediaBytes/4)+1024)
	index := map[string]friends.GroupFileRef{
		"rf_html_doc":  {FileID: "rf_html_doc", Name: "report.html", MimeType: "text/html", IsText: true},
		"rf_huge_img":  {FileID: "rf_huge_img", Name: "photo.png", MimeType: "image/png", IsImage: true},
		"rf_huge_file": {FileID: "rf_huge_file", Name: "archive.bin", MimeType: "application/octet-stream"},
	}
	idxBytes, _ := json.Marshal(index)
	_ = os.WriteFile(filepath.Join(attDir, ".group_files.json"), idxBytes, 0o600)
	htmlPath := filepath.Join(attDir, "gf_rf_html_doc_report.html")
	_ = os.WriteFile(htmlPath, []byte("<h1>hello</h1>\n<script>alert(1)</script>"), 0o600)
	hugeImgPath := filepath.Join(attDir, "gf_rf_huge_img_photo.png")
	_ = os.WriteFile(hugeImgPath, pngBuf.Bytes(), 0o600)
	_ = os.WriteFile(filepath.Join(attDir, "gf_rf_huge_file_archive.bin"), hugeBin, 0o600)

	for _, previewURL := range []string{
		"/api/v1/groups/" + gid + "/files/rf_html_doc?preview=1",
		"/api/v1/topics/" + tpA.ID + "/file?path=" + url.QueryEscape(htmlPath),
	} {
		var prev map[string]any
		doJSON(t, srvA.Handler(), http.MethodGet, previewURL, nil, http.StatusOK, &prev, withRemoteTunnel)
		if prev["path"] != "" {
			t.Fatalf("%s leaked host path: %v", previewURL, prev["path"])
		}
		if _, hasSandbox := prev["sandboxUrl"]; hasSandbox {
			t.Fatalf("%s must never expose sandboxUrl: %+v", previewURL, prev)
		}
		if prev["previewKind"] != "text" || !strings.Contains(prev["content"].(string), "<h1>hello</h1>") {
			t.Fatalf("%s unexpected HTML text preview: %+v", previewURL, prev)
		}
	}
	doJSON(t, srvA.Handler(), http.MethodGet, "/api/v1/topics/"+tpA.ID+"/file?path="+url.QueryEscape(htmlPath)+"&raw=1&sandbox=1", nil, http.StatusUnsupportedMediaType, nil, withRemoteTunnel)

	// 4) Remote inline fetch of >8 MiB image auto-resizes to JPEG within tunnel budget without altering disk file.
	recImg := doJSON(t, srvA.Handler(), http.MethodGet, "/api/v1/groups/"+gid+"/files/rf_huge_img", nil, http.StatusOK, nil, withRemoteTunnel)
	if ct := recImg.Header().Get("Content-Type"); ct != "image/jpeg" {
		t.Fatalf("resized remote image Content-Type = %q, want image/jpeg", ct)
	}
	if recImg.Header().Get("X-Clowder-Resized") != "1" {
		t.Fatalf("expected X-Clowder-Resized=1 header")
	}
	if int64(recImg.Body.Len()) == 0 || int64(recImg.Body.Len()) > relay.MaxTunnelRawMediaBytes {
		t.Fatalf("resized remote image len = %d, want (0, %d]", recImg.Body.Len(), relay.MaxTunnelRawMediaBytes)
	}
	if diskInfo, serr := os.Stat(hugeImgPath); serr != nil || diskInfo.Size() != int64(pngBuf.Len()) {
		t.Fatalf("original disk image must remain unmodified: size=%v want=%d err=%v", diskInfo, pngBuf.Len(), serr)
	}

	// 5) Remote explicit ?download=1 of >8 MiB image and >8 MiB non-image fail fast with 413 remote_file_too_large.
	for _, u := range []string{
		"/api/v1/groups/" + gid + "/files/rf_huge_img?download=1",
		"/api/v1/groups/" + gid + "/files/rf_huge_file",
	} {
		var errBody map[string]any
		doJSON(t, srvA.Handler(), http.MethodGet, u, nil, http.StatusRequestEntityTooLarge, &errBody, withRemoteTunnel)
		if errBody["code"] != "remote_file_too_large" {
			t.Fatalf("%s expected code=remote_file_too_large, got %+v", u, errBody)
		}
	}
}

func TestGroupOutboundRosterChangeDuringUploadDowngradesToApproval(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	started, resume := make(chan struct{}), make(chan struct{})
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(resume) }) }
	defer release()

	hubURL := newTestGroupHub(t, "", func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/files") {
				select {
				case <-started:
				default:
					close(started)
				}
				select {
				case <-resume:
				case <-r.Context().Done():
					return
				}
			}
			next.ServeHTTP(w, r)
		})
	})

	srvA, stA, rmA, gmA := setupGroupServerNode(t, hubURL, "banban", "斑斑")
	srvB, stB, rmB, gmB := setupGroupServerNode(t, hubURL, "xiaoju", "小橘")
	srvC, stC, rmC, gmC := setupGroupServerNode(t, hubURL, "c", "丙猫")
	devB, devC := rmB.Identity().DeviceID(), rmC.Identity().DeviceID()
	seedTrustedFriendOnServer(t, srvA, stA, rmA, rmB, "乙")
	seedTrustedFriendOnServer(t, srvC, stC, rmC, rmB, "乙")
	seedFriendsState(t, srvB, stB, rmB, friends.FileState{Friends: []friends.Friend{
		{DeviceID: rmA.Identity().DeviceID(), Name: "甲", SignPub: relay.B64U(rmA.Identity().PublicBytes())},
		{DeviceID: devC, Name: "丙", SignPub: relay.B64U(rmC.Identity().PublicBytes())},
	}})

	var createdGroup friends.GroupView
	postJSON(t, srvA.Handler(), "/api/v1/groups", map[string]any{
		"name": "上传竞态群", "myCatIds": []string{"banban"}, "friendDeviceIds": []string{devB},
	}, http.StatusCreated, &createdGroup)
	gid := createdGroup.ID
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	doJSON(t, srvA.Handler(), http.MethodPatch, "/api/v1/groups/"+gid, map[string]any{"wakePolicy": "friends"}, http.StatusOK, nil)
	allowedBefore, okBefore := gmA.VerifyAllRemoteMembersAreFriends(ctx, gid)
	if !okBefore || len(allowedBefore) != 2 {
		t.Fatalf("expected 2 verified friend members before join, got ok=%v members=%v", okBefore, allowedBefore)
	}

	sample := filepath.Join(t.TempDir(), "mid-upload.txt")
	if err := os.WriteFile(sample, []byte("harmless test fixture"), 0o600); err != nil {
		t.Fatal(err)
	}
	respCh := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		respCh <- doReq(t, srvA.Handler(), http.MethodPost, "/api/v1/groups/"+gid+"/messages", map[string]any{
			"agentId": "banban", "topicId": createdGroup.TopicID[:8], "text": "upload-race", "filePaths": []string{sample},
		})
	}()
	select {
	case <-started:
	case rec := <-respCh:
		t.Fatalf("send returned before upload paused: status=%d body=%s", rec.Code, rec.Body.String())
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for upload pause")
	}

	// Non-friend C joins while A's file upload is in flight.
	postJSON(t, srvB.Handler(), "/api/v1/groups/"+gid+"/invite", map[string]any{"friendDeviceIds": []string{devC}}, http.StatusOK, nil)
	if err := gmC.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	release()

	var rec *httptest.ResponseRecorder
	select {
	case rec = <-respCh:
	case <-time.After(8 * time.Second):
		t.Fatal("timed out waiting for downgraded send response")
	}
	if rec.Code != http.StatusAccepted {
		t.Fatalf("expected 202 pending_approval after mid-upload non-friend join, got %d body=%s", rec.Code, rec.Body.String())
	}
	if err := gmC.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	gC, err := stC.GetCatGroup(ctx, gid)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range mustServerTopicMsgs(t, stC, gC.TopicID) {
		if len(m.Attachments) > 0 || strings.Contains(m.Content, "upload-race") {
			t.Fatalf("non-friend C must not receive mid-upload message/file, got msg=%+v", m)
		}
	}

	// Hub-side atomic guard also rejects stale allowedMembers even if a client skips pre-broadcast re-check.
	if _, _, err := gmA.SendCatMessage(ctx, gid, "banban", "斑斑", "", "mock", "", "stale-roster", nil, allowedBefore...); !errors.Is(err, relay.ErrRoomMembersChanged) {
		t.Fatalf("expected relay.ErrRoomMembersChanged for stale allowedMembers, got %v", err)
	}

	// Direct single-friend work share (targetKind=friend, directHuman=true) on a fresh 2-person room:
	// 1) Sending succeeds (200), then B invites C before B syncs -> C must NOT receive pre-join work, while B still does.
	// 2) If B invites C mid-upload on another 2-person room, direct friend share must fail closed with 409 and C receives nothing.
	srvD, stD, rmD, gmD := setupGroupServerNode(t, hubURL, "d", "丁猫")
	devD := rmD.Identity().DeviceID()
	seedTrustedFriendOnServer(t, srvA, stA, rmA, rmD, "丁")
	seedTrustedFriendOnServer(t, srvC, stC, rmC, rmD, "丁")
	seedFriendsState(t, srvD, stD, rmD, friends.FileState{Friends: []friends.Friend{
		{DeviceID: rmA.Identity().DeviceID(), Name: "甲", SignPub: relay.B64U(rmA.Identity().PublicBytes())},
		{DeviceID: devC, Name: "丙", SignPub: relay.B64U(rmC.Identity().PublicBytes())},
	}})
	var tpAD store.Topic
	postJSON(t, srvA.Handler(), "/api/v1/friends/"+devD+"/topic", "{}", http.StatusOK, &tpAD)
	gidAD := store.GroupIDFromExternalKey(tpAD.ExternalKey)
	if err := gmD.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	wk := publishTestHTMLWork(t, srvA, "direct-friend-only", "单发作品", "only-d.html", []byte("<h1>only-d</h1>"))
	postJSON(t, srvA.Handler(), "/api/v1/works/"+wk.ID+"/share", map[string]any{
		"targetKind": "friend", "targetId": devD, "directHuman": true, "text": "for-d-only",
	}, http.StatusOK, nil)
	// Current client D refuses adding C to a 1:1 direct chat; simulate legacy peer D adding C directly on hub.
	postJSON(t, srvD.Handler(), "/api/v1/groups/"+gidAD+"/invite", map[string]any{"friendDeviceIds": []string{devC}}, http.StatusBadRequest, nil)
	legacyHubInviteMember(t, hubURL, rmD, stD, gidAD, rmC)
	if err := gmC.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	gCAD, err := stC.GetCatGroup(ctx, gidAD)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range mustServerTopicMsgs(t, stC, gCAD.TopicID) {
		if len(m.Attachments) > 0 || strings.Contains(m.Content, "for-d-only") {
			t.Fatalf("C joined after send must not read pre-join friend work, got %+v", m)
		}
	}
	if err := gmD.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	gDAD, _ := stD.GetCatGroup(ctx, gidAD)
	gotForD := 0
	for _, m := range mustServerTopicMsgs(t, stD, gDAD.TopicID) {
		gotForD += len(m.Attachments)
	}
	if gotForD != 1 {
		t.Fatalf("intended friend D must still receive pre-join work offline, got %d attachments", gotForD)
	}
}

func TestGroupHumanMentionAndCrossHostQuoteEndToEnd(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hubURL := newTestGroupHub(t, "", nil)

	srvA, stA, rmA, gmA := setupGroupServerNode(t, hubURL, "banban", "斑斑")
	srvB, stB, rmB, gmB := setupGroupServerNode(t, hubURL, "xiaoju", "小橘")
	nameA, nameB := "政东", "老王"
	_, _ = stA.SetUserProfile(ctx, &nameA, nil)
	_, _ = stB.SetUserProfile(ctx, &nameB, nil)

	devA, devB := rmA.Identity().DeviceID(), rmB.Identity().DeviceID()
	seedFriendsState(t, srvA, stA, rmA, friends.FileState{
		Profile: friends.ProfileConfig{DisplayName: nameA, ExposedCatIDs: []string{"banban"}},
		Friends: []friends.Friend{{DeviceID: devB, SignPub: relay.B64U(rmB.Identity().PublicBytes()), Name: nameB}},
	})
	seedFriendsState(t, srvB, stB, rmB, friends.FileState{
		Profile: friends.ProfileConfig{DisplayName: nameB, ExposedCatIDs: []string{"xiaoju"}},
		Friends: []friends.Friend{{DeviceID: devA, SignPub: relay.B64U(rmA.Identity().PublicBytes()), Name: nameA}},
	})

	// 1. Normal work topic: POST with structured quote persists & resolves sender metadata.
	workTp, err := stA.CreateTopic(ctx, store.Topic{Title: "普通话题引用测试", Status: store.TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	baseMsg, err := stA.CreateMessage(ctx, store.Message{
		TopicID: workTp.ID, SenderType: store.SenderAgent, AgentID: "banban", SenderName: "斑斑", Content: "第一版实现细节",
	})
	if err != nil {
		t.Fatal(err)
	}
	var normalRes engine.PostResult
	postJSON(t, srvA.Handler(), "/api/v1/topics/"+workTp.ID+"/messages", map[string]any{
		"content": "按这个继续优化",
		"quote":   map[string]any{"messageId": baseMsg.ID},
	}, http.StatusCreated, &normalRes)
	if normalRes.Message.Quote == nil || normalRes.Message.Quote.MessageID != baseMsg.ID ||
		normalRes.Message.Quote.SenderName != "斑斑" || normalRes.Message.Quote.Snippet != "第一版实现细节" {
		t.Fatalf("unexpected normal topic quote: %+v", normalRes.Message.Quote)
	}

	// 2. Multi-person cat group: create group, B sends original message, A quotes it AND @mentions human B.
	created, err := gmA.CreateGroup(ctx, "研发小群", []string{"banban"}, []friends.InviteTarget{{
		DeviceID: devB, SignPub: relay.B64U(rmB.Identity().PublicBytes()), DisplayName: nameB,
	}}, hubURL)
	if err != nil {
		t.Fatal(err)
	}
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	gB, err := stB.GetCatGroup(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}

	var bPost engine.PostResult
	postJSON(t, srvB.Handler(), "/api/v1/topics/"+gB.TopicID+"/messages", map[string]any{
		"content": "先确认一下协议兼容边界",
	}, http.StatusCreated, &bPost)
	if bPost.Message.EventMeta == nil || bPost.Message.EventMeta.ExternalID == "" {
		t.Fatalf("expected group human message to persist ExternalID, got %+v", bPost.Message.EventMeta)
	}
	if err := gmA.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	var aPeerOrig store.Message
	for _, m := range mustServerTopicMsgs(t, stA, created.TopicID) {
		if m.Content == "先确认一下协议兼容边界" {
			aPeerOrig = m
			break
		}
	}
	if aPeerOrig.ID == "" {
		t.Fatal("host A did not receive host B's group message")
	}

	// Host A quotes B's message and mentions human @老王 (must NOT wake any cat on A or B!).
	var aReply engine.PostResult
	postJSON(t, srvA.Handler(), "/api/v1/topics/"+created.TopicID+"/messages", map[string]any{
		"content": "@老王 我这边测过完全兼容老端",
		"quote":   map[string]any{"messageId": aPeerOrig.ID},
	}, http.StatusCreated, &aReply)
	if len(aReply.Routing.TargetAgentIDs) != 0 {
		t.Fatalf("@human must never wake local cats, got %+v", aReply.Routing.TargetAgentIDs)
	}
	if aReply.Message.Quote == nil || aReply.Message.Quote.GroupMsgID != bPost.Message.EventMeta.ExternalID {
		t.Fatalf("expected quote to carry global GroupMsgID %q, got %+v", bPost.Message.EventMeta.ExternalID, aReply.Message.Quote)
	}

	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	srvB.engine.Wait()
	// Host B receives the quoted message resolved to B's own local message ID, gets needs_reply badge,
	// wakes ZERO cats, and stays excluded from Inbox (ADR 021).
	var bSyncedReply store.Message
	for _, m := range mustServerTopicMsgs(t, stB, gB.TopicID) {
		if m.SenderType == store.SenderAgent {
			t.Fatalf("@human must never wake peer's cats, got agent reply: %+v", m)
		}
		if strings.Contains(m.Content, "完全兼容老端") {
			bSyncedReply = m
		}
	}
	if bSyncedReply.Quote == nil || bSyncedReply.Quote.MessageID != bPost.Message.ID {
		t.Fatalf("host B failed to resolve cross-host quote to local message %q, got %+v", bPost.Message.ID, bSyncedReply.Quote)
	}
	tpB, err := stB.GetTopic(ctx, gB.TopicID)
	if err != nil {
		t.Fatal(err)
	}
	if tpB.Status != store.TopicNeedsReply {
		t.Fatalf("expected host B topic status needs_reply on @mention, got %q", tpB.Status)
	}
	inboxTopics, err := stB.ListAttentionTopics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, it := range inboxTopics {
		if it.ID == gB.TopicID {
			t.Fatalf("group topic @mention must stay out of inbox (ADR 021), found in ListAttentionTopics")
		}
	}
}

func TestGroupSendDoesNotMisrouteToDirectFriendAlias(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hubURL := newTestGroupHub(t, "", nil)

	srvA, stA, rmA, gmA := setupGroupServerNode(t, hubURL, "banban", "斑斑")
	srvB, stB, rmB, gmB := setupGroupServerNode(t, hubURL, "catb", "猫B")
	srvC, stC, rmC, gmC := setupGroupServerNode(t, hubURL, "catc", "猫C")
	devA, devB, devC := rmA.Identity().DeviceID(), rmB.Identity().DeviceID(), rmC.Identity().DeviceID()

	seedFriendsState(t, srvA, stA, rmA, friends.FileState{
		Profile: friends.ProfileConfig{DisplayName: "A", ExposedCatIDs: []string{"banban"}},
		Friends: []friends.Friend{
			{DeviceID: devB, SignPub: relay.B64U(rmB.Identity().PublicBytes()), Name: "qa"},
			{DeviceID: devC, SignPub: relay.B64U(rmC.Identity().PublicBytes()), Name: "成员C"},
		},
	})
	seedFriendsState(t, srvB, stB, rmB, friends.FileState{
		Profile: friends.ProfileConfig{DisplayName: "B", ExposedCatIDs: []string{"catb"}},
		Friends: []friends.Friend{{DeviceID: devA, SignPub: relay.B64U(rmA.Identity().PublicBytes()), Name: "A"}},
	})
	seedFriendsState(t, srvC, stC, rmC, friends.FileState{
		Profile: friends.ProfileConfig{DisplayName: "C", ExposedCatIDs: []string{"catc"}},
		Friends: []friends.Friend{{DeviceID: devA, SignPub: relay.B64U(rmA.Identity().PublicBytes()), Name: "A"}},
	})

	// Multi-person group "QA" contains only A and C; B is an outside friend remarked "qa" with a 1:1 room.
	groupQA, err := gmA.CreateGroup(ctx, "QA", []string{"banban"}, []friends.InviteTarget{{
		DeviceID: devC, SignPub: relay.B64U(rmC.Identity().PublicBytes()), DisplayName: "成员C",
	}}, hubURL)
	if err != nil {
		t.Fatal(err)
	}
	directB, err := gmA.CreateDirectChat(ctx, "好友对话", []string{"banban"}, friends.InviteTarget{
		DeviceID: devB, SignPub: relay.B64U(rmB.Identity().PublicBytes()), DisplayName: "qa",
	}, hubURL)
	if err != nil {
		t.Fatal(err)
	}
	// Enable auto-send policy for friends on both rooms to reproduce real send path.
	wp := store.GroupWakeFriends
	if _, err := gmA.UpdateGroupSettings(ctx, groupQA.ID, nil, nil, &wp); err != nil {
		t.Fatal(err)
	}
	if _, err := gmA.UpdateGroupSettings(ctx, directB.ID, nil, nil, &wp); err != nil {
		t.Fatal(err)
	}
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	if err := gmC.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}

	// Sending to "qa" must route to group "QA" (member C), NEVER to outside direct friend B ("qa").
	var sendResp struct {
		GroupID  string `json:"groupId"`
		IsDirect bool   `json:"isDirect"`
	}
	postJSON(t, srvA.Handler(), "/api/v1/groups/qa/messages", map[string]any{
		"text":    "only-for-qa-group",
		"agentId": "banban",
	}, http.StatusCreated, &sendResp)
	if sendResp.GroupID != groupQA.ID || sendResp.IsDirect {
		t.Fatalf("group send qa misrouted: got groupId=%q isDirect=%v, want %q", sendResp.GroupID, sendResp.IsDirect, groupQA.ID)
	}
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	if err := gmC.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	for _, m := range mustServerTopicMsgs(t, stB, gmB.Snapshot(ctx).Groups[0].TopicID) {
		if strings.Contains(m.Content, "only-for-qa-group") {
			t.Fatalf("outside friend B received message meant for group QA: %+v", m)
		}
	}
	foundOnC := false
	for _, m := range mustServerTopicMsgs(t, stC, gmC.Snapshot(ctx).Groups[0].TopicID) {
		if strings.Contains(m.Content, "only-for-qa-group") {
			foundOnC = true
		}
	}
	if !foundOnC {
		t.Fatal("group QA member C did not receive message sent to qa")
	}

	// Read-only file listing prefers real group "QA" over friend remark "qa", while unique friend
	// remark still resolves its 1:1 room when no real group shares the name.
	var listQA struct {
		GroupID string `json:"groupId"`
	}
	doJSON(t, srvA.Handler(), http.MethodGet, "/api/v1/groups/qa/files", nil, http.StatusOK, &listQA)
	if listQA.GroupID != groupQA.ID {
		t.Fatalf("group files qa resolved to %q, want real group %q", listQA.GroupID, groupQA.ID)
	}
	// Rename B's remark to a unique name with no matching group and verify read-only resolution still works.
	seedFriendsState(t, srvA, stA, rmA, friends.FileState{
		Profile: friends.ProfileConfig{DisplayName: "A", ExposedCatIDs: []string{"banban"}},
		Friends: []friends.Friend{
			{DeviceID: devB, SignPub: relay.B64U(rmB.Identity().PublicBytes()), Name: "小王专属"},
			{DeviceID: devC, SignPub: relay.B64U(rmC.Identity().PublicBytes()), Name: "成员C"},
		},
	})
	var listDirect struct {
		GroupID  string `json:"groupId"`
		IsDirect bool   `json:"isDirect"`
	}
	doJSON(t, srvA.Handler(), http.MethodGet, "/api/v1/groups/"+url.PathEscape("小王专属")+"/files", nil, http.StatusOK, &listDirect)
	if listDirect.GroupID != directB.ID || !listDirect.IsDirect {
		t.Fatalf("group files 小王专属 resolved to %+v, want direct room %q", listDirect, directB.ID)
	}
}

func TestGroupOwnerKickTransferInheritAndAutoDetach(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hubURL := newTestGroupHub(t, "", nil)

	srvA, stA, rmA, gmA := setupGroupServerNode(t, hubURL, "banban", "斑斑")
	srvB, stB, rmB, gmB := setupGroupServerNode(t, hubURL, "catb", "猫B")
	srvC, stC, rmC, gmC := setupGroupServerNode(t, hubURL, "catc", "猫C")
	devA, devB, devC := rmA.Identity().DeviceID(), rmB.Identity().DeviceID(), rmC.Identity().DeviceID()

	// A remarks C locally as "绝密本地备注" — kick system notice must NEVER leak local friend remark.
	seedFriendsState(t, srvA, stA, rmA, friends.FileState{
		Profile: friends.ProfileConfig{DisplayName: "主A", ExposedCatIDs: []string{"banban"}},
		Friends: []friends.Friend{
			{DeviceID: devB, SignPub: relay.B64U(rmB.Identity().PublicBytes()), Name: "本地备注B"},
			{DeviceID: devC, SignPub: relay.B64U(rmC.Identity().PublicBytes()), Name: "绝密本地备注"},
		},
	})
	seedFriendsState(t, srvB, stB, rmB, friends.FileState{
		Profile: friends.ProfileConfig{DisplayName: "公开B", ExposedCatIDs: []string{"catb"}},
		Friends: []friends.Friend{{DeviceID: devA, SignPub: relay.B64U(rmA.Identity().PublicBytes()), Name: "A"}},
	})
	seedFriendsState(t, srvC, stC, rmC, friends.FileState{
		Profile: friends.ProfileConfig{DisplayName: "公开C", ExposedCatIDs: []string{"catc"}},
		Friends: []friends.Friend{{DeviceID: devA, SignPub: relay.B64U(rmA.Identity().PublicBytes()), Name: "A"}},
	})

	created, err := gmA.CreateGroup(ctx, "群主测试群", []string{"banban"}, []friends.InviteTarget{
		{DeviceID: devB, SignPub: relay.B64U(rmB.Identity().PublicBytes()), DisplayName: "公开B"},
		{DeviceID: devC, SignPub: relay.B64U(rmC.Identity().PublicBytes()), DisplayName: "公开C"},
	}, hubURL)
	if err != nil {
		t.Fatal(err)
	}
	if created.OwnerDeviceID != devA {
		t.Fatalf("expected creator A (%s) as owner, got %q", devA, created.OwnerDeviceID)
	}
	directB, err := gmA.CreateDirectChat(ctx, "好友对话", []string{"banban"}, friends.InviteTarget{
		DeviceID: devB, SignPub: relay.B64U(rmB.Identity().PublicBytes()), DisplayName: "公开B",
	}, hubURL)
	if err != nil {
		t.Fatal(err)
	}
	if directB.OwnerDeviceID != "" {
		t.Fatalf("1v1 direct chat must hide ownerDeviceId, got %q", directB.OwnerDeviceID)
	}
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	if err := gmC.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}

	// 1. Agent header blocked (403); non-owner B blocked (403); 1v1 direct chat blocked (400).
	reqAgent := httptest.NewRequest(http.MethodDelete, "/api/v1/groups/"+created.ID+"/members/"+devC, nil)
	reqAgent.Header.Set("X-Clowder-Agent-Id", "banban")
	recAgent := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recAgent, reqAgent)
	if recAgent.Code != http.StatusForbidden {
		t.Fatalf("agent kick expected 403, got %d %s", recAgent.Code, recAgent.Body.String())
	}
	doJSON(t, srvB.Handler(), http.MethodDelete, "/api/v1/groups/"+created.ID+"/members/"+devC, nil, http.StatusForbidden, nil)
	doJSON(t, srvA.Handler(), http.MethodDelete, "/api/v1/groups/"+directB.ID+"/members/"+devB, nil, http.StatusBadRequest, nil)

	// 2. Owner A kicks C -> succeeds, broadcasts public name (never local alias), C auto-detaches on sync.
	var snapA friends.GroupSnapshotView
	doJSON(t, srvA.Handler(), http.MethodDelete, "/api/v1/groups/"+created.ID+"/members/"+devC, nil, http.StatusOK, &snapA)
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	var topicB string
	for _, g := range gmB.Snapshot(ctx).Groups {
		if g.ID == created.ID {
			topicB = g.TopicID
			if len(g.Members) != 2 {
				t.Fatalf("expected 2 members on B after kick, got %d", len(g.Members))
			}
		}
	}
	sawKickNotice := false
	for _, m := range mustServerTopicMsgs(t, stB, topicB) {
		if strings.Contains(m.Content, "绝密本地备注") {
			t.Fatalf("kick system notice leaked local friend alias: %q", m.Content)
		}
		if strings.Contains(m.Content, "移出了群聊") && strings.Contains(m.Content, "公开C") {
			sawKickNotice = true
		}
	}
	if !sawKickNotice {
		t.Fatal("expected B to receive kick system message with public display name")
	}

	// Kicked member C syncs -> receives authoritative 403 and cleans up local group & topic.
	cTopicBefore := gmC.Snapshot(ctx).Groups[0].TopicID
	if err := gmC.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	if len(gmC.Snapshot(ctx).Groups) != 0 {
		t.Fatalf("expected kicked member C to remove local group, still has %+v", gmC.Snapshot(ctx).Groups)
	}
	if _, err := stC.GetTopic(ctx, cTopicBefore); err == nil {
		t.Fatalf("expected kicked member C local topic %s to be deleted", cTopicBefore)
	}

	// 3. A transfers ownership to B -> B becomes owner; B leaves -> ownership inherits back to A.
	postJSON(t, srvA.Handler(), "/api/v1/groups/"+created.ID+"/owner", map[string]string{"deviceId": devB}, http.StatusOK, &snapA)
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	for _, g := range gmB.Snapshot(ctx).Groups {
		if g.ID == created.ID && g.OwnerDeviceID != devB {
			t.Fatalf("expected B to see self as owner after transfer, got %q", g.OwnerDeviceID)
		}
	}
	postJSON(t, srvB.Handler(), "/api/v1/groups/"+created.ID+"/leave", "{}", http.StatusOK, nil)
	if err := gmA.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	for _, g := range gmA.Snapshot(ctx).Groups {
		if g.ID == created.ID && g.OwnerDeviceID != devA {
			t.Fatalf("expected ownership to inherit back to A after B leaves, got %q", g.OwnerDeviceID)
		}
	}
}

func TestGroupOwnerFailureBoundariesAndCleanupResilience(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	primaryHub := relay.NewHub("", nil, "test-primary")
	if err := primaryHub.EnableRooms(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer primaryHub.Close()
	emptyHub := relay.NewHub("", nil, "test-empty")
	if err := emptyHub.EnableRooms(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer emptyHub.Close()

	var (
		modeMu      sync.RWMutex
		hubMode     = "primary" // "primary" | "empty" | "503"
		hangRoomID  = ""
		primaryHdlr = primaryHub.Handler()
		emptyHdlr   = emptyHub.Handler()
	)
	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		modeMu.RLock()
		mode, hangID := hubMode, hangRoomID
		modeMu.RUnlock()
		if hangID != "" && strings.Contains(r.URL.Path, "/relay/rooms/"+hangID+"/messages") {
			<-r.Context().Done()
			return
		}
		switch mode {
		case "503":
			http.Error(w, "temporary relay outage", http.StatusServiceUnavailable)
		case "empty":
			emptyHdlr.ServeHTTP(w, r)
		default:
			primaryHdlr.ServeHTTP(w, r)
		}
	}))
	defer proxySrv.Close()
	hubURL := proxySrv.URL

	srvA, stA, rmA, gmA := setupGroupServerNode(t, hubURL, "banban", "斑斑")
	srvB, stB, rmB, gmB := setupGroupServerNode(t, hubURL, "catb", "猫B")
	srvC, stC, rmC, gmC := setupGroupServerNode(t, hubURL, "catc", "猫C")
	devA, devB, devC := rmA.Identity().DeviceID(), rmB.Identity().DeviceID(), rmC.Identity().DeviceID()

	seedFriendsState(t, srvA, stA, rmA, friends.FileState{
		Profile: friends.ProfileConfig{DisplayName: "A", ExposedCatIDs: []string{"banban"}},
		Friends: []friends.Friend{
			{DeviceID: devB, SignPub: relay.B64U(rmB.Identity().PublicBytes()), Name: "B"},
			{DeviceID: devC, SignPub: relay.B64U(rmC.Identity().PublicBytes()), Name: "C"},
		},
	})
	seedFriendsState(t, srvB, stB, rmB, friends.FileState{
		Profile: friends.ProfileConfig{DisplayName: "B", ExposedCatIDs: []string{"catb"}},
		Friends: []friends.Friend{{DeviceID: devA, SignPub: relay.B64U(rmA.Identity().PublicBytes()), Name: "A"}},
	})
	seedFriendsState(t, srvC, stC, rmC, friends.FileState{
		Profile: friends.ProfileConfig{DisplayName: "C", ExposedCatIDs: []string{"catc"}},
		Friends: []friends.Friend{{DeviceID: devA, SignPub: relay.B64U(rmA.Identity().PublicBytes()), Name: "A"}},
	})

	group1, err := gmA.CreateGroup(ctx, "群一", []string{"banban"}, []friends.InviteTarget{
		{DeviceID: devB, SignPub: relay.B64U(rmB.Identity().PublicBytes()), DisplayName: "B"},
		{DeviceID: devC, SignPub: relay.B64U(rmC.Identity().PublicBytes()), DisplayName: "C"},
	}, hubURL)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := gmA.CreateGroup(ctx, "群二", []string{"banban"}, []friends.InviteTarget{
		{DeviceID: devC, SignPub: relay.B64U(rmC.Identity().PublicBytes()), DisplayName: "C"},
	}, hubURL); err != nil {
		t.Fatal(err)
	}
	directAB, err := gmA.CreateDirectChat(ctx, "好友对话", []string{"banban"}, friends.InviteTarget{
		DeviceID: devB, SignPub: relay.B64U(rmB.Identity().PublicBytes()), DisplayName: "B",
	}, hubURL)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := gmA.SendHumanMessage(ctx, group1.ID, "保留历史暗号-群一", nil); err != nil {
		t.Fatal(err)
	}
	if _, _, err := gmA.SendHumanMessage(ctx, directAB.ID, "保留历史暗号-私聊", nil); err != nil {
		t.Fatal(err)
	}
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	if err := gmC.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}

	// Regression 1 (P1): 404 room not found (e.g. relay DB migration to empty store) must NEVER delete local history.
	modeMu.Lock()
	hubMode = "empty"
	modeMu.Unlock()
	_ = gmB.SyncAll(ctx)
	if got := len(gmB.Snapshot(ctx).Groups); got != 2 {
		t.Fatalf("404 empty relay deleted local groups: got %d want 2", got)
	}
	modeMu.Lock()
	hubMode = "primary"
	modeMu.Unlock()
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	if got := len(gmB.Snapshot(ctx).Groups); got != 2 {
		t.Fatalf("after relay restored, expected 2 groups on B, got %d", got)
	}

	// Regression 2 (P1): Kicked first group cleanup must survive later group sync timing out ctx (no orphan topic/messages/dir).
	cGroupsBefore, err := stC.ListCatGroups(ctx)
	if err != nil || len(cGroupsBefore) != 2 {
		t.Fatalf("expected 2 groups on C before kick, err=%v len=%d", err, len(cGroupsBefore))
	}
	kickedGroupID, kickedTopicID := cGroupsBefore[0].ID, cGroupsBefore[0].TopicID
	hungGroupID := cGroupsBefore[1].ID
	if _, _, err := gmA.SendHumanMessage(ctx, kickedGroupID, "移出清理验证暗号-unique99", nil); err != nil {
		t.Fatal(err)
	}
	if err := gmC.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	cAttDir := filepath.Join(gmC.AttachmentsDir(), kickedTopicID)
	if err := os.MkdirAll(cAttDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cAttDir, "note.txt"), []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	doJSON(t, srvA.Handler(), http.MethodDelete, "/api/v1/groups/"+kickedGroupID+"/members/"+devC, nil, http.StatusOK, nil)
	modeMu.Lock()
	hangRoomID = hungGroupID
	modeMu.Unlock()
	timeoutCtx, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
	_ = gmC.SyncAll(timeoutCtx)
	cancel()
	modeMu.Lock()
	hangRoomID = ""
	modeMu.Unlock()
	if _, err := stC.GetCatGroup(ctx, kickedGroupID); err == nil {
		t.Fatal("expected kicked group row removed on C despite later group timeout")
	}
	if _, err := stC.GetTopic(ctx, kickedTopicID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("expected kicked group topic deleted on C despite later group timeout, got err=%v", err)
	}
	if _, err := os.Stat(cAttDir); !os.IsNotExist(err) {
		t.Fatalf("expected kicked group attachment dir removed on C, stat err=%v", err)
	}
	if sr, serr := stC.Search(ctx, store.SearchOptions{Query: "移出清理验证暗号-unique99", Limit: 10}); serr != nil || len(sr.Topics) != 0 || len(sr.Messages) != 0 {
		t.Fatalf("expected search clean after kicked group cleanup, err=%v sr=%+v", serr, sr)
	}

	// Regression 3 (P1): Owner leave fails closed on relay 503 (keeps local group); succeeds on retry and hands over to B.
	modeMu.Lock()
	hubMode = "503"
	modeMu.Unlock()
	postJSON(t, srvA.Handler(), "/api/v1/groups/"+group1.ID+"/leave", "{}", http.StatusBadGateway, nil)
	if _, err := stA.GetCatGroup(ctx, group1.ID); err != nil {
		t.Fatalf("owner leave on 503 must preserve local group1, got err=%v", err)
	}
	modeMu.Lock()
	hubMode = "primary"
	modeMu.Unlock()
	postJSON(t, srvA.Handler(), "/api/v1/groups/"+group1.ID+"/leave", "{}", http.StatusOK, nil)
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	for _, g := range gmB.Snapshot(ctx).Groups {
		if g.ID == group1.ID && g.OwnerDeviceID != devB {
			t.Fatalf("expected B to inherit ownership after owner A retried leave, got %q", g.OwnerDeviceID)
		}
	}
}
