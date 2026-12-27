package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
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
	ctx := context.Background()
	srv, st, eng, dbPath := newTestServer(t)
	eng.SetCLIEnv("http://127.0.0.1:3030", "clowder", dbPath)
	h := srv.Handler()

	tp, err := st.CreateTopic(ctx, store.Topic{}, nil)
	if err != nil {
		t.Fatal(err)
	}

	dir := t.TempDir()
	over64Video := filepath.Join(dir, "big65.mp4")
	over1GVideo := filepath.Join(dir, "huge.mp4")
	over64Audio := filepath.Join(dir, "audio65.mp3")

	const size65MiB = 65 * 1024 * 1024
	createSizedVideoStub(t, over64Video, size65MiB)
	createSizedVideoStub(t, over1GVideo, maxWorkVideoBytes+1024)
	createSizedFile(t, over64Audio, size65MiB)

	rejectCases := []struct {
		name     string
		payload  map[string]any
		opts     []func(*http.Request)
		wantCode int
		wantErr  string
	}{
		{"remote_tunnel", map[string]any{"topicId": tp.ID, "path": over64Video, "slug": "remote-blocked"}, []func(*http.Request){withLocal, withRemoteTunnel}, http.StatusForbidden, ""},
		{"lan", map[string]any{"topicId": tp.ID, "path": over64Video, "slug": "lan-blocked"}, []func(*http.Request){withRemoteAddr("192.168.1.20:54321")}, http.StatusForbidden, ""},
		{"relative", map[string]any{"topicId": tp.ID, "path": "relative/video.mp4"}, []func(*http.Request){withLocal}, http.StatusBadRequest, ""},
		{"directory", map[string]any{"topicId": tp.ID, "path": dir}, []func(*http.Request){withLocal}, http.StatusBadRequest, ""},
		{"missing", map[string]any{"topicId": tp.ID, "path": filepath.Join(dir, "missing.mp4")}, []func(*http.Request){withLocal}, http.StatusNotFound, "not_found"},
		{"audio_65m", map[string]any{"topicId": tp.ID, "path": over64Audio, "slug": "audio-too-big"}, []func(*http.Request){withLocal}, http.StatusRequestEntityTooLarge, ""},
		{"video_over_1g", map[string]any{"topicId": tp.ID, "path": over1GVideo, "slug": "video-over-1g"}, []func(*http.Request){withLocal}, http.StatusRequestEntityTooLarge, "file_too_large"},
	}
	if runtime.GOOS == "windows" {
		rejectCases = append(rejectCases, struct {
			name     string
			payload  map[string]any
			opts     []func(*http.Request)
			wantCode int
			wantErr  string
		}{"unc", map[string]any{"topicId": tp.ID, "path": `\\server\share\demo.mp4`}, []func(*http.Request){withLocal}, http.StatusForbidden, ""})
	}
	for _, tc := range rejectCases {
		var body map[string]any
		rec := postJSON(t, h, "/api/v1/works/from-local", tc.payload, tc.wantCode, &body, tc.opts...)
		if tc.wantErr != "" && body["code"] != tc.wantErr {
			t.Fatalf("%s: code=%v want %q (body=%s)", tc.name, body["code"], tc.wantErr, rec.Body.String())
		}
	}

	worksRoot, err := eng.WorksRootDir()
	if err != nil {
		t.Fatal(err)
	}
	if left, _ := filepath.Glob(filepath.Join(worksRoot, ".upload-*")); len(left) != 0 {
		t.Fatalf("expected temp upload cleanup, found %v", left)
	}

	// Local 65 MiB video succeeds and streams with Range/206.
	var pub workPublication
	postJSON(t, h, "/api/v1/works/from-local", map[string]any{
		"topicId": tp.ID, "path": over64Video, "slug": "video-65m-ok", "silent": true,
	}, http.StatusCreated, &pub, withLocal)
	if pub.Version.SizeBytes != size65MiB {
		t.Fatalf("size mismatch: got %d want %d", pub.Version.SizeBytes, size65MiB)
	}
	doJSON(t, h, http.MethodGet, "/api/v1/works/"+pub.Work.ID+"/versions/1/raw", nil, http.StatusPartialContent, nil, withLocal, withHeader("Range", "bytes=0-15"))

	// Publishing from topic attachments strips the `<id>__` prefix and records canonical SourcePath.
	attDir, err := eng.TopicAttachmentsDir(tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(attDir, 0o700); err != nil {
		t.Fatal(err)
	}
	attFile := filepath.Join(attDir, "12345678__演示原片.mp4")
	createSizedVideoStub(t, attFile, 4096)
	var attPub workPublication
	postJSON(t, h, "/api/v1/works/from-local", map[string]any{
		"topicId": tp.ID, "path": attFile, "slug": "att-prefix-test", "silent": true,
	}, http.StatusCreated, &attPub, withLocal)
	wantSource, err := procutil.EvalPath(attFile)
	if err != nil {
		t.Fatal(err)
	}
	if attPub.Version.FileName != "演示原片.mp4" || !procutil.SamePath(attPub.Version.SourcePath, wantSource) {
		t.Fatalf("attachment prefix/sourcePath mismatch: file=%q source=%q want=%q", attPub.Version.FileName, attPub.Version.SourcePath, wantSource)
	}
}

func TestPublishWorkFromLocalSQLiteFullReturns507(t *testing.T) {
	t.Parallel()
	srv, _, eng, dbPath := newTestServer(t)
	eng.SetCLIEnv("http://127.0.0.1:3030", "clowder", dbPath)

	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec("CREATE TABLE t(x BLOB); PRAGMA max_page_count = 4;"); err != nil {
		t.Fatal(err)
	}
	_, sqliteFullErr := db.Exec("INSERT INTO t VALUES(zeroblob(65536))")
	if sqliteFullErr == nil {
		t.Fatal("expected SQLITE_FULL error from max_page_count")
	}

	srv.osHooks.workSnapshotRename = func(string, string) error {
		return sqliteFullErr
	}
	src := filepath.Join(t.TempDir(), "probe.txt")
	if err := os.WriteFile(src, []byte("ok"), 0o600); err != nil {
		t.Fatal(err)
	}
	var errBody struct {
		Code string `json:"code"`
	}
	postJSON(t, srv.Handler(), "/api/v1/works/from-local", map[string]any{
		"path":   src,
		"silent": true,
	}, http.StatusInsufficientStorage, &errBody, withLocal)
	if errBody.Code != "insufficient_storage" {
		t.Fatalf("code=%q want insufficient_storage", errBody.Code)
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
	ctx := context.Background()
	srv, st, eng, dbPath := newTestServer(t)
	eng.SetCLIEnv("http://127.0.0.1:3030", "clowder", dbPath)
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
		Root: worksRoot, File: cr, FileName: "huge.mp4", Size: maxWorkVideoBytes + 1,
		TopicID: tp.ID, Slug: "pre-reject-huge", Silent: true,
	})
	if err == nil || status != http.StatusRequestEntityTooLarge || cr.readBytes > excerptBytes {
		t.Fatalf("expected early 413 (read<=%d), got status=%d read=%d err=%v", excerptBytes, status, cr.readBytes, err)
	}
	if left, _ := filepath.Glob(filepath.Join(worksRoot, ".upload-*")); len(left) != 0 {
		t.Fatalf("expected no temp upload files, found %v", left)
	}
}

func TestWorkVersionRawRejectsOversizedRemoteVideo(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, dbPath := newTestServer(t)
	eng.SetCLIEnv("http://127.0.0.1:3030", "clowder", dbPath)
	h := srv.Handler()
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
		Slug: "clip-test", Title: "clip-test", Kind: store.WorkKindMedia,
		TopicID: tp.ID, FileName: "clip.mp4", MimeType: "video/mp4",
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

	rawURL := "/api/v1/works/" + work.ID + "/versions/1/raw"
	for _, tc := range []struct {
		name     string
		opts     []func(*http.Request)
		wantCode int
		wantErr  string
	}{
		{"local", []func(*http.Request){withLocal, withHeader("Range", "bytes=0-15")}, http.StatusPartialContent, ""},
		{"lan", []func(*http.Request){withRemoteAddr("192.168.1.20:54321"), withHeader("Range", "bytes=0-15")}, http.StatusPartialContent, ""},
		{"remote_tunnel", []func(*http.Request){withLocal, withRemoteTunnel, withHeader("Range", "bytes=0-15")}, http.StatusRequestEntityTooLarge, "remote_video_too_large"},
	} {
		rec := doJSON(t, h, http.MethodGet, rawURL, nil, tc.wantCode, nil, tc.opts...)
		if tc.wantErr != "" {
			var payload map[string]any
			mustDecodeJSON(t, rec.Body.Bytes(), &payload)
			if payload["code"] != tc.wantErr {
				t.Fatalf("%s: code=%v want %q", tc.name, payload["code"], tc.wantErr)
			}
		}
	}
}

func BenchmarkPublishWorkFromLocal(b *testing.B) {
	for _, sizeMiB := range []int64{32, 102, 512} {
		b.Run(map[int64]string{32: "32MiB", 102: "102MiB", 512: "512MiB"}[sizeMiB], func(b *testing.B) {
			srv, st, eng, dbPath := newTestServer(b)
			eng.SetCLIEnv("http://127.0.0.1:3030", "clowder", dbPath)
			tp, err := st.CreateTopic(context.Background(), store.Topic{}, nil)
			if err != nil {
				b.Fatal(err)
			}
			srcPath := filepath.Join(b.TempDir(), "bench.mp4")
			createSizedVideoStub(b, srcPath, sizeMiB*1024*1024)
			raw, _ := json.Marshal(map[string]any{"topicId": tp.ID, "path": srcPath, "slug": "bench-video", "silent": true})
			h := srv.Handler()
			// Warm up HTTP routing, SQLite statements/WAL, and initial work row creation so
			// small-N streaming runs (e.g. 512MiB) measure steady-state allocations.
			postJSON(b, h, "/api/v1/works/from-local", raw, http.StatusCreated, nil, withLocal)
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				postJSON(b, h, "/api/v1/works/from-local", raw, http.StatusCreated, nil, withLocal)
			}
		})
	}
}
