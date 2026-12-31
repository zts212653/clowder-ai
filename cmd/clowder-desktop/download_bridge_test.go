package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestWailsDownloadControllerSaveFromBackendExplicitName(t *testing.T) {
	t.Parallel()
	const payload = "<html><body><h1>PPT</h1></body></html>"
	backendHits := 0
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		backendHits++
		if r.URL.RequestURI() != "/api/v1/groups/grp-1/files/file-1?download=1" {
			t.Errorf("unexpected backend request URI: %q", r.URL.RequestURI())
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		_, _ = w.Write([]byte(payload))
	}))
	defer backend.Close()

	destDir := t.TempDir()
	destPath := filepath.Join(destDir, "周五直播终版大屏PPT.html")
	// Pre-create an existing file to verify atomic overwrite semantics.
	if err := os.WriteFile(destPath, []byte("stale"), 0o644); err != nil {
		t.Fatalf("seed existing file: %v", err)
	}

	var gotSuggested, gotInitDir, revealedPath string
	ctrl := newWailsDownloadController(nil, nil, func() string { return backend.URL })
	ctrl.defaultDir = func() string { return destDir }
	ctrl.pickSave = func(suggestedName, initialDir string) (string, bool, error) {
		gotSuggested = suggestedName
		gotInitDir = initialDir
		return destPath, false, nil
	}
	ctrl.revealPath = func(absPath string) error {
		revealedPath = absPath
		return nil
	}

	res, code, err := ctrl.SaveFromBackend(
		context.Background(),
		"/api/v1/groups/grp-1/files/file-1?download=1",
		"周五直播终版大屏PPT.html",
	)
	if err != nil || code != http.StatusOK {
		t.Fatalf("SaveFromBackend failed: code=%d err=%v", code, err)
	}
	if !res.Saved || res.Cancelled {
		t.Fatalf("expected saved result, got %+v", res)
	}
	if backendHits != 1 {
		t.Fatalf("expected 1 backend request, got %d", backendHits)
	}
	if gotSuggested != "周五直播终版大屏PPT.html" || gotInitDir != destDir {
		t.Fatalf("unexpected dialog args: suggested=%q dir=%q", gotSuggested, gotInitDir)
	}
	if res.Path != destPath || res.FileName != "周五直播终版大屏PPT.html" || res.Bytes != int64(len(payload)) {
		t.Fatalf("unexpected save metadata: %+v", res)
	}
	if res.RevealToken == "" {
		t.Fatalf("expected non-empty reveal token")
	}
	gotBytes, err := os.ReadFile(destPath)
	if err != nil || string(gotBytes) != payload {
		t.Fatalf("written file mismatch: err=%v got=%q", err, string(gotBytes))
	}

	gotReveal, rCode, rErr := ctrl.Reveal(res.RevealToken)
	if rErr != nil || rCode != http.StatusOK || gotReveal != destPath || revealedPath != destPath {
		t.Fatalf("Reveal failed: code=%d err=%v path=%q revealed=%q", rCode, rErr, gotReveal, revealedPath)
	}
	if _, badCode, badErr := ctrl.Reveal("unknown-token"); badErr == nil || badCode != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown reveal token, got code=%d err=%v", badCode, badErr)
	}
}

func TestWailsDownloadControllerSaveFromBackendInfersContentDispositionName(t *testing.T) {
	t.Parallel()
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename*=UTF-8''%s", url.PathEscape("统计报表-2026.csv")))
		_, _ = w.Write([]byte("a,b\n1,2\n"))
	}))
	defer backend.Close()

	destDir := t.TempDir()
	destPath := filepath.Join(destDir, "统计报表-2026.csv")
	var pickedName string
	ctrl := newWailsDownloadController(nil, nil, func() string { return backend.URL })
	ctrl.defaultDir = func() string { return destDir }
	ctrl.pickSave = func(suggestedName, _ string) (string, bool, error) {
		pickedName = suggestedName
		return destPath, false, nil
	}

	res, code, err := ctrl.SaveFromBackend(context.Background(), "/api/v1/usage/requests.csv?days=7", "")
	if err != nil || code != http.StatusOK || !res.Saved {
		t.Fatalf("SaveFromBackend (inferred name) failed: code=%d err=%v res=%+v", code, err, res)
	}
	if pickedName != "统计报表-2026.csv" {
		t.Fatalf("expected Content-Disposition name, got %q", pickedName)
	}
	got, err := os.ReadFile(destPath)
	if err != nil || string(got) != "a,b\n1,2\n" {
		t.Fatalf("unexpected file contents: err=%v got=%q", err, string(got))
	}
}

func TestWailsDownloadControllerCancelDoesNotFetchBackend(t *testing.T) {
	t.Parallel()
	backendHits := 0
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		backendHits++
		_, _ = w.Write([]byte("should not be fetched"))
	}))
	defer backend.Close()

	ctrl := newWailsDownloadController(nil, nil, func() string { return backend.URL })
	ctrl.pickSave = func(_, _ string) (string, bool, error) {
		return "", true, nil
	}

	res, code, err := ctrl.SaveFromBackend(context.Background(), "/api/v1/topics/t1/attachments/a1?download=1", "report.pdf")
	if err != nil || code != http.StatusOK || !res.Cancelled || res.Saved {
		t.Fatalf("expected cancelled result, got code=%d err=%v res=%+v", code, err, res)
	}
	if backendHits != 0 {
		t.Fatalf("expected 0 backend hits on cancel, got %d", backendHits)
	}
}

func TestIsDialogCancelledErrCrossPlatform(t *testing.T) {
	t.Parallel()
	for _, err := range []error{
		errors.New("cancelled by user"),
		errors.New("wrapped: Cancelled By User"),
		errors.New("dialog canceled by user"),
	} {
		if !isDialogCancelledErr(err) {
			t.Errorf("expected %q to be treated as cancel", err)
		}
	}
	if isDialogCancelledErr(errors.New("permission denied")) {
		t.Errorf("unexpected cancel classification for real error")
	}
}

func TestWailsDownloadControllerRejectsUnsafePathsAndCrossOriginRedirects(t *testing.T) {
	t.Parallel()
	evil := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("evil"))
	}))
	defer evil.Close()

	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, evil.URL+"/secret", http.StatusFound)
	}))
	defer backend.Close()

	destPath := filepath.Join(t.TempDir(), "out.txt")
	ctrl := newWailsDownloadController(nil, nil, func() string { return backend.URL })
	ctrl.pickSave = func(_, _ string) (string, bool, error) { return destPath, false, nil }

	for _, badPath := range []string{
		"",
		"https://evil.com/api/v1/foo",
		"//evil.com/api/v1/foo",
		"/etc/passwd",
		"/api/v1/../../etc/passwd",
		"/api/v1/foo\nbar",
	} {
		if _, code, err := ctrl.SaveFromBackend(context.Background(), badPath, "a.txt"); err == nil || code != http.StatusBadRequest {
			t.Errorf("badPath %q: expected 400 error, got code=%d err=%v", badPath, code, err)
		}
	}

	if _, code, err := ctrl.SaveFromBackend(context.Background(), "/api/v1/groups/g/files/f?download=1", "out.txt"); err == nil || code != http.StatusBadGateway {
		t.Fatalf("expected cross-origin redirect to fail with 502, got code=%d err=%v", code, err)
	}
	if _, err := os.Stat(destPath); !os.IsNotExist(err) {
		t.Fatalf("expected no destination file after blocked redirect, stat err=%v", err)
	}
}

func TestWailsDownloadControllerReaderAndSizeLimitAndBusyGuard(t *testing.T) {
	t.Parallel()
	destDir := t.TempDir()
	destPath := filepath.Join(destDir, "diagram.svg")

	ctrl := newWailsDownloadController(nil, nil, func() string { return "http://127.0.0.1:1" })
	ctrl.maxBytes = 16
	ctrl.pickSave = func(suggestedName, _ string) (string, bool, error) {
		if suggestedName != "diagram.svg" {
			t.Errorf("unexpected suggested name %q", suggestedName)
		}
		return destPath, false, nil
	}

	// Oversized payload is rejected before prompting the dialog.
	_, code, err := ctrl.SaveFromReader(context.Background(), bytes.NewReader(bytes.Repeat([]byte("a"), 32)), "diagram.svg")
	if err == nil || code != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for oversized stream, got code=%d err=%v", code, err)
	}

	// Normal payload succeeds.
	res, code, err := ctrl.SaveFromReader(context.Background(), strings.NewReader("<svg/>"), "diagram.svg")
	if err != nil || code != http.StatusOK || !res.Saved || res.Bytes != 6 {
		t.Fatalf("SaveFromReader failed: code=%d err=%v res=%+v", code, err, res)
	}
	got, _ := os.ReadFile(destPath)
	if string(got) != "<svg/>" {
		t.Fatalf("unexpected svg bytes: %q", string(got))
	}

	// Concurrent dialog call returns 409 Conflict instead of overlapping OS sheets.
	entered := make(chan struct{})
	release := make(chan struct{})
	ctrl.pickSave = func(_, _ string) (string, bool, error) {
		close(entered)
		<-release
		return "", true, nil
	}
	doneFirst := make(chan struct{})
	go func() {
		defer close(doneFirst)
		_, _, _ = ctrl.SaveFromReader(context.Background(), strings.NewReader("ok"), "a.txt")
	}()
	<-entered
	_, busyCode, busyErr := ctrl.SaveFromReader(context.Background(), strings.NewReader("ok"), "b.txt")
	close(release)
	<-doneFirst
	if !errors.Is(busyErr, errDownloadDialogBusy) || busyCode != http.StatusConflict {
		t.Fatalf("expected 409 busy error, got code=%d err=%v", busyCode, busyErr)
	}
}

func TestSanitizeDownloadFileNameCrossPlatform(t *testing.T) {
	t.Parallel()
	cases := []struct {
		in   string
		want string
	}{
		{"周五直播终版大屏PPT.html", "周五直播终版大屏PPT.html"},
		{"../secret/../../evil.txt", "evil.txt"},
		{`a\b\c:d*e?f"g<h>i|j.png`, "c_d_e_f_g_h_i_j.png"},
		{"CON.txt", "_CON.txt"},
		{"   ", "download"},
		{"file.txt...  ", "file.txt"},
	}
	for _, tc := range cases {
		if got := sanitizeDownloadFileName(tc.in, "download"); got != tc.want {
			t.Errorf("sanitizeDownloadFileName(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestDesktopBridgeDownloadRoutesAuthAndBootstrap(t *testing.T) {
	t.Parallel()
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("hello-group-file"))
	}))
	defer backend.Close()

	br, err := startDesktopBridge(backend.URL, nil, nil)
	if err != nil {
		t.Fatalf("startDesktopBridge: %v", err)
	}
	defer br.Close()

	// WindowURL must advertise supportsDownload=true.
	winURL := br.WindowURL(backend.URL)
	if !strings.Contains(winURL, "#"+desktopBridgeHashPrefix) {
		t.Fatalf("expected desktop bridge hash in %q", winURL)
	}

	destPath := filepath.Join(t.TempDir(), "hello.txt")
	ctrl := newWailsDownloadController(nil, nil, func() string { return backend.URL })
	ctrl.pickSave = func(_, _ string) (string, bool, error) { return destPath, false, nil }
	revealed := ""
	ctrl.revealPath = func(p string) error { revealed = p; return nil }
	br.SetDownloadHandler(ctrl)

	// Unauthorized request must be rejected.
	unauthReq, _ := http.NewRequest(http.MethodPost, br.baseURL+"/download/save", strings.NewReader(`{"path":"/api/v1/groups/g/files/f","fileName":"hello.txt"}`))
	unauthReq.Header.Set("Content-Type", "application/json")
	unauthResp, err := http.DefaultClient.Do(unauthReq)
	if err != nil {
		t.Fatalf("unauth request error: %v", err)
	}
	_ = unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 unauthorized, got %d", unauthResp.StatusCode)
	}

	// Authorized JSON save + reveal roundtrip.
	saveReq, _ := http.NewRequest(http.MethodPost, br.baseURL+"/download/save", strings.NewReader(`{"path":"/api/v1/groups/g/files/f","fileName":"hello.txt"}`))
	saveReq.Header.Set("Content-Type", "application/json")
	saveReq.Header.Set(desktopBridgeTokenHdr, br.token)
	saveResp, err := http.DefaultClient.Do(saveReq)
	if err != nil {
		t.Fatalf("save request error: %v", err)
	}
	defer saveResp.Body.Close()
	if saveResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 save, got %d", saveResp.StatusCode)
	}
	var saved desktopDownloadSaveResult
	if err := json.NewDecoder(saveResp.Body).Decode(&saved); err != nil {
		t.Fatalf("decode save response: %v", err)
	}
	if !saved.Saved || saved.Path != destPath || saved.RevealToken == "" {
		t.Fatalf("unexpected saved payload: %+v", saved)
	}

	revBody, _ := json.Marshal(map[string]string{"token": saved.RevealToken})
	revReq, _ := http.NewRequest(http.MethodPost, br.baseURL+"/download/reveal", bytes.NewReader(revBody))
	revReq.Header.Set("Content-Type", "application/json")
	revReq.Header.Set(desktopBridgeTokenHdr, br.token)
	revResp, err := http.DefaultClient.Do(revReq)
	if err != nil {
		t.Fatalf("reveal request error: %v", err)
	}
	_ = revResp.Body.Close()
	if revResp.StatusCode != http.StatusOK || revealed != destPath {
		t.Fatalf("expected reveal 200 for %q, got status=%d revealed=%q", destPath, revResp.StatusCode, revealed)
	}
}
