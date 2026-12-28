package server

import (
	"archive/zip"
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func publishTestHTMLWork(t *testing.T, srv *Server, slug, title, fileName string, body []byte) store.Work {
	t.Helper()
	worksRoot, err := srv.engine.WorksRootDir()
	if err != nil {
		t.Fatalf("works root: %v", err)
	}
	res, status, err := srv.publishWork(context.Background(), workPublishInput{
		Root: worksRoot, FileName: fileName, Slug: slug, Title: title, File: bytes.NewReader(body), Silent: true,
	})
	if err != nil || status != http.StatusCreated {
		t.Fatalf("publish work failed (status=%d): %v", status, err)
	}
	return res.Work
}

func TestWorkShareToFriendLANApprovalAndLargeHTMLPreview(t *testing.T) {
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
	hA, hB := srvA.Handler(), srvB.Handler()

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

	// Publish a standalone HTML deck > 512 KB (~700 KB) and share directly.
	deckHTML := []byte("<!doctype html><html><body><h1>Q4 Deck</h1>" + strings.Repeat("<!-- slide-padding -->", 32000) + "</body></html>")
	work := publishTestHTMLWork(t, srvA, "q4-deck", "Q4 汇报", "q4-deck.html", deckHTML)
	postJSON(t, hA, "/api/v1/works/"+work.ID+"/share", map[string]any{
		"targetKind": "friend", "targetId": rmB.Identity().DeviceID(), "text": "请看这版 HTML 放映稿", "directHuman": true,
	}, http.StatusOK, nil)

	// Verify B received the HTML attachment and can preview it in strict sandbox CSP.
	friendTopicB, err := stB.GetTopicByExternalKey(ctx, store.FriendTopicExternalKey(rmA.Identity().DeviceID()))
	if err != nil {
		t.Fatal(err)
	}
	msgsB, err := stB.ListMessages(ctx, friendTopicB.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	var receivedAtt store.Attachment
	for _, m := range msgsB {
		for _, a := range m.Attachments {
			if a.Name == "q4-deck.html" {
				receivedAtt = a
			}
		}
	}
	if receivedAtt.Path == "" {
		t.Fatalf("expected B to receive q4-deck.html with local path")
	}
	if gotBytes, err := os.ReadFile(receivedAtt.Path); err != nil || !bytes.Equal(gotBytes, deckHTML) {
		t.Fatalf("received HTML bytes mismatch: err=%v len=%d", err, len(gotBytes))
	}

	var meta struct {
		PreviewKind string `json:"previewKind"`
		SandboxURL  string `json:"sandboxUrl"`
	}
	getJSON(t, hB, "/api/v1/topics/"+friendTopicB.ID+"/file?path="+url.QueryEscape(receivedAtt.Path), &meta)
	if meta.PreviewKind != "html" || meta.SandboxURL == "" {
		t.Fatalf("expected previewKind=html + sandboxUrl, got %+v", meta)
	}
	rawRec := doJSON(t, hB, http.MethodGet, meta.SandboxURL, nil, http.StatusOK, nil)
	if gotCSP := rawRec.Header().Get("Content-Security-Policy"); gotCSP != visualHTMLCSP {
		t.Fatalf("expected strict visualHTMLCSP, got %q", gotCSP)
	}

	// 2) ask_before_send approval gate for agent-initiated work share via workRefs.
	askPolicy := friends.ReplyPolicyAskBeforeSend
	if _, err := fmA.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, nil, &askPolicy, nil, nil); err != nil {
		t.Fatal(err)
	}
	srcTopic, err := stA.CreateTopic(ctx, store.Topic{Title: "代理发作品审批"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	var apResp struct {
		Status     string `json:"status"`
		ApprovalID string `json:"approvalId"`
	}
	postJSON(t, hA, "/api/v1/friends/send", map[string]any{
		"friend": rmB.Identity().DeviceID(), "workRefs": []string{work.Slug + ":v1"},
		"text": "代理发来的作品", "topicId": srcTopic.ID, "agentId": "banban",
	}, http.StatusAccepted, &apResp)
	if apResp.ApprovalID == "" {
		t.Fatalf("missing approvalId: %+v", apResp)
	}
	postJSON(t, hA, "/api/v1/approvals/"+apResp.ApprovalID+"/resolve", map[string]any{"decision": "approve"}, http.StatusOK, nil)

	// Agent-sent cat-to-cat work share lands in an isolated per-thread topic on B (never polluting B's 1v1 human chat).
	topicsB, err := stB.ListTopics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	threadHTMLCount := 0
	for _, tp := range topicsB {
		if !store.IsFriendThreadTopicExternalKey(tp.ExternalKey) {
			continue
		}
		msgs, _ := stB.ListMessages(ctx, tp.ID, 0)
		for _, m := range msgs {
			for _, a := range m.Attachments {
				if a.Name == "q4-deck.html" {
					threadHTMLCount++
				}
			}
		}
	}
	if threadHTMLCount < 1 {
		t.Fatalf("expected B to receive approved agent-sent q4-deck.html in a friend-thread topic, got %d", threadHTMLCount)
	}

	// 3) Gallery > 8 images auto-zips when shared.
	autoPolicy := friends.ReplyPolicyAuto
	if _, err := fmA.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, nil, &autoPolicy, nil, nil); err != nil {
		t.Fatal(err)
	}
	galleryFiles := make([]workUploadFile, 0, 9)
	for i := 1; i <= 9; i++ {
		galleryFiles = append(galleryFiles, workUploadFile{
			FileName: fmt.Sprintf("slide-%d.png", i),
			File:     bytes.NewReader(test1x1PNG),
		})
	}
	worksRootA, _ := srvA.engine.WorksRootDir()
	gPub, gStatus, gErr := srvA.publishWorkGallery(ctx, workPublishInput{
		Root: worksRootA, Files: galleryFiles, Slug: "big-gallery", Title: "九图合集", Silent: true,
	})
	if gErr != nil || gStatus != http.StatusCreated {
		t.Fatalf("publish gallery failed (%d): %v", gStatus, gErr)
	}
	postJSON(t, hA, "/api/v1/works/"+gPub.Work.ID+"/share", map[string]any{
		"targetKind": "friend", "targetId": rmB.Identity().DeviceID(), "directHuman": true,
	}, http.StatusOK, nil)

	msgsBZip, _ := stB.ListMessages(ctx, friendTopicB.ID, 0)
	var zipAtt store.Attachment
	for _, m := range msgsBZip {
		for _, a := range m.Attachments {
			if strings.HasSuffix(strings.ToLower(a.Name), ".zip") {
				zipAtt = a
			}
		}
	}
	if zipAtt.Path == "" {
		t.Fatal("expected zipped gallery attachment on B")
	}
	zr, err := zip.OpenReader(zipAtt.Path)
	if err != nil {
		t.Fatalf("open received zip: %v", err)
	}
	defer zr.Close()
	if len(zr.File) != 9 {
		t.Fatalf("expected 9 entries in received gallery zip, got %d", len(zr.File))
	}
}

func TestWorkShareToGroupAndMaterializeHTMLPreview(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	hub := relay.NewHub("", nil, "test-1.0")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	defer hub.Close()
	hubSrv := httptest.NewServer(hub.Handler())
	defer hubSrv.Close()

	srvA, stA, rmA, gmA := setupGroupServerNode(t, hubSrv.URL, "cat-a", "斑斑")
	srvB, stB, rmB, gmB := setupGroupServerNode(t, hubSrv.URL, "cat-b", "砚砚")
	seedTrustedFriendOnServer(t, srvA, stA, rmA, rmB, "泽丰")
	seedTrustedFriendOnServer(t, srvB, stB, rmB, rmA, "政东")
	hA, hB := srvA.Handler(), srvB.Handler()

	for deadline := time.Now().Add(5 * time.Second); (!rmA.Status().Connected || !rmB.Status().Connected) && time.Now().Before(deadline); {
		time.Sleep(20 * time.Millisecond)
	}

	created, err := gmA.CreateGroup(ctx, "PPT分享群", []string{"cat-a"}, []friends.InviteTarget{{
		DeviceID: rmB.Identity().DeviceID(),
		SignPub:  relay.B64U(rmB.Identity().PublicBytes()),
	}}, "")
	if err != nil {
		t.Fatal(err)
	}
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}

	deckHTML := []byte("<!doctype html><html><body><section>Slide 1</section></body></html>")
	work := publishTestHTMLWork(t, srvA, "group-deck", "群放映稿", "slides.html", deckHTML)

	postJSON(t, hA, "/api/v1/works/"+work.ID+"/share", map[string]any{
		"targetKind": "group", "targetId": created.ID, "text": "大家直接点开放映", "directHuman": true,
	}, http.StatusOK, nil)
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatal(err)
	}
	groupB, err := stB.GetCatGroup(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	msgsB, err := stB.ListMessages(ctx, groupB.TopicID, 0)
	if err != nil {
		t.Fatal(err)
	}
	var lazyAtt store.Attachment
	for _, m := range msgsB {
		for _, a := range m.Attachments {
			if a.Name == "slides.html" {
				lazyAtt = a
			}
		}
	}
	if lazyAtt.ID == "" || lazyAtt.Path != "" {
		t.Fatalf("expected lazy group attachment without local path, got %+v", lazyAtt)
	}

	// Materialize lazy group file on B and preview in sandbox mode.
	var materialized store.Attachment
	postJSON(t, hB, "/api/v1/groups/"+created.ID+"/files/"+lazyAtt.ID+"/materialize", nil, http.StatusOK, &materialized)
	if materialized.Path == "" {
		t.Fatalf("expected materialized local path: %+v", materialized)
	}
	if gotHTML, err := os.ReadFile(materialized.Path); err != nil || !bytes.Equal(gotHTML, deckHTML) {
		t.Fatalf("materialized HTML mismatch: err=%v", err)
	}
	var prev struct {
		PreviewKind string `json:"previewKind"`
		SandboxURL  string `json:"sandboxUrl"`
	}
	getJSON(t, hB, "/api/v1/topics/"+groupB.TopicID+"/file?path="+url.QueryEscape(materialized.Path), &prev)
	if prev.PreviewKind != "html" || prev.SandboxURL == "" {
		t.Fatalf("expected html preview with sandboxUrl, got %+v", prev)
	}

	// CLI group send endpoint gates non-human requests under default confirm policy,
	// while explicit directHuman sends immediately with workRefs.
	postJSON(t, hA, "/api/v1/groups/"+created.ID+"/messages", map[string]any{
		"text": "CLI workRef 需审批测试", "workRefs": []string{work.Slug},
	}, http.StatusAccepted, nil)
	postJSON(t, hA, "/api/v1/groups/"+created.ID+"/messages", map[string]any{
		"text": "CLI workRef 直发测试", "workRefs": []string{work.Slug}, "directHuman": true,
	}, http.StatusCreated, nil)
}
