package main

import (
	"bytes"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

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
