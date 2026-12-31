package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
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

	proj, err := st.EnsureProject(ctx, "works-proj", filepath.Dir(dbPath))
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	dir := t.TempDir()
	over64Video := filepath.Join(dir, "big65.mp4")
	over64Audio := filepath.Join(dir, "audio65.mp3")

	const size65MiB = 65 * 1024 * 1024
	createSizedVideoStub(t, over64Video, size65MiB)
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

	// Local 65 MiB audio and 65 MiB video both succeed without artificial local caps.
	postJSON(t, h, "/api/v1/works/from-local", map[string]any{
		"topicId": tp.ID, "path": over64Audio, "slug": "audio-65m-ok", "silent": true,
	}, http.StatusCreated, nil, withLocal)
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
	if attPub.Version.FileName != "演示原片.mp4" || !procutil.SamePath(attPub.Version.SourcePath, wantSource) || attPub.Version.SourceStatus != "present" {
		t.Fatalf("attachment prefix/sourcePath mismatch: file=%q source=%q status=%q want=%q", attPub.Version.FileName, attPub.Version.SourcePath, attPub.Version.SourceStatus, wantSource)
	}

	// Reveal, project filter, includeVersions, source status flip (present -> missing), and SSE sanitization.
	var revealed string
	srv.osHooks.revealFile = func(p string) error { revealed = p; return nil }
	postJSON(t, h, "/api/v1/works/"+attPub.Work.ID+"/versions/1/reveal", nil, http.StatusOK, nil, withLocal)
	if !procutil.SamePath(revealed, wantSource) {
		t.Fatalf("revealed=%q want %q", revealed, wantSource)
	}
	// Version without recorded sourcePath returns 404 no_source_path.
	noSrcPub := publishWorkHTTP(t, h, map[string]string{"topicId": tp.ID, "slug": "no-src", "silent": "1"}, "plain.txt", []byte("x"))
	var errBody map[string]any
	postJSON(t, h, "/api/v1/works/"+noSrcPub.Work.ID+"/versions/1/reveal", nil, http.StatusNotFound, &errBody, withLocal)
	if errBody["code"] != "no_source_path" {
		t.Fatalf("expected no_source_path, got %+v", errBody)
	}
	// Removing the source file flips sourceStatus to missing and reveal to 404 not_found.
	if err := os.Remove(attFile); err != nil {
		t.Fatal(err)
	}
	var listRes struct {
		Works []store.Work `json:"works"`
	}
	getJSON(t, h, "/api/v1/works?projectId="+proj.ID+"&includeVersions=1", &listRes, withLocal)
	var foundAtt *store.Work
	for i := range listRes.Works {
		if listRes.Works[i].ID == attPub.Work.ID {
			foundAtt = &listRes.Works[i]
		}
	}
	if foundAtt == nil || foundAtt.Latest == nil || foundAtt.Latest.SourceStatus != "missing" || len(foundAtt.Versions) != 1 || foundAtt.Versions[0].SourceStatus != "missing" {
		t.Fatalf("expected missing source status after removal, got %+v", foundAtt)
	}
	postJSON(t, h, "/api/v1/works/"+attPub.Work.ID+"/versions/1/reveal", nil, http.StatusNotFound, &errBody, withLocal)
	if errBody["code"] != "not_found" {
		t.Fatalf("expected not_found after removal, got %+v", errBody)
	}
	// Non-loopback LAN POST /open strips sourcePath & sourceStatus from HTTP response.
	var openRes workOpenEvent
	postJSON(t, h, "/api/v1/works/"+attPub.Work.ID+"/open", `{"version":1}`, http.StatusOK, &openRes)
	if openRes.Work.Latest == nil || openRes.Work.Latest.SourcePath != "" || openRes.Work.Latest.SourceStatus != "" {
		t.Fatalf("non-loopback /open leaked source metadata: %+v", openRes.Work.Latest)
	}

	// Real SSE streams (local + restricted remote): 3 rapid same-slug from-local publishes (race-free),
	// phone stacking v2 onto local v1 preserves v1 source in local SSE while stripping phone response & remote SSE
	// (covering both typed structs and hot-handover json.RawMessage payloads).
	startSSE := func(opts ...func(*http.Request)) (*recordingFlushWriter, context.CancelFunc, <-chan struct{}) {
		sctx, cancel := context.WithCancel(context.Background())
		req := httptest.NewRequest(http.MethodGet, "/api/v1/events", nil).WithContext(sctx)
		for _, opt := range opts {
			opt(req)
		}
		rw := newRecordingFlushWriter()
		done := make(chan struct{})
		go func() {
			defer close(done)
			h.ServeHTTP(rw, req)
		}()
		deadline := time.After(2 * time.Second)
		for !strings.Contains(rw.body(), "event: ready") {
			select {
			case <-rw.notify:
			case <-deadline:
				t.Fatal("timed out waiting for SSE ready")
			}
		}
		return rw, cancel, done
	}
	localSSE, cancelLocal, doneLocal := startSSE(withLocal)
	remoteSSE, cancelRemote, doneRemote := startSSE(withLocal, withRemoteTunnel)

	raceFile := filepath.Join(filepath.Dir(dbPath), "rapid.txt")
	if err := os.WriteFile(raceFile, []byte("rapid"), 0o644); err != nil {
		t.Fatal(err)
	}
	var racePub workPublication
	for range 3 {
		postJSON(t, h, "/api/v1/works/from-local", map[string]any{
			"topicId": tp.ID, "path": raceFile, "slug": "rapid-slug", "silent": true,
		}, http.StatusCreated, &racePub, withLocal)
	}
	// Phone stacks v4 onto local rapid-slug; local SSE keeps v1..v3 sourcePath, phone response & remote SSE strip it.
	phoneRec := postMultipart(t, h, "/api/v1/works",
		map[string]string{"topicId": tp.ID, "slug": "rapid-slug", "silent": "1"},
		[]multipartFile{{name: "phone-v4.txt", data: []byte("from phone")}},
		withLocal, withRemoteTunnel)
	var phonePub workPublication
	mustJSON(t, phoneRec, http.StatusCreated, &phonePub)
	for _, v := range phonePub.Work.Versions {
		if v.SourcePath != "" || v.SourceStatus != "" {
			t.Fatalf("phone POST leaked prior source metadata: %+v", v)
		}
	}
	// Hot-handover bridged raw JSON work events must also strip sourcePath/sourceStatus on restricted SSE.
	rawWork, _ := json.Marshal(racePub.Work)
	rawOpen, _ := json.Marshal(workOpenEvent{Work: racePub.Work, Version: 1, TopicID: tp.ID})
	for _, ev := range []engine.SSEEvent{
		{Type: "work_published", Data: json.RawMessage(rawWork)},
		{Type: "work_updated", Data: json.RawMessage(rawWork)},
		{Type: "work_open", Data: json.RawMessage(rawOpen)},
	} {
		eng.Broker().Publish(engine.GlobalTopicKey, ev)
	}
	deadline := time.After(2 * time.Second)
	for !strings.Contains(remoteSSE.body(), "event: work_open") || !strings.Contains(localSSE.body(), "phone-v4.txt") {
		select {
		case <-remoteSSE.notify:
		case <-localSSE.notify:
		case <-deadline:
			t.Fatalf("timed out waiting for SSE frames\nlocal=%s\nremote=%s", localSSE.body(), remoteSSE.body())
		}
	}
	cancelLocal()
	cancelRemote()
	<-doneLocal
	<-doneRemote
	var phoneFrame string
	for _, frame := range strings.Split(localSSE.body(), "\n\n") {
		if strings.Contains(frame, "phone-v4.txt") {
			phoneFrame = frame
			break
		}
	}
	if !strings.Contains(phoneFrame, `"sourceStatus":"present"`) || !strings.Contains(phoneFrame, "rapid.txt") {
		t.Fatalf("expected phone-stack local SSE frame to retain prior source metadata:\n%s", phoneFrame)
	}
	if strings.Contains(remoteSSE.body(), "sourcePath") || strings.Contains(remoteSSE.body(), "sourceStatus") || strings.Contains(remoteSSE.body(), raceFile) {
		t.Fatalf("restricted remote SSE leaked source metadata:\n%s", remoteSSE.body())
	}
	// Colon filename on POSIX (matching opener ADS guard) reports unverified empty status (not false missing) and blocks reveal.
	if runtime.GOOS != "windows" {
		colonFile := filepath.Join(filepath.Dir(dbPath), "cut-21:30.txt")
		if err := os.WriteFile(colonFile, []byte("clip"), 0o644); err != nil {
			t.Fatal(err)
		}
		var colonPub workPublication
		postJSON(t, h, "/api/v1/works/from-local", map[string]any{
			"topicId": tp.ID, "path": colonFile, "slug": "colon-clip", "silent": true,
		}, http.StatusCreated, &colonPub, withLocal)
		if colonPub.Version.SourcePath == "" || colonPub.Version.SourceStatus != "" {
			t.Fatalf("expected unverified empty status for colon filename, got %+v", colonPub.Version)
		}
		postJSON(t, h, "/api/v1/works/"+colonPub.Work.ID+"/versions/1/reveal", nil, http.StatusForbidden, nil, withLocal)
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
	// Public relay tunnel pre-rejects >8 MiB works before staging temp copies;
	// direct LAN tunnels and localhost have no artificial cap.
	relayCtx := relay.WithRemoteTunnel(ctx)
	cr := &countingZeroReader{remaining: relay.MaxTunnelRawMediaBytes + 1}
	_, status, err := srv.publishWork(relayCtx, workPublishInput{
		Root: worksRoot, File: cr, FileName: "huge.mp4", Size: relay.MaxTunnelRawMediaBytes + 1,
		TopicID: tp.ID, Slug: "pre-reject-huge", Silent: true,
	})
	if err == nil || status != http.StatusRequestEntityTooLarge || cr.readBytes > excerptBytes {
		t.Fatalf("expected early 413 on relay tunnel (read<=%d), got status=%d read=%d err=%v", excerptBytes, status, cr.readBytes, err)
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
			h := srv.Handler()
			// Warm up HTTP routing, SQLite statements/WAL, and initial work row creation so
			// small-N streaming runs (e.g. 512MiB) measure steady-state allocations.
			warmupRaw, _ := json.Marshal(map[string]any{"topicId": tp.ID, "path": srcPath, "slug": "bench-video-warmup", "silent": true})
			postJSON(b, h, "/api/v1/works/from-local", warmupRaw, http.StatusCreated, nil, withLocal)
			// Use a distinct slug per iteration so B/op measures O(1) streaming publish rather
			// than O(b.N) version-history accumulation that drifts with CI runner speed.
			payloads := make([][]byte, b.N)
			for i := 0; i < b.N; i++ {
				payloads[i], _ = json.Marshal(map[string]any{
					"topicId": tp.ID,
					"path":    srcPath,
					"slug":    fmt.Sprintf("bench-video-%d", i),
					"silent":  true,
				})
			}
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				postJSON(b, h, "/api/v1/works/from-local", payloads[i], http.StatusCreated, nil, withLocal)
			}
		})
	}
}
