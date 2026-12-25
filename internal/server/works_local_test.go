package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func createSizedVideoStub(t testing.TB, path string, size int64) {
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

type countingZeroReader struct {
	remaining int64
	readBytes int64
}

func (r *countingZeroReader) Read(p []byte) (int, error) {
	if r.remaining <= 0 {
		return 0, os.ErrClosed
	}
	n := len(p)
	if int64(n) > r.remaining {
		n = int(r.remaining)
	}
	copy(p[:n], bytes.Repeat([]byte{0}, n))
	r.remaining -= int64(n)
	r.readBytes += int64(n)
	return n, nil
}

func TestPublishWorkPreRejectsOversizedBeforeTempCopy(t *testing.T) {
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
	cr := &countingZeroReader{remaining: maxWorkVideoBytes + 1}
	_, status, err := srv.publishWork(ctx, workPublishInput{
		Root:     worksRoot,
		File:     cr,
		FileName: "huge.mp4",
		Size:     maxWorkVideoBytes + 1,
		TopicID:  tp.ID,
		Slug:     "pre-reject-huge",
		Silent:   true,
	})
	if err == nil || status != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for oversized known size, got status=%d err=%v", status, err)
	}
	if cr.readBytes > excerptBytes {
		t.Fatalf("expected only header read (<=%d), read %d bytes", excerptBytes, cr.readBytes)
	}
	if left, _ := filepath.Glob(filepath.Join(worksRoot, ".upload-*")); len(left) != 0 {
		t.Fatalf("expected no temp upload files, found %v", left)
	}
}

func TestPublishWorkFromLocalStripsAttachmentPrefix(t *testing.T) {
	t.Parallel()
	srv, st, eng, _, _ := newAttachmentTestServer(t)
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	attDir, err := eng.TopicAttachmentsDir(tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(attDir, 0o700); err != nil {
		t.Fatal(err)
	}
	attFile := filepath.Join(attDir, "12345678__演示原片.mp4")
	createSizedVideoStub(t, attFile, 4096)

	raw, _ := json.Marshal(map[string]any{
		"topicId": tp.ID,
		"path":    attFile,
		"slug":    "att-prefix-test",
		"silent":  true,
	})
	req := httptest.NewRequest(http.MethodPost, "/api/v1/works/from-local", bytes.NewReader(raw)).WithContext(ctx)
	req.Header.Set("Content-Type", "application/json")
	req.RemoteAddr = "127.0.0.1:12345"
	w := httptest.NewRecorder()
	srv.handlePublishWorkFromLocal(w, req)
	if w.Code != http.StatusCreated {
		t.Fatalf("expected 201, got %d (%s)", w.Code, w.Body.String())
	}
	var pub workPublication
	if err := json.Unmarshal(w.Body.Bytes(), &pub); err != nil {
		t.Fatal(err)
	}
	if pub.Version.FileName != "演示原片.mp4" {
		t.Fatalf("expected stripped filename 演示原片.mp4, got %q", pub.Version.FileName)
	}
	wantSource, err := procutil.EvalPath(attFile)
	if err != nil {
		t.Fatal(err)
	}
	if !procutil.SamePath(pub.Version.SourcePath, wantSource) {
		t.Fatalf("expected SourcePath %q, got %q", wantSource, pub.Version.SourcePath)
	}
}

func TestTopicFilePreviewCanPublishLocalFlag(t *testing.T) {
	t.Parallel()
	srv, st, eng, _, _ := newAttachmentTestServer(t)
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	attDir, err := eng.TopicAttachmentsDir(tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(attDir, 0o700); err != nil {
		t.Fatal(err)
	}
	vidPath := filepath.Join(attDir, "clip.mp4")
	txtPath := filepath.Join(attDir, "note.txt")
	binPath := filepath.Join(attDir, "blob.bin")
	createSizedVideoStub(t, vidPath, 1024)
	if err := os.WriteFile(txtPath, []byte("hello world"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(binPath, []byte{0, 1, 2, 3, 4, 5}, 0o600); err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name       string
		path       string
		remoteAddr string
		want       bool
	}{
		{"video-local", vidPath, "127.0.0.1:12345", true},
		{"video-lan", vidPath, "192.168.1.55:12345", false},
		{"text-local", txtPath, "127.0.0.1:12345", true},
		{"text-lan", txtPath, "192.168.1.55:12345", false},
		{"bin-local", binPath, "127.0.0.1:12345", true},
		{"bin-lan", binPath, "192.168.1.55:12345", false},
	} {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/topics/"+tp.ID+"/file?path="+filepath.ToSlash(tc.path), nil).WithContext(ctx)
		req.SetPathValue("id", tp.ID)
		req.RemoteAddr = tc.remoteAddr
		w := httptest.NewRecorder()
		srv.handleGetTopicFile(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("%s: got %d (%s)", tc.name, w.Code, w.Body.String())
		}
		var body map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatalf("%s: decode: %v", tc.name, err)
		}
		got, ok := body["canPublishLocal"].(bool)
		if !ok || got != tc.want {
			t.Fatalf("%s: canPublishLocal=%v (ok=%v), want %v", tc.name, body["canPublishLocal"], ok, tc.want)
		}
	}
}

func TestPublishWorkSQLiteFull507(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "full.db")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(`CREATE TABLE t(x BLOB); PRAGMA max_page_count = 4;`); err != nil {
		t.Fatal(err)
	}
	_, execErr := db.Exec(`INSERT INTO t(x) VALUES(zeroblob(65536))`)
	if execErr == nil {
		t.Fatal("expected SQLITE_FULL error from zeroblob insert")
	}
	if !isSQLiteFullErr(execErr) {
		t.Fatalf("expected isSQLiteFullErr=true for %v", execErr)
	}
	status, code := classifyPublishWorkErrorCode(http.StatusInsufficientStorage)
	if status != http.StatusInsufficientStorage || code != "insufficient_storage" {
		t.Fatalf("classify(507) = (%d, %q)", status, code)
	}
}

func BenchmarkPublishWorkFromLocal(b *testing.B) {
	for _, sizeMiB := range []int64{32, 102, 512} {
		b.Run(map[int64]string{32: "32MiB", 102: "102MiB", 512: "512MiB"}[sizeMiB], func(b *testing.B) {
			srv, st, _, _, _ := newAttachmentTestServer(b)
			ctx := context.Background()
			tp, err := st.CreateTopic(ctx, store.Topic{}, nil)
			if err != nil {
				b.Fatal(err)
			}
			srcPath := filepath.Join(b.TempDir(), "bench.mp4")
			createSizedVideoStub(b, srcPath, sizeMiB*1024*1024)
			raw, _ := json.Marshal(map[string]any{
				"topicId": tp.ID,
				"path":    srcPath,
				"slug":    "bench-video",
				"silent":  true,
			})
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				req := httptest.NewRequest(http.MethodPost, "/api/v1/works/from-local", bytes.NewReader(raw)).WithContext(ctx)
				req.Header.Set("Content-Type", "application/json")
				req.RemoteAddr = "127.0.0.1:12345"
				w := httptest.NewRecorder()
				srv.handlePublishWorkFromLocal(w, req)
				if w.Code != http.StatusCreated {
					b.Fatalf("bench %dMiB failed: %d %s", sizeMiB, w.Code, w.Body.String())
				}
			}
		})
	}
}
