package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupFriendsTestServer(t *testing.T, relayURL, hostName string) (*Server, *store.Store, *relay.Manager, *friends.Manager) {
	t.Helper()
	dir := t.TempDir()
	srv, st := newTestSecurityServer(t)

	// Ensure a callable mock cat exists.
	_, err := st.CreateAgent(context.Background(), store.Agent{
		ID:          "banban",
		Name:        "斑斑",
		DisplayName: "斑斑",
		Color:       "#3186FF",
		Adapter:     "mock",
		Available:   true,
	})
	if err != nil {
		if _, gerr := st.GetAgent(context.Background(), "banban"); gerr != nil {
			t.Fatalf("create mock agent: %v", err)
		}
	}

	rm, err := relay.NewManager(filepath.Join(dir, "relay.json"), srv.Handler(), "test-1.0")
	if err != nil {
		t.Fatalf("new relay: %v", err)
	}
	disabled := false
	urlCopy := relayURL
	nameCopy := hostName
	if _, err := rm.UpdateConfig(&disabled, &urlCopy, nil, &nameCopy); err != nil {
		t.Fatalf("config relay: %v", err)
	}
	srv.SetRelayManager(rm)

	fm, err := friends.NewManager(filepath.Join(dir, "friends.json"), rm, st.ListAgents)
	if err != nil {
		t.Fatalf("new friends: %v", err)
	}
	lanOff := false
	portZero := 0
	if _, err := fm.UpdateProfile(context.Background(), &hostName, nil, nil, nil, &lanOff, &portZero, nil); err != nil {
		t.Fatalf("profile: %v", err)
	}
	srv.SetFriendsManager(fm)
	fm.Start()
	t.Cleanup(func() {
		fm.Close()
		rm.Close()
		_ = srv.Close()
	})
	return srv, st, rm, fm
}

func TestFriendsHTTPFlowTopicRoutingAndOfflineSync(t *testing.T) {
	t.Parallel()
	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	srvA, stA, rmA, _ := setupFriendsTestServer(t, hubSrv.URL, "政东")
	srvB, stB, rmB, _ := setupFriendsTestServer(t, hubSrv.URL, "泽丰")

	// 1) B fetches permanent card via HTTP API.
	recCard := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recCard, httptest.NewRequest(http.MethodGet, "/api/v1/friends/card", nil))
	if recCard.Code != http.StatusOK {
		t.Fatalf("card failed: %d %s", recCard.Code, recCard.Body.String())
	}
	var card friends.FriendCard
	if err := json.Unmarshal(recCard.Body.Bytes(), &card); err != nil || card.FriendID == "" {
		t.Fatalf("decode card: %v body=%s", err, recCard.Body.String())
	}

	// Wait for relay connections.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && (!rmB.Status().Connected || !rmA.Status().Connected) {
		time.Sleep(20 * time.Millisecond)
	}

	// 2) A sends friend request to B via HTTP API, then B approves via HTTP API.
	addBody, _ := json.Marshal(map[string]string{"code": card.FriendID, "note": "我是政东"})
	recAdd := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recAdd, httptest.NewRequest(http.MethodPost, "/api/v1/friends/add", bytes.NewReader(addBody)))
	if recAdd.Code != http.StatusOK {
		t.Fatalf("add friend failed: %d %s", recAdd.Code, recAdd.Body.String())
	}
	recAccept := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recAccept, httptest.NewRequest(http.MethodPost, "/api/v1/friends/requests/"+rmA.Identity().DeviceID()+"/accept", strings.NewReader("{}")))
	if recAccept.Code != http.StatusOK {
		t.Fatalf("accept friend request failed: %d %s", recAccept.Code, recAccept.Body.String())
	}

	patch := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(patch, httptest.NewRequest(http.MethodPatch, "/api/v1/friends/"+rmB.Identity().DeviceID(), strings.NewReader(`{"replyPolicy":"auto","shareNote":" 公开接口 ","exposedCatIds":["banban"]}`)))
	var snap friends.SnapshotView
	if patch.Code != 200 || json.Unmarshal(patch.Body.Bytes(), &snap) != nil || len(snap.Friends) != 1 || snap.Friends[0].ShareNote != "公开接口" || len(snap.Friends[0].ExposedCatIDs) != 1 {
		t.Fatalf("patch: %d %s", patch.Code, patch.Body.String())
	}
	// 3) Create a work topic on A and send a cross-machine message to B.
	workTopic, err := stA.CreateTopic(context.Background(), store.Topic{Title: "架构讨论"}, nil)
	if err != nil {
		t.Fatalf("create work topic: %v", err)
	}
	sendBody, _ := json.Marshal(map[string]string{
		"friend":  "泽丰",
		"text":    "你好，帮看下内网端口设计",
		"topicId": workTopic.ID,
		"agentId": "banban",
	})
	recSend := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recSend, httptest.NewRequest(http.MethodPost, "/api/v1/friends/send", bytes.NewReader(sendBody)))
	if recSend.Code != http.StatusOK {
		t.Fatalf("send failed: %d %s", recSend.Code, recSend.Body.String())
	}
	var sendRes friends.SendResult
	if err := json.Unmarshal(recSend.Body.Bytes(), &sendRes); err != nil || !sendRes.Delivered {
		t.Fatalf("unexpected send result: %+v err=%v", sendRes, err)
	}

	// Verify A's work topic recorded a collapsible DM trace.
	msgsA, err := stA.ListMessages(context.Background(), workTopic.ID, 0)
	if err != nil || len(msgsA) == 0 || msgsA[0].Channel != store.ChannelDM {
		t.Fatalf("expected outbound DM trace in A work topic, got %+v err=%v", msgsA, err)
	}

	// Verify B auto-created a dedicated friend topic for A.
	friendTopicB, err := stB.GetTopicByExternalKey(context.Background(), store.FriendTopicExternalKey(rmA.Identity().DeviceID()))
	if err != nil || friendTopicB.ID == "" {
		t.Fatalf("expected dedicated friend topic on B, err=%v", err)
	}
	msgsB, err := stB.ListMessages(context.Background(), friendTopicB.ID, 0)
	if err != nil || len(msgsB) == 0 || msgsB[0].EventMeta == nil || msgsB[0].EventMeta.EventType != engine.FriendEventType {
		t.Fatalf("expected friend_message event in B friend topic, got %+v err=%v", msgsB, err)
	}

	// 4) Take B offline -> A gets synchronous 409 with offline=true.
	rmB.Close()
	offDeadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(offDeadline) && hub.OnlineDeviceCount() > 1 {
		time.Sleep(25 * time.Millisecond)
	}
	recOff := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recOff, httptest.NewRequest(http.MethodPost, "/api/v1/friends/send", bytes.NewReader(sendBody)))
	if recOff.Code != http.StatusConflict {
		t.Fatalf("expected 409 offline conflict, got %d %s", recOff.Code, recOff.Body.String())
	}
	var offRes friends.SendResult
	if err := json.Unmarshal(recOff.Body.Bytes(), &offRes); err != nil || !offRes.Offline || offRes.Delivered {
		t.Fatalf("expected offline SendResult, got %+v err=%v", offRes, err)
	}
}

func TestFriendsWorkReplyWakesOriginatingCat(t *testing.T) {
	t.Parallel()
	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	_, stA, rmA, fmA := setupFriendsTestServer(t, hubSrv.URL, "政东")
	_, _, rmB, fmB := setupFriendsTestServer(t, hubSrv.URL, "泽丰")
	ctx := context.Background()

	origin, err := stA.CreateAgent(ctx, store.Agent{
		ID:          "origin",
		Name:        "砚砚",
		DisplayName: "砚砚",
		Adapter:     "mock",
		Available:   true,
	})
	if err != nil {
		t.Fatalf("create origin agent: %v", err)
	}
	defCat := "banban"
	exposedCats := []string{"banban", "origin"}
	if _, err := fmA.UpdateProfile(ctx, nil, &defCat, &exposedCats, nil, nil, nil, nil); err != nil {
		t.Fatalf("set default cat: %v", err)
	}

	cardB, err := fmB.GetCard(ctx)
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && (!rmB.Status().Connected || !rmA.Status().Connected) {
		time.Sleep(20 * time.Millisecond)
	}
	if _, err := fmA.AddByInput(ctx, cardB.FriendID, "", ""); err != nil {
		t.Fatal(err)
	}
	if _, _, err := fmB.AcceptRequest(ctx, rmA.Identity().DeviceID(), ""); err != nil {
		t.Fatal(err)
	}

	workTopic, err := stA.CreateTopic(ctx, store.Topic{Title: "架构对齐"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	out, err := fmA.SendMessage(ctx, friends.SendRequest{
		FriendQuery:  "泽丰",
		LocalTopicID: workTopic.ID,
		LocalAgentID: origin.ID,
		LocalCatName: origin.DisplayName,
		Text:         "帮忙核对一下",
	})
	if err != nil || !out.Delivered {
		t.Fatalf("send failed: out=%+v err=%v", out, err)
	}
	if _, err := fmB.SendMessage(ctx, friends.SendRequest{
		FriendQuery: "政东",
		ThreadID:    out.ThreadID,
		Text:        "已核对完成",
	}); err != nil {
		t.Fatalf("reply failed: %v", err)
	}

	msgs, err := stA.ListMessages(ctx, workTopic.ID, 0)
	if err != nil || len(msgs) == 0 {
		t.Fatalf("expected reply in originating work topic, got %+v err=%v", msgs, err)
	}
	if msgs[0].RecipientAgentID != origin.ID || msgs[0].Channel != store.ChannelDM {
		t.Fatalf("expected reply delivered to origin cat %q on dm channel, got recipient=%q channel=%s", origin.ID, msgs[0].RecipientAgentID, msgs[0].Channel)
	}
}

func TestFriendsPatchProfileRejectsReservedAndOccupiedLANPorts(t *testing.T) {
	t.Parallel()
	srv, _, _, fm := setupFriendsTestServer(t, "", "政东")

	// Simulate reserved main HTTP port and an unrelated occupied port.
	mainLn, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen main: %v", err)
	}
	defer mainLn.Close()
	mainPort := mainLn.Addr().(*net.TCPAddr).Port

	otherLn, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen other: %v", err)
	}
	defer otherLn.Close()
	otherPort := otherLn.Addr().(*net.TCPAddr).Port

	srv.SetReservedPorts(mainPort)

	patchProfile := func(payload map[string]any) *httptest.ResponseRecorder {
		body, _ := json.Marshal(payload)
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/v1/friends/profile", bytes.NewReader(body)))
		return rec
	}

	// Enable LAN on auto port 0 first.
	recInit := patchProfile(map[string]any{"lanEnabled": true, "lanPort": 0})
	if recInit.Code != http.StatusOK {
		t.Fatalf("init lan profile failed: %d %s", recInit.Code, recInit.Body.String())
	}
	var snapInit friends.SnapshotView
	if err := json.Unmarshal(recInit.Body.Bytes(), &snapInit); err != nil || !snapInit.LANListening || snapInit.EffectivePort <= 0 {
		t.Fatalf("unexpected init snapshot: %+v err=%v", snapInit, err)
	}

	// 1) Setting lanPort to reserved main port returns 400 and leaves active listener intact.
	recMain := patchProfile(map[string]any{"lanPort": mainPort})
	if recMain.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for reserved main port %d, got %d %s", mainPort, recMain.Code, recMain.Body.String())
	}
	if !strings.Contains(recMain.Body.String(), "主服务端口冲突") {
		t.Fatalf("expected clear conflict message, got %s", recMain.Body.String())
	}
	snapAfterMain := fm.Snapshot(context.Background())
	if snapAfterMain.Profile.LANPort != 0 || !snapAfterMain.LANListening || snapAfterMain.EffectivePort != snapInit.EffectivePort {
		t.Fatalf("expected state unchanged after main port conflict: %+v", snapAfterMain)
	}

	// 2) Setting lanPort to another occupied port returns 400 and keeps previous listener running.
	recOther := patchProfile(map[string]any{"lanPort": otherPort})
	if recOther.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for occupied port %d, got %d %s", otherPort, recOther.Code, recOther.Body.String())
	}
	snapAfterOther := fm.Snapshot(context.Background())
	if snapAfterOther.Profile.LANPort != 0 || !snapAfterOther.LANListening || snapAfterOther.EffectivePort != snapInit.EffectivePort {
		t.Fatalf("expected state unchanged after occupied port rejection: %+v", snapAfterOther)
	}

	// 3) Setting lanPort to a valid free port returns 200 and binds that port.
	freeLn, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("probe free port: %v", err)
	}
	freePort := freeLn.Addr().(*net.TCPAddr).Port
	_ = freeLn.Close()

	recFree := patchProfile(map[string]any{"lanPort": freePort})
	if recFree.Code != http.StatusOK {
		t.Fatalf("expected 200 for free port %d, got %d %s", freePort, recFree.Code, recFree.Body.String())
	}
	var snapFree friends.SnapshotView
	if err := json.Unmarshal(recFree.Body.Bytes(), &snapFree); err != nil || snapFree.Profile.LANPort != freePort || snapFree.EffectivePort != freePort || !snapFree.LANListening {
		t.Fatalf("unexpected snapshot after setting free port %d: %+v err=%v", freePort, snapFree, err)
	}

	// 4) Switching back to 0 (auto-assign) succeeds cleanly.
	recZero := patchProfile(map[string]any{"lanPort": 0})
	if recZero.Code != http.StatusOK {
		t.Fatalf("expected 200 for auto port 0, got %d %s", recZero.Code, recZero.Body.String())
	}
}

func TestFriendsHTTPDirectHumanValidationAndDelivery(t *testing.T) {
	t.Parallel()
	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	srvA, stA, rmA, _ := setupFriendsTestServer(t, hubSrv.URL, "政东")
	srvB, stB, rmB, _ := setupFriendsTestServer(t, hubSrv.URL, "泽丰")

	recCard := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recCard, httptest.NewRequest(http.MethodGet, "/api/v1/friends/card", nil))
	var card friends.FriendCard
	if err := json.Unmarshal(recCard.Body.Bytes(), &card); err != nil {
		t.Fatalf("decode card: %v", err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && (!rmB.Status().Connected || !rmA.Status().Connected) {
		time.Sleep(20 * time.Millisecond)
	}
	addBody, _ := json.Marshal(map[string]string{"code": card.FriendID})
	recAdd := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recAdd, httptest.NewRequest(http.MethodPost, "/api/v1/friends/add", bytes.NewReader(addBody)))
	if recAdd.Code != http.StatusOK {
		t.Fatalf("add failed: %d %s", recAdd.Code, recAdd.Body.String())
	}
	recAcc := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recAcc, httptest.NewRequest(http.MethodPost, "/api/v1/friends/requests/"+rmA.Identity().DeviceID()+"/accept", strings.NewReader("{}")))
	if recAcc.Code != http.StatusOK {
		t.Fatalf("accept failed: %d %s", recAcc.Code, recAcc.Body.String())
	}

	// 1) DirectHuman on a regular work topic must be rejected with 400.
	workTopic, err := stA.CreateTopic(context.Background(), store.Topic{Title: "普通话题"}, nil)
	if err != nil {
		t.Fatalf("create work topic: %v", err)
	}
	badBody, _ := json.Marshal(map[string]any{
		"friend":      rmB.Identity().DeviceID(),
		"text":        "非法直传",
		"topicId":     workTopic.ID,
		"directHuman": true,
	})
	recBad := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recBad, httptest.NewRequest(http.MethodPost, "/api/v1/friends/send", bytes.NewReader(badBody)))
	if recBad.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for directHuman on non-friend topic, got %d %s", recBad.Code, recBad.Body.String())
	}

	// 2) Ensure dedicated friend topic on A and send a direct-human message.
	recEnsure := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recEnsure, httptest.NewRequest(http.MethodPost, "/api/v1/friends/"+rmB.Identity().DeviceID()+"/topic", strings.NewReader("{}")))
	if recEnsure.Code != http.StatusOK {
		t.Fatalf("ensure friend topic: %d %s", recEnsure.Code, recEnsure.Body.String())
	}
	var friendTopicA store.Topic
	if err := json.Unmarshal(recEnsure.Body.Bytes(), &friendTopicA); err != nil {
		t.Fatalf("decode friend topic: %v", err)
	}

	directBody, _ := json.Marshal(map[string]any{
		"friend":      rmB.Identity().DeviceID(),
		"text":        "直传给对方默认猫",
		"topicId":     friendTopicA.ID,
		"directHuman": true,
	})
	recDirect := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recDirect, httptest.NewRequest(http.MethodPost, "/api/v1/friends/send", bytes.NewReader(directBody)))
	if recDirect.Code != http.StatusOK {
		t.Fatalf("direct human send failed: %d %s", recDirect.Code, recDirect.Body.String())
	}

	// Verify A recorded a public user message (not a DM trace).
	msgsA, err := stA.ListMessages(context.Background(), friendTopicA.ID, 0)
	if err != nil || len(msgsA) != 1 || msgsA[0].Channel != store.ChannelPublic || msgsA[0].SenderType != store.SenderUser {
		t.Fatalf("expected 1 public user direct bubble in A friend topic, got %+v err=%v", msgsA, err)
	}

	// Verify B received the incoming event marked with src=human and friend name (not local cat name).
	friendTopicB, err := stB.GetTopicByExternalKey(context.Background(), store.FriendTopicExternalKey(rmA.Identity().DeviceID()))
	if err != nil {
		t.Fatalf("get friend topic B: %v", err)
	}
	msgsB, err := stB.ListMessages(context.Background(), friendTopicB.ID, 0)
	if err != nil || len(msgsB) == 0 || msgsB[0].EventMeta == nil || !strings.Contains(msgsB[0].EventMeta.TopicKey, "src=human") {
		t.Fatalf("expected src=human friend_message on B, got %+v err=%v", msgsB, err)
	}
	if strings.Contains(msgsB[0].SenderName, "斑斑") {
		t.Fatalf("expected human direct sender label without local cat name, got %q", msgsB[0].SenderName)
	}
}

func TestFriendsHTTPLookupIDFirstAndAmbiguousReturns400(t *testing.T) {
	t.Parallel()
	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	srvA, _, rmA, _ := setupFriendsTestServer(t, hubSrv.URL, "小A")
	srvB, _, rmB, _ := setupFriendsTestServer(t, hubSrv.URL, "小B")
	srvC, _, rmC, _ := setupFriendsTestServer(t, hubSrv.URL, "小C")

	recCard := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recCard, httptest.NewRequest(http.MethodGet, "/api/v1/friends/card", nil))
	var card friends.FriendCard
	if err := json.Unmarshal(recCard.Body.Bytes(), &card); err != nil {
		t.Fatalf("decode card: %v", err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && (!rmA.Status().Connected || !rmB.Status().Connected || !rmC.Status().Connected) {
		time.Sleep(20 * time.Millisecond)
	}

	devA := rmA.Identity().DeviceID()
	devC := rmC.Identity().DeviceID()

	// 1) A sends request to B.
	addBody, _ := json.Marshal(map[string]string{"code": card.FriendID})
	recAddA := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recAddA, httptest.NewRequest(http.MethodPost, "/api/v1/friends/add", bytes.NewReader(addBody)))
	if recAddA.Code != http.StatusOK {
		t.Fatalf("A add B failed: %d %s", recAddA.Code, recAddA.Body.String())
	}

	// 2) C changes displayName to A's deviceId and sends request to B.
	patchC, _ := json.Marshal(map[string]string{"displayName": devA})
	recPatchC := httptest.NewRecorder()
	srvC.Handler().ServeHTTP(recPatchC, httptest.NewRequest(http.MethodPatch, "/api/v1/friends/profile", bytes.NewReader(patchC)))
	if recPatchC.Code != http.StatusOK {
		t.Fatalf("C patch displayName failed: %d %s", recPatchC.Code, recPatchC.Body.String())
	}
	recAddC := httptest.NewRecorder()
	srvC.Handler().ServeHTTP(recAddC, httptest.NewRequest(http.MethodPost, "/api/v1/friends/add", bytes.NewReader(addBody)))
	if recAddC.Code != http.StatusOK {
		t.Fatalf("C add B failed: %d %s", recAddC.Code, recAddC.Body.String())
	}

	// 3) B accepts A by devA over HTTP -> must accept A, leaving C pending.
	recAcc := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recAcc, httptest.NewRequest(http.MethodPost, "/api/v1/friends/requests/"+devA+"/accept", strings.NewReader("{}")))
	if recAcc.Code != http.StatusOK {
		t.Fatalf("accept devA failed: %d %s", recAcc.Code, recAcc.Body.String())
	}
	var accResp struct {
		Friend   friends.FriendView   `json:"friend"`
		Snapshot friends.SnapshotView `json:"snapshot"`
	}
	if err := json.Unmarshal(recAcc.Body.Bytes(), &accResp); err != nil {
		t.Fatal(err)
	}
	if accResp.Friend.DeviceID != devA {
		t.Fatalf("HTTP accept devA accepted wrong peer %s instead of %s", accResp.Friend.DeviceID, devA)
	}
	if len(accResp.Snapshot.IncomingRequests) != 1 || accResp.Snapshot.IncomingRequests[0].DeviceID != devC {
		t.Fatalf("expected C to stay pending, got %+v", accResp.Snapshot.IncomingRequests)
	}

	// 4) Accept C as well, give both the same alias, and verify probe/send return 400 (ambiguous) instead of picking the first.
	recAccC := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recAccC, httptest.NewRequest(http.MethodPost, "/api/v1/friends/requests/"+devC+"/accept", strings.NewReader(`{"alias":"同名"}`)))
	if recAccC.Code != http.StatusOK {
		t.Fatalf("accept C failed: %d %s", recAccC.Code, recAccC.Body.String())
	}
	recRenameA := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recRenameA, httptest.NewRequest(http.MethodPatch, "/api/v1/friends/"+devA, strings.NewReader(`{"name":"同名"}`)))
	if recRenameA.Code != http.StatusOK {
		t.Fatalf("rename A failed: %d %s", recRenameA.Code, recRenameA.Body.String())
	}

	recProbe := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recProbe, httptest.NewRequest(http.MethodPost, "/api/v1/friends/%E5%90%8C%E5%90%8D/probe", strings.NewReader("{}")))
	if recProbe.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for ambiguous probe, got %d %s", recProbe.Code, recProbe.Body.String())
	}
	sendBody, _ := json.Marshal(map[string]string{"friend": "同名", "text": "hello"})
	recSend := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recSend, httptest.NewRequest(http.MethodPost, "/api/v1/friends/send", bytes.NewReader(sendBody)))
	if recSend.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for ambiguous send, got %d %s", recSend.Code, recSend.Body.String())
	}
}

func TestFriendsHTTPCancelSyncAndAcceptConflictOnCancelled(t *testing.T) {
	t.Parallel()
	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	srvA, _, rmA, _ := setupFriendsTestServer(t, hubSrv.URL, "小A")
	srvB, _, rmB, _ := setupFriendsTestServer(t, hubSrv.URL, "小B")

	recCard := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recCard, httptest.NewRequest(http.MethodGet, "/api/v1/friends/card", nil))
	var card friends.FriendCard
	if err := json.Unmarshal(recCard.Body.Bytes(), &card); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && (!rmA.Status().Connected || !rmB.Status().Connected) {
		time.Sleep(20 * time.Millisecond)
	}

	devA := rmA.Identity().DeviceID()
	devB := rmB.Identity().DeviceID()

	// 1) A adds B, then cancels via HTTP DELETE -> B's incomingRequests clears automatically.
	addBody, _ := json.Marshal(map[string]string{"code": card.FriendID})
	recAdd := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recAdd, httptest.NewRequest(http.MethodPost, "/api/v1/friends/add", bytes.NewReader(addBody)))
	if recAdd.Code != http.StatusOK {
		t.Fatalf("A add B failed: %d %s", recAdd.Code, recAdd.Body.String())
	}
	recCancel := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recCancel, httptest.NewRequest(http.MethodDelete, "/api/v1/friends/requests/"+devB, nil))
	if recCancel.Code != http.StatusOK {
		t.Fatalf("A cancel failed: %d %s", recCancel.Code, recCancel.Body.String())
	}

	clearDeadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(clearDeadline) {
		recSnap := httptest.NewRecorder()
		srvB.Handler().ServeHTTP(recSnap, httptest.NewRequest(http.MethodGet, "/api/v1/friends", nil))
		var snap friends.SnapshotView
		_ = json.Unmarshal(recSnap.Body.Bytes(), &snap)
		if len(snap.IncomingRequests) == 0 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	recSnapB := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recSnapB, httptest.NewRequest(http.MethodGet, "/api/v1/friends", nil))
	var snapB friends.SnapshotView
	_ = json.Unmarshal(recSnapB.Body.Bytes(), &snapB)
	if len(snapB.IncomingRequests) != 0 {
		t.Fatalf("expected B incomingRequests cleared over HTTP, got %+v", snapB.IncomingRequests)
	}

	// 2) A adds B again; pause B's relay while A cancels -> A deposits friend_cancel into the
	// relay offline mailbox, so B automatically clears the stale incoming request on reconnect.
	recAdd2 := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recAdd2, httptest.NewRequest(http.MethodPost, "/api/v1/friends/add", bytes.NewReader(addBody)))
	if recAdd2.Code != http.StatusOK {
		t.Fatalf("A second add B failed: %d %s", recAdd2.Code, recAdd2.Body.String())
	}
	rmB.Close()
	offDeadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(offDeadline) && hub.OnlineDeviceCount() > 1 {
		time.Sleep(20 * time.Millisecond)
	}
	recCancel2 := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recCancel2, httptest.NewRequest(http.MethodDelete, "/api/v1/friends/requests/"+devB, nil))
	if recCancel2.Code != http.StatusOK {
		t.Fatalf("A offline cancel failed: %d %s", recCancel2.Code, recCancel2.Body.String())
	}
	time.Sleep(150 * time.Millisecond)

	rmB.Start()
	reconnDeadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(reconnDeadline) && !rmB.Status().Connected {
		time.Sleep(25 * time.Millisecond)
	}
	if !rmB.Status().Connected {
		t.Fatalf("B did not reconnect to relay")
	}
	clearDeadline2 := time.Now().Add(3 * time.Second)
	for time.Now().Before(clearDeadline2) {
		recSnap := httptest.NewRecorder()
		srvB.Handler().ServeHTTP(recSnap, httptest.NewRequest(http.MethodGet, "/api/v1/friends", nil))
		var snap friends.SnapshotView
		_ = json.Unmarshal(recSnap.Body.Bytes(), &snap)
		if len(snap.IncomingRequests) == 0 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	recSnapB2 := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recSnapB2, httptest.NewRequest(http.MethodGet, "/api/v1/friends", nil))
	var snapB2 friends.SnapshotView
	_ = json.Unmarshal(recSnapB2.Body.Bytes(), &snapB2)
	if len(snapB2.IncomingRequests) != 0 {
		t.Fatalf("expected B incomingRequests cleared from relay mailbox on reconnect, got %+v", snapB2.IncomingRequests)
	}

	// 3) Missed-cancel safety net: A adds B a third time, then A cancels while completely unable
	// to reach B or the relay (simulating legacy relay or offline-only cancel). Once both are online,
	// POST /accept must still return 409 Conflict without creating a one-way friend.
	recAdd3 := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recAdd3, httptest.NewRequest(http.MethodPost, "/api/v1/friends/add", bytes.NewReader(addBody)))
	if recAdd3.Code != http.StatusOK {
		t.Fatalf("A third add B failed: %d %s", recAdd3.Code, recAdd3.Body.String())
	}
	// Temporarily point A at an unreachable relay URL so neither live push nor mailbox enqueue delivers cancel.
	rmB.Close()
	for d := time.Now().Add(3 * time.Second); time.Now().Before(d) && hub.OnlineDeviceCount() > 1; {
		time.Sleep(20 * time.Millisecond)
	}
	deadURL := "http://127.0.0.1:1"
	if _, err := rmA.UpdateConfig(nil, &deadURL, nil, nil); err != nil {
		t.Fatalf("set dead relay on A: %v", err)
	}
	recCancel3 := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recCancel3, httptest.NewRequest(http.MethodDelete, "/api/v1/friends/requests/"+devB, nil))
	if recCancel3.Code != http.StatusOK {
		t.Fatalf("A isolated cancel failed: %d %s", recCancel3.Code, recCancel3.Body.String())
	}
	time.Sleep(100 * time.Millisecond)
	liveURL := hubSrv.URL
	if _, err := rmA.UpdateConfig(nil, &liveURL, nil, nil); err != nil {
		t.Fatalf("restore relay on A: %v", err)
	}
	rmA.SetDemandPeerRelay(true)
	rmB.Start()
	for d := time.Now().Add(5 * time.Second); time.Now().Before(d) && (!rmA.Status().Connected || !rmB.Status().Connected); {
		time.Sleep(25 * time.Millisecond)
	}
	if !rmA.Status().Connected || !rmB.Status().Connected {
		t.Fatalf("A/B did not reconnect to relay")
	}

	recAcc := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recAcc, httptest.NewRequest(http.MethodPost, "/api/v1/friends/requests/"+devA+"/accept", strings.NewReader("{}")))
	if recAcc.Code != http.StatusConflict {
		t.Fatalf("expected 409 Conflict when accepting cancelled request, got %d %s", recAcc.Code, recAcc.Body.String())
	}
	recSnapAfter := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recSnapAfter, httptest.NewRequest(http.MethodGet, "/api/v1/friends", nil))
	var snapAfter friends.SnapshotView
	_ = json.Unmarshal(recSnapAfter.Body.Bytes(), &snapAfter)
	if len(snapAfter.Friends) != 0 || len(snapAfter.IncomingRequests) != 0 {
		t.Fatalf("expected B clean after rejected accept, got friends=%+v in=%+v", snapAfter.Friends, snapAfter.IncomingRequests)
	}
}

func TestFriendsHTTPReAddExistingFriendPreservesAliasAndSyncsTopicTitle(t *testing.T) {
	t.Parallel()
	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	srvA, stA, rmA, _ := setupFriendsTestServer(t, hubSrv.URL, "政东")
	srvB, _, rmB, _ := setupFriendsTestServer(t, hubSrv.URL, "泽丰")

	recCard := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recCard, httptest.NewRequest(http.MethodGet, "/api/v1/friends/card", nil))
	var card friends.FriendCard
	if err := json.Unmarshal(recCard.Body.Bytes(), &card); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && (!rmA.Status().Connected || !rmB.Status().Connected) {
		time.Sleep(20 * time.Millisecond)
	}

	devA := rmA.Identity().DeviceID()
	devB := rmB.Identity().DeviceID()

	// 1) A and B become friends.
	addBody, _ := json.Marshal(map[string]string{"code": card.FriendID})
	recAdd := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recAdd, httptest.NewRequest(http.MethodPost, "/api/v1/friends/add", bytes.NewReader(addBody)))
	if recAdd.Code != http.StatusOK {
		t.Fatalf("A add B failed: %d %s", recAdd.Code, recAdd.Body.String())
	}
	recAcc := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recAcc, httptest.NewRequest(http.MethodPost, "/api/v1/friends/requests/"+devA+"/accept", strings.NewReader("{}")))
	if recAcc.Code != http.StatusOK {
		t.Fatalf("B accept A failed: %d %s", recAcc.Code, recAcc.Body.String())
	}

	// 2) A renames B to "老王" and ensures the dedicated friend topic.
	recPatch := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recPatch, httptest.NewRequest(http.MethodPatch, "/api/v1/friends/"+devB, strings.NewReader(`{"name":"老王"}`)))
	if recPatch.Code != http.StatusOK {
		t.Fatalf("rename B failed: %d %s", recPatch.Code, recPatch.Body.String())
	}
	recTopic := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recTopic, httptest.NewRequest(http.MethodPost, "/api/v1/friends/"+devB+"/topic", strings.NewReader("{}")))
	if recTopic.Code != http.StatusOK {
		t.Fatalf("ensure topic failed: %d %s", recTopic.Code, recTopic.Body.String())
	}
	tp, err := stA.GetTopicByExternalKey(context.Background(), store.FriendTopicExternalKey(devB))
	if err != nil || tp.Title != "好友 · 老王" {
		t.Fatalf("expected initial topic title 好友 · 老王, got %+v err=%v", tp, err)
	}

	// 3) Re-add B with empty alias -> friend name stays "老王" and topic title stays "好友 · 老王".
	reAddEmptyBody, _ := json.Marshal(map[string]string{"code": card.FriendID, "alias": ""})
	recReAddEmpty := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recReAddEmpty, httptest.NewRequest(http.MethodPost, "/api/v1/friends/add", bytes.NewReader(reAddEmptyBody)))
	if recReAddEmpty.Code != http.StatusOK {
		t.Fatalf("re-add empty alias failed: %d %s", recReAddEmpty.Code, recReAddEmpty.Body.String())
	}
	var reAddEmptyResp struct {
		Status string              `json:"status"`
		Friend *friends.FriendView `json:"friend"`
	}
	if err := json.Unmarshal(recReAddEmpty.Body.Bytes(), &reAddEmptyResp); err != nil {
		t.Fatal(err)
	}
	if reAddEmptyResp.Status != "accepted" || reAddEmptyResp.Friend == nil || reAddEmptyResp.Friend.Name != "老王" {
		t.Fatalf("expected friend name 老王 preserved after empty-alias re-add, got %+v", reAddEmptyResp)
	}
	tpAfterEmpty, err := stA.GetTopicByExternalKey(context.Background(), store.FriendTopicExternalKey(devB))
	if err != nil || tpAfterEmpty.Title != "好友 · 老王" {
		t.Fatalf("expected topic title unchanged at 好友 · 老王, got %+v err=%v", tpAfterEmpty, err)
	}

	// 4) Re-add B with explicit new alias "王总" -> friend name becomes "王总" and dedicated topic title syncs to "好友 · 王总".
	reAddNewBody, _ := json.Marshal(map[string]string{"code": card.FriendID, "alias": "王总"})
	recReAddNew := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recReAddNew, httptest.NewRequest(http.MethodPost, "/api/v1/friends/add", bytes.NewReader(reAddNewBody)))
	if recReAddNew.Code != http.StatusOK {
		t.Fatalf("re-add new alias failed: %d %s", recReAddNew.Code, recReAddNew.Body.String())
	}
	var reAddNewResp struct {
		Status string              `json:"status"`
		Friend *friends.FriendView `json:"friend"`
	}
	if err := json.Unmarshal(recReAddNew.Body.Bytes(), &reAddNewResp); err != nil {
		t.Fatal(err)
	}
	if reAddNewResp.Status != "accepted" || reAddNewResp.Friend == nil || reAddNewResp.Friend.Name != "王总" {
		t.Fatalf("expected friend name updated to 王总, got %+v", reAddNewResp)
	}
	tpAfterNew, err := stA.GetTopicByExternalKey(context.Background(), store.FriendTopicExternalKey(devB))
	if err != nil || tpAfterNew.Title != "好友 · 王总" {
		t.Fatalf("expected topic title synced to 好友 · 王总, got %+v err=%v", tpAfterNew, err)
	}
}

func TestFriendsConcurrentWorkTopicsOmittedThreadNoCrossTalk(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	srvA, stA, rmA, fmA := setupFriendsTestServer(t, hubSrv.URL, "政东")
	srvB, stB, rmB, fmB := setupFriendsTestServer(t, hubSrv.URL, "泽丰")
	_, _, rmC, fmC := setupFriendsTestServer(t, hubSrv.URL, "阿澈")

	for deadline := time.Now().Add(5 * time.Second); (!rmA.Status().Connected || !rmB.Status().Connected || !rmC.Status().Connected) && time.Now().Before(deadline); {
		time.Sleep(20 * time.Millisecond)
	}

	// Pair A <-> B and B <-> C, setting replyPolicy=auto so replies send immediately.
	cardB, err := fmB.GetCard(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fmA.AddByInput(ctx, cardB.FriendID, "", ""); err != nil {
		t.Fatal(err)
	}
	if _, _, err := fmB.AcceptRequest(ctx, rmA.Identity().DeviceID(), ""); err != nil {
		t.Fatal(err)
	}
	cardC, err := fmC.GetCard(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fmB.AddByInput(ctx, cardC.FriendID, "", ""); err != nil {
		t.Fatal(err)
	}
	if _, _, err := fmC.AcceptRequest(ctx, rmB.Identity().DeviceID(), ""); err != nil {
		t.Fatal(err)
	}
	autoPolicy := friends.ReplyPolicyAuto
	if _, err := fmA.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, nil, &autoPolicy, nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := fmB.UpdateFriendFields(ctx, rmA.Identity().DeviceID(), nil, nil, &autoPolicy, nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := fmB.UpdateFriendFields(ctx, rmC.Identity().DeviceID(), nil, nil, &autoPolicy, nil, nil); err != nil {
		t.Fatal(err)
	}

	postSend := func(srv *Server, payload map[string]any) friends.SendResult {
		t.Helper()
		raw, _ := json.Marshal(payload)
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/friends/send", bytes.NewReader(raw)))
		if rec.Code != http.StatusOK {
			t.Fatalf("POST /api/v1/friends/send failed: %d %s", rec.Code, rec.Body.String())
		}
		var res friends.SendResult
		if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil || !res.Delivered {
			t.Fatalf("bad send result: %+v err=%v", res, err)
		}
		return res
	}

	// 1) A creates two work topics and sends interleaved messages to B.
	//    After sendB arrives on B, B's latest thread for A's friend topic is overwritten to resB.ThreadID.
	workA, err := stA.CreateTopic(ctx, store.Topic{Title: "工作会话A"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	workB, err := stA.CreateTopic(ctx, store.Topic{Title: "工作会话B"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	resA := postSend(srvA, map[string]any{
		"friend":  "泽丰",
		"text":    "请回答会话A的问题",
		"topicId": workA.ID,
		"agentId": "banban",
	})
	resB := postSend(srvA, map[string]any{
		"friend":  "泽丰",
		"text":    "请回答会话B的问题",
		"topicId": workB.ID,
		"agentId": "banban",
	})
	if resA.ThreadID == "" || resB.ThreadID == "" || resA.ThreadID == resB.ThreadID {
		t.Fatalf("expected distinct work threads, got A=%q B=%q", resA.ThreadID, resB.ThreadID)
	}

	friendTopicB, err := stB.GetTopicByExternalKey(ctx, store.FriendTopicExternalKey(rmA.Identity().DeviceID()))
	if err != nil {
		t.Fatalf("missing B friend topic for A: %v", err)
	}

	// 2) B's cat replies to A's first request WITHOUT explicit --thread, carrying only turn-bound env fields.
	//    Even though B's latest thread is now resB.ThreadID, the reply must route back to workA via resA.ThreadID.
	replyA := postSend(srvB, map[string]any{
		"friend":              "政东",
		"text":                "这是会话A的准确答案",
		"topicId":             friendTopicB.ID,
		"agentId":             "banban",
		"boundThreadId":       resA.ThreadID,
		"boundFriendDeviceId": rmA.Identity().DeviceID(),
	})
	if replyA.ThreadID != resA.ThreadID {
		t.Fatalf("bound reply for A used thread %q, want %q", replyA.ThreadID, resA.ThreadID)
	}

	// 3) B's cat replies to B's request WITHOUT explicit --thread, carrying B's bound thread.
	replyB := postSend(srvB, map[string]any{
		"friend":              "政东",
		"text":                "这是会话B的准确答案",
		"topicId":             friendTopicB.ID,
		"agentId":             "banban",
		"boundThreadId":       resB.ThreadID,
		"boundFriendDeviceId": rmA.Identity().DeviceID(),
	})
	if replyB.ThreadID != resB.ThreadID {
		t.Fatalf("bound reply for B used thread %q, want %q", replyB.ThreadID, resB.ThreadID)
	}

	assertWorkTopicHasOnly := func(tpID, want, forbid string) {
		t.Helper()
		msgs, err := stA.ListMessages(ctx, tpID, 0)
		if err != nil {
			t.Fatal(err)
		}
		foundWant := false
		for _, m := range msgs {
			if m.PeerDirection != store.PeerDirIn {
				continue
			}
			if strings.Contains(m.Content, forbid) {
				t.Fatalf("topic %s received cross-talk reply %q", tpID, m.Content)
			}
			if strings.Contains(m.Content, want) {
				foundWant = true
			}
		}
		if !foundWant {
			t.Fatalf("topic %s did not receive expected reply %q (msgs=%+v)", tpID, want, msgs)
		}
	}
	assertWorkTopicHasOnly(workA.ID, "这是会话A的准确答案", "这是会话B的准确答案")
	assertWorkTopicHasOnly(workB.ID, "这是会话B的准确答案", "这是会话A的准确答案")

	// 4) Cross-friend safety: sending to friend C while bound to friend A must NOT reuse A's threadId.
	sendToC := postSend(srvB, map[string]any{
		"friend":              "阿澈",
		"text":                "顺手问下阿澈",
		"topicId":             friendTopicB.ID,
		"agentId":             "banban",
		"boundThreadId":       resA.ThreadID,
		"boundFriendDeviceId": rmA.Identity().DeviceID(),
	})
	if sendToC.ThreadID == "" || sendToC.ThreadID == resA.ThreadID {
		t.Fatalf("cross-friend send must allocate a fresh thread, got %q (A's thread=%q)", sendToC.ThreadID, resA.ThreadID)
	}

	// 5) Explicit threadId overrides boundThreadId.
	explicitReply := postSend(srvB, map[string]any{
		"friend":              "政东",
		"text":                "显式指定回会话B",
		"threadId":            resB.ThreadID,
		"topicId":             friendTopicB.ID,
		"agentId":             "banban",
		"boundThreadId":       resA.ThreadID,
		"boundFriendDeviceId": rmA.Identity().DeviceID(),
	})
	if explicitReply.ThreadID != resB.ThreadID {
		t.Fatalf("explicit threadId must override boundThreadId, got %q want %q", explicitReply.ThreadID, resB.ThreadID)
	}

	// 6) directHuman: true must ignore boundThreadId and start a fresh thread landing in A's dedicated friend topic.
	directSend := postSend(srvB, map[string]any{
		"friend":              rmA.Identity().DeviceID(),
		"text":                "本人直传新消息",
		"topicId":             friendTopicB.ID,
		"directHuman":         true,
		"boundThreadId":       resA.ThreadID,
		"boundFriendDeviceId": rmA.Identity().DeviceID(),
	})
	if directSend.ThreadID == "" || directSend.ThreadID == resA.ThreadID || directSend.ThreadID == resB.ThreadID {
		t.Fatalf("directHuman send must start a fresh thread, got %q (A=%q B=%q)", directSend.ThreadID, resA.ThreadID, resB.ThreadID)
	}
	friendTopicA, err := stA.GetTopicByExternalKey(ctx, store.FriendTopicExternalKey(rmB.Identity().DeviceID()))
	if err != nil {
		t.Fatalf("expected directHuman message to land in A's dedicated friend topic: %v", err)
	}
	msgsDirectA, err := stA.ListMessages(ctx, friendTopicA.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	foundDirect := false
	for _, m := range msgsDirectA {
		if strings.Contains(m.Content, "本人直传新消息") {
			foundDirect = true
		}
	}
	if !foundDirect {
		t.Fatalf("directHuman message missing from A's dedicated friend topic: %+v", msgsDirectA)
	}
}

func TestFriendsLazyStartServerAPIAndExistingGroups(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	hub := relay.NewHub("", nil, "test-1.0")
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	// 1) Fresh empty server stays dormant across GET /api/v1/friends, rejects activated=false,
	//    and lazily activates on PATCH /api/v1/friends/profile {activated: true}.
	dir1 := t.TempDir()
	srv1, st1 := newTestSecurityServer(t)
	rm1, err := relay.NewManager(filepath.Join(dir1, "relay.json"), srv1.Handler(), "test-1.0")
	if err != nil {
		t.Fatal(err)
	}
	disabled := false
	hubURL := hubSrv.URL
	hostName := "空服务"
	if _, err := rm1.UpdateConfig(&disabled, &hubURL, nil, &hostName); err != nil {
		t.Fatal(err)
	}
	srv1.SetRelayManager(rm1)
	fm1, err := friends.NewManager(filepath.Join(dir1, "friends.json"), rm1, st1.ListAgents)
	if err != nil {
		t.Fatal(err)
	}
	srv1.SetFriendsManager(fm1)
	gm1 := friends.NewGroupManager(st1, rm1, filepath.Join(dir1, "attachments"))
	srv1.SetGroupsManager(gm1)
	t.Cleanup(func() {
		fm1.Close()
		rm1.Close()
		_ = srv1.Close()
	})

	rm1.Start()
	fm1.Start()
	gm1.Start()

	recGet := httptest.NewRecorder()
	srv1.Handler().ServeHTTP(recGet, httptest.NewRequest(http.MethodGet, "/api/v1/friends", nil))
	if recGet.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/friends failed: %d %s", recGet.Code, recGet.Body.String())
	}
	var snap1 friends.SnapshotView
	if err := json.Unmarshal(recGet.Body.Bytes(), &snap1); err != nil {
		t.Fatal(err)
	}
	if snap1.Activated || snap1.LANListening || snap1.EffectivePort != 0 {
		t.Fatalf("GET /api/v1/friends must keep fresh server dormant, got %+v", snap1)
	}
	time.Sleep(120 * time.Millisecond)
	if rm1.Status().Connected {
		t.Fatalf("fresh empty server must not connect to relay")
	}

	recBad := httptest.NewRecorder()
	srv1.Handler().ServeHTTP(recBad, httptest.NewRequest(http.MethodPatch, "/api/v1/friends/profile", strings.NewReader(`{"activated":false}`)))
	if recBad.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for activated=false, got %d %s", recBad.Code, recBad.Body.String())
	}

	recAct := httptest.NewRecorder()
	srv1.Handler().ServeHTTP(recAct, httptest.NewRequest(http.MethodPatch, "/api/v1/friends/profile", strings.NewReader(`{"activated":true,"lanPort":0}`)))
	if recAct.Code != http.StatusOK {
		t.Fatalf("PATCH activate failed: %d %s", recAct.Code, recAct.Body.String())
	}
	var snapAct friends.SnapshotView
	if err := json.Unmarshal(recAct.Body.Bytes(), &snapAct); err != nil {
		t.Fatal(err)
	}
	if !snapAct.Activated || !snapAct.LANListening || snapAct.EffectivePort <= 0 {
		t.Fatalf("expected active LAN listener after PATCH activate, got %+v", snapAct)
	}
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) && !rm1.Status().Connected {
		time.Sleep(20 * time.Millisecond)
	}
	if !rm1.Status().Connected {
		t.Fatalf("expected relay connected after PATCH activate")
	}

	// 2) Existing cat group in SQLite automatically activates friends networking on startup
	//    even when friends.json has zero friends and activated=false.
	dir2 := t.TempDir()
	srv2, st2 := newTestSecurityServer(t)
	if _, err := st2.UpsertCatGroup(ctx, store.CatGroup{
		ID:         "grp_existing_01",
		TopicID:    "topic_existing_01",
		Name:       "存量猫猫群",
		HubURL:     hubSrv.URL,
		RoomKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
		WakePolicy: store.GroupWakeAll,
	}); err != nil {
		t.Fatalf("seed existing cat group: %v", err)
	}
	rm2, err := relay.NewManager(filepath.Join(dir2, "relay.json"), srv2.Handler(), "test-1.0")
	if err != nil {
		t.Fatal(err)
	}
	hostName2 := "有群实例"
	if _, err := rm2.UpdateConfig(&disabled, &hubURL, nil, &hostName2); err != nil {
		t.Fatal(err)
	}
	srv2.SetRelayManager(rm2)

	friendsPath2 := filepath.Join(dir2, "friends.json")
	raw2 := `{"activated":false,"profile":{"displayName":"有群实例","acceptRequests":false,"lanEnabled":true,"lanPort":0},"friends":[]}`
	if err := os.WriteFile(friendsPath2, []byte(raw2), 0o600); err != nil {
		t.Fatal(err)
	}
	fm2, err := friends.NewManager(friendsPath2, rm2, st2.ListAgents)
	if err != nil {
		t.Fatal(err)
	}
	srv2.SetFriendsManager(fm2)
	gm2 := friends.NewGroupManager(st2, rm2, filepath.Join(dir2, "attachments"))
	srv2.SetGroupsManager(gm2)
	t.Cleanup(func() {
		fm2.Close()
		rm2.Close()
		_ = srv2.Close()
	})

	rm2.Start()
	fm2.Start()
	gm2.Start()

	snap2 := fm2.Snapshot(ctx)
	if !snap2.Activated || !snap2.LANListening || snap2.EffectivePort <= 0 {
		t.Fatalf("existing cat group must keep networking active on startup, got %+v", snap2)
	}
	deadline2 := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline2) && !rm2.Status().Connected {
		time.Sleep(20 * time.Millisecond)
	}
	if !rm2.Status().Connected {
		t.Fatalf("existing cat group must connect relay on startup")
	}
}
