package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func skipIfWindowsSymlinkPrivilegeErr(t *testing.T, err error) {
	t.Helper()
	if err != nil && procutil.IsWindowsSymlinkPrivilegeErr(err) {
		t.Skipf("skipping Windows symlink test without SeCreateSymbolicLinkPrivilege: %v", err)
	}
}

func TestTopicVisualsAndFilePreviewEndpoints(t *testing.T) {
	t.Parallel()
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "clowder.db")
	repoDir := filepath.Join(tmp, "repo")
	outsideDir := filepath.Join(tmp, "outside")
	if err := os.MkdirAll(filepath.Join(repoDir, "pkg"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outsideDir, 0755); err != nil {
		t.Fatal(err)
	}

	sampleGo := "package pkg\n\nfunc Add(a, b int) int {\n\treturn a + b\n}\n"
	if err := os.WriteFile(filepath.Join(repoDir, "pkg", "math.go"), []byte(sampleGo), 0644); err != nil {
		t.Fatal(err)
	}
	secretFile := filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(secretFile, []byte("top-secret"), 0644); err != nil {
		t.Fatal(err)
	}
	// Symlink escape attempt inside repo pointing outside.
	escapeLinkErr := os.Symlink(secretFile, filepath.Join(repoDir, "escape.txt"))
	if escapeLinkErr != nil && !procutil.IsWindowsSymlinkPrivilegeErr(escapeLinkErr) {
		t.Fatalf("create escape.txt symlink: %v", escapeLinkErr)
	}

	// Tiny 1x1 PNG bytes.
	pngBytes := []byte{
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
		0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
		0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
		0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
		0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
		0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
		0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
		0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
		0x42, 0x60, 0x82,
	}
	if err := os.WriteFile(filepath.Join(repoDir, "shot.png"), pngBytes, 0644); err != nil {
		t.Fatal(err)
	}

	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder", dbPath)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	ctx := context.Background()
	proj, err := st.EnsureProject(ctx, "repo", repoDir)
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "Visual Test"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	// Populate topic visual scratch dir.
	visualDir, err := eng.TopicVisualDir(tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(visualDir, 0700); err != nil {
		t.Fatal(err)
	}
	htmlBody := "<!doctype html><html><body><h1>Chart</h1></body></html>"
	if err := os.WriteFile(filepath.Join(visualDir, "chart-1.html"), []byte(htmlBody), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(visualDir, "huge.html"), bytes.Repeat([]byte("a"), maxVisualHTMLBytes+10), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(visualDir, "bad.txt"), []byte("nope"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(visualDir, "thumb.png"), pngBytes, 0644); err != nil {
		t.Fatal(err)
	}

	// 1. Fetch valid HTML visual -> 200 + strict sandbox CSP.
	resp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/visuals/chart-1.html")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for chart-1.html, got %d: %s", resp.StatusCode, body)
	}
	assertWorksHTMLCSP(t, resp.Header.Get("Content-Security-Policy"))
	if string(body) != htmlBody {
		t.Fatalf("unexpected html body: %q", body)
	}

	// 2. Oversize HTML visual -> 413.
	resp, err = http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/visuals/huge.html")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for huge.html, got %d", resp.StatusCode)
	}

	// 3. Disallowed extension -> 415; dotfile -> 400.
	resp, err = http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/visuals/bad.txt")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnsupportedMediaType {
		t.Fatalf("expected 415 for bad.txt, got %d", resp.StatusCode)
	}

	resp, err = http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/visuals/.hidden.html")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for dotfile, got %d", resp.StatusCode)
	}

	// 4. Valid PNG visual -> 200 image/png.
	resp, err = http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/visuals/thumb.png")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != "image/png" {
		t.Fatalf("expected 200 image/png, got %d %q", resp.StatusCode, resp.Header.Get("Content-Type"))
	}

	// 5. File preview with relative path and line range.
	q := url.QueryEscape("pkg/math.go:3-4")
	resp, err = http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + q)
	if err != nil {
		t.Fatal(err)
	}
	var preview struct {
		RelPath    string `json:"relPath"`
		Language   string `json:"language"`
		FocusStart int    `json:"focusStart"`
		FocusEnd   int    `json:"focusEnd"`
		Content    string `json:"content"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&preview)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for file preview, got %d", resp.StatusCode)
	}
	if preview.RelPath != "pkg/math.go" || preview.Language != "go" || preview.FocusStart != 3 || preview.FocusEnd != 4 {
		t.Fatalf("unexpected file preview metadata: %+v", preview)
	}
	if !strings.Contains(preview.Content, "func Add") {
		t.Fatalf("unexpected file preview content: %q", preview.Content)
	}

	// 6. Outside-workspace absolute path, symlink pointing outside, ../ relative path,
	// outside raw image, directory preview, percent-encoded path, and project-less topic all succeed.
	resp, err = http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + url.QueryEscape(secretFile))
	if err != nil {
		t.Fatal(err)
	}
	var outPreview struct {
		Path    string `json:"path"`
		RelPath string `json:"relPath"`
		Content string `json:"content"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&outPreview)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || outPreview.Content != "top-secret" {
		t.Fatalf("expected 200 for outside file, got %d %+v", resp.StatusCode, outPreview)
	}
	if outPreview.RelPath == "secret.txt" || !strings.HasSuffix(outPreview.RelPath, "secret.txt") {
		t.Fatalf("expected full/tilde relPath for outside file (not bare basename), got %q", outPreview.RelPath)
	}

	t.Run("symlink-outside-workspace", func(t *testing.T) {
		skipIfWindowsSymlinkPrivilegeErr(t, escapeLinkErr)
		resp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + url.QueryEscape("escape.txt"))
		if err != nil {
			t.Fatal(err)
		}
		var symPreview struct {
			Content string `json:"content"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&symPreview)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK || symPreview.Content != "top-secret" {
			t.Fatalf("expected 200 for symlink pointing outside workspace, got %d %+v", resp.StatusCode, symPreview)
		}
	})

	resp, err = http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + url.QueryEscape("../outside/secret.txt"))
	if err != nil {
		t.Fatal(err)
	}
	var parentRelPreview struct {
		Content string `json:"content"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&parentRelPreview)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || parentRelPreview.Content != "top-secret" {
		t.Fatalf("expected 200 for ../ outside relative path, got %d %+v", resp.StatusCode, parentRelPreview)
	}

	// Outside-workspace raw image & directory preview & percent-encoded path.
	outsideImg := filepath.Join(outsideDir, "outside.png")
	if err := os.WriteFile(outsideImg, pngBytes, 0644); err != nil {
		t.Fatal(err)
	}
	resp, err = http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + url.QueryEscape(outsideImg) + "&raw=1")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != "image/png" {
		t.Fatalf("expected 200 image/png for outside raw image, got %d %q", resp.StatusCode, resp.Header.Get("Content-Type"))
	}

	resp, err = http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + url.QueryEscape(outsideDir))
	if err != nil {
		t.Fatal(err)
	}
	var outDirPreview struct {
		IsDir   bool        `json:"isDir"`
		Entries []treeEntry `json:"entries"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&outDirPreview)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !outDirPreview.IsDir || len(outDirPreview.Entries) < 2 {
		t.Fatalf("expected 200 dir preview for outside directory, got %d %+v", resp.StatusCode, outDirPreview)
	}

	spacedDir := filepath.Join(outsideDir, "Obsidian笔记")
	if err := os.MkdirAll(spacedDir, 0755); err != nil {
		t.Fatal(err)
	}
	spacedFile := filepath.Join(spacedDir, "my note.md")
	if err := os.WriteFile(spacedFile, []byte("# Hello Spaced\n"), 0644); err != nil {
		t.Fatal(err)
	}
	encodedPath := strings.ReplaceAll(filepath.ToSlash(spacedFile), " ", "%20")
	encodedPath = strings.ReplaceAll(encodedPath, "笔记", "%E7%AC%94%E8%AE%B0")
	resp, err = http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + url.QueryEscape(encodedPath))
	if err != nil {
		t.Fatal(err)
	}
	var encPreview struct {
		Content string `json:"content"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&encPreview)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(encPreview.Content, "Hello Spaced") {
		t.Fatalf("expected 200 for percent-encoded outside path, got %d %+v", resp.StatusCode, encPreview)
	}

	// Topic with NO attached project can still open explicit local paths.
	noProjTopic, err := st.CreateTopic(ctx, store.Topic{Title: "No Project Topic"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err = http.Get(ts.URL + "/api/v1/topics/" + noProjTopic.ID + "/file?path=" + url.QueryEscape(secretFile))
	if err != nil {
		t.Fatal(err)
	}
	var noProjPreview struct {
		Content string `json:"content"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&noProjPreview)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || noProjPreview.Content != "top-secret" {
		t.Fatalf("expected 200 for project-less topic opening outside file, got %d %+v", resp.StatusCode, noProjPreview)
	}

	// Non-existent outside path -> 404 not_found.
	resp, err = http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + url.QueryEscape(filepath.Join(outsideDir, "missing.txt")))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for missing outside file, got %d", resp.StatusCode)
	}

	// 7. Raw image file -> 200, raw Go file -> 415.
	resp, err = http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + url.QueryEscape("shot.png") + "&raw=1")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != "image/png" {
		t.Fatalf("expected 200 image/png for raw image, got %d %q", resp.StatusCode, resp.Header.Get("Content-Type"))
	}

	resp, err = http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + url.QueryEscape("pkg/math.go") + "&raw=1")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnsupportedMediaType {
		t.Fatalf("expected 415 for raw non-image, got %d", resp.StatusCode)
	}
}

func TestResolveBareAndPartialRelativeFileFallback(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	tmp := t.TempDir()
	repoDir := filepath.Join(tmp, "repo")
	otherRepoDir := filepath.Join(tmp, "other-repo")
	outsideDir := filepath.Join(tmp, "outside")

	// Target file in nested directory + ignored duplicate in node_modules.
	compDir := filepath.Join(repoDir, "web", "src", "components")
	if err := os.MkdirAll(compDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(repoDir, "node_modules", "pkg"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(repoDir, "a", "b"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(repoDir, "a"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(otherRepoDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outsideDir, 0o755); err != nil {
		t.Fatal(err)
	}

	var lines []string
	for i := 1; i <= 500; i++ {
		lines = append(lines, "const line = "+strings.Repeat("x", 1)+";")
	}
	lines[456] = "const target457 = 'Ctrl+Enter';"
	if err := os.WriteFile(filepath.Join(compDir, "LeadRoster.tsx"), []byte(strings.Join(lines, "\n")), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "node_modules", "pkg", "LeadRoster.tsx"), []byte("wrong node_modules copy"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Two files with same basename: shallow one must win deterministically.
	if err := os.WriteFile(filepath.Join(repoDir, "a", "dup.ts"), []byte("shallow"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "a", "b", "dup.ts"), []byte("deep"), 0o644); err != nil {
		t.Fatal(err)
	}
	// File nested inside an unrelated project: must NOT be matched by bare fallback.
	if err := os.MkdirAll(filepath.Join(otherRepoDir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(otherRepoDir, "sub", "OtherOnly.tsx"), []byte("other"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Root file with same name in unrelated project must NOT shadow this topic's own nested LeadRoster.tsx.
	if err := os.WriteFile(filepath.Join(otherRepoDir, "LeadRoster.tsx"), []byte("wrong other project copy"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Symlink inside subdir pointing outside workspace.
	secret := filepath.Join(outsideDir, "SecretLeak.tsx")
	if err := os.WriteFile(secret, []byte("top-secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	secretLinkErr := os.Symlink(secret, filepath.Join(compDir, "SecretLeak.tsx"))
	if secretLinkErr != nil && !procutil.IsWindowsSymlinkPrivilegeErr(secretLinkErr) {
		t.Fatalf("create SecretLeak.tsx symlink: %v", secretLinkErr)
	}

	dbPath := filepath.Join(tmp, "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder", dbPath)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	proj, err := st.EnsureProject(ctx, "repo", repoDir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.EnsureProject(ctx, "other-repo", otherRepoDir); err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "bare ref test"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	type previewResp struct {
		RelPath    string `json:"relPath"`
		FocusStart int    `json:"focusStart"`
		FocusEnd   int    `json:"focusEnd"`
		Content    string `json:"content"`
	}

	// 1. Bare filename with line number (exact repro of `LeadRoster.tsx:457`).
	for _, ref := range []string{
		"LeadRoster.tsx:457",
		"LeadRoster.tsx:L457",
		"LeadRoster.tsx#L457",
		"components/LeadRoster.tsx:457",
		"./LeadRoster.tsx:457",
	} {
		resp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + url.QueryEscape(ref))
		if err != nil {
			t.Fatal(err)
		}
		var pr previewResp
		_ = json.NewDecoder(resp.Body).Decode(&pr)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("ref %q: expected 200, got %d", ref, resp.StatusCode)
		}
		if pr.RelPath != "web/src/components/LeadRoster.tsx" || pr.FocusStart != 457 {
			t.Fatalf("ref %q: unexpected preview %+v", ref, pr)
		}
		if !strings.Contains(pr.Content, "target457") {
			t.Fatalf("ref %q: expected target457 in content", ref)
		}
	}

	// 2. Duplicate basename picks shallower path deterministically.
	resp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + url.QueryEscape("dup.ts:1"))
	if err != nil {
		t.Fatal(err)
	}
	var dupResp previewResp
	_ = json.NewDecoder(resp.Body).Decode(&dupResp)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || dupResp.RelPath != "a/dup.ts" {
		t.Fatalf("expected shallow a/dup.ts, got status=%d resp=%+v", resp.StatusCode, dupResp)
	}

	// 3. Bare filename in an unrelated project must NOT resolve across project boundaries.
	resp, err = http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + url.QueryEscape("OtherOnly.tsx:1"))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for bare file in unrelated project, got %d", resp.StatusCode)
	}

	// 4. Symlink inside subdir pointing outside workspace resolves cleanly (e.g. symlinked skills/docs).
	t.Run("symlink-subdir-fallback", func(t *testing.T) {
		skipIfWindowsSymlinkPrivilegeErr(t, secretLinkErr)
		resp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + url.QueryEscape("SecretLeak.tsx:1"))
		if err != nil {
			t.Fatal(err)
		}
		var symFallbackResp previewResp
		_ = json.NewDecoder(resp.Body).Decode(&symFallbackResp)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK || symFallbackResp.Content != "top-secret" {
			t.Fatalf("expected 200 for symlinked file in subdir, got %d %+v", resp.StatusCode, symFallbackResp)
		}
	})
}
