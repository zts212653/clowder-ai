package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestClipboardPathsAndPickFilesEndpoints(t *testing.T) {
	t.Parallel()
	srv, _ := setupIngressTestServer(t)

	root := t.TempDir()
	bigFile := filepath.Join(root, "屏幕 录制 2026.mp4")
	if err := os.WriteFile(bigFile, []byte("fake video payload"), 0o600); err != nil {
		t.Fatal(err)
	}
	subDir := filepath.Join(root, "Obsidian 笔记")
	if err := os.MkdirAll(subDir, 0o700); err != nil {
		t.Fatal(err)
	}
	missing := filepath.Join(root, "does-not-exist.parquet")

	srv.osHooks.readClipboardPaths = func(_ context.Context) ([]string, error) {
		return []string{bigFile, subDir, bigFile, missing, ""}, nil
	}

	// 1. Loopback clipboard read returns verified existing files & folders, deduplicated.
	req := httptest.NewRequest(http.MethodGet, "/api/v1/fs/clipboard-paths", nil)
	req.Host = "127.0.0.1:3030"
	req.RemoteAddr = "127.0.0.1:54321"
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var clipResp struct {
		Paths       []LocalPathItem `json:"paths"`
		Unsupported bool            `json:"unsupported"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&clipResp); err != nil {
		t.Fatalf("decode clipboard response: %v", err)
	}
	if clipResp.Unsupported {
		t.Fatalf("expected loopback clipboard to be supported")
	}
	if len(clipResp.Paths) != 2 {
		t.Fatalf("expected 2 existing unique items, got %+v", clipResp.Paths)
	}
	if clipResp.Paths[0].Path != bigFile || clipResp.Paths[0].IsDir || clipResp.Paths[0].Size != int64(len("fake video payload")) {
		t.Fatalf("unexpected file item: %+v", clipResp.Paths[0])
	}
	if clipResp.Paths[1].Path != subDir || !clipResp.Paths[1].IsDir || clipResp.Paths[1].Size != 0 {
		t.Fatalf("unexpected dir item: %+v", clipResp.Paths[1])
	}

	// 2. Non-loopback client must never read host clipboard.
	calledRemote := false
	srv.osHooks.readClipboardPaths = func(_ context.Context) ([]string, error) {
		calledRemote = true
		return []string{bigFile}, nil
	}
	remoteReq := httptest.NewRequest(http.MethodGet, "/api/v1/fs/clipboard-paths", nil)
	remoteReq.RemoteAddr = "192.168.1.55:44444"
	remoteRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(remoteRec, remoteReq)
	if calledRemote {
		t.Fatalf("remote request must not invoke host clipboard reader")
	}
	var remoteResp struct {
		Paths       []LocalPathItem `json:"paths"`
		Unsupported bool            `json:"unsupported"`
	}
	if err := json.NewDecoder(remoteRec.Body).Decode(&remoteResp); err != nil {
		t.Fatalf("decode remote response: %v", err)
	}
	if !remoteResp.Unsupported || len(remoteResp.Paths) != 0 {
		t.Fatalf("expected unsupported + empty paths for remote client, got %+v", remoteResp)
	}

	// 3. Pick files: picked, canceled, unsupported, remote blocked.
	srv.osHooks.pickFiles = func(_ context.Context) ([]string, error) {
		return []string{bigFile, subDir}, nil
	}
	pickReq := httptest.NewRequest(http.MethodPost, "/api/v1/fs/pick-files", nil)
	pickReq.Host = "127.0.0.1:3030"
	pickReq.RemoteAddr = "127.0.0.1:54321"
	pickRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(pickRec, pickReq)
	if pickRec.Code != http.StatusOK {
		t.Fatalf("pick-files expected 200, got %d: %s", pickRec.Code, pickRec.Body.String())
	}
	var pickResp struct {
		Paths []LocalPathItem `json:"paths"`
	}
	if err := json.NewDecoder(pickRec.Body).Decode(&pickResp); err != nil {
		t.Fatalf("decode pick-files response: %v", err)
	}
	if len(pickResp.Paths) != 2 || pickResp.Paths[0].Path != bigFile {
		t.Fatalf("unexpected picked items: %+v", pickResp.Paths)
	}

	srv.osHooks.pickFiles = func(_ context.Context) ([]string, error) { return nil, errLocalPickerCanceled }
	cancelReq := httptest.NewRequest(http.MethodPost, "/api/v1/fs/pick-files", nil)
	cancelReq.Host = "127.0.0.1:3030"
	cancelReq.RemoteAddr = "127.0.0.1:54321"
	cancelRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(cancelRec, cancelReq)
	var cancelResp map[string]any
	_ = json.NewDecoder(cancelRec.Body).Decode(&cancelResp)
	if cancelResp["canceled"] != true {
		t.Fatalf("expected canceled=true, got %#v", cancelResp)
	}

	srv.osHooks.pickFiles = func(_ context.Context) ([]string, error) { return nil, errLocalPickerUnsupported }
	unsupReq := httptest.NewRequest(http.MethodPost, "/api/v1/fs/pick-files", nil)
	unsupReq.Host = "127.0.0.1:3030"
	unsupReq.RemoteAddr = "127.0.0.1:54321"
	unsupRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(unsupRec, unsupReq)
	var unsupResp map[string]any
	_ = json.NewDecoder(unsupRec.Body).Decode(&unsupResp)
	if unsupResp["unsupported"] != true {
		t.Fatalf("expected unsupported=true, got %#v", unsupResp)
	}

	remotePickCalled := false
	srv.osHooks.pickFiles = func(_ context.Context) ([]string, error) {
		remotePickCalled = true
		return []string{bigFile}, nil
	}
	remotePickReq := httptest.NewRequest(http.MethodPost, "/api/v1/fs/pick-files", nil)
	remotePickReq.RemoteAddr = "10.0.0.9:55555"
	remotePickRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(remotePickRec, remotePickReq)
	if remotePickCalled {
		t.Fatalf("remote pick-files must not invoke native picker")
	}
}

func TestParseFileURIListAndWindowsScripts(t *testing.T) {
	t.Parallel()
	raw := "# comment line\nfile:///home/alice/my%20video.mp4\r\nfile://localhost/tmp/%E7%AC%94%E8%AE%B0.md\nfile://C:/Users/alice/doc.md\nfile:///C:/Users/alice/doc2.md\nhttps://example.com/skip\nfile://remotehost/share/skip\nfile://localhost/\\\\192.0.2.1\\share\n"
	got := parseFileURIList(raw)
	if len(got) != 4 ||
		got[0] != "/home/alice/my video.mp4" ||
		got[1] != "/tmp/笔记.md" ||
		got[2] != "C:/Users/alice/doc.md" ||
		got[3] != "C:/Users/alice/doc2.md" {
		t.Fatalf("unexpected parsed URI list: %#v", got)
	}

	clipPS := windowsClipboardPathsScript()
	if !strings.Contains(clipPS, "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8") {
		t.Fatalf("Windows clipboard script must force UTF-8 output encoding: %s", clipPS)
	}
	pickPS := windowsFilePickerScript()
	if !strings.Contains(pickPS, "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8") {
		t.Fatalf("Windows file picker script must force UTF-8 output encoding: %s", pickPS)
	}
	if !strings.Contains(pickPS, "$owner.TopMost = $true") {
		t.Fatalf("Windows file picker script must attach TopMost owner form: %s", pickPS)
	}
	if !strings.Contains(pickPS, "$f.Multiselect = $true") {
		t.Fatalf("Windows file picker script must allow multi-select: %s", pickPS)
	}
}
