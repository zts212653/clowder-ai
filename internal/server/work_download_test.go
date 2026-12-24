package server

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type workDownloadTestEnv struct {
	srv       *Server
	store     *store.Store
	worksRoot string
	downloads string
	ts        *httptest.Server
	handler   http.Handler
}

func newWorkDownloadTestEnv(t *testing.T) *workDownloadTestEnv {
	t.Helper()
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:0", "clowder", dbPath)
	srv := New(st, eng, reg)
	t.Cleanup(func() { _ = srv.Close() })
	worksRoot, err := eng.WorksRootDir()
	if err != nil {
		t.Fatalf("works root: %v", err)
	}
	downloads := filepath.Join(tmp, "Downloads")
	srv.osHooks.workDownloads = func() (string, error) { return downloads, nil }
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return &workDownloadTestEnv{
		srv:       srv,
		store:     st,
		worksRoot: worksRoot,
		downloads: downloads,
		ts:        ts,
		handler:   srv.Handler(),
	}
}

func publishWorkForDownloadTest(t *testing.T, tsURL, slug, fileName string, content []byte) (store.Work, store.WorkVersion) {
	t.Helper()
	resp := uploadMultipartWork(t, tsURL, map[string]string{
		"slug": slug, "title": slug, "silent": "1",
	}, fileName, content)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("publish %s status=%d body=%s", slug, resp.StatusCode, string(body))
	}
	var pub struct {
		Work    store.Work        `json:"work"`
		Version store.WorkVersion `json:"version"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&pub); err != nil {
		t.Fatalf("decode publish: %v", err)
	}
	return pub.Work, pub.Version
}

func doLocalRequest(t *testing.T, h http.Handler, method, target, body string, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, target, strings.NewReader(body))
	req.RemoteAddr = "127.0.0.1:54321"
	req.Host = "127.0.0.1:3030"
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func decodeWorkDownloadResponse(t *testing.T, rec *httptest.ResponseRecorder) (savedPath string, index int) {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}
	var res struct {
		OK    bool   `json:"ok"`
		Index int    `json:"index"`
		Path  string `json:"path"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil || !res.OK || res.Path == "" {
		t.Fatalf("unexpected download response: %s err=%v", rec.Body.String(), err)
	}
	return res.Path, res.Index
}

func TestWorkDownloadSavesVersionsAndDeduplicates(t *testing.T) {
	t.Parallel()
	env := newWorkDownloadTestEnv(t)
	work, v1 := publishWorkForDownloadTest(t, env.ts.URL, "board", "board.html", []byte("<!doctype html><h1>v1</h1>"))
	_, v2 := publishWorkForDownloadTest(t, env.ts.URL, "board", "board-v2.html", []byte("<!doctype html><h1>v2</h1>"))
	if v1.Version != 1 || v2.Version != 2 {
		t.Fatalf("expected v1/v2, got %d/%d", v1.Version, v2.Version)
	}

	// Client-supplied path fields are ignored; v1 uses its immutable snapshot.
	rec := doLocalRequest(t, env.handler, http.MethodPost,
		"/api/v1/works/"+work.ID+"/versions/1/download?path=C:%5Cevil.html",
		`{"path":"C:\\evil\\evil.html","dir":"/tmp/evil"}`,
		map[string]string{"Content-Type": "application/json"},
	)
	path1, index1 := decodeWorkDownloadResponse(t, rec)
	root, err := resolveWithinRoot(env.downloads, env.downloads)
	if err != nil {
		t.Fatalf("resolve downloads root: %v", err)
	}
	if index1 != 0 || path1 != filepath.Join(root, "board.html") {
		t.Fatalf("unexpected first save: path=%q index=%d", path1, index1)
	}
	if got, err := os.ReadFile(path1); err != nil || string(got) != "<!doctype html><h1>v1</h1>" {
		t.Fatalf("v1 content mismatch: %q err=%v", string(got), err)
	}

	rec = doLocalRequest(t, env.handler, http.MethodPost, "/api/v1/works/"+work.ID+"/versions/1/download", "", nil)
	path2, index2 := decodeWorkDownloadResponse(t, rec)
	if index2 != 1 || path2 != filepath.Join(root, "board (1).html") {
		t.Fatalf("unexpected duplicate save: path=%q index=%d", path2, index2)
	}
	blockedPath := filepath.Join(root, "board (2).html")
	if err := os.WriteFile(blockedPath, []byte("keep-me"), 0o600); err != nil {
		t.Fatal(err)
	}
	rec = doLocalRequest(t, env.handler, http.MethodPost, "/api/v1/works/"+work.ID+"/versions/1/download", "", nil)
	path3, index3 := decodeWorkDownloadResponse(t, rec)
	if index3 != 3 || path3 != filepath.Join(root, "board (3).html") {
		t.Fatalf("expected next increment, got path=%q index=%d", path3, index3)
	}
	if kept, _ := os.ReadFile(blockedPath); string(kept) != "keep-me" {
		t.Fatalf("existing file was overwritten: %q", string(kept))
	}

	rec = doLocalRequest(t, env.handler, http.MethodPost, "/api/v1/works/"+work.ID+"/versions/2/download", "", nil)
	pathV2, indexV2 := decodeWorkDownloadResponse(t, rec)
	if indexV2 != 0 || pathV2 != filepath.Join(root, "board-v2.html") {
		t.Fatalf("unexpected v2 save: path=%q index=%d", pathV2, indexV2)
	}
	if gotV2, _ := os.ReadFile(pathV2); string(gotV2) != "<!doctype html><h1>v2</h1>" {
		t.Fatalf("v2 content mismatch: %q", string(gotV2))
	}
}

func TestValidateWorkDownloadFileName(t *testing.T) {
	t.Parallel()
	invalid := []string{
		"", ".", "..", "../evil.html", `..\evil.html`, "sub/file.html", `sub\file.html`,
		"C:\\evil.html", "C:evil.html", "/abs.html", "CON", "con.html", "PRN.txt", "AUX", "NUL.md",
		"COM1.html", "com9", "LPT1", "LPT9.log", "trail.", "trail ", "a\x00b.html", "a\nb.html",
		"a<b.html", "a>b.html", "a:b.html", `a"b.html`, "a|b.html", "a?b.html", "a*b.html",
	}
	for _, name := range invalid {
		if err := validateWorkDownloadFileName(name); err == nil {
			t.Errorf("expected invalid filename %q to be rejected", name)
		}
	}
	for _, name := range []string{"board.html", "报告 终稿.md", "board (1).html", "archive.tar.gz", "a..b.html", ".env"} {
		if err := validateWorkDownloadFileName(name); err != nil {
			t.Errorf("expected valid filename %q, got %v", name, err)
		}
	}
}

func TestWorkDownloadRejectsInvalidNamesAndSnapshotTraversal(t *testing.T) {
	t.Parallel()
	env := newWorkDownloadTestEnv(t)
	ctx := context.Background()
	publishWithSnapshot := func(slug, fileName, rel string, data []byte) store.Work {
		t.Helper()
		work, _, err := env.store.PublishWork(ctx, store.PublishWorkParams{
			Slug: slug, Title: slug, Kind: store.WorkKindHTML, FileName: fileName, MimeType: "text/html; charset=utf-8",
		}, func(workID string, version int) (string, int64, error) {
			abs := filepath.Join(env.worksRoot, rel)
			if err := os.MkdirAll(filepath.Dir(abs), 0o700); err != nil {
				return "", 0, err
			}
			if err := os.WriteFile(abs, data, 0o600); err != nil {
				return "", 0, err
			}
			return filepath.ToSlash(rel), int64(len(data)), nil
		})
		if err != nil {
			t.Fatalf("publish %s: %v", slug, err)
		}
		return work
	}

	for i, name := range []string{"../evil.html", "sub/file.html", "C:\\evil.html", "CON.html", "trail."} {
		slug := fmt.Sprintf("bad-name-%d", i)
		work := publishWithSnapshot(slug, name, filepath.Join(slug, "v1", "snapshot.html"), []byte("bad"))
		rec := doLocalRequest(t, env.handler, http.MethodPost,
			"/api/v1/works/"+work.ID+"/versions/1/download", "", nil)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("name %q: expected 400, got %d body=%s", name, rec.Code, rec.Body.String())
		}
	}

	outside := filepath.Join(filepath.Dir(env.worksRoot), "outside.html")
	if err := os.WriteFile(outside, []byte("outside"), 0o600); err != nil {
		t.Fatal(err)
	}
	work := publishWithSnapshot("escape-root", "escape.html", "../outside.html", nil)
	if rec := doLocalRequest(t, env.handler, http.MethodPost,
		"/api/v1/works/"+work.ID+"/versions/1/download", "", nil); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for escaping snapshot, got %d body=%s", rec.Code, rec.Body.String())
	}
	if entries, err := os.ReadDir(env.downloads); err == nil && len(entries) != 0 {
		t.Fatalf("rejected downloads created files: %+v", entries)
	}
}

func TestWorkDownloadRevealDerivesStoredNameAndIndex(t *testing.T) {
	t.Parallel()
	env := newWorkDownloadTestEnv(t)
	work, _ := publishWorkForDownloadTest(t, env.ts.URL, "reveal-board", "board.html", []byte("<h1>reveal</h1>"))
	originalPath, index0 := decodeWorkDownloadResponse(t, doLocalRequest(t, env.handler, http.MethodPost,
		"/api/v1/works/"+work.ID+"/versions/1/download", "", nil))
	copyPath, index1 := decodeWorkDownloadResponse(t, doLocalRequest(t, env.handler, http.MethodPost,
		"/api/v1/works/"+work.ID+"/versions/1/download", "", nil))
	if index0 != 0 || index1 != 1 || copyPath == originalPath {
		t.Fatalf("unexpected saved files: %q/%d, %q/%d", originalPath, index0, copyPath, index1)
	}

	var revealed []string
	env.srv.osHooks.revealFile = func(path string) error {
		revealed = append(revealed, path)
		return nil
	}
	reveal := func(target string, body string) *httptest.ResponseRecorder {
		return doLocalRequest(t, env.handler, http.MethodPost, target, body,
			map[string]string{"Content-Type": "application/json"})
	}
	revealURL := "/api/v1/works/" + work.ID + "/versions/1/download/reveal"

	// Canonical original and numbered copy are both selectable by index.
	for idx, want := range map[int]string{0: originalPath, 1: copyPath} {
		rec := reveal(revealURL, fmt.Sprintf(`{"index":%d}`, idx))
		if rec.Code != http.StatusOK {
			t.Fatalf("reveal index %d: got %d body=%s", idx, rec.Code, rec.Body.String())
		}
		if len(revealed) != 1 || revealed[0] != want {
			t.Fatalf("reveal index %d called with %+v, want %q", idx, revealed, want)
		}
		revealed = nil
	}

	// Existing unrelated files in Downloads cannot be selected by name/path or a missing index.
	secretPath := filepath.Join(env.downloads, "secret.html")
	if err := os.WriteFile(secretPath, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	other, _ := publishWorkForDownloadTest(t, env.ts.URL, "other-board", "other.html", []byte("<h1>other</h1>"))
	otherURL := "/api/v1/works/" + other.ID + "/versions/1/download/reveal"
	for _, body := range []string{`{"index":0}`, `{"index":0,"fileName":"secret.html"}`, `{"fileName":"secret.html"}`} {
		rec := reveal(otherURL, body)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("unrelated reveal %s: expected 404, got %d body=%s", body, rec.Code, rec.Body.String())
		}
	}
	for _, body := range []string{`{"index":-1}`, fmt.Sprintf(`{"index":%d}`, maxWorkDownloadFiles)} {
		if rec := reveal(revealURL, body); rec.Code != http.StatusBadRequest {
			t.Fatalf("reveal %s: expected 400, got %d", body, rec.Code)
		}
	}

	// Links pointing at other files are rejected.
	linkPath := filepath.Join(env.downloads, "board (2).html")
	if err := os.Symlink(secretPath, linkPath); err != nil {
		t.Logf("skipping symlink reveal check: %v", err)
	} else {
		rec := reveal(revealURL, `{"index":2}`)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("symlink reveal: expected 403, got %d body=%s", rec.Code, rec.Body.String())
		}
	}
	if len(revealed) != 0 {
		t.Fatalf("rejected reveal invoked OS reveal: %+v", revealed)
	}

	// Reveal failure preserves its cause; unknown work is rejected.
	sentinel := errors.New("reveal boom")
	env.srv.osHooks.revealFile = func(path string) error { return sentinel }
	rec := reveal(revealURL, `{"index":0}`)
	if rec.Code != http.StatusInternalServerError || !strings.Contains(rec.Body.String(), sentinel.Error()) {
		t.Fatalf("expected wrapped reveal error, got %d body=%s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(originalPath); err != nil {
		t.Fatalf("saved path lost after reveal failure: %v", err)
	}
	if rec := reveal("/api/v1/works/wk_missing/versions/1/download/reveal", `{"index":0}`); rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for missing work, got %d", rec.Code)
	}
}

func TestWorkDownloadSecurityRejectsRemoteCrossSiteAndSandbox(t *testing.T) {
	t.Parallel()
	env := newWorkDownloadTestEnv(t)
	work, _ := publishWorkForDownloadTest(t, env.ts.URL, "secure-board", "secure.html", []byte("<h1>secure</h1>"))
	downloadURL := "/api/v1/works/" + work.ID + "/versions/1/download"
	revealURL := downloadURL + "/reveal"

	revealCalled := false
	env.srv.osHooks.revealFile = func(path string) error {
		revealCalled = true
		return nil
	}
	for _, target := range []string{downloadURL, revealURL} {
		body := ""
		if target == revealURL {
			body = `{"index":0}`
		}
		for _, tc := range []struct {
			name, remoteAddr, origin string
		}{
			{"remote-ip", "192.168.1.50:4567", ""},
			{"remote-forwarded", "192.168.1.50:4567", "http://127.0.0.1:3030"},
			{"cross-origin", "127.0.0.1:54321", "https://evil.example.com"},
			{"null-origin-sandbox", "127.0.0.1:54321", "null"},
		} {
			req := httptest.NewRequest(http.MethodPost, target, strings.NewReader(body))
			req.RemoteAddr = tc.remoteAddr
			req.Host = "127.0.0.1:3030"
			if tc.origin != "" {
				req.Header.Set("Origin", tc.origin)
			}
			if tc.name == "remote-forwarded" {
				req.Header.Set("X-Forwarded-For", "127.0.0.1")
			}
			rec := httptest.NewRecorder()
			env.handler.ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("%s %s: expected 403, got %d body=%s", tc.name, target, rec.Code, rec.Body.String())
			}
		}
	}
	if revealCalled {
		t.Fatal("forbidden reveal request invoked OS reveal")
	}
	if entries, err := os.ReadDir(env.downloads); err == nil && len(entries) != 0 {
		t.Fatalf("forbidden requests wrote download files: %+v", entries)
	}

	// Local same-origin POST is accepted; invalid route params are rejected.
	decodeWorkDownloadResponse(t, doLocalRequest(t, env.handler, http.MethodPost, downloadURL, "",
		map[string]string{"Origin": "http://127.0.0.1:3030"}))
	for _, path := range []string{
		"/api/v1/works/" + work.ID + "/versions/0/download",
		"/api/v1/works/" + work.ID + "/versions/abc/download",
		"/api/v1/works/wk_missing/versions/1/download",
		"/api/v1/works/" + work.ID + "/versions/9/download",
	} {
		rec := doLocalRequest(t, env.handler, http.MethodPost, path, "", nil)
		if rec.Code != http.StatusBadRequest && rec.Code != http.StatusNotFound {
			t.Fatalf("path %s: expected 400/404, got %d body=%s", path, rec.Code, rec.Body.String())
		}
	}
}

func TestWorkDownloadErrorsPreserveCauseAndCleanup(t *testing.T) {
	t.Parallel()
	env := newWorkDownloadTestEnv(t)
	work, _ := publishWorkForDownloadTest(t, env.ts.URL, "error-board", "error.html", []byte("<h1>err</h1>"))
	downloadURL := "/api/v1/works/" + work.ID + "/versions/1/download"

	dirSentinel := errors.New("downloads directory failure")
	env.srv.osHooks.workDownloads = func() (string, error) { return "", fmt.Errorf("lookup: %w", dirSentinel) }
	rec := doLocalRequest(t, env.handler, http.MethodPost, downloadURL, "", nil)
	if rec.Code != http.StatusInternalServerError || !strings.Contains(rec.Body.String(), dirSentinel.Error()) {
		t.Fatalf("expected wrapped dir error, got %d body=%s", rec.Code, rec.Body.String())
	}

	env.downloads = filepath.Join(t.TempDir(), "Downloads")
	env.srv.osHooks.workDownloads = func() (string, error) { return env.downloads, nil }
	dir, err := env.srv.resolveWorkDownloadRoot(true)
	if err != nil {
		t.Fatal(err)
	}
	writeSentinel := errors.New("disk full")
	if _, _, _, err := saveWorkDownloadFile(dir, "partial.html", io.MultiReader(strings.NewReader("partial"), errorReader{err: writeSentinel})); !errors.Is(err, writeSentinel) {
		t.Fatalf("expected wrapped write error, got %v", err)
	}
	if _, statErr := os.Stat(filepath.Join(dir, "partial.html")); !os.IsNotExist(statErr) {
		t.Fatalf("partial file was not cleaned up, stat err=%v", statErr)
	}

	notDirPath := filepath.Join(t.TempDir(), "not-a-dir")
	if err := os.WriteFile(notDirPath, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	env.srv.osHooks.workDownloads = func() (string, error) { return notDirPath, nil }
	rec = doLocalRequest(t, env.handler, http.MethodPost, downloadURL, "", nil)
	if rec.Code != http.StatusInternalServerError || strings.Contains(rec.Body.String(), notDirPath) || !strings.Contains(rec.Body.String(), "internal server error") {
		t.Fatalf("expected redacted 500 without host path, got %d body=%s", rec.Code, rec.Body.String())
	}

	env.srv.osHooks.workDownloads = func() (string, error) { return env.downloads, nil }
	workMissing, _ := publishWorkForDownloadTest(t, env.ts.URL, "missing-snap", "missing.html", []byte("<h1>missing</h1>"))
	if err := os.RemoveAll(filepath.Join(env.worksRoot, workMissing.ID)); err != nil {
		t.Fatal(err)
	}
	rec = doLocalRequest(t, env.handler, http.MethodPost, "/api/v1/works/"+workMissing.ID+"/versions/1/download", "", nil)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for missing snapshot, got %d body=%s", rec.Code, rec.Body.String())
	}
}

type errorReader struct{ err error }

func (r errorReader) Read([]byte) (int, error) { return 0, r.err }

func TestDefaultWorkDownloadsDir(t *testing.T) {
	t.Parallel()
	dir, err := defaultWorkDownloadsDir()
	if err != nil {
		t.Skipf("default downloads dir unavailable in this environment: %v", err)
	}
	if strings.TrimSpace(dir) == "" || !filepath.IsAbs(dir) {
		t.Fatalf("expected absolute downloads dir, got %q", dir)
	}
}

func TestWorkDownloadMissingDownloadsDirCreateAndRevealSemantics(t *testing.T) {
	t.Parallel()
	env := newWorkDownloadTestEnv(t)
	missingRoot := filepath.Join(t.TempDir(), "isolated-home", "Downloads")
	env.downloads = missingRoot
	env.srv.osHooks.workDownloads = func() (string, error) { return missingRoot, nil }

	work, _ := publishWorkForDownloadTest(t, env.ts.URL, "missing-dir-board", "note.md", []byte("# hello"))
	downloadURL := "/api/v1/works/" + work.ID + "/versions/1/download"
	revealURL := downloadURL + "/reveal"

	if _, err := env.srv.resolveWorkDownloadRoot(false); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("resolveWorkDownloadRoot(false) err = %v, want os.ErrNotExist", err)
	}
	if _, err := os.Stat(missingRoot); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("resolveWorkDownloadRoot(false) created missing directory: stat err=%v", err)
	}

	var revealed []string
	env.srv.osHooks.revealFile = func(path string) error {
		revealed = append(revealed, path)
		return nil
	}
	rec := doLocalRequest(t, env.handler, http.MethodPost, revealURL, `{"index":0}`,
		map[string]string{"Content-Type": "application/json"})
	if rec.Code != http.StatusNotFound {
		t.Fatalf("reveal when Downloads missing: expected 404, got %d body=%s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(missingRoot); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("reveal created missing directory: stat err=%v", err)
	}

	savedPath, idx := decodeWorkDownloadResponse(t, doLocalRequest(t, env.handler, http.MethodPost, downloadURL, "", nil))
	if idx != 0 {
		t.Fatalf("expected index 0, got %d", idx)
	}
	root, err := resolveWithinRoot(missingRoot, missingRoot)
	if err != nil {
		t.Fatalf("downloads dir not created: %v", err)
	}
	if !procutil.SamePath(savedPath, filepath.Join(root, "note.md")) {
		t.Fatalf("savedPath = %q, want %q", savedPath, filepath.Join(root, "note.md"))
	}
	if got, err := os.ReadFile(savedPath); err != nil || string(got) != "# hello" {
		t.Fatalf("saved content = %q err=%v", string(got), err)
	}

	rec = doLocalRequest(t, env.handler, http.MethodPost, revealURL, `{"index":0}`,
		map[string]string{"Content-Type": "application/json"})
	if rec.Code != http.StatusOK {
		t.Fatalf("reveal after download: expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}
	if len(revealed) != 1 || !procutil.SamePath(revealed[0], savedPath) {
		t.Fatalf("revealed = %+v, want [%q]", revealed, savedPath)
	}
}

func TestUserHomeDownloadsDirPrefersClowderHostHome(t *testing.T) {
	hostHome := filepath.Join(t.TempDir(), "host-home")
	t.Setenv(procutil.HostHomeEnv, hostHome)

	got, err := userHomeDownloadsDir()
	if err != nil {
		t.Fatalf("userHomeDownloadsDir() err = %v", err)
	}
	want := filepath.Join(hostHome, "Downloads")
	if !procutil.SamePath(got, want) {
		t.Fatalf("userHomeDownloadsDir() = %q, want %q", got, want)
	}

	t.Setenv(procutil.HostHomeEnv, "")
	otherHome := filepath.Join(t.TempDir(), "user-home")
	t.Setenv("HOME", otherHome)
	t.Setenv("USERPROFILE", otherHome)
	got, err = userHomeDownloadsDir()
	if err != nil {
		t.Fatalf("userHomeDownloadsDir() without host env err = %v", err)
	}
	want = filepath.Join(otherHome, "Downloads")
	if !procutil.SamePath(got, want) {
		t.Fatalf("userHomeDownloadsDir() without host env = %q, want %q", got, want)
	}
}

// publishGalleryForDownloadTest uploads the shared three-member gallery fixture (png/gif/webp)
// and returns the created work/version plus its immutable snapshot root.
func publishGalleryForDownloadTest(t *testing.T, env *workDownloadTestEnv, slug string) (store.Work, store.WorkVersion) {
	t.Helper()
	resp := uploadMultipartGallery(t, env.ts.URL, "gallery=1", map[string]string{
		"slug": slug, "title": slug, "silent": "1",
	}, galleryThree())
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("publish gallery %s status=%d body=%s", slug, resp.StatusCode, string(b))
	}
	var pub workPublication
	if err := json.NewDecoder(resp.Body).Decode(&pub); err != nil {
		t.Fatalf("decode gallery publish: %v", err)
	}
	return pub.Work, pub.Version
}

func TestWorkDownloadGalleryItemAndBundleZip(t *testing.T) {
	t.Parallel()
	env := newWorkDownloadTestEnv(t)
	work, ver := publishGalleryForDownloadTest(t, env, "gallery-dl")
	downloadURL := "/api/v1/works/" + work.ID + "/versions/1/download"

	// ?item=N saves the N-th gallery member under its own file name.
	rec := doLocalRequest(t, env.handler, http.MethodPost, downloadURL+"?item=2", "", nil)
	itemPath, itemIdx := decodeWorkDownloadResponse(t, rec)
	if itemIdx != 0 || filepath.Base(itemPath) != "anim.gif" {
		t.Fatalf("item download path=%q index=%d", itemPath, itemIdx)
	}
	if got, err := os.ReadFile(itemPath); err != nil || !bytes.Equal(got, gifBytes("anim-2")) {
		t.Fatalf("item content mismatch: %q err=%v", string(got), err)
	}

	// A second item download deduplicates the file name instead of overwriting.
	rec = doLocalRequest(t, env.handler, http.MethodPost, downloadURL+"?item=2", "", nil)
	dupPath, dupIdx := decodeWorkDownloadResponse(t, rec)
	if dupIdx != 1 || filepath.Base(dupPath) != "anim (1).gif" {
		t.Fatalf("duplicate item download path=%q index=%d", dupPath, dupIdx)
	}

	// ?bundle=zip saves the whole gallery archive whose members match the snapshots byte-for-byte.
	rec = doLocalRequest(t, env.handler, http.MethodPost, downloadURL+"?bundle=zip", "", nil)
	zipPath, zipIdx := decodeWorkDownloadResponse(t, rec)
	if zipIdx != 0 || filepath.Base(zipPath) != "cover.zip" {
		t.Fatalf("bundle download path=%q index=%d", zipPath, zipIdx)
	}
	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		t.Fatalf("open downloaded zip: %v", err)
	}
	defer zr.Close()
	if len(zr.File) != len(ver.Items) {
		t.Fatalf("zip members=%d want %d", len(zr.File), len(ver.Items))
	}
	for i, member := range zr.File {
		rc, err := member.Open()
		if err != nil {
			t.Fatalf("open zip member %d: %v", i, err)
		}
		got, readErr := io.ReadAll(rc)
		_ = rc.Close()
		want, srcErr := os.ReadFile(filepath.Join(env.worksRoot, work.ID, "v1", galleryItemFileName(i, ver.Items[i].Name)))
		if readErr != nil || srcErr != nil || !bytes.Equal(got, want) {
			t.Fatalf("zip member %d mismatch readErr=%v srcErr=%v", i, readErr, srcErr)
		}
	}

	// Selectors reject malformed combinations and out-of-range indexes before touching disk.
	for _, query := range []string{"?item=0", "?item=4", "?item=-1", "?item=abc", "?bundle=zip&item=1", "?bundle=rarb"} {
		rec := doLocalRequest(t, env.handler, http.MethodPost, downloadURL+query, "", nil)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s: expected 400, got %d body=%s", query, rec.Code, rec.Body.String())
		}
	}
	// Single-file versions keep rejecting item/bundle selectors beyond their single member.
	plain, _ := publishWorkForDownloadTest(t, env.ts.URL, "plain-dl", "plain.html", []byte("<h1>plain</h1>"))
	plainURL := "/api/v1/works/" + plain.ID + "/versions/1/download"
	for _, query := range []string{"?item=2", "?item=0", "?bundle=zip"} {
		rec := doLocalRequest(t, env.handler, http.MethodPost, plainURL+query, "", nil)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("plain %s: expected 400, got %d body=%s", query, rec.Code, rec.Body.String())
		}
	}
	// Single-file ?item=1 maps to the source file.
	rec = doLocalRequest(t, env.handler, http.MethodPost, plainURL+"?item=1", "", nil)
	singlePath, _ := decodeWorkDownloadResponse(t, rec)
	if filepath.Base(singlePath) != "plain.html" {
		t.Fatalf("plain item=1 path=%q", singlePath)
	}
}

func TestWorkDownloadGalleryRevealSelectors(t *testing.T) {
	t.Parallel()
	env := newWorkDownloadTestEnv(t)
	work, _ := publishGalleryForDownloadTest(t, env, "gallery-reveal")
	downloadURL := "/api/v1/works/" + work.ID + "/versions/1/download"
	revealURL := downloadURL + "/reveal"

	coverPath, _ := decodeWorkDownloadResponse(t, doLocalRequest(t, env.handler, http.MethodPost, downloadURL, "", nil))
	itemPath, _ := decodeWorkDownloadResponse(t, doLocalRequest(t, env.handler, http.MethodPost, downloadURL+"?item=3", "", nil))
	zipPath, _ := decodeWorkDownloadResponse(t, doLocalRequest(t, env.handler, http.MethodPost, downloadURL+"?bundle=zip", "", nil))

	var revealed []string
	env.srv.osHooks.revealFile = func(path string) error {
		revealed = append(revealed, path)
		return nil
	}
	post := func(body string) *httptest.ResponseRecorder {
		return doLocalRequest(t, env.handler, http.MethodPost, revealURL, body,
			map[string]string{"Content-Type": "application/json"})
	}
	for _, tc := range []struct {
		body string
		want string
	}{
		{`{"item":3}`, itemPath},
		{`{"bundle":"zip"}`, zipPath},
	} {
		revealed = nil
		rec := post(tc.body)
		if rec.Code != http.StatusOK {
			t.Fatalf("reveal %s: got %d body=%s", tc.body, rec.Code, rec.Body.String())
		}
		if len(revealed) != 1 || !procutil.SamePath(revealed[0], tc.want) {
			t.Fatalf("reveal %s -> %+v, want [%q]", tc.body, revealed, tc.want)
		}
	}
	// Default gallery reveal targets the cover, exactly matching the default download.
	revealed = nil
	if rec := post(`{"index":0}`); rec.Code != http.StatusOK {
		t.Fatalf("default reveal: got %d body=%s", rec.Code, rec.Body.String())
	} else if len(revealed) != 1 || !procutil.SamePath(revealed[0], coverPath) {
		t.Fatalf("default reveal -> %+v, want [%q]", revealed, coverPath)
	}
	// Selector combinations and out-of-range indexes are rejected without invoking the OS.
	revealed = nil
	for _, body := range []string{
		`{"bundle":"zip","item":1}`, `{"item":0}`, `{"item":4}`, `{"item":-1}`,
		`{"bundle":"rar"}`, `{"index":-1}`,
	} {
		if rec := post(body); rec.Code != http.StatusBadRequest {
			t.Fatalf("reveal %s: expected 400, got %d body=%s", body, rec.Code, rec.Body.String())
		}
	}
	if len(revealed) != 0 {
		t.Fatalf("rejected reveals invoked OS reveal: %+v", revealed)
	}
}

func TestWorkDownloadGalleryZipFailureLeavesNoPartialFile(t *testing.T) {
	t.Parallel()
	env := newWorkDownloadTestEnv(t)
	work, ver := publishGalleryForDownloadTest(t, env, "gallery-broken")
	// Truncate a member snapshot so the ZIP stream aborts mid-write after headers/members.
	member := filepath.Join(env.worksRoot, work.ID, "v1", galleryItemFileName(1, ver.Items[1].Name))
	if err := os.WriteFile(member, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	rec := doLocalRequest(t, env.handler, http.MethodPost,
		"/api/v1/works/"+work.ID+"/versions/1/download?bundle=zip", "", nil)
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 for truncated member, got %d body=%s", rec.Code, rec.Body.String())
	}
	entries, err := os.ReadDir(env.downloads)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("read downloads: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("failed bundle download left files behind: %+v", entries)
	}
}

func TestWorkDownloadGalleryRejectsNonLoopback(t *testing.T) {
	t.Parallel()
	env := newWorkDownloadTestEnv(t)
	work, _ := publishGalleryForDownloadTest(t, env, "gallery-sec")
	base := "/api/v1/works/" + work.ID + "/versions/1/download"
	for _, target := range []string{base + "?bundle=zip", base + "?item=1", base + "/reveal"} {
		req := httptest.NewRequest(http.MethodPost, target, strings.NewReader(`{"index":0}`))
		req.RemoteAddr = "192.168.1.50:4567"
		req.Host = "127.0.0.1:3030"
		rec := httptest.NewRecorder()
		env.handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("%s: expected 403, got %d body=%s", target, rec.Code, rec.Body.String())
		}
	}
	if entries, err := os.ReadDir(env.downloads); err == nil && len(entries) != 0 {
		t.Fatalf("forbidden gallery requests wrote files: %+v", entries)
	}
}

// TestWorkDownloadGalleryDefaultSelectorsSymmetric proves /download and /download/reveal share
// the same default: the cover (first gallery member). Downloading with no parameters must make
// a no-parameter reveal find that exact file, never a ZIP.
func TestWorkDownloadGalleryDefaultSelectorsSymmetric(t *testing.T) {
	t.Parallel()
	env := newWorkDownloadTestEnv(t)
	work, _ := publishGalleryForDownloadTest(t, env, "gallery-default")
	downloadURL := "/api/v1/works/" + work.ID + "/versions/1/download"

	var revealed []string
	env.srv.osHooks.revealFile = func(path string) error {
		revealed = append(revealed, path)
		return nil
	}

	// Default download saves the cover under its own file name.
	coverPath, _ := decodeWorkDownloadResponse(t, doLocalRequest(t, env.handler, http.MethodPost, downloadURL, "", nil))
	if filepath.Base(coverPath) != "cover.png" {
		t.Fatalf("default download saved %q, want cover.png", coverPath)
	}
	// Default reveal targets that same cover.
	rec := doLocalRequest(t, env.handler, http.MethodPost, downloadURL+"/reveal", `{"index":0}`,
		map[string]string{"Content-Type": "application/json"})
	if rec.Code != http.StatusOK {
		t.Fatalf("default reveal after default download: %d body=%s", rec.Code, rec.Body.String())
	}
	if len(revealed) != 1 || !procutil.SamePath(revealed[0], coverPath) {
		t.Fatalf("default reveal -> %+v, want [%q]", revealed, coverPath)
	}

	// Explicit bundle=zip downloads the archive; bundle reveal then targets the ZIP.
	revealed = nil
	zipPath, _ := decodeWorkDownloadResponse(t, doLocalRequest(t, env.handler, http.MethodPost, downloadURL+"?bundle=zip", "", nil))
	rec = doLocalRequest(t, env.handler, http.MethodPost, downloadURL+"/reveal", `{"bundle":"zip"}`,
		map[string]string{"Content-Type": "application/json"})
	if rec.Code != http.StatusOK || len(revealed) != 1 || !procutil.SamePath(revealed[0], zipPath) {
		t.Fatalf("bundle reveal -> code=%d paths=%+v want [%q]", rec.Code, revealed, zipPath)
	}
}

// TestWorkDownloadGalleryTruncatedItemRejected proves a truncated gallery member never lands
// on disk as a zero-byte success: the request fails and no partial file remains.
func TestWorkDownloadGalleryTruncatedItemRejected(t *testing.T) {
	t.Parallel()
	env := newWorkDownloadTestEnv(t)
	work, ver := publishGalleryForDownloadTest(t, env, "gallery-trunc")
	member2 := filepath.Join(env.worksRoot, work.ID, "v1", galleryItemFileName(1, ver.Items[1].Name))
	if err := os.Truncate(member2, 0); err != nil {
		t.Fatal(err)
	}
	rec := doLocalRequest(t, env.handler, http.MethodPost, "/api/v1/works/"+work.ID+"/versions/1/download?item=2", "", nil)
	if rec.Code == http.StatusOK {
		t.Fatalf("truncated item download returned 200 body=%s", rec.Body.String())
	}
	entries, err := os.ReadDir(env.downloads)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("read downloads: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("truncated item download left files behind: %+v", entries)
	}
}

// TestWorkDownloadGalleryItemSurvivesMissingCover proves selecting a later member resolves only
// its own snapshot; deleting the cover must still let a good member be downloaded.
func TestWorkDownloadGalleryItemSurvivesMissingCover(t *testing.T) {
	t.Parallel()
	env := newWorkDownloadTestEnv(t)
	work, ver := publishGalleryForDownloadTest(t, env, "gallery-nocover")
	cover := filepath.Join(env.worksRoot, work.ID, "v1", galleryItemFileName(0, ver.Items[0].Name))
	if err := os.Remove(cover); err != nil {
		t.Fatal(err)
	}
	itemPath, _ := decodeWorkDownloadResponse(t, doLocalRequest(t, env.handler, http.MethodPost,
		"/api/v1/works/"+work.ID+"/versions/1/download?item=3", "", nil))
	got, err := os.ReadFile(itemPath)
	want, wantErr := os.ReadFile(filepath.Join(env.worksRoot, work.ID, "v1", galleryItemFileName(2, ver.Items[2].Name)))
	if err != nil || wantErr != nil || !bytes.Equal(got, want) || len(got) == 0 {
		t.Fatalf("item=3 download with missing cover: gotErr=%v wantErr=%v len=%d", err, wantErr, len(got))
	}
}

// TestWorkDownloadSingleFileTruncatedRejected proves the length check is not limited to gallery
// members: a single-file snapshot truncated to zero bytes is rejected with 500 and leaves no
// partial file in Downloads for both the default and explicit item=1 downloads.
func TestWorkDownloadSingleFileTruncatedRejected(t *testing.T) {
	t.Parallel()
	env := newWorkDownloadTestEnv(t)
	content := []byte("solo14bytes!!!\n")
	work, ver := publishWorkForDownloadTest(t, env.ts.URL, "solo-trunc", "solo.png", content)
	if ver.SizeBytes != int64(len(content)) {
		t.Fatalf("published single-file size=%d want %d", ver.SizeBytes, len(content))
	}
	stored, err := env.store.GetWorkVersion(context.Background(), work.ID, ver.Version)
	if err != nil {
		t.Fatalf("load stored version: %v", err)
	}
	snapshot, err := procutil.ResolveWithinRoot(env.worksRoot, stored.StorageRelPath, procutil.ResolveRootOptions{RequireExisting: true})
	if err != nil {
		t.Fatalf("resolve single-file snapshot: %v", err)
	}
	if err := os.Truncate(snapshot, 0); err != nil {
		t.Fatal(err)
	}
	for _, query := range []string{"", "?item=1"} {
		rec := doLocalRequest(t, env.handler, http.MethodPost,
			"/api/v1/works/"+work.ID+"/versions/1/download"+query, "", nil)
		if rec.Code != http.StatusInternalServerError {
			t.Fatalf("truncated single-file download %q: status=%d want 500 body=%s", query, rec.Code, rec.Body.String())
		}
		entries, err := os.ReadDir(env.downloads)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("read downloads: %v", err)
		}
		if len(entries) != 0 {
			t.Fatalf("truncated single-file download %q left files behind: %+v", query, entries)
		}
	}
}
