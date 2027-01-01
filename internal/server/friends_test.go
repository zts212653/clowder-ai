package server

import (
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
	if _, err := st.CreateAgent(context.Background(), store.Agent{
		ID: "banban", Name: "斑斑", DisplayName: "斑斑", Color: "#3186FF", Adapter: "mock", Available: true,
	}); err != nil {
		if _, gerr := st.GetAgent(context.Background(), "banban"); gerr != nil {
			t.Fatalf("create mock agent: %v", err)
		}
	}
	rm, err := relay.NewManager(filepath.Join(dir, "relay.json"), srv.Handler(), "test-1.0")
	if err != nil {
		t.Fatalf("new relay: %v", err)
	}
	disabled := false
	if _, err := rm.UpdateConfig(&disabled, &relayURL, nil, &hostName); err != nil {
		t.Fatalf("config relay: %v", err)
	}
	srv.SetRelayManager(rm)
	fm, err := friends.NewManager(filepath.Join(dir, "friends.json"), rm, st.ListAgents)
	if err != nil {
		t.Fatalf("new friends: %v", err)
	}
	lanOff, portZero := false, 0
	if _, err := fm.UpdateProfile(context.Background(), &hostName, nil, nil, nil, &lanOff, &portZero, nil); err != nil {
		t.Fatalf("profile: %v", err)
	}
	srv.SetFriendsManager(fm)
	fm.Start()
	return srv, st, rm, fm
}

func newTestFriendsHub(t *testing.T) (*relay.Hub, string) {
	t.Helper()
	hub := relay.NewHub("", nil, "test-1.0")
	ts := httptest.NewServer(hub.Handler())
	t.Cleanup(ts.Close)
	return hub, ts.URL
}

func waitRelayConnected(t *testing.T, rms ...*relay.Manager) {
	t.Helper()
	for d := time.Now().Add(5 * time.Second); time.Now().Before(d); time.Sleep(20 * time.Millisecond) {
		all := true
		for _, rm := range rms {
			if !rm.Status().Connected {
				all = false
				break
			}
		}
		if all {
			return
		}
	}
	t.Fatalf("timed out waiting for %d relay manager(s) to connect", len(rms))
}

func pairFriendsHTTP(t *testing.T, srvA *Server, rmA *relay.Manager, srvB *Server, rmB *relay.Manager, note string) friends.FriendCard {
	t.Helper()
	var card friends.FriendCard
	getJSON(t, srvB.Handler(), "/api/v1/friends/card", &card)
	if card.FriendID == "" {
		t.Fatalf("empty card friendId: %+v", card)
	}
	waitRelayConnected(t, rmA, rmB)
	payload := map[string]string{"code": card.FriendID}
	if note != "" {
		payload["note"] = note
	}
	postJSON(t, srvA.Handler(), "/api/v1/friends/add", payload, http.StatusOK, nil)
	postJSON(t, srvB.Handler(), "/api/v1/friends/requests/"+rmA.Identity().DeviceID()+"/accept", "{}", http.StatusOK, nil)
	return card
}

func TestFriendsHTTPFlowTopicRoutingAndOfflineSync(t *testing.T) {
	t.Parallel()
	hub, hubURL := newTestFriendsHub(t)
	srvA, stA, rmA, _ := setupFriendsTestServer(t, hubURL, "政东")
	srvB, stB, rmB, _ := setupFriendsTestServer(t, hubURL, "泽丰")

	// 1-2) Fetch card, send friend request, approve, and patch friend policy.
	pairFriendsHTTP(t, srvA, rmA, srvB, rmB, "我是政东")

	var snap friends.SnapshotView
	patchJSON(t, srvA.Handler(), "/api/v1/friends/"+rmB.Identity().DeviceID(), `{"replyPolicy":"auto","shareNote":" 公开接口 ","exposedCatIds":["banban"]}`, &snap)
	if len(snap.Friends) != 1 || snap.Friends[0].ShareNote != "公开接口" || len(snap.Friends[0].ExposedCatIDs) != 1 {
		t.Fatalf("unexpected patched snapshot: %+v", snap)
	}

	// 3) Create a work topic on A and send a cross-machine message to B.
	workTopic, err := stA.CreateTopic(context.Background(), store.Topic{Title: "架构讨论"}, nil)
	if err != nil {
		t.Fatalf("create work topic: %v", err)
	}
	sendBody := map[string]string{"friend": "泽丰", "text": "你好，帮看下内网端口设计", "topicId": workTopic.ID, "agentId": "banban"}
	var sendRes friends.SendResult
	postJSON(t, srvA.Handler(), "/api/v1/friends/send", sendBody, http.StatusOK, &sendRes)
	if !sendRes.Delivered {
		t.Fatalf("unexpected send result: %+v", sendRes)
	}

	// Verify A's work topic recorded a collapsible DM trace and B auto-created a per-thread topic ("按事承接").
	msgsA, err := stA.ListMessages(context.Background(), workTopic.ID, 0)
	if err != nil || len(msgsA) == 0 || msgsA[0].Channel != store.ChannelDM {
		t.Fatalf("expected outbound DM trace in A work topic, got %+v err=%v", msgsA, err)
	}
	threadTopicB, err := stB.GetTopicByExternalKey(context.Background(), store.FriendThreadTopicExternalKey(rmA.Identity().DeviceID(), sendRes.ThreadID))
	if err != nil || threadTopicB.ID == "" {
		t.Fatalf("expected per-thread friend topic on B, err=%v", err)
	}
	msgsB, err := stB.ListMessages(context.Background(), threadTopicB.ID, 0)
	if err != nil || len(msgsB) == 0 || msgsB[0].EventMeta == nil || msgsB[0].EventMeta.EventType != engine.FriendEventType {
		t.Fatalf("expected friend_message event in B thread topic, got %+v err=%v", msgsB, err)
	}

	// 4) Take B offline -> A gets synchronous 409 with offline=true.
	rmB.Close()
	for d := time.Now().Add(3 * time.Second); time.Now().Before(d) && hub.OnlineDeviceCount() > 1; {
		time.Sleep(25 * time.Millisecond)
	}
	var offRes friends.SendResult
	postJSON(t, srvA.Handler(), "/api/v1/friends/send", sendBody, http.StatusConflict, &offRes)
	if !offRes.Offline || offRes.Delivered {
		t.Fatalf("expected offline SendResult, got %+v", offRes)
	}
}

func TestFriendsWorkReplyWakesOriginatingCat(t *testing.T) {
	t.Parallel()
	_, hubURL := newTestFriendsHub(t)
	_, stA, rmA, fmA := setupFriendsTestServer(t, hubURL, "政东")
	_, _, rmB, fmB := setupFriendsTestServer(t, hubURL, "泽丰")
	ctx := context.Background()

	origin, err := stA.CreateAgent(ctx, store.Agent{ID: "origin", Name: "砚砚", DisplayName: "砚砚", Adapter: "mock", Available: true})
	if err != nil {
		t.Fatalf("create origin agent: %v", err)
	}
	defCat, exposedCats := "banban", []string{"banban", "origin"}
	if _, err := fmA.UpdateProfile(ctx, nil, &defCat, &exposedCats, nil, nil, nil, nil); err != nil {
		t.Fatalf("set default cat: %v", err)
	}

	cardB, err := fmB.GetCard(ctx)
	if err != nil {
		t.Fatal(err)
	}
	waitRelayConnected(t, rmA, rmB)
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
		FriendQuery: "泽丰", LocalTopicID: workTopic.ID, LocalAgentID: origin.ID, LocalCatName: origin.DisplayName, Text: "帮忙核对一下",
	})
	if err != nil || !out.Delivered {
		t.Fatalf("send failed: out=%+v err=%v", out, err)
	}
	if _, err := fmB.SendMessage(ctx, friends.SendRequest{FriendQuery: "政东", ThreadID: out.ThreadID, Text: "已核对完成"}); err != nil {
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

	listenPort := func() (int, net.Listener) {
		ln, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("listen: %v", err)
		}
		return ln.Addr().(*net.TCPAddr).Port, ln
	}
	mainPort, mainLn := listenPort()
	defer mainLn.Close()
	otherPort, otherLn := listenPort()
	defer otherLn.Close()
	srv.SetReservedPorts(mainPort)

	// Enable LAN on auto port 0 first.
	var snapInit friends.SnapshotView
	patchJSON(t, srv.Handler(), "/api/v1/friends/profile", map[string]any{"lanEnabled": true, "lanPort": 0}, &snapInit)
	if !snapInit.LANListening || snapInit.EffectivePort <= 0 {
		t.Fatalf("unexpected init snapshot: %+v", snapInit)
	}

	// 1) Reserved main port -> 400 and listener intact.
	recMain := doJSON(t, srv.Handler(), http.MethodPatch, "/api/v1/friends/profile", map[string]any{"lanPort": mainPort}, http.StatusBadRequest, nil)
	if !strings.Contains(recMain.Body.String(), "主服务端口冲突") {
		t.Fatalf("expected clear conflict message, got %s", recMain.Body.String())
	}
	if s := fm.Snapshot(context.Background()); s.Profile.LANPort != 0 || !s.LANListening || s.EffectivePort != snapInit.EffectivePort {
		t.Fatalf("expected state unchanged after main port conflict: %+v", s)
	}

	// 2) Occupied port -> 400 and previous listener running.
	doJSON(t, srv.Handler(), http.MethodPatch, "/api/v1/friends/profile", map[string]any{"lanPort": otherPort}, http.StatusBadRequest, nil)
	if s := fm.Snapshot(context.Background()); s.Profile.LANPort != 0 || !s.LANListening || s.EffectivePort != snapInit.EffectivePort {
		t.Fatalf("expected state unchanged after occupied port rejection: %+v", s)
	}

	// 3) Free port -> 200 and binds that port.
	freePort, freeLn := listenPort()
	_ = freeLn.Close()
	var snapFree friends.SnapshotView
	patchJSON(t, srv.Handler(), "/api/v1/friends/profile", map[string]any{"lanPort": freePort}, &snapFree)
	if snapFree.Profile.LANPort != freePort || snapFree.EffectivePort != freePort || !snapFree.LANListening {
		t.Fatalf("unexpected snapshot after setting free port %d: %+v", freePort, snapFree)
	}

	// 4) Switching back to 0 (auto-assign) succeeds.
	patchJSON(t, srv.Handler(), "/api/v1/friends/profile", map[string]any{"lanPort": 0}, nil)
}

func TestFriendsHTTPDirectHumanValidationAndDelivery(t *testing.T) {
	t.Parallel()
	_, hubURL := newTestFriendsHub(t)
	srvA, stA, rmA, _ := setupFriendsTestServer(t, hubURL, "政东")
	srvB, stB, rmB, _ := setupFriendsTestServer(t, hubURL, "泽丰")
	pairFriendsHTTP(t, srvA, rmA, srvB, rmB, "")

	// 1) DirectHuman on a regular work topic must be rejected with 400.
	workTopic, err := stA.CreateTopic(context.Background(), store.Topic{Title: "普通话题"}, nil)
	if err != nil {
		t.Fatalf("create work topic: %v", err)
	}
	postJSON(t, srvA.Handler(), "/api/v1/friends/send", map[string]any{
		"friend": rmB.Identity().DeviceID(), "text": "非法直传", "topicId": workTopic.ID, "directHuman": true,
	}, http.StatusBadRequest, nil)

	// 2) Ensure dedicated friend topic on A and send a direct-human message.
	var friendTopicA store.Topic
	postJSON(t, srvA.Handler(), "/api/v1/friends/"+rmB.Identity().DeviceID()+"/topic", "{}", http.StatusOK, &friendTopicA)
	postJSON(t, srvA.Handler(), "/api/v1/friends/send", map[string]any{
		"friend": rmB.Identity().DeviceID(), "text": "直传给对方默认猫", "topicId": friendTopicA.ID, "directHuman": true,
	}, http.StatusOK, nil)

	// Verify A recorded a public user message and B received a quiet friend_direct human message without waking B's cat.
	msgsA, err := stA.ListMessages(context.Background(), friendTopicA.ID, 0)
	if err != nil || len(msgsA) != 1 || msgsA[0].Channel != store.ChannelPublic || msgsA[0].SenderType != store.SenderUser {
		t.Fatalf("expected 1 public user direct bubble in A friend topic, got %+v err=%v", msgsA, err)
	}
	friendTopicB, err := stB.GetTopicByExternalKey(context.Background(), store.FriendTopicExternalKey(rmA.Identity().DeviceID()))
	if err != nil {
		t.Fatalf("get friend topic B: %v", err)
	}
	msgsB, err := stB.ListMessages(context.Background(), friendTopicB.ID, 0)
	if err != nil || len(msgsB) != 1 || msgsB[0].EventMeta == nil || msgsB[0].EventMeta.EventType != engine.FriendDirectEventType || !strings.Contains(msgsB[0].EventMeta.Title, "kind=human") {
		t.Fatalf("expected quiet human friend_direct message on B (no cat reply), got %+v err=%v", msgsB, err)
	}
	if strings.Contains(msgsB[0].SenderName, "斑斑") {
		t.Fatalf("expected human direct sender label without local cat name, got %q", msgsB[0].SenderName)
	}
}

func TestFriendsHTTPLookupIDFirstAndAmbiguousReturns400(t *testing.T) {
	t.Parallel()
	_, hubURL := newTestFriendsHub(t)
	srvA, _, rmA, _ := setupFriendsTestServer(t, hubURL, "小A")
	srvB, _, rmB, _ := setupFriendsTestServer(t, hubURL, "小B")
	srvC, _, rmC, _ := setupFriendsTestServer(t, hubURL, "小C")

	var card friends.FriendCard
	getJSON(t, srvB.Handler(), "/api/v1/friends/card", &card)
	waitRelayConnected(t, rmA, rmB, rmC)
	devA, devC := rmA.Identity().DeviceID(), rmC.Identity().DeviceID()

	// 1-2) A adds B; C sets displayName=devA and adds B.
	addBody := map[string]string{"code": card.FriendID}
	postJSON(t, srvA.Handler(), "/api/v1/friends/add", addBody, http.StatusOK, nil)
	patchJSON(t, srvC.Handler(), "/api/v1/friends/profile", map[string]string{"displayName": devA}, nil)
	postJSON(t, srvC.Handler(), "/api/v1/friends/add", addBody, http.StatusOK, nil)

	// 3) B accepts A by devA -> accepts A, leaving C pending.
	var accResp struct {
		Friend   friends.FriendView   `json:"friend"`
		Snapshot friends.SnapshotView `json:"snapshot"`
	}
	postJSON(t, srvB.Handler(), "/api/v1/friends/requests/"+devA+"/accept", "{}", http.StatusOK, &accResp)
	if accResp.Friend.DeviceID != devA {
		t.Fatalf("HTTP accept devA accepted wrong peer %s instead of %s", accResp.Friend.DeviceID, devA)
	}
	if len(accResp.Snapshot.IncomingRequests) != 1 || accResp.Snapshot.IncomingRequests[0].DeviceID != devC {
		t.Fatalf("expected C to stay pending, got %+v", accResp.Snapshot.IncomingRequests)
	}

	// 4) Accept C with same alias, rename A to same alias -> probe/send return 400 (ambiguous).
	postJSON(t, srvB.Handler(), "/api/v1/friends/requests/"+devC+"/accept", `{"alias":"同名"}`, http.StatusOK, nil)
	patchJSON(t, srvB.Handler(), "/api/v1/friends/"+devA, `{"name":"同名"}`, nil)
	postJSON(t, srvB.Handler(), "/api/v1/friends/%E5%90%8C%E5%90%8D/probe", "{}", http.StatusBadRequest, nil)
	postJSON(t, srvB.Handler(), "/api/v1/friends/send", map[string]string{"friend": "同名", "text": "hello"}, http.StatusBadRequest, nil)
}

func TestFriendsHTTPCancelSyncAndAcceptConflictOnCancelled(t *testing.T) {
	t.Parallel()
	hub, hubURL := newTestFriendsHub(t)
	srvA, _, rmA, _ := setupFriendsTestServer(t, hubURL, "小A")
	srvB, _, rmB, _ := setupFriendsTestServer(t, hubURL, "小B")

	var card friends.FriendCard
	getJSON(t, srvB.Handler(), "/api/v1/friends/card", &card)
	waitRelayConnected(t, rmA, rmB)
	devA, devB := rmA.Identity().DeviceID(), rmB.Identity().DeviceID()
	addBody := map[string]string{"code": card.FriendID}

	waitCleared := func(label string) {
		t.Helper()
		for d := time.Now().Add(3 * time.Second); time.Now().Before(d); time.Sleep(25 * time.Millisecond) {
			var snap friends.SnapshotView
			getJSON(t, srvB.Handler(), "/api/v1/friends", &snap)
			if len(snap.IncomingRequests) == 0 {
				return
			}
		}
		var snap friends.SnapshotView
		getJSON(t, srvB.Handler(), "/api/v1/friends", &snap)
		t.Fatalf("%s: expected B incomingRequests cleared, got %+v", label, snap.IncomingRequests)
	}

	// 1) A adds B, then cancels via HTTP DELETE -> B's incomingRequests clears automatically.
	postJSON(t, srvA.Handler(), "/api/v1/friends/add", addBody, http.StatusOK, nil)
	delReq(t, srvA.Handler(), "/api/v1/friends/requests/"+devB, http.StatusOK)
	waitCleared("online cancel")

	// 2) A adds B again; pause B's relay while A cancels -> mailbox clears stale request on reconnect.
	postJSON(t, srvA.Handler(), "/api/v1/friends/add", addBody, http.StatusOK, nil)
	rmB.Close()
	for d := time.Now().Add(3 * time.Second); time.Now().Before(d) && hub.OnlineDeviceCount() > 1; {
		time.Sleep(20 * time.Millisecond)
	}
	delReq(t, srvA.Handler(), "/api/v1/friends/requests/"+devB, http.StatusOK)
	time.Sleep(150 * time.Millisecond)

	rmB.Start()
	waitRelayConnected(t, rmB)
	if !rmB.Status().Connected {
		t.Fatalf("B did not reconnect to relay")
	}
	waitCleared("mailbox cancel on reconnect")

	// 3) Missed-cancel safety net: cancel while unreachable -> POST /accept returns 409 Conflict without one-way friend.
	postJSON(t, srvA.Handler(), "/api/v1/friends/add", addBody, http.StatusOK, nil)
	rmB.Close()
	for d := time.Now().Add(3 * time.Second); time.Now().Before(d) && hub.OnlineDeviceCount() > 1; {
		time.Sleep(20 * time.Millisecond)
	}
	deadURL := "http://127.0.0.1:1"
	if _, err := rmA.UpdateConfig(nil, &deadURL, nil, nil); err != nil {
		t.Fatalf("set dead relay on A: %v", err)
	}
	delReq(t, srvA.Handler(), "/api/v1/friends/requests/"+devB, http.StatusOK)
	time.Sleep(100 * time.Millisecond)
	if _, err := rmA.UpdateConfig(nil, &hubURL, nil, nil); err != nil {
		t.Fatalf("restore relay on A: %v", err)
	}
	rmA.SetDemandPeerRelay(true)
	rmB.Start()
	waitRelayConnected(t, rmA, rmB)
	if !rmA.Status().Connected || !rmB.Status().Connected {
		t.Fatalf("A/B did not reconnect to relay")
	}

	postJSON(t, srvB.Handler(), "/api/v1/friends/requests/"+devA+"/accept", "{}", http.StatusConflict, nil)
	var snapAfter friends.SnapshotView
	getJSON(t, srvB.Handler(), "/api/v1/friends", &snapAfter)
	if len(snapAfter.Friends) != 0 || len(snapAfter.IncomingRequests) != 0 {
		t.Fatalf("expected B clean after rejected accept, got friends=%+v in=%+v", snapAfter.Friends, snapAfter.IncomingRequests)
	}
}

func TestFriendsHTTPReAddExistingFriendPreservesAliasAndSyncsTopicTitle(t *testing.T) {
	t.Parallel()
	_, hubURL := newTestFriendsHub(t)
	srvA, stA, rmA, _ := setupFriendsTestServer(t, hubURL, "政东")
	srvB, _, rmB, _ := setupFriendsTestServer(t, hubURL, "泽丰")
	card := pairFriendsHTTP(t, srvA, rmA, srvB, rmB, "")
	devB := rmB.Identity().DeviceID()

	// Rename B to "老王" and ensure dedicated friend topic.
	patchJSON(t, srvA.Handler(), "/api/v1/friends/"+devB, `{"name":"老王"}`, nil)
	postJSON(t, srvA.Handler(), "/api/v1/friends/"+devB+"/topic", "{}", http.StatusOK, nil)
	if tp, err := stA.GetTopicByExternalKey(context.Background(), store.FriendTopicExternalKey(devB)); err != nil || tp.Title != "好友 · 老王" {
		t.Fatalf("expected initial topic title 好友 · 老王, got %+v err=%v", tp, err)
	}

	// Re-add with empty alias keeps "老王"; explicit alias "王总" updates name and syncs topic title.
	for _, tc := range []struct {
		alias, wantName, wantTitle string
	}{
		{"", "老王", "好友 · 老王"},
		{"王总", "王总", "好友 · 王总"},
	} {
		var resp struct {
			Status string              `json:"status"`
			Friend *friends.FriendView `json:"friend"`
		}
		postJSON(t, srvA.Handler(), "/api/v1/friends/add", map[string]string{"code": card.FriendID, "alias": tc.alias}, http.StatusOK, &resp)
		if resp.Status != "accepted" || resp.Friend == nil || resp.Friend.Name != tc.wantName {
			t.Fatalf("re-add alias=%q: expected name %q, got %+v", tc.alias, tc.wantName, resp)
		}
		if tp, err := stA.GetTopicByExternalKey(context.Background(), store.FriendTopicExternalKey(devB)); err != nil || tp.Title != tc.wantTitle {
			t.Fatalf("re-add alias=%q: expected topic title %q, got %+v err=%v", tc.alias, tc.wantTitle, tp, err)
		}
	}
}

func TestFriendsConcurrentWorkTopicsOmittedThreadNoCrossTalk(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, hubURL := newTestFriendsHub(t)
	srvA, stA, rmA, fmA := setupFriendsTestServer(t, hubURL, "政东")
	srvB, stB, rmB, fmB := setupFriendsTestServer(t, hubURL, "泽丰")
	_, _, rmC, fmC := setupFriendsTestServer(t, hubURL, "阿澈")
	waitRelayConnected(t, rmA, rmB, rmC)

	// Pair A <-> B and B <-> C with replyPolicy=auto.
	pairMgr := func(fm1 *friends.Manager, rm1 *relay.Manager, fm2 *friends.Manager) {
		card, err := fm2.GetCard(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := fm1.AddByInput(ctx, card.FriendID, "", ""); err != nil {
			t.Fatal(err)
		}
		if _, _, err := fm2.AcceptRequest(ctx, rm1.Identity().DeviceID(), ""); err != nil {
			t.Fatal(err)
		}
	}
	pairMgr(fmA, rmA, fmB)
	pairMgr(fmB, rmB, fmC)
	autoPolicy := friends.ReplyPolicyAuto
	for _, pair := range []struct {
		fm *friends.Manager
		id string
	}{
		{fmA, rmB.Identity().DeviceID()},
		{fmB, rmA.Identity().DeviceID()},
		{fmB, rmC.Identity().DeviceID()},
	} {
		if _, err := pair.fm.UpdateFriendFields(ctx, pair.id, nil, nil, &autoPolicy, nil, nil); err != nil {
			t.Fatal(err)
		}
	}

	postSend := func(srv *Server, payload map[string]any) friends.SendResult {
		t.Helper()
		var res friends.SendResult
		postJSON(t, srv.Handler(), "/api/v1/friends/send", payload, http.StatusOK, &res)
		if !res.Delivered {
			t.Fatalf("bad send result: %+v", res)
		}
		return res
	}

	workA, err := stA.CreateTopic(ctx, store.Topic{Title: "工作会话A"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	workB, err := stA.CreateTopic(ctx, store.Topic{Title: "工作会话B"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	resA := postSend(srvA, map[string]any{"friend": "泽丰", "text": "请回答会话A的问题", "topicId": workA.ID, "agentId": "banban"})
	resB := postSend(srvA, map[string]any{"friend": "泽丰", "text": "请回答会话B的问题", "topicId": workB.ID, "agentId": "banban"})
	if resA.ThreadID == "" || resB.ThreadID == "" || resA.ThreadID == resB.ThreadID {
		t.Fatalf("expected distinct work threads, got A=%q B=%q", resA.ThreadID, resB.ThreadID)
	}
	threadTopicBA, err := stB.GetTopicByExternalKey(ctx, store.FriendThreadTopicExternalKey(rmA.Identity().DeviceID(), resA.ThreadID))
	if err != nil {
		t.Fatalf("missing B thread topic for A/workA: %v", err)
	}
	threadTopicBB, err := stB.GetTopicByExternalKey(ctx, store.FriendThreadTopicExternalKey(rmA.Identity().DeviceID(), resB.ThreadID))
	if err != nil {
		t.Fatalf("missing B thread topic for A/workB: %v", err)
	}
	if threadTopicBA.ID == threadTopicBB.ID {
		t.Fatalf("expected distinct thread topics on B for workA and workB")
	}

	// Replies without explicit --thread route via thread topic binding back to their originating work topics.
	replyA := postSend(srvB, map[string]any{
		"friend": "政东", "text": "这是会话A的准确答案", "topicId": threadTopicBA.ID, "agentId": "banban",
	})
	if replyA.ThreadID != resA.ThreadID {
		t.Fatalf("reply from threadTopicBA used thread %q, want %q", replyA.ThreadID, resA.ThreadID)
	}
	replyB := postSend(srvB, map[string]any{
		"friend": "政东", "text": "这是会话B的准确答案", "topicId": threadTopicBB.ID, "agentId": "banban",
	})
	if replyB.ThreadID != resB.ThreadID {
		t.Fatalf("reply from threadTopicBB used thread %q, want %q", replyB.ThreadID, resB.ThreadID)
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

	// Cross-friend safety, explicit threadId override, and directHuman P2P chat isolation.
	sendToC := postSend(srvB, map[string]any{
		"friend": "阿澈", "text": "顺手问下阿澈", "topicId": threadTopicBA.ID, "agentId": "banban",
		"boundThreadId": resA.ThreadID, "boundFriendDeviceId": rmA.Identity().DeviceID(),
	})
	if sendToC.ThreadID == "" || sendToC.ThreadID == resA.ThreadID {
		t.Fatalf("cross-friend send must allocate a fresh thread, got %q (A's thread=%q)", sendToC.ThreadID, resA.ThreadID)
	}
	explicitReply := postSend(srvB, map[string]any{
		"friend": "政东", "text": "显式指定回会话B", "threadId": resB.ThreadID, "topicId": threadTopicBA.ID, "agentId": "banban",
		"boundThreadId": resA.ThreadID, "boundFriendDeviceId": rmA.Identity().DeviceID(),
	})
	if explicitReply.ThreadID != resB.ThreadID {
		t.Fatalf("explicit threadId must override boundThreadId, got %q want %q", explicitReply.ThreadID, resB.ThreadID)
	}
	var friendTopicB store.Topic
	postJSON(t, srvB.Handler(), "/api/v1/friends/"+rmA.Identity().DeviceID()+"/topic", "{}", http.StatusOK, &friendTopicB)
	postSend(srvB, map[string]any{
		"friend": rmA.Identity().DeviceID(), "text": "本人直传新消息", "topicId": friendTopicB.ID, "directHuman": true,
		"boundThreadId": resA.ThreadID, "boundFriendDeviceId": rmA.Identity().DeviceID(),
	})
	friendTopicA, err := stA.GetTopicByExternalKey(ctx, store.FriendTopicExternalKey(rmB.Identity().DeviceID()))
	if err != nil {
		t.Fatalf("expected directHuman message to land in A's dedicated 1v1 friend topic: %v", err)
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
	_, hubURL := newTestFriendsHub(t)

	setupLazyNode := func(hostName, rawFriendsJSON string, seedGroup bool) (*Server, *relay.Manager, *friends.Manager) {
		dir := t.TempDir()
		srv, st := newTestSecurityServer(t)
		if seedGroup {
			if _, err := st.UpsertCatGroup(ctx, store.CatGroup{
				ID: "grp_existing_01", TopicID: "topic_existing_01", Name: "存量猫猫群",
				HubURL: hubURL, RoomKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", WakePolicy: store.GroupWakeAll,
			}); err != nil {
				t.Fatalf("seed existing cat group: %v", err)
			}
		}
		rm, err := relay.NewManager(filepath.Join(dir, "relay.json"), srv.Handler(), "test-1.0")
		if err != nil {
			t.Fatal(err)
		}
		disabled := false
		if _, err := rm.UpdateConfig(&disabled, &hubURL, nil, &hostName); err != nil {
			t.Fatal(err)
		}
		srv.SetRelayManager(rm)
		friendsPath := filepath.Join(dir, "friends.json")
		if rawFriendsJSON != "" {
			if err := os.WriteFile(friendsPath, []byte(rawFriendsJSON), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		fm, err := friends.NewManager(friendsPath, rm, st.ListAgents)
		if err != nil {
			t.Fatal(err)
		}
		srv.SetFriendsManager(fm)
		gm := friends.NewGroupManager(st, rm, filepath.Join(dir, "attachments"))
		srv.SetGroupsManager(gm)
		t.Cleanup(func() { fm.Close(); rm.Close(); _ = srv.Close() })
		rm.Start()
		fm.Start()
		gm.Start()
		return srv, rm, fm
	}

	// 1) Fresh empty server stays dormant across GET /api/v1/friends, rejects activated=false, activates on activated=true.
	srv1, rm1, _ := setupLazyNode("空服务", "", false)
	var snap1 friends.SnapshotView
	getJSON(t, srv1.Handler(), "/api/v1/friends", &snap1)
	if snap1.Activated || snap1.LANListening || snap1.EffectivePort != 0 {
		t.Fatalf("GET /api/v1/friends must keep fresh server dormant, got %+v", snap1)
	}
	time.Sleep(120 * time.Millisecond)
	if rm1.Status().Connected {
		t.Fatalf("fresh empty server must not connect to relay")
	}
	doJSON(t, srv1.Handler(), http.MethodPatch, "/api/v1/friends/profile", `{"activated":false}`, http.StatusBadRequest, nil)
	var snapAct friends.SnapshotView
	patchJSON(t, srv1.Handler(), "/api/v1/friends/profile", `{"activated":true,"lanPort":0}`, &snapAct)
	if !snapAct.Activated || !snapAct.LANListening || snapAct.EffectivePort <= 0 {
		t.Fatalf("expected active LAN listener after PATCH activate, got %+v", snapAct)
	}
	waitRelayConnected(t, rm1)
	if !rm1.Status().Connected {
		t.Fatalf("expected relay connected after PATCH activate")
	}

	// 2) Existing cat group in SQLite keeps networking active even when friends.json has activated=false.
	_, rm2, fm2 := setupLazyNode("有群实例", `{"activated":false,"profile":{"displayName":"有群实例","acceptRequests":false,"lanEnabled":true,"lanPort":0},"friends":[]}`, true)
	if snap2 := fm2.Snapshot(ctx); !snap2.Activated || !snap2.LANListening || snap2.EffectivePort <= 0 {
		t.Fatalf("existing cat group must keep networking active on startup, got %+v", snap2)
	}
	waitRelayConnected(t, rm2)
	if !rm2.Status().Connected {
		t.Fatalf("existing cat group must connect relay on startup")
	}
}

func TestFriendsMuteSyncAcrossUnchattedDirectAndP2P(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hubURL := newTestGroupHub(t, "", nil)

	srvA, stA, rmA, gmA := setupGroupServerNode(t, hubURL, "banban", "斑斑")
	srvB, stB, rmB, _ := setupGroupServerNode(t, hubURL, "yanyan", "砚砚")
	friendsCfgA := seedTrustedFriendOnServer(t, srvA, stA, rmA, rmB, "泽丰")
	seedTrustedFriendOnServer(t, srvB, stB, rmB, rmA, "政东")
	devB := rmB.Identity().DeviceID()

	// 1) Mute unchatted friend B via remote tunnel: persists without creating a blank topic.
	var snap friends.SnapshotView
	doJSON(t, srvA.Handler(), http.MethodPatch, "/api/v1/friends/"+devB, map[string]bool{"muted": true}, http.StatusOK, &snap, withRemoteTunnel)
	if len(snap.Friends) != 1 || !snap.Friends[0].Muted {
		t.Fatalf("expected friend B muted in snapshot, got %+v", snap.Friends)
	}
	if topics, err := stA.ListTopics(ctx); err != nil || len(topics) != 0 {
		t.Fatalf("muting unchatted friend must not create blank topic, got %+v err=%v", topics, err)
	}

	// 2) Opening 1:1 direct chat and creating legacy P2P topic both inherit friend's muted=true.
	var directTP store.Topic
	postJSON(t, srvA.Handler(), "/api/v1/friends/"+devB+"/topic", "{}", http.StatusOK, &directTP)
	if !directTP.Muted {
		t.Fatalf("expected newly created 1:1 direct group topic to inherit muted=true, got %+v", directTP)
	}
	p2pTP, err := srvA.engine.EnsureFriendTopic(ctx, devB, "泽丰", "")
	if err != nil || !p2pTP.Muted {
		t.Fatalf("expected newly created P2P friend topic to inherit muted=true, got %+v err=%v", p2pTP, err)
	}

	// 3) Unmuting the direct group topic syncs Friend.Muted AND coexisting legacy P2P topic.
	patchJSON(t, srvA.Handler(), "/api/v1/topics/"+directTP.ID, map[string]bool{"muted": false}, nil)
	getJSON(t, srvA.Handler(), "/api/v1/friends", &snap)
	if snap.Friends[0].Muted {
		t.Fatalf("expected friend B unmuted after unmuting direct topic")
	}
	if gotP2P, err := stA.GetTopic(ctx, p2pTP.ID); err != nil || gotP2P.Muted {
		t.Fatalf("expected coexisting P2P topic unmuted in sync, got %+v err=%v", gotP2P, err)
	}

	// 4) Re-muting via PATCH /friends/{id} syncs both coexisting 1:1 topics back to muted=true.
	patchJSON(t, srvA.Handler(), "/api/v1/friends/"+devB, map[string]bool{"muted": true}, &snap)
	if gotDirect, err := stA.GetTopic(ctx, directTP.ID); err != nil || !gotDirect.Muted {
		t.Fatalf("expected direct topic re-muted, got %+v err=%v", gotDirect, err)
	}
	if gotP2P, err := stA.GetTopic(ctx, p2pTP.ID); err != nil || !gotP2P.Muted {
		t.Fatalf("expected P2P topic re-muted, got %+v err=%v", gotP2P, err)
	}

	// 5) Muting/unmuting a multi-person cat group does NOT affect Friend.Muted.
	multiGroup, err := gmA.CreateGroup(ctx, "多人群", []string{"banban"}, nil, "")
	if err != nil {
		t.Fatalf("CreateGroup: %v", err)
	}
	patchJSON(t, srvA.Handler(), "/api/v1/topics/"+multiGroup.TopicID, map[string]bool{"muted": false}, nil)
	getJSON(t, srvA.Handler(), "/api/v1/friends", &snap)
	if !snap.Friends[0].Muted {
		t.Fatalf("multi-person group mute toggle must not change friend B muted state")
	}

	// 6) Disk write errors during mute sync return 500 without polluting memory, and retrying after recovery persists to disk.
	friendsDir := filepath.Dir(friendsCfgA)
	backupDir := friendsDir + ".offline"
	if err := os.Rename(friendsDir, backupDir); err != nil {
		t.Fatalf("rename friends dir: %v", err)
	}
	if err := os.WriteFile(friendsDir, []byte("block-dir"), 0o600); err != nil {
		t.Fatalf("write blocker file: %v", err)
	}
	restoreFriendsDir := func() {
		_ = os.Remove(friendsDir)
		_ = os.Rename(backupDir, friendsDir)
	}
	t.Cleanup(restoreFriendsDir)
	doJSON(t, srvA.Handler(), http.MethodPatch, "/api/v1/topics/"+directTP.ID, map[string]bool{"muted": false}, http.StatusInternalServerError, nil)
	getJSON(t, srvA.Handler(), "/api/v1/friends", &snap)
	if !snap.Friends[0].Muted {
		t.Fatalf("failed saveLocked must roll back in-memory friend mute state, got %+v", snap.Friends[0])
	}
	doJSON(t, srvA.Handler(), http.MethodPatch, "/api/v1/friends/"+devB, map[string]bool{"muted": false}, http.StatusInternalServerError, nil)
	if err := os.Remove(friendsDir); err != nil {
		t.Fatalf("remove blocker file: %v", err)
	}
	if err := os.Rename(backupDir, friendsDir); err != nil {
		t.Fatalf("restore friends dir: %v", err)
	}
	// Retrying the exact same topic PATCH after storage recovers writes friends.json cleanly.
	patchJSON(t, srvA.Handler(), "/api/v1/topics/"+directTP.ID, map[string]bool{"muted": false}, nil)
	getJSON(t, srvA.Handler(), "/api/v1/friends", &snap)
	if snap.Friends[0].Muted {
		t.Fatalf("expected friend B unmuted after retry, got %+v", snap.Friends[0])
	}
	rawCfg, err := os.ReadFile(friendsCfgA)
	if err != nil {
		t.Fatalf("read friends.json: %v", err)
	}
	var persisted friends.FileState
	if err := json.Unmarshal(rawCfg, &persisted); err != nil || len(persisted.Friends) != 1 || persisted.Friends[0].Muted {
		t.Fatalf("expected friends.json persisted muted=false after retry, got %+v err=%v", persisted.Friends, err)
	}
}
