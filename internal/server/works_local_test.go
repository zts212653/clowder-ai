package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func createSizedVideoStub(t *testing.T, path string, size int64) {
	t.Helper()
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	// Minimal ftyp box header so MIME sniffing recognizes MP4 if needed.
	hdr := []byte{0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm', 0, 0, 0, 0}
	if _, err := f.Write(hdr); err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(size); err != nil {
		t.Fatal(err)
	}
}

func TestPublishWorkFromLocalPoliciesAndLimits(t *testing.T) {
	t.Parallel()
	srv, st, eng, _, _ := newAttachmentTestServer(t)
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{}, nil)
	if err != nil {
		t.Fatal(err)
	}

	dir := t.TempDir()
	over64Video := filepath.Join(dir, "big65.mp4")
	over1GVideo := filepath.Join(dir, "huge.mp4")
	over64Audio := filepath.Join(dir, "audio65.mp3")

	const size65MiB = 65 * 1024 * 1024
	const sizeOver1GiB = maxWorkVideoBytes + 1024
	createSizedVideoStub(t, over64Video, size65MiB)
	createSizedVideoStub(t, over1GVideo, sizeOver1GiB)
	createSizedFile(t, over64Audio, size65MiB)

	doPost := func(ctx context.Context, remoteAddr string, payload map[string]any) *httptest.ResponseRecorder {
		raw, _ := json.Marshal(payload)
		req := httptest.NewRequest(http.MethodPost, "/api/v1/works/from-local", bytes.NewReader(raw)).WithContext(ctx)
		req.Header.Set("Content-Type", "application/json")
		req.RemoteAddr = remoteAddr
		w := httptest.NewRecorder()
		srv.handlePublishWorkFromLocal(w, req)
		return w
	}

	// 1. Remote tunnel rejected with 403.
	w := doPost(relay.WithRemoteTunnel(ctx), "127.0.0.1:12345", map[string]any{
		"topicId": tp.ID,
		"path":    over64Video,
		"slug":    "remote-blocked",
	})
	if w.Code != http.StatusForbidden {
		t.Fatalf("remote tunnel from-local: got %d want 403 (%s)", w.Code, w.Body.String())
	}

	// 2. Non-loopback LAN rejected with 403.
	w = doPost(ctx, "192.168.1.20:54321", map[string]any{
		"topicId": tp.ID,
		"path":    over64Video,
		"slug":    "lan-blocked",
	})
	if w.Code != http.StatusForbidden {
		t.Fatalf("LAN from-local: got %d want 403 (%s)", w.Code, w.Body.String())
	}

	// 3. Relative path rejected with 400.
	w = doPost(ctx, "127.0.0.1:12345", map[string]any{
		"topicId": tp.ID,
		"path":    "relative/video.mp4",
	})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("relative path from-local: got %d want 400 (%s)", w.Code, w.Body.String())
	}

	// 4. Directory rejected with 400.
	w = doPost(ctx, "127.0.0.1:12345", map[string]any{
		"topicId": tp.ID,
		"path":    dir,
	})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("dir from-local: got %d want 400 (%s)", w.Code, w.Body.String())
	}

	// 5. Missing file returns 404 code=not_found.
	w = doPost(ctx, "127.0.0.1:12345", map[string]any{
		"topicId": tp.ID,
		"path":    filepath.Join(dir, "missing.mp4"),
	})
	if w.Code != http.StatusNotFound {
		t.Fatalf("missing file from-local: got %d want 404 (%s)", w.Code, w.Body.String())
	}
	var missBody map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &missBody); err != nil || missBody["code"] != "not_found" {
		t.Fatalf("missing file payload: got %s err=%v", w.Body.String(), err)
	}

	// 6. Audio >64 MiB still rejected with 413 code=file_too_large.
	w = doPost(ctx, "127.0.0.1:12345", map[string]any{
		"topicId": tp.ID,
		"path":    over64Audio,
		"slug":    "audio-too-big",
	})
	if w.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("65 MiB audio from-local: got %d want 413 (%s)", w.Code, w.Body.String())
	}

	// 7. Video >1 GiB rejected with 413 code=file_too_large and leaves no temp file.
	w = doPost(ctx, "127.0.0.1:12345", map[string]any{
		"topicId": tp.ID,
		"path":    over1GVideo,
		"slug":    "video-over-1g",
	})
	if w.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf(">1 GiB video from-local: got %d want 413 (%s)", w.Code, w.Body.String())
	}
	var tooBigBody map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &tooBigBody); err != nil || tooBigBody["code"] != "file_too_large" {
		t.Fatalf(">1 GiB video payload: got %s err=%v", w.Body.String(), err)
	}
	worksRoot, err := eng.WorksRootDir()
	if err != nil {
		t.Fatal(err)
	}
	if left, _ := filepath.Glob(filepath.Join(worksRoot, ".upload-*")); len(left) != 0 {
		t.Fatalf("expected temp upload cleanup, found %v", left)
	}

	// 8. Local 65 MiB video succeeds via from-local and streams with Range/206.
	w = doPost(ctx, "127.0.0.1:12345", map[string]any{
		"topicId": tp.ID,
		"path":    over64Video,
		"slug":    "video-65m-ok",
		"silent":  true,
	})
	if w.Code != http.StatusCreated {
		t.Fatalf("65 MiB video from-local: got %d want 201 (%s)", w.Code, w.Body.String())
	}
	var pub workPublication
	if err := json.Unmarshal(w.Body.Bytes(), &pub); err != nil {
		t.Fatal(err)
	}
	if pub.Version.SizeBytes != size65MiB {
		t.Fatalf("size mismatch: got %d want %d", pub.Version.SizeBytes, size65MiB)
	}
	rawReq := httptest.NewRequest(http.MethodGet, "/api/v1/works/"+pub.Work.ID+"/versions/1/raw", nil)
	rawReq.RemoteAddr = "127.0.0.1:12345"
	rawReq.Header.Set("Range", "bytes=0-15")
	rawReq.SetPathValue("id", pub.Work.ID)
	rawReq.SetPathValue("ver", "1")
	wRaw := httptest.NewRecorder()
	srv.handleGetWorkVersionRaw(wRaw, rawReq)
	if wRaw.Code != http.StatusPartialContent {
		t.Fatalf("saved 65 MiB video raw range: got %d want 206 (%s)", wRaw.Code, wRaw.Body.String())
	}

	// 9. UNC path rejected on Windows (or anywhere procutil marks it UNC).
	if runtime.GOOS == "windows" {
		w = doPost(ctx, "127.0.0.1:12345", map[string]any{
			"topicId": tp.ID,
			"path":    `\\server\share\demo.mp4`,
		})
		if w.Code != http.StatusForbidden {
			t.Fatalf("UNC path from-local: got %d want 403 (%s)", w.Code, w.Body.String())
		}
	}
}
