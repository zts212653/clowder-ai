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

	// Enable LAN on both to verify LAN direct push through the full server stack.
	lanOn := true
	portZero := 0
	if _, err := fmA.UpdateProfile(ctx, nil, nil, nil, nil, &lanOn, &portZero, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := fmB.UpdateProfile(ctx, nil, nil, nil, nil, &lanOn, &portZero, nil); err != nil {
		t.Fatal(err)
	}

	// Wait for relay connections and add each other as friends.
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

	snapB := fmB.Snapshot(ctx)
	manualLAN := []string{fmt.Sprintf("127.0.0.1:%d", snapB.EffectivePort)}
	if _, err := fmA.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, &manualLAN, nil, nil, nil); err != nil {
		t.Fatal(err)
	}

	// Create a work topic on A with a project directory containing our test files.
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
	if err := os.WriteFile(notePath, noteBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	// Minimal valid 1x1 PNG bytes.
	pngBytes := []byte{
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
		0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
		0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
		0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
		0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54,
		0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
		0x0d, 0x0a, 0x2d, 0xb4,
		0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
	}
	pngPath := filepath.Join(projDir, "arch.png")
	if err := os.WriteFile(pngPath, pngBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	// SVG must NEVER be marked IsImage=true on untrusted remote files.
	svgPath := filepath.Join(projDir, "vector.svg")
	if err := os.WriteFile(svgPath, []byte(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`), 0o600); err != nil {
		t.Fatal(err)
	}

	// 1) Agent sends message + 3 files over LAN from work topic.
	sendBody, _ := json.Marshal(map[string]any{
		"friend":    "泽丰",
		"text":      "请帮忙看下设计文档和架构图",
		"filePaths": []string{notePath, pngPath, svgPath},
		"topicId":   workTopic.ID,
		"agentId":   "banban",
	})
	recSend := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recSend, httptest.NewRequest(http.MethodPost, "/api/v1/friends/send", bytes.NewReader(sendBody)))
	if recSend.Code != http.StatusOK {
		t.Fatalf("POST /api/v1/friends/send failed: %d %s", recSend.Code, recSend.Body.String())
	}
	var sendRes friends.SendResult
	if err := json.Unmarshal(recSend.Body.Bytes(), &sendRes); err != nil || !sendRes.Delivered || sendRes.Via != friends.ViaLAN || len(sendRes.Files) != 3 {
		t.Fatalf("unexpected sendRes: %+v err=%v", sendRes, err)
	}

	// Verify Sender A persisted real Attachments on its outbound DM message and serves them over HTTP.
	msgsA, err := stA.ListMessages(ctx, workTopic.ID, 0)
	if err != nil || len(msgsA) == 0 {
		t.Fatalf("list A messages: %v len=%d", err, len(msgsA))
	}
	outMsg := msgsA[len(msgsA)-1]
	if outMsg.Channel != store.ChannelDM || len(outMsg.Attachments) != 3 {
		t.Fatalf("expected 3 real attachments on sender outbound DM, got %+v", outMsg.Attachments)
	}
	recAttA := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recAttA, httptest.NewRequest(http.MethodGet, outMsg.Attachments[0].URL, nil))
	if recAttA.Code != http.StatusOK || !bytes.Equal(recAttA.Body.Bytes(), noteBytes) {
		t.Fatalf("sender attachment HTTP fetch failed: %d", recAttA.Code)
	}

	// Verify Receiver B immediately decrypted all 3 attachments into B's topic attachment directory.
	friendTopicB, err := stB.GetTopicByExternalKey(ctx, store.FriendTopicExternalKey(rmA.Identity().DeviceID()))
	if err != nil {
		t.Fatalf("get B friend topic: %v", err)
	}
	msgsB, err := stB.ListMessages(ctx, friendTopicB.ID, 0)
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
	if len(inMsg.Attachments) != 3 {
		t.Fatalf("expected 3 decrypted attachments on receiver incoming message, got %+v", inMsg.Attachments)
	}
	if got, err := os.ReadFile(inMsg.Attachments[0].Path); err != nil || !bytes.Equal(got, noteBytes) {
		t.Fatalf("receiver decrypted review.md mismatch: err=%v", err)
	}
	if !inMsg.Attachments[1].IsImage {
		t.Fatalf("expected arch.png to be marked IsImage=true, got %+v", inMsg.Attachments[1])
	}
	if got, err := os.ReadFile(inMsg.Attachments[1].Path); err != nil || !bytes.Equal(got, pngBytes) {
		t.Fatalf("receiver decrypted arch.png mismatch: err=%v", err)
	}
	if inMsg.Attachments[2].IsImage {
		t.Fatalf("untrusted SVG must NEVER be marked IsImage=true: %+v", inMsg.Attachments[2])
	}
	recAttB := httptest.NewRecorder()
	srvB.Handler().ServeHTTP(recAttB, httptest.NewRequest(http.MethodGet, inMsg.Attachments[1].URL, nil))
	if recAttB.Code != http.StatusOK || !bytes.Equal(recAttB.Body.Bytes(), pngBytes) {
		t.Fatalf("receiver attachment HTTP fetch failed: %d", recAttB.Code)
	}

	// 2) Agent path confinement: file inside sensitive data directory must be rejected with 400.
	sensitiveFile := filepath.Join(fmA.DataDir(), "friends.json")
	badBody, _ := json.Marshal(map[string]any{
		"friend":    "泽丰",
		"text":      "steal",
		"filePaths": []string{sensitiveFile},
		"topicId":   workTopic.ID,
		"agentId":   "banban",
	})
	recBad := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recBad, httptest.NewRequest(http.MethodPost, "/api/v1/friends/send", bytes.NewReader(badBody)))
	if recBad.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for sensitive path upload, got %d %s", recBad.Code, recBad.Body.String())
	}

	// 3) Agent path confinement: file outside topic workspace / temp / attachments must be rejected.
	// Use user home dir (not inside os.TempDir or projDir) if writable, otherwise create a sibling outside projDir?
	// Note: t.TempDir() is inside os.TempDir() which is allowed for agents; test a sensitive file under ~/.clowder-l via ValidateUploadPath,
	// and test empty text + empty files -> 400.
	emptyBody, _ := json.Marshal(map[string]any{
		"friend":  "泽丰",
		"text":    "   ",
		"topicId": workTopic.ID,
		"agentId": "banban",
	})
	recEmpty := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recEmpty, httptest.NewRequest(http.MethodPost, "/api/v1/friends/send", bytes.NewReader(emptyBody)))
	if recEmpty.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty text and no files, got %d", recEmpty.Code)
	}

	// 4) ask_before_send approval preserves pending files (including file-only send!) and transmits on approve.
	askPolicy := friends.ReplyPolicyAskBeforeSend
	if _, err := fmA.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, nil, &askPolicy, nil, nil); err != nil {
		t.Fatal(err)
	}
	approvalBody, _ := json.Marshal(map[string]any{
		"friend":    "泽丰",
		"text":      "",
		"filePaths": []string{notePath},
		"topicId":   workTopic.ID,
		"agentId":   "banban",
	})
	recApr := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(recApr, httptest.NewRequest(http.MethodPost, "/api/v1/friends/send", bytes.NewReader(approvalBody)))
	if recApr.Code != http.StatusAccepted {
		t.Fatalf("expected 202 pending_approval for file-only send, got %d %s", recApr.Code, recApr.Body.String())
	}
	var pending struct {
		Status     string `json:"status"`
		ApprovalID string `json:"approvalId"`
		Delivered  bool   `json:"delivered"`
	}
	if err := json.Unmarshal(recApr.Body.Bytes(), &pending); err != nil || pending.Status != "pending_approval" || pending.Delivered {
		t.Fatalf("unexpected pending approval response: %s", recApr.Body.String())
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

	// Count incoming events on B before approval.
	countIncomingB := func() int {
		msgs, _ := stB.ListMessages(ctx, friendTopicB.ID, 0)
		n := 0
		for _, m := range msgs {
			if m.SenderType == store.SenderEvent {
				n++
			}
		}
		return n
	}
	beforeCount := countIncomingB()

	// Approve -> should execute real file transfer to B and record outbound attachment on A.
	resolved, err := srvA.engine.ResolveApproval(ctx, engine.ResolveApprovalInput{
		ApprovalID: apr.ID,
		Decision:   "approve",
	})
	if err != nil || resolved.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("approve file send failed: err=%v status=%s execErr=%s", err, resolved.ExecStatus, resolved.ExecError)
	}
	if afterCount := countIncomingB(); afterCount != beforeCount+1 {
		t.Fatalf("expected B incoming message count %d -> %d, got %d", beforeCount, beforeCount+1, afterCount)
	}
	msgsB2, _ := stB.ListMessages(ctx, friendTopicB.ID, 0)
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

	if bytes.Contains(recSend.Body.Bytes(), []byte(`"fileKey"`)) {
		t.Error("file key in local send response")
	}
	changed := httptest.NewRecorder()
	srvA.Handler().ServeHTTP(changed, httptest.NewRequest(http.MethodPost, "/api/v1/friends/send", bytes.NewReader(approvalBody)))
	if err := json.Unmarshal(changed.Body.Bytes(), &pending); err != nil || changed.Code != 202 {
		t.Fatalf("second approval: %d %v", changed.Code, err)
	}
	if err := os.WriteFile(notePath, bytes.Repeat([]byte("x"), len(noteBytes)), 0600); err != nil {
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
	dir := t.TempDir()
	path := filepath.Join(dir, "c9f129d2-181c-4c22-b99d-a51ecbab0063__review__v2.png")
	if err := os.WriteFile(path, []byte("<svg></svg>"), 0600); err != nil {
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
