package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestResolveDroppedFilesEndpointAndAccessControl(t *testing.T) {
	t.Parallel()
	fn := &fakeNotifier{perm: permGranted}
	b, err := startDesktopBridge("http://127.0.0.1:3030", fn, nil)
	if err != nil {
		t.Fatalf("startDesktopBridge: %v", err)
	}
	defer b.Close()

	dir := t.TempDir()
	imgPath := filepath.Join(dir, "答题.png")
	pngBytes := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0, 0, 0, 0}
	if err := os.WriteFile(imgPath, pngBytes, 0o600); err != nil {
		t.Fatalf("write png: %v", err)
	}
	subDir := filepath.Join(dir, "folder")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	missingPath := filepath.Join(dir, "missing.png")
	// Same layout as the macOS floating screenshot thumbnail.
	shotPath := filepath.Join(dir, "TemporaryItems", "NSIRD_screencaptureui_0ALt3C", "截屏.png")
	if err := os.MkdirAll(filepath.Dir(shotPath), 0o700); err != nil {
		t.Fatalf("mkdir screenshot dir: %v", err)
	}
	if err := os.WriteFile(shotPath, pngBytes, 0o600); err != nil {
		t.Fatalf("write screenshot: %v", err)
	}

	postDropped := func(body any, withAuth bool) *http.Response {
		t.Helper()
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		req, err := http.NewRequest(http.MethodPost, b.baseURL+"/dropped-files", bytes.NewReader(raw))
		if err != nil {
			t.Fatalf("new req: %v", err)
		}
		req.Header.Set("Content-Type", "application/json")
		if withAuth {
			req.Header.Set("X-Clowder-Desktop-Token", b.token)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST /dropped-files: %v", err)
		}
		return resp
	}

	// Unauthenticated POST -> 401.
	resp := postDropped(map[string]any{"paths": []string{imgPath}, "target": "chat"}, false)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %d", resp.StatusCode)
	}

	// Authenticated POST deduplicates, skips missing/UNC paths, stats dir vs file, and grants readToken only for regular files.
	resp = postDropped(map[string]any{
		"paths":    []string{imgPath, subDir, imgPath, missingPath, `\\server\share\x.png`, shotPath},
		"target":   "chat",
		"targetId": "chat-pane",
	}, true)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("expected 200, got %d: %s", resp.StatusCode, string(body))
	}
	var got desktopFilesDroppedEvent
	if err := json.NewDecoder(resp.Body).Decode(&got); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if got.Target != "chat" || got.TargetID != "chat-pane" {
		t.Fatalf("unexpected target metadata: %+v", got)
	}
	if len(got.Items) != 3 {
		t.Fatalf("expected 3 items (file + dir + screenshot), got %+v", got.Items)
	}
	if got.Items[0].Transient || got.Items[1].Transient || isTransientDropPath("/tmp/TemporaryItems/NSIRD_notes.txt") {
		t.Fatalf("ordinary paths must stay path references: %+v", got.Items[:2])
	}
	if shot := got.Items[2]; shot.Path != shotPath || !shot.Transient || shot.ReadToken == "" {
		t.Fatalf("screenshot thumbnail must be transient and readable via token: %+v", shot)
	}
	if got.Items[0].Path != imgPath || got.Items[0].Name != "答题.png" || got.Items[0].IsDir || got.Items[0].Size != int64(len(pngBytes)) || got.Items[0].ReadToken == "" {
		t.Fatalf("unexpected file item: %+v", got.Items[0])
	}
	if got.Items[1].Path != subDir || !got.Items[1].IsDir || got.Items[1].ReadToken != "" {
		t.Fatalf("unexpected dir item: %+v", got.Items[1])
	}

	// Returned readToken can fetch the exact bytes via GET /dropped-file/{token}.
	req, _ := http.NewRequest(http.MethodGet, b.baseURL+"/dropped-file/"+got.Items[0].ReadToken, nil)
	req.Header.Set("X-Clowder-Desktop-Token", b.token)
	fileResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET /dropped-file: %v", err)
	}
	body, _ := io.ReadAll(fileResp.Body)
	_ = fileResp.Body.Close()
	if fileResp.StatusCode != http.StatusOK || !bytes.Equal(body, pngBytes) {
		t.Fatalf("GET /dropped-file mismatch: status=%d body=%x", fileResp.StatusCode, body)
	}
}

func TestDroppedFileBridgeTokensAndAccessControl(t *testing.T) {
	t.Parallel()
	fn := &fakeNotifier{perm: permGranted}
	b, err := startDesktopBridge("http://127.0.0.1:3030", fn, nil)
	if err != nil {
		t.Fatalf("startDesktopBridge: %v", err)
	}
	defer b.Close()

	dir := t.TempDir()
	imgPath := filepath.Join(dir, "shot.png")
	// Minimal valid PNG header so MIME detection returns image/png.
	pngBytes := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0, 0, 0, 0}
	if err := os.WriteFile(imgPath, pngBytes, 0o600); err != nil {
		t.Fatalf("write png: %v", err)
	}
	subDir := filepath.Join(dir, "folder")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}

	ev := desktopFilesDroppedEvent{
		Items: []desktopDroppedPathItem{
			{Path: imgPath, Name: "shot.png", IsDir: false},
			{Path: subDir, Name: "folder", IsDir: true},
		},
	}
	ev = b.attachDroppedFileTokens(ev)

	if ev.Items[0].ReadToken == "" {
		t.Fatal("expected non-empty ReadToken for dropped regular file")
	}
	if ev.Items[1].ReadToken != "" {
		t.Fatalf("expected empty ReadToken for dropped directory, got %q", ev.Items[1].ReadToken)
	}

	// 1. Missing desktop bridge auth token -> 401.
	resp, err := http.Get(b.baseURL + "/dropped-file/" + ev.Items[0].ReadToken)
	if err != nil {
		t.Fatalf("unauth GET: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without desktop token, got %d", resp.StatusCode)
	}

	// 2. Valid token -> 200 with exact bytes and image/png content type.
	req, _ := http.NewRequest(http.MethodGet, b.baseURL+"/dropped-file/"+ev.Items[0].ReadToken, nil)
	req.Header.Set("X-Clowder-Desktop-Token", b.token)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("auth GET: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 with valid token, got %d: %s", resp.StatusCode, string(body))
	}
	if !bytes.Equal(body, pngBytes) {
		t.Fatalf("returned bytes mismatch: got %x want %x", body, pngBytes)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "image/png") {
		t.Fatalf("expected image/png Content-Type, got %q", ct)
	}

	// 3. Unknown token -> 404.
	req, _ = http.NewRequest(http.MethodGet, b.baseURL+"/dropped-file/does-not-exist", nil)
	req.Header.Set("X-Clowder-Desktop-Token", b.token)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("unknown token GET: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown token, got %d", resp.StatusCode)
	}

	// 4. Removing underlying file fails closed with 404.
	if err := os.Remove(imgPath); err != nil {
		t.Fatalf("remove png: %v", err)
	}
	req, _ = http.NewRequest(http.MethodGet, b.baseURL+"/dropped-file/"+ev.Items[0].ReadToken, nil)
	req.Header.Set("X-Clowder-Desktop-Token", b.token)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("deleted file GET: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 after underlying file removed, got %d", resp.StatusCode)
	}
}
