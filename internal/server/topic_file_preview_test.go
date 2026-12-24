package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func createSizedFile(t *testing.T, path string, size int64) {
	t.Helper()
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if err := f.Truncate(size); err != nil {
		t.Fatal(err)
	}
}

func TestTopicFilePreviewLargeVideoLocalAndRemote(t *testing.T) {
	t.Parallel()
	srv, st, eng, _, _ := newAttachmentTestServer(t)
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{}, nil)
	if err != nil {
		t.Fatal(err)
	}

	dir, err := eng.TopicAttachmentsDir(tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	largeVideo := filepath.Join(dir, "demo.mp4")
	largeWebM := filepath.Join(dir, "demo.webm")
	lanVideo := filepath.Join(dir, "lan-ok.mp4")
	smallVideo := filepath.Join(dir, "small.mp4")
	largeImage := filepath.Join(dir, "big.png")
	largeHTML := filepath.Join(dir, "big.html")

	createSizedFile(t, largeVideo, maxRichMediaBytes+1024*1024)
	createSizedFile(t, largeWebM, maxRichMediaBytes+1024*1024)
	createSizedFile(t, lanVideo, relay.MaxTunnelRawMediaBytes+1024*1024) // >8 MiB, <64 MiB
	createSizedFile(t, smallVideo, 1024)
	createSizedFile(t, largeImage, maxRawFileBytes+1024)
	createSizedFile(t, largeHTML, maxHTMLFilePreviewBytes+1024)

	doGet := func(ctx context.Context, remoteAddr, path, query, rangeHdr string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/topics/"+tp.ID+"/file?path="+url.QueryEscape(path)+query, nil).WithContext(ctx)
		req.RemoteAddr = remoteAddr
		req.SetPathValue("id", tp.ID)
		if rangeHdr != "" {
			req.Header.Set("Range", rangeHdr)
		}
		w := httptest.NewRecorder()
		srv.handleGetTopicFile(w, req)
		return w
	}

	// 1. Local >64 MiB video raw=1 supports Range/206 for MP4 and WebM.
	w := doGet(ctx, "127.0.0.1:12345", largeVideo, "&raw=1", "bytes=0-1")
	if w.Code != http.StatusPartialContent || w.Header().Get("Content-Type") != "video/mp4" {
		t.Fatalf("local large mp4 raw range: got %d ct=%q (%s)", w.Code, w.Header().Get("Content-Type"), w.Body.String())
	}
	w = doGet(ctx, "127.0.0.1:12345", largeWebM, "&raw=1", "bytes=0-1")
	if w.Code != http.StatusPartialContent || w.Header().Get("Content-Type") != "video/webm" {
		t.Fatalf("local large webm raw range: got %d ct=%q (%s)", w.Code, w.Header().Get("Content-Type"), w.Body.String())
	}

	// 2. Local >64 MiB video out-of-range returns 416.
	w = doGet(ctx, "127.0.0.1:12345", largeVideo, "&raw=1", "bytes=999999999-1000000000")
	if w.Code != http.StatusRequestedRangeNotSatisfiable {
		t.Fatalf("local large video bad range: got %d want 416", w.Code)
	}

	// 3. Local >64 MiB video download=1 is allowed.
	w = doGet(ctx, "127.0.0.1:12345", largeVideo, "&download=1", "bytes=0-1")
	if w.Code != http.StatusPartialContent || w.Header().Get("Content-Disposition") == "" {
		t.Fatalf("local large video download range: got %d cd=%q (%s)", w.Code, w.Header().Get("Content-Disposition"), w.Body.String())
	}

	// 4. Non-relay LAN/reverse-proxy remote keeps 64 MiB cap (8–64 MiB allowed, >64 MiB rejected).
	w = doGet(ctx, "192.168.1.20:54321", lanVideo, "&raw=1", "bytes=0-15")
	if w.Code != http.StatusPartialContent {
		t.Fatalf("non-relay LAN 9 MiB video raw range: got %d want 206 (%s)", w.Code, w.Body.String())
	}
	w = doGet(ctx, "192.168.1.20:54321", largeVideo, "&raw=1", "bytes=0-15")
	if w.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("non-relay LAN >64 MiB video raw: got %d want 413 (%s)", w.Code, w.Body.String())
	}

	// 5. Local non-video limits remain enforced.
	w = doGet(ctx, "127.0.0.1:12345", largeImage, "&raw=1", "")
	if w.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("local large image raw: got %d want 413", w.Code)
	}
	w = doGet(ctx, "127.0.0.1:12345", largeHTML, "&raw=1&sandbox=1", "")
	if w.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("local large html raw: got %d want 413", w.Code)
	}

	// 6. Remote tunnel rejects oversized MP4 and WebM before ServeContent.
	remoteCtx := relay.WithRemoteTunnel(ctx)
	for _, vp := range []string{largeVideo, largeWebM} {
		for _, q := range []string{"&raw=1", "&download=1"} {
			w = doGet(remoteCtx, "127.0.0.1:12345", vp, q, "bytes=0-1")
			if w.Code != http.StatusRequestEntityTooLarge {
				t.Fatalf("remote large video %s %s: got %d want 413 (%s)", vp, q, w.Code, w.Body.String())
			}
			var payload map[string]any
			if err := json.Unmarshal(w.Body.Bytes(), &payload); err != nil || payload["code"] != "remote_video_too_large" {
				t.Fatalf("remote large video %s %s payload: got %s err=%v", vp, q, w.Body.String(), err)
			}
		}
	}

	// 7. Remote tunnel still allows small videos.
	w = doGet(remoteCtx, "127.0.0.1:12345", smallVideo, "&raw=1", "bytes=0-15")
	if w.Code != http.StatusPartialContent {
		t.Fatalf("remote small video raw range: got %d want 206 (%s)", w.Code, w.Body.String())
	}
}

func TestWorkVersionRawRejectsOversizedRemoteVideo(t *testing.T) {
	t.Parallel()
	srv, st, eng, _, _ := newAttachmentTestServer(t)
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{}, nil)
	if err != nil {
		t.Fatal(err)
	}

	worksRoot, err := eng.WorksRootDir()
	if err != nil {
		t.Fatal(err)
	}
	const fileSize = relay.MaxTunnelRawMediaBytes + 1024
	work, _, err := st.PublishWork(ctx, store.PublishWorkParams{
		Slug:     "clip-test",
		Title:    "clip-test",
		Kind:     store.WorkKindMedia,
		TopicID:  tp.ID,
		FileName: "clip.mp4",
		MimeType: "video/mp4",
	}, func(workID string, version int) (string, int64, error) {
		rel := filepath.Join(workID, "v1", "clip.mp4")
		abs := filepath.Join(worksRoot, rel)
		if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
			return "", 0, err
		}
		createSizedFile(t, abs, fileSize)
		return filepath.ToSlash(rel), fileSize, nil
	})
	if err != nil {
		t.Fatal(err)
	}

	// Local request works with Range/206.
	localReq := httptest.NewRequest(http.MethodGet, "/api/v1/works/"+work.ID+"/versions/1/raw", nil)
	localReq.RemoteAddr = "127.0.0.1:12345"
	localReq.Header.Set("Range", "bytes=0-15")
	localReq.SetPathValue("id", work.ID)
	localReq.SetPathValue("ver", "1")
	wLocal := httptest.NewRecorder()
	srv.handleGetWorkVersionRaw(wLocal, localReq)
	if wLocal.Code != http.StatusPartialContent {
		t.Fatalf("local work video range: got %d want 206 (%s)", wLocal.Code, wLocal.Body.String())
	}

	// Non-relay LAN remote also allowed for 9 MiB work video.
	lanReq := httptest.NewRequest(http.MethodGet, "/api/v1/works/"+work.ID+"/versions/1/raw", nil)
	lanReq.RemoteAddr = "192.168.1.20:54321"
	lanReq.Header.Set("Range", "bytes=0-15")
	lanReq.SetPathValue("id", work.ID)
	lanReq.SetPathValue("ver", "1")
	wLAN := httptest.NewRecorder()
	srv.handleGetWorkVersionRaw(wLAN, lanReq)
	if wLAN.Code != http.StatusPartialContent {
		t.Fatalf("non-relay LAN work video range: got %d want 206 (%s)", wLAN.Code, wLAN.Body.String())
	}

	// Remote tunnel request rejected before ServeContent.
	remoteReq := httptest.NewRequest(http.MethodGet, "/api/v1/works/"+work.ID+"/versions/1/raw", nil).WithContext(relay.WithRemoteTunnel(ctx))
	remoteReq.RemoteAddr = "127.0.0.1:12345"
	remoteReq.Header.Set("Range", "bytes=0-15")
	remoteReq.SetPathValue("id", work.ID)
	remoteReq.SetPathValue("ver", "1")
	wRemote := httptest.NewRecorder()
	srv.handleGetWorkVersionRaw(wRemote, remoteReq)
	if wRemote.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("remote work video: got %d want 413 (%s)", wRemote.Code, wRemote.Body.String())
	}
	var payload map[string]any
	if err := json.Unmarshal(wRemote.Body.Bytes(), &payload); err != nil || payload["code"] != "remote_video_too_large" {
		t.Fatalf("remote work video payload: got %s err=%v", wRemote.Body.String(), err)
	}
}
