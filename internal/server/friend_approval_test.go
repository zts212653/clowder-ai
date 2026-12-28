package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestFriendSendApproval(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hub := relay.NewHub("", nil, "test-1.0")
	hs := httptest.NewServer(hub.Handler())
	defer hs.Close()
	srv, st, rmA, fm := setupFriendsTestServer(t, hs.URL, "A")
	_, peerStore, rm, peer := setupFriendsTestServer(t, hs.URL, "B")
	peerCard, err := peer.GetCard(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(5 * time.Second); (!rm.Status().Connected || !rmA.Status().Connected) && time.Now().Before(deadline); {
		time.Sleep(20 * time.Millisecond)
	}
	if _, err = fm.AddByInput(ctx, peerCard.FriendID, "", ""); err != nil {
		t.Fatal(err)
	}
	if _, _, err = peer.AcceptRequest(ctx, rmA.Identity().DeviceID(), ""); err != nil {
		t.Fatal(err)
	}
	id := rm.Identity().DeviceID()
	post := func(path string, body any, status int) []byte {
		t.Helper()
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		rr := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rr, httptest.NewRequest("POST", "/api/v1/"+path, bytes.NewReader(raw)))
		if rr.Code != status {
			t.Fatalf("%s: %d %s", path, rr.Code, rr.Body.String())
		}
		return rr.Body.Bytes()
	}
	// New friends default to ask_before_send; explicitly switching to auto allows direct delivery
	// and marks the outbound trace with auth=auto.
	autoPolicy := friends.ReplyPolicyAuto
	if _, err := fm.UpdateFriendFields(ctx, id, nil, nil, &autoPolicy, nil, nil); err != nil {
		t.Fatal(err)
	}
	autoTopic, err := st.CreateTopic(ctx, store.Topic{Title: "自动放行留痕测试"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	var autoRes friends.SendResult
	if err := json.Unmarshal(post("friends/send", map[string]string{"friend": id, "text": "hello explicit auto", "topicId": autoTopic.ID, "agentId": "banban"}, 200), &autoRes); err != nil || !autoRes.Delivered {
		t.Fatalf("expected explicit auto send to deliver immediately, got %+v err=%v", autoRes, err)
	}
	if autoMsgs, merr := st.ListMessages(ctx, autoTopic.ID, 0); merr != nil || len(autoMsgs) == 0 || autoMsgs[len(autoMsgs)-1].EventMeta == nil || !strings.Contains(autoMsgs[len(autoMsgs)-1].EventMeta.TopicKey, "|auth=auto") {
		t.Fatalf("expected auth=auto marker on auto-sent friend outbound, got %+v (err=%v)", autoMsgs, merr)
	}
	// Switching the friend back to ask_before_send enables the approval gate.
	askPolicy := friends.ReplyPolicyAskBeforeSend
	if _, err := fm.UpdateFriendFields(ctx, id, nil, nil, &askPolicy, nil, nil); err != nil {
		t.Fatal(err)
	}
	send := func(topic string) store.Approval {
		t.Helper()
		raw := post("friends/send", map[string]string{"friend": id, "text": "hello", "topicId": topic}, 202)
		var pending struct {
			Status, ApprovalID string
			Delivered          *bool
		}
		if json.Unmarshal(raw, &pending) != nil || pending.Status != "pending_approval" || pending.Delivered == nil || *pending.Delivered {
			t.Fatalf("bad response %s", raw)
		}
		a, err := st.GetApproval(ctx, pending.ApprovalID)
		if err != nil {
			t.Fatal(err)
		}
		return a
	}
	approve := func(a store.Approval, want store.ApprovalExecStatus) {
		t.Helper()
		got, err := srv.engine.ResolveApproval(ctx, engine.ResolveApprovalInput{ApprovalID: a.ID, Decision: "approve"})
		if err != nil || got.ExecStatus != want {
			t.Fatalf("approval: %v %s %s", err, got.ExecStatus, got.ExecError)
		}
	}
	countDM := func(topic string) int {
		msgs, err := st.ListMessages(ctx, topic, 0)
		if err != nil {
			t.Fatal(err)
		}
		n := 0
		for _, m := range msgs {
			if m.Channel == store.ChannelDM {
				n++
			}
		}
		return n
	}
	countPeerIncoming := func() int {
		peerTopics, err := peerStore.ListTopics(ctx)
		if err != nil {
			t.Fatal(err)
		}
		n := 0
		for _, pt := range peerTopics {
			msgs, merr := peerStore.ListMessages(ctx, pt.ID, 0)
			if merr != nil {
				t.Fatal(merr)
			}
			for _, m := range msgs {
				if m.SenderType == store.SenderEvent {
					n++
				}
			}
		}
		return n
	}
	peerEventsBefore := countPeerIncoming()
	if peerEventsBefore != 1 {
		t.Fatalf("expected 1 incoming friend event from default auto send, got %d", peerEventsBefore)
	}
	a := send("")
	tp, err := st.GetTopic(ctx, a.TopicID)
	if err != nil || tp.ExternalKey != store.FriendTopicExternalKey(id) || countDM(tp.ID) != 0 {
		t.Fatalf("pending: %v %+v", err, tp)
	}
	if got := countPeerIncoming(); got != peerEventsBefore {
		t.Fatalf("premature delivery while pending approval: before=%d now=%d", peerEventsBefore, got)
	}
	text := "first\nsecond"
	payload := friendSendPayload{FriendDeviceID: id, Text: text, TargetCat: "banban"}
	request := map[string]any{"topicId": tp.ID, "actionType": "friend.send", "kind": "decision", "title": "fake", "summary": "fake", "actionLabel": "fake", "wakePolicy": "always", "options": []store.ApprovalOption{{Label: "fake"}}, "preview": []store.ApprovalPreviewRow{{Value: "fake"}}, "payload": payload}
	var card store.Approval
	if err = json.Unmarshal(post("approvals", request, 201), &card); err != nil {
		t.Fatal(err)
	}
	if card.Kind != store.ApprovalKindAction || card.WakePolicy != store.ApprovalWakeOnReject || len(card.Options) != 0 || strings.Contains(card.Title+card.Summary+card.ActionLabel, "fake") || len(card.Preview) != 3 || !strings.Contains(card.Preview[0].Value, id) || card.Preview[1].Value != "banban" || card.Preview[2].Value != text || !card.Preview[2].Mono {
		t.Fatalf("forged preview: %+v", card)
	}
	payload.Text = strings.Repeat("猫", 2001)
	request["payload"] = payload
	post("approvals", request, 400)
	payload.Text = text
	payload.FriendDeviceID = id[:8]
	request["payload"] = payload
	post("approvals", request, 400)
	approve(a, store.ApprovalExecSucceeded)
	if countDM(tp.ID) != 1 {
		t.Fatal("missing outbound record")
	}
	for _, deleted := range []bool{false, true} {
		work, err := st.CreateTopic(ctx, store.Topic{Title: "work"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		pending := send(work.ID)
		if deleted {
			err = st.DeleteTopic(ctx, work.ID)
		} else {
			work.Archived = true
			_, err = st.UpdateTopic(ctx, work)
		}
		if err != nil {
			t.Fatal(err)
		}
		if _, _, err = (friendSendHandler{srv}).Execute(ctx, pending); err == nil {
			t.Fatal("sent from inactive topic")
		}
	}
	rm.Close()
	for deadline := time.Now().Add(3 * time.Second); hub.OnlineDeviceCount() > 1 && time.Now().Before(deadline); {
		time.Sleep(25 * time.Millisecond)
	}
	approve(card, store.ApprovalExecFailed)
	if countDM(tp.ID) != 1 {
		t.Fatal("failed send wrote DM")
	}
	if _, err = fm.RemoveFriend(ctx, id); err != nil {
		t.Fatal(err)
	}
	if _, _, err = (friendSendHandler{srv}).Execute(ctx, a); !errors.Is(err, friends.ErrFriendNotFound) {
		t.Fatalf("removed recipient: %v", err)
	}
}

func TestFriendSendApprovalFreezesThreadAtSubmission(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hub := relay.NewHub("", nil, "test-1.0")
	hs := httptest.NewServer(hub.Handler())
	defer hs.Close()

	srvA, stA, rmA, fmA := setupFriendsTestServer(t, hs.URL, "政东")
	srvB, stB, rmB, fmB := setupFriendsTestServer(t, hs.URL, "泽丰")
	for deadline := time.Now().Add(5 * time.Second); (!rmA.Status().Connected || !rmB.Status().Connected) && time.Now().Before(deadline); {
		time.Sleep(20 * time.Millisecond)
	}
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

	// A sends automatically; B requires ask_before_send approval before replying to A.
	autoPolicy := friends.ReplyPolicyAuto
	askPolicy := friends.ReplyPolicyAskBeforeSend
	if _, err := fmA.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, nil, &autoPolicy, nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := fmB.UpdateFriendFields(ctx, rmA.Identity().DeviceID(), nil, nil, &askPolicy, nil, nil); err != nil {
		t.Fatal(err)
	}

	postJSON := func(srv *Server, path string, body any, wantStatus int) []byte {
		t.Helper()
		raw, _ := json.Marshal(body)
		rr := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rr, httptest.NewRequest("POST", "/api/v1/"+path, bytes.NewReader(raw)))
		if rr.Code != wantStatus {
			t.Fatalf("%s: got %d want %d body=%s", path, rr.Code, wantStatus, rr.Body.String())
		}
		return rr.Body.Bytes()
	}

	// 1) A sends from workA -> creates ft_AAA on both sides.
	workA, err := stA.CreateTopic(ctx, store.Topic{Title: "审批会话A"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	workB, err := stA.CreateTopic(ctx, store.Topic{Title: "审批会话B"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	var resA friends.SendResult
	if err := json.Unmarshal(postJSON(srvA, "friends/send", map[string]any{
		"friend":  rmB.Identity().DeviceID(),
		"text":    "会话A请求审批回复",
		"topicId": workA.ID,
		"agentId": "banban",
	}, 200), &resA); err != nil || resA.ThreadID == "" {
		t.Fatalf("send workA: %+v err=%v", resA, err)
	}

	friendTopicB, err := stB.GetTopicByExternalKey(ctx, store.FriendThreadTopicExternalKey(rmA.Identity().DeviceID(), resA.ThreadID))
	if err != nil {
		t.Fatalf("missing B friend thread topic: %v", err)
	}

	// 2) B proposes reply WITHOUT explicit threadId (and without boundThreadId) while ft_AAA is current.
	//    Approval creation must freeze ft_AAA immediately into PayloadJSON.
	var pending struct {
		Status     string `json:"status"`
		ApprovalID string `json:"approvalId"`
	}
	if err := json.Unmarshal(postJSON(srvB, "friends/send", map[string]any{
		"friend":  rmA.Identity().DeviceID(),
		"text":    "延迟批准但必须回会话A",
		"topicId": friendTopicB.ID,
		"agentId": "banban",
	}, 202), &pending); err != nil || pending.Status != "pending_approval" {
		t.Fatalf("pending response: %+v err=%v", pending, err)
	}
	appr, err := stB.GetApproval(ctx, pending.ApprovalID)
	if err != nil {
		t.Fatal(err)
	}
	var savedPayload friendSendPayload
	if err := json.Unmarshal([]byte(appr.PayloadJSON), &savedPayload); err != nil {
		t.Fatalf("unmarshal approval payload: %v", err)
	}
	if savedPayload.ThreadID != resA.ThreadID {
		t.Fatalf("approval payload must freeze threadId %q at submission, got %q", resA.ThreadID, savedPayload.ThreadID)
	}

	// 3) Before B's owner approves, A sends a new message from workB -> overwrites B's latest thread to ft_BBB.
	var resB friends.SendResult
	if err := json.Unmarshal(postJSON(srvA, "friends/send", map[string]any{
		"friend":  rmB.Identity().DeviceID(),
		"text":    "并发窗口期间会话B新来信",
		"topicId": workB.ID,
		"agentId": "banban",
	}, 200), &resB); err != nil || resB.ThreadID == "" || resB.ThreadID == resA.ThreadID {
		t.Fatalf("send workB: %+v err=%v", resB, err)
	}

	// 4) B's owner approves the pending card -> reply must land strictly in workA, never cross-talking into workB.
	resolved, err := srvB.engine.ResolveApproval(ctx, engine.ResolveApprovalInput{
		ApprovalID: appr.ID,
		Decision:   "approve",
	})
	if err != nil || resolved.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("resolve approval: err=%v status=%s execErr=%s", err, resolved.ExecStatus, resolved.ExecError)
	}

	msgsA, err := stA.ListMessages(ctx, workA.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	foundInA := false
	for _, m := range msgsA {
		if m.PeerDirection == store.PeerDirIn && strings.Contains(m.Content, "延迟批准但必须回会话A") {
			foundInA = true
		}
	}
	if !foundInA {
		t.Fatalf("approved reply did not land in workA: %+v", msgsA)
	}

	msgsB, err := stA.ListMessages(ctx, workB.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range msgsB {
		if m.PeerDirection == store.PeerDirIn && strings.Contains(m.Content, "延迟批准但必须回会话A") {
			t.Fatalf("approved reply cross-talked into workB: %+v", m)
		}
	}
}
