package server

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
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
		Root:     worksRoot,
		FileName: fileName,
		Slug:     slug,
		Title:    title,
		File:     bytes.NewReader(body),
		Silent:   true,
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

	lanOn := true
	portZero := 0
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
	snapB := fmB.Snapshot(ctx)
	manualLAN := []string{fmt.Sprintf("127.0.0.1:%d", snapB.EffectivePort)}
	if _, err := fmA.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, &manualLAN, nil, nil, nil); err != nil {
		t.Fatal(err)
	}

	// Publish a standalone HTML deck larger than the old 512 KB limit (~700 KB) to verify
	// both work publish (>512KB HTML) and recipient sandbox HTML preview.
	pad := strings.Repeat("<!-- slide-padding -->", 32000)
	deckHTML := []byte("<!doctype html><html><body><h1>Q4 Deck</h1>" + pad + "</body></html>")
	work := publishTestHTMLWork(t, srvA, "q4-deck", "Q4 汇报", "q4-deck.html", deckHTML)

	// 1) Direct human share (pure friend mode since groups manager is not attached here).
	shareBody, _ := json.Marshal(map[string]any{
		"targetKind":  "friend",
		"targetId":    rmB.Identity().DeviceID(),
		"text":        "请看这版 HTML 放映稿",
		"directHuman": true,
	})
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/v1/works/"+work.ID+"/share", bytes.NewReader(shareBody))
	srvA.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on direct share, got %d: %s", rec.Code, rec.Body.String())
	}

	// Verify B received the HTML attachment and can preview it in strict sandbox CSP.
	friendTopicB, err := stB.GetTopicByExternalKey(ctx, store.FriendTopicExternalKey(rmA.Identity().DeviceID()))
	if err != nil {
		t.Fatalf("get friend topic on B: %v", err)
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
		t.Fatalf("expected B to receive q4-deck.html with local path, msgs=%+v", msgsB)
	}
	gotBytes, err := os.ReadFile(receivedAtt.Path)
	if err != nil || !bytes.Equal(gotBytes, deckHTML) {
		t.Fatalf("received HTML bytes mismatch (err=%v, len=%d vs %d)", err, len(gotBytes), len(deckHTML))
	}

	// Preview metadata endpoint must return previewKind=html and sandboxUrl even for >512KB HTML.
	metaRec := httptest.NewRecorder()
	metaReq := httptest.NewRequest(http.MethodGet, "/api/v1/topics/"+friendTopicB.ID+"/file?path="+url.QueryEscape(receivedAtt.Path), nil)
	srvB.Handler().ServeHTTP(metaRec, metaReq)
	if metaRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on topic file preview meta, got %d: %s", metaRec.Code, metaRec.Body.String())
	}
	var meta struct {
		PreviewKind string `json:"previewKind"`
		SandboxURL  string `json:"sandboxUrl"`
	}
	if err := json.Unmarshal(metaRec.Body.Bytes(), &meta); err != nil {
		t.Fatal(err)
	}
	if meta.PreviewKind != "html" || meta.SandboxURL == "" {
		t.Fatalf("expected previewKind=html + sandboxUrl, got %+v", meta)
	}
	rawRec := httptest.NewRecorder()
	rawReq := httptest.NewRequest(http.MethodGet, meta.SandboxURL, nil)
	srvB.Handler().ServeHTTP(rawRec, rawReq)
	if rawRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on sandbox HTML stream, got %d: %s", rawRec.Code, rawRec.Body.String())
	}
	if gotCSP := rawRec.Header().Get("Content-Security-Policy"); gotCSP != visualHTMLCSP {
		t.Fatalf("expected strict visualHTMLCSP, got %q", gotCSP)
	}

	// 2) ask_before_send approval gate for agent-initiated work share via /works/{id}/share & /friends/send workRefs.
	askPolicy := friends.ReplyPolicyAskBeforeSend
	if _, err := fmA.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, nil, &askPolicy, nil, nil); err != nil {
		t.Fatal(err)
	}
	srcTopic, err := stA.CreateTopic(ctx, store.Topic{Title: "代理发作品审批"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	agentShareBody, _ := json.Marshal(map[string]any{
		"friend":   rmB.Identity().DeviceID(),
		"workRefs": []string{work.Slug + ":v1"},
		"text":     "代理发来的作品",
		"topicId":  srcTopic.ID,
		"agentId":  "banban",
	})
	apRec := httptest.NewRecorder()
	apReq := httptest.NewRequest(http.MethodPost, "/api/v1/friends/send", bytes.NewReader(agentShareBody))
	srvA.Handler().ServeHTTP(apRec, apReq)
	if apRec.Code != http.StatusAccepted {
		t.Fatalf("expected 202 pending_approval under ask_before_send, got %d: %s", apRec.Code, apRec.Body.String())
	}
	var apResp struct {
		Status     string `json:"status"`
		ApprovalID string `json:"approvalId"`
	}
	if err := json.Unmarshal(apRec.Body.Bytes(), &apResp); err != nil || apResp.ApprovalID == "" {
		t.Fatalf("unexpected approval response: %s", apRec.Body.String())
	}
	resolveBody, _ := json.Marshal(map[string]any{"decision": "approve"})
	resRec := httptest.NewRecorder()
	resReq := httptest.NewRequest(http.MethodPost, "/api/v1/approvals/"+apResp.ApprovalID+"/resolve", bytes.NewReader(resolveBody))
	srvA.Handler().ServeHTTP(resRec, resReq)
	if resRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on approval resolve, got %d: %s", resRec.Code, resRec.Body.String())
	}
	msgsBAfter, err := stB.ListMessages(ctx, friendTopicB.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	htmlCount := 0
	for _, m := range msgsBAfter {
		for _, a := range m.Attachments {
			if a.Name == "q4-deck.html" {
				htmlCount++
			}
		}
	}
	if htmlCount < 2 {
		t.Fatalf("expected B to receive second q4-deck.html after approval, got %d", htmlCount)
	}

	// 3) Gallery > 8 images auto-zips when shared.
	autoPolicy := friends.ReplyPolicyAuto
	if _, err := fmA.UpdateFriendFields(ctx, rmB.Identity().DeviceID(), nil, nil, &autoPolicy, nil, nil); err != nil {
		t.Fatal(err)
	}
	pngBytes := []byte{
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
		0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
		0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
		0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
		0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
		0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
		0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
		0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
		0x42, 0x60, 0x82,
	}
	galleryFiles := make([]workUploadFile, 0, 9)
	for i := 1; i <= 9; i++ {
		galleryFiles = append(galleryFiles, workUploadFile{
			FileName: fmt.Sprintf("slide-%d.png", i),
			File:     bytes.NewReader(pngBytes),
		})
	}
	worksRootA, _ := srvA.engine.WorksRootDir()
	gPub, gStatus, gErr := srvA.publishWorkGallery(ctx, workPublishInput{
		Root:   worksRootA,
		Files:  galleryFiles,
		Slug:   "big-gallery",
		Title:  "九图合集",
		Silent: true,
	})
	if gErr != nil || gStatus != http.StatusCreated {
		t.Fatalf("publish gallery failed (%d): %v", gStatus, gErr)
	}
	zipShareBody, _ := json.Marshal(map[string]any{
		"targetKind":  "friend",
		"targetId":    rmB.Identity().DeviceID(),
		"directHuman": true,
	})
	zRec := httptest.NewRecorder()
	zReq := httptest.NewRequest(http.MethodPost, "/api/v1/works/"+gPub.Work.ID+"/share", bytes.NewReader(zipShareBody))
	srvA.Handler().ServeHTTP(zRec, zReq)
	if zRec.Code != http.StatusOK {
		t.Fatalf("expected 200 sharing 9-image gallery as zip, got %d: %s", zRec.Code, zRec.Body.String())
	}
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
		t.Fatalf("expected zipped gallery attachment on B")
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

	for deadline := time.Now().Add(5 * time.Second); (!rmA.Status().Connected || !rmB.Status().Connected) && time.Now().Before(deadline); {
		time.Sleep(20 * time.Millisecond)
	}

	// Create a cat group on A and invite B.
	created, err := gmA.CreateGroup(ctx, "PPT分享群", []string{"cat-a"}, []friends.InviteTarget{{
		DeviceID: rmB.Identity().DeviceID(),
		SignPub:  relay.B64U(rmB.Identity().PublicBytes()),
	}}, "")
	if err != nil {
		t.Fatalf("create group: %v", err)
	}
	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatalf("sync B: %v", err)
	}

	deckHTML := []byte("<!doctype html><html><body><section>Slide 1</section></body></html>")
	work := publishTestHTMLWork(t, srvA, "group-deck", "群放映稿", "slides.html", deckHTML)

	// Share work directly to the group via /api/v1/works/{id}/share.
	shareBody, _ := json.Marshal(map[string]any{
		"targetKind":  "group",
		"targetId":    created.ID,
		"text":        "大家直接点开放映",
		"directHuman": true,
	})
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/v1/works/"+work.ID+"/share", bytes.NewReader(shareBody))
	srvA.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 sharing work to group, got %d: %s", rec.Code, rec.Body.String())
	}

	if err := gmB.SyncAll(ctx); err != nil {
		t.Fatalf("sync B after share: %v", err)
	}
	groupB, err := stB.GetCatGroup(ctx, created.ID)
	if err != nil {
		t.Fatalf("get group on B: %v", err)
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

	// Materialize the lazy group file on B so the UI can open it in CenterTabViewer.
	matRec := httptest.NewRecorder()
	matReq := httptest.NewRequest(http.MethodPost, "/api/v1/groups/"+created.ID+"/files/"+lazyAtt.ID+"/materialize", nil)
	srvB.Handler().ServeHTTP(matRec, matReq)
	if matRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on materialize, got %d: %s", matRec.Code, matRec.Body.String())
	}
	var materialized store.Attachment
	if err := json.Unmarshal(matRec.Body.Bytes(), &materialized); err != nil {
		t.Fatal(err)
	}
	if materialized.Path == "" {
		t.Fatalf("expected materialized attachment to include local path: %+v", materialized)
	}
	gotHTML, err := os.ReadFile(materialized.Path)
	if err != nil || !bytes.Equal(gotHTML, deckHTML) {
		t.Fatalf("materialized HTML mismatch: err=%v, got=%q", err, string(gotHTML))
	}

	// Verify B can immediately preview the materialized HTML in sandbox mode.
	prevRec := httptest.NewRecorder()
	prevReq := httptest.NewRequest(http.MethodGet, "/api/v1/topics/"+groupB.TopicID+"/file?path="+url.QueryEscape(materialized.Path), nil)
	srvB.Handler().ServeHTTP(prevRec, prevReq)
	if prevRec.Code != http.StatusOK {
		t.Fatalf("expected 200 previewing materialized group HTML, got %d: %s", prevRec.Code, prevRec.Body.String())
	}
	var prev struct {
		PreviewKind string `json:"previewKind"`
		SandboxURL  string `json:"sandboxUrl"`
	}
	if err := json.Unmarshal(prevRec.Body.Bytes(), &prev); err != nil {
		t.Fatal(err)
	}
	if prev.PreviewKind != "html" || prev.SandboxURL == "" {
		t.Fatalf("expected html preview with sandboxUrl, got %+v", prev)
	}

	// Also verify CLI group send endpoint accepts workRefs.
	cliBody, _ := json.Marshal(map[string]any{
		"text":     "CLI workRef 测试",
		"workRefs": []string{work.Slug},
	})
	cliRec := httptest.NewRecorder()
	cliReq := httptest.NewRequest(http.MethodPost, "/api/v1/groups/"+created.ID+"/messages", bytes.NewReader(cliBody))
	srvA.Handler().ServeHTTP(cliRec, cliReq)
	if cliRec.Code != http.StatusCreated {
		t.Fatalf("expected 201 on group CLI send with workRefs, got %d: %s", cliRec.Code, cliRec.Body.String())
	}
}
