package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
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

func TestFriendSendFilesServerE2EWorkTopicAndApproval(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	hub := relay.NewHub("", nil, "test-1.0")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	defer hub.Close()
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	srvA, stA, rmA, fmA := setupFriendsTestServer(t, hubSrv.URL, "政东")
	srvB, stB, rmB, fmB := setupFriendsTestServer(t, hubSrv.URL, "泽丰")
	srvA.engine.SetCLIEnv("http://127.0.0.1:0", "clowder", stA.Path())
	srvB.engine.SetCLIEnv("http://127.0.0.1:0", "clowder", stB.Path())

	lanOn, portZero := true, 0
	if _, err := fmA.UpdateProfile(ctx, nil, nil, nil, nil, &lanOn, &portZero, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := fmB.UpdateProfile(ctx, nil, nil, nil, nil, &lanOn, &portZero, nil); err != nil {
		t.Fatal(err)
	}

	for deadline := time.Now().Add(5 * time.Second); (!rmA.Status().Connected || !rmB.Status().Connected) && time.Now().Before(deadline); {
		time.Sleep(20 * time.Millisecond)
	}
	cardB, err := fmB.GetCard(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fmA.AddByInput(ctx, cardB.FriendID, "", "hi"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := fmB.AcceptRequest(ctx, rmA.Identity().DeviceID(), ""); err != nil {
		t.Fatal(err)
	}
	manualLAN := []string{fmt.Sprintf("127.0.0.1:%d", fmB.Snapshot(ctx).EffectivePort)}
	if _, err := fmA.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, &manualLAN, nil, nil, nil); err != nil {
		t.Fatal(err)
	}

	projDir := t.TempDir()
	proj, err := stA.EnsureProject(ctx, "demo", projDir)
	if err != nil {
		t.Fatal(err)
	}
	workTopic, err := stA.CreateTopic(ctx, store.Topic{Title: "串门发文件"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	noteBytes := []byte("设计评审要点：\n1. 信令与文件分离\n2. 优先 LAN 直传\n")
	notePath := filepath.Join(projDir, "review.md")
	pngPath := filepath.Join(projDir, "arch.png")
	svgPath := filepath.Join(projDir, "vector.svg")
	for p, data := range map[string][]byte{
		notePath: noteBytes,
		pngPath:  test1x1PNG,
		svgPath:  []byte(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`),
	} {
		if err := os.WriteFile(p, data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	hA, hB := srvA.Handler(), srvB.Handler()

	// Explicitly enable auto policy for the direct LAN file-transfer leg (new friends default to ask_before_send).
	autoPolicy := friends.ReplyPolicyAuto
	if _, err := fmA.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, nil, &autoPolicy, nil, nil); err != nil {
		t.Fatal(err)
	}

	// 1) Agent sends message + 3 files over LAN from work topic.
	recSend := doReq(t, hA, http.MethodPost, "/api/v1/friends/send", map[string]any{
		"friend": "泽丰", "text": "请帮忙看下设计文档和架构图",
		"filePaths": []string{notePath, pngPath, svgPath}, "topicId": workTopic.ID, "agentId": "banban",
	})
	var sendRes friends.SendResult
	mustJSON(t, recSend, http.StatusOK, &sendRes)
	if !sendRes.Delivered || sendRes.Via != friends.ViaLAN || len(sendRes.Files) != 3 {
		t.Fatalf("unexpected sendRes: %+v", sendRes)
	}
	if bytes.Contains(recSend.Body.Bytes(), []byte(`"fileKey"`)) {
		t.Error("file key in local send response")
	}

	msgsA, err := stA.ListMessages(ctx, workTopic.ID, 0)
	if err != nil || len(msgsA) == 0 {
		t.Fatalf("list A messages: %v len=%d", err, len(msgsA))
	}
	outMsg := msgsA[len(msgsA)-1]
	if outMsg.Channel != store.ChannelDM || len(outMsg.Attachments) != 3 {
		t.Fatalf("expected 3 real attachments on sender outbound DM, got %+v", outMsg.Attachments)
	}
	if recAttA := doReq(t, hA, http.MethodGet, outMsg.Attachments[0].URL, nil); recAttA.Code != http.StatusOK || !bytes.Equal(recAttA.Body.Bytes(), noteBytes) {
		t.Fatalf("sender attachment HTTP fetch failed: %d", recAttA.Code)
	}

	// Receiver B immediately decrypted all 3 attachments in its per-thread topic; SVG is never marked IsImage=true.
	threadTopicB, err := stB.GetTopicByExternalKey(ctx, store.FriendThreadTopicExternalKey(rmA.Identity().DeviceID(), sendRes.ThreadID))
	if err != nil {
		t.Fatalf("get B thread topic: %v", err)
	}
	msgsB, err := stB.ListMessages(ctx, threadTopicB.ID, 0)
	if err != nil || len(msgsB) == 0 {
		t.Fatalf("list B messages: %v len=%d", err, len(msgsB))
	}
	var inMsg store.Message
	for _, m := range msgsB {
		if m.SenderType == store.SenderEvent {
			inMsg = m
			break
		}
	}
	if len(inMsg.Attachments) != 3 || !inMsg.Attachments[1].IsImage || inMsg.Attachments[2].IsImage {
		t.Fatalf("unexpected receiver attachments: %+v", inMsg.Attachments)
	}
	if got, err := os.ReadFile(inMsg.Attachments[0].Path); err != nil || !bytes.Equal(got, noteBytes) {
		t.Fatalf("receiver decrypted review.md mismatch: err=%v", err)
	}
	if got, err := os.ReadFile(inMsg.Attachments[1].Path); err != nil || !bytes.Equal(got, test1x1PNG) {
		t.Fatalf("receiver decrypted arch.png mismatch: err=%v", err)
	}
	if recAttB := doReq(t, hB, http.MethodGet, inMsg.Attachments[1].URL, nil); recAttB.Code != http.StatusOK || !bytes.Equal(recAttB.Body.Bytes(), test1x1PNG) {
		t.Fatalf("receiver attachment HTTP fetch failed: %d", recAttB.Code)
	}

	// 2) Sensitive path & empty payload both rejected with 400.
	if rec := doReq(t, hA, http.MethodPost, "/api/v1/friends/send", map[string]any{
		"friend": "泽丰", "text": "steal", "filePaths": []string{filepath.Join(fmA.DataDir(), "friends.json")},
		"topicId": workTopic.ID, "agentId": "banban",
	}); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for sensitive path upload, got %d %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(t, hA, http.MethodPost, "/api/v1/friends/send", map[string]any{
		"friend": "泽丰", "text": "   ", "topicId": workTopic.ID, "agentId": "banban",
	}); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty text and no files, got %d", rec.Code)
	}

	// 3) ask_before_send approval preserves pending file-only send, transmits on approve, rejects tampered file.
	askPolicy := friends.ReplyPolicyAskBeforeSend
	if _, err := fmA.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, nil, &askPolicy, nil, nil); err != nil {
		t.Fatal(err)
	}
	approvalPayload := map[string]any{
		"friend": "泽丰", "text": "", "filePaths": []string{notePath}, "topicId": workTopic.ID, "agentId": "banban",
	}
	var pending struct {
		Status     string `json:"status"`
		ApprovalID string `json:"approvalId"`
		Delivered  bool   `json:"delivered"`
	}
	mustJSON(t, doReq(t, hA, http.MethodPost, "/api/v1/friends/send", approvalPayload), http.StatusAccepted, &pending)
	if pending.Status != "pending_approval" || pending.Delivered {
		t.Fatalf("unexpected pending approval response: %+v", pending)
	}
	apr, err := stA.GetApproval(ctx, pending.ApprovalID)
	if err != nil {
		t.Fatal(err)
	}
	hasFilePreview := false
	for _, row := range apr.Preview {
		if row.Label == "待发附件" && strings.Contains(row.Value, "review.md") {
			hasFilePreview = true
			break
		}
	}
	if !hasFilePreview {
		t.Fatalf("expected approval preview to list 待发附件 review.md, got %+v", apr.Preview)
	}

	countIncomingB := func() int {
		topics, _ := stB.ListTopics(ctx)
		n := 0
		for _, tp := range topics {
			if !store.IsFriendThreadTopicExternalKey(tp.ExternalKey) {
				continue
			}
			msgs, _ := stB.ListMessages(ctx, tp.ID, 0)
			for _, m := range msgs {
				if m.SenderType == store.SenderEvent {
					n++
				}
			}
		}
		return n
	}
	beforeCount := countIncomingB()

	resolved, err := srvA.engine.ResolveApproval(ctx, engine.ResolveApprovalInput{ApprovalID: apr.ID, Decision: "approve"})
	if err != nil || resolved.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("approve file send failed: err=%v status=%s execErr=%s", err, resolved.ExecStatus, resolved.ExecError)
	}
	if afterCount := countIncomingB(); afterCount != beforeCount+1 {
		t.Fatalf("expected B incoming message count %d -> %d, got %d", beforeCount, beforeCount+1, afterCount)
	}
	var approvedPayload friendSendPayload
	_ = json.Unmarshal([]byte(apr.PayloadJSON), &approvedPayload)
	approvedTopicB, err := stB.GetTopicByExternalKey(ctx, store.FriendThreadTopicExternalKey(rmA.Identity().DeviceID(), approvedPayload.ThreadID))
	if err != nil {
		t.Fatalf("get B approved thread topic: %v", err)
	}
	msgsB2, _ := stB.ListMessages(ctx, approvedTopicB.ID, 0)
	var latestIn store.Message
	for i := len(msgsB2) - 1; i >= 0; i-- {
		if msgsB2[i].SenderType == store.SenderEvent {
			latestIn = msgsB2[i]
			break
		}
	}
	if len(latestIn.Attachments) != 1 || latestIn.Attachments[0].Name != "review.md" {
		t.Fatalf("expected approved file-only message to deliver review.md to B, got %+v", latestIn.Attachments)
	}
	if got, err := os.ReadFile(latestIn.Attachments[0].Path); err != nil || !bytes.Equal(got, noteBytes) {
		t.Fatalf("approved decrypted review.md mismatch: err=%v", err)
	}

	// Same-size file tampering after approval request must fail execution.
	pending = struct {
		Status     string `json:"status"`
		ApprovalID string `json:"approvalId"`
		Delivered  bool   `json:"delivered"`
	}{}
	mustJSON(t, doReq(t, hA, http.MethodPost, "/api/v1/friends/send", approvalPayload), http.StatusAccepted, &pending)
	if err := os.WriteFile(notePath, bytes.Repeat([]byte("x"), len(noteBytes)), 0o600); err != nil {
		t.Fatal(err)
	}
	beforeCount = countIncomingB()
	resolved, err = srvA.engine.ResolveApproval(ctx, engine.ResolveApprovalInput{ApprovalID: pending.ApprovalID, Decision: "approve"})
	if err != nil || resolved.ExecStatus != store.ApprovalExecFailed || countIncomingB() != beforeCount {
		t.Errorf("same-size replacement: status=%s received=%d err=%v", resolved.ExecStatus, countIncomingB()-beforeCount, err)
	}
}

func TestFriendAttachmentSnapshotNameAndImage(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "c9f129d2-181c-4c22-b99d-a51ecbab0063__review__v2.png")
	if err := os.WriteFile(path, []byte("<svg></svg>"), 0o600); err != nil {
		t.Fatal(err)
	}
	name := friendAttachmentName(path)
	if name != "review__v2.png" {
		t.Fatalf("resend name=%q", name)
	}
	if att := inspectFriendAttachment("id", name, path, "topic"); att.IsImage {
		t.Fatal("SVG renamed to .png must not be a runtime image")
	}
}
