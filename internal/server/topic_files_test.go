package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestTopicVisualsAndFilePreviewEndpoints(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, dbPath := newTestServer(t)
	eng.SetCLIEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder", dbPath)
	h := srv.Handler()

	tmp := t.TempDir()
	repoDir := filepath.Join(tmp, "repo")
	outsideDir := filepath.Join(tmp, "outside")
	if err := os.MkdirAll(filepath.Join(repoDir, "pkg"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outsideDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "pkg", "math.go"), []byte("package pkg\n\nfunc Add(a, b int) int {\n\treturn a + b\n}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	secretFile := filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(secretFile, []byte("top-secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	escapeLinkErr := os.Symlink(secretFile, filepath.Join(repoDir, "escape.txt"))
	if escapeLinkErr != nil && !procutil.IsWindowsSymlinkPrivilegeErr(escapeLinkErr) {
		t.Fatalf("create escape.txt symlink: %v", escapeLinkErr)
	}

	proj, err := st.EnsureProject(ctx, "repo", repoDir)
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "Visual Test"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	visualDir, err := eng.TopicVisualDir(tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	_ = os.MkdirAll(visualDir, 0o700)
	htmlBody := "<!doctype html><html><body><h1>Chart</h1></body></html>"
	_ = os.WriteFile(filepath.Join(visualDir, "chart-1.html"), []byte(htmlBody), 0o644)
	_ = os.WriteFile(filepath.Join(visualDir, "huge.html"), bytes.Repeat([]byte("a"), maxVisualHTMLBytes+10), 0o644)
	_ = os.WriteFile(filepath.Join(visualDir, "bad.txt"), []byte("nope"), 0o644)
	_ = os.WriteFile(filepath.Join(visualDir, "thumb.png"), test1x1PNG, 0o644)

	// 1. /visuals/{name} sandbox CSP, size limit, extension, dotfile, PNG
	vRec := doJSON(t, h, http.MethodGet, "/api/v1/topics/"+tp.ID+"/visuals/chart-1.html", nil, http.StatusOK, nil)
	assertWorksHTMLCSP(t, vRec.Header().Get("Content-Security-Policy"))
	if vRec.Body.String() != htmlBody {
		t.Fatalf("unexpected html body: %q", vRec.Body.String())
	}
	doJSON(t, h, http.MethodGet, "/api/v1/topics/"+tp.ID+"/visuals/huge.html", nil, http.StatusRequestEntityTooLarge, nil)
	doJSON(t, h, http.MethodGet, "/api/v1/topics/"+tp.ID+"/visuals/bad.txt", nil, http.StatusUnsupportedMediaType, nil)
	doJSON(t, h, http.MethodGet, "/api/v1/topics/"+tp.ID+"/visuals/.hidden.html", nil, http.StatusBadRequest, nil)
	if pngRec := doJSON(t, h, http.MethodGet, "/api/v1/topics/"+tp.ID+"/visuals/thumb.png", nil, http.StatusOK, nil, withRemoteTunnel); pngRec.Header().Get("Content-Type") != "image/png" || strings.Contains(strings.ToLower(pngRec.Header().Get("Cache-Control")), "immutable") {
		t.Fatalf("expected mutable image/png, got ct=%q cc=%q", pngRec.Header().Get("Content-Type"), pngRec.Header().Get("Cache-Control"))
	}

	// 2. Relative path + line range, outside absolute/relative/percent-encoded paths, project-less topic
	var preview struct {
		RelPath    string `json:"relPath"`
		Language   string `json:"language"`
		FocusStart int    `json:"focusStart"`
		FocusEnd   int    `json:"focusEnd"`
		Content    string `json:"content"`
	}
	getJSON(t, h, "/api/v1/topics/"+tp.ID+"/file?path="+url.QueryEscape("pkg/math.go:3-4"), &preview)
	if preview.RelPath != "pkg/math.go" || preview.Language != "go" || preview.FocusStart != 3 || preview.FocusEnd != 4 || !strings.Contains(preview.Content, "func Add") {
		t.Fatalf("unexpected file preview: %+v", preview)
	}

	var outPreview struct {
		RelPath string `json:"relPath"`
		Content string `json:"content"`
	}
	getJSON(t, h, "/api/v1/topics/"+tp.ID+"/file?path="+url.QueryEscape(secretFile), &outPreview)
	if outPreview.Content != "top-secret" || outPreview.RelPath == "secret.txt" || !strings.HasSuffix(outPreview.RelPath, "secret.txt") {
		t.Fatalf("unexpected outside preview: %+v", outPreview)
	}

	t.Run("symlink-outside-workspace", func(t *testing.T) {
		skipIfWindowsSymlinkPrivilegeErr(t, escapeLinkErr)
		var symPreview struct{ Content string }
		getJSON(t, h, "/api/v1/topics/"+tp.ID+"/file?path="+url.QueryEscape("escape.txt"), &symPreview)
		if symPreview.Content != "top-secret" {
			t.Fatalf("unexpected symlink preview: %+v", symPreview)
		}
	})

	var parentRel struct{ Content string }
	getJSON(t, h, "/api/v1/topics/"+tp.ID+"/file?path="+url.QueryEscape("../outside/secret.txt"), &parentRel)
	if parentRel.Content != "top-secret" {
		t.Fatalf("unexpected ../ preview: %+v", parentRel)
	}

	outsideImg := filepath.Join(outsideDir, "outside.png")
	_ = os.WriteFile(outsideImg, test1x1PNG, 0o644)
	if r := doJSON(t, h, http.MethodGet, "/api/v1/topics/"+tp.ID+"/file?path="+url.QueryEscape(outsideImg)+"&raw=1", nil, http.StatusOK, nil); r.Header().Get("Content-Type") != "image/png" {
		t.Fatalf("expected image/png for outside raw image, got %q", r.Header().Get("Content-Type"))
	}
	repoImg := filepath.Join(repoDir, "shot.png")
	_ = os.WriteFile(repoImg, test1x1PNG, 0o644)
	if r := doJSON(t, h, http.MethodGet, "/api/v1/topics/"+tp.ID+"/file?path=shot.png&raw=1", nil, http.StatusOK, nil, withRemoteTunnel); r.Header().Get("Content-Type") != "image/png" || strings.Contains(strings.ToLower(r.Header().Get("Cache-Control")), "immutable") {
		t.Fatalf("expected mutable image/png for remote raw workspace image, got ct=%q cc=%q", r.Header().Get("Content-Type"), r.Header().Get("Cache-Control"))
	}

	spacedDir := filepath.Join(outsideDir, "Obsidian笔记")
	_ = os.MkdirAll(spacedDir, 0o755)
	spacedFile := filepath.Join(spacedDir, "my note.md")
	_ = os.WriteFile(spacedFile, []byte("# Hello Spaced\n"), 0o644)
	encodedPath := strings.ReplaceAll(strings.ReplaceAll(filepath.ToSlash(spacedFile), " ", "%20"), "笔记", "%E7%AC%94%E8%AE%B0")
	var encPreview struct{ Content string }
	getJSON(t, h, "/api/v1/topics/"+tp.ID+"/file?path="+url.QueryEscape(encodedPath), &encPreview)
	if !strings.Contains(encPreview.Content, "Hello Spaced") {
		t.Fatalf("unexpected percent-encoded preview: %+v", encPreview)
	}

	noProjTopic, err := st.CreateTopic(ctx, store.Topic{Title: "No Project Topic"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	var noProjPreview struct{ Content string }
	getJSON(t, h, "/api/v1/topics/"+noProjTopic.ID+"/file?path="+url.QueryEscape(secretFile), &noProjPreview)
	if noProjPreview.Content != "top-secret" {
		t.Fatalf("unexpected project-less preview: %+v", noProjPreview)
	}

	// Raw non-image file returns 415.
	doJSON(t, h, http.MethodGet, "/api/v1/topics/"+tp.ID+"/file?path="+url.QueryEscape("pkg/math.go")+"&raw=1", nil, http.StatusUnsupportedMediaType, nil)
}

func TestResolveBareAndPartialRelativeFileFallback(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, dbPath := newTestServer(t)
	eng.SetCLIEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder", dbPath)
	h := srv.Handler()

	tmp := t.TempDir()
	repoDir, otherRepoDir, outsideDir := filepath.Join(tmp, "repo"), filepath.Join(tmp, "other-repo"), filepath.Join(tmp, "outside")
	compDir := filepath.Join(repoDir, "web", "src", "components")
	for _, d := range []string{compDir, filepath.Join(repoDir, "node_modules", "pkg"), filepath.Join(repoDir, "a", "b"), filepath.Join(otherRepoDir, "sub"), outsideDir} {
		_ = os.MkdirAll(d, 0o755)
	}
	lines := make([]string, 500)
	for i := range lines {
		lines[i] = "const line = x;"
	}
	lines[456] = "const target457 = 'Ctrl+Enter';"
	_ = os.WriteFile(filepath.Join(compDir, "LeadRoster.tsx"), []byte(strings.Join(lines, "\n")), 0o644)
	_ = os.WriteFile(filepath.Join(repoDir, "node_modules", "pkg", "LeadRoster.tsx"), []byte("wrong"), 0o644)
	_ = os.WriteFile(filepath.Join(repoDir, "a", "dup.ts"), []byte("shallow"), 0o644)
	_ = os.WriteFile(filepath.Join(repoDir, "a", "b", "dup.ts"), []byte("deep"), 0o644)
	_ = os.WriteFile(filepath.Join(otherRepoDir, "sub", "OtherOnly.tsx"), []byte("other"), 0o644)
	_ = os.WriteFile(filepath.Join(otherRepoDir, "LeadRoster.tsx"), []byte("wrong other"), 0o644)
	secret := filepath.Join(outsideDir, "SecretLeak.tsx")
	_ = os.WriteFile(secret, []byte("top-secret"), 0o644)
	secretLinkErr := os.Symlink(secret, filepath.Join(compDir, "SecretLeak.tsx"))
	if secretLinkErr != nil && !procutil.IsWindowsSymlinkPrivilegeErr(secretLinkErr) {
		t.Fatal(secretLinkErr)
	}

	proj, err := st.EnsureProject(ctx, "repo", repoDir)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = st.EnsureProject(ctx, "other-repo", otherRepoDir)
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "bare ref test"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	type previewResp struct {
		RelPath    string `json:"relPath"`
		FocusStart int    `json:"focusStart"`
		Content    string `json:"content"`
	}
	for _, ref := range []string{"LeadRoster.tsx:457", "LeadRoster.tsx:L457", "LeadRoster.tsx#L457", "components/LeadRoster.tsx:457", "./LeadRoster.tsx:457"} {
		var pr previewResp
		getJSON(t, h, "/api/v1/topics/"+tp.ID+"/file?path="+url.QueryEscape(ref), &pr)
		if pr.RelPath != "web/src/components/LeadRoster.tsx" || pr.FocusStart != 457 || !strings.Contains(pr.Content, "target457") {
			t.Fatalf("ref %q: unexpected preview %+v", ref, pr)
		}
	}

	var dupResp previewResp
	getJSON(t, h, "/api/v1/topics/"+tp.ID+"/file?path="+url.QueryEscape("dup.ts:1"), &dupResp)
	if dupResp.RelPath != "a/dup.ts" {
		t.Fatalf("expected shallow a/dup.ts, got %+v", dupResp)
	}

	// Bare filename in unrelated project must NOT cross project boundaries.
	doJSON(t, h, http.MethodGet, "/api/v1/topics/"+tp.ID+"/file?path="+url.QueryEscape("OtherOnly.tsx:1"), nil, http.StatusNotFound, nil)

	t.Run("symlink-subdir-fallback", func(t *testing.T) {
		skipIfWindowsSymlinkPrivilegeErr(t, secretLinkErr)
		var symResp previewResp
		getJSON(t, h, "/api/v1/topics/"+tp.ID+"/file?path="+url.QueryEscape("SecretLeak.tsx:1"), &symResp)
		if symResp.Content != "top-secret" {
			t.Fatalf("unexpected symlink fallback: %+v", symResp)
		}
	})
}

func TestTopicFilePreviewResolvesBareFilenameFromTopicContext(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, dbPath := newTestServer(t)
	eng.SetCLIEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder", dbPath)
	h := srv.Handler()

	tmp := t.TempDir()
	repoDir := filepath.Join(tmp, "repo")
	outsideDir := filepath.Join(tmp, "external dir")
	outsideOlderDir := filepath.Join(tmp, "external-old")
	cwdDir := filepath.Join(tmp, "external-cwd")
	deepDupDir := filepath.Join(repoDir, "services", "v2")
	shallowDupDir := filepath.Join(repoDir, "a")
	for _, d := range []string{repoDir, outsideDir, outsideOlderDir, cwdDir, deepDupDir, shallowDupDir} {
		_ = os.MkdirAll(d, 0o755)
	}

	outsideRuntimeOld := filepath.Join(outsideOlderDir, "runtime.py")
	outsideRuntimeNew := filepath.Join(outsideDir, "runtime.py")
	outsideProseFile := filepath.Join(outsideDir, "notes_spec.md")
	cwdScript := filepath.Join(cwdDir, "runner.py")
	shallowDup := filepath.Join(shallowDupDir, "dup.ts")
	deepDup := filepath.Join(deepDupDir, "dup.ts")
	dmSecret := filepath.Join(outsideDir, "dm_only.py")
	for path, body := range map[string]string{
		outsideRuntimeOld: "old runtime\n",
		outsideRuntimeNew: "line1\ndef build_group():\n    return 'fresh-outside'\n",
		outsideProseFile:  "# external prose spec\n",
		cwdScript:         "print('from-cwd')\n",
		shallowDup:        "export const from = 'shallow';\n",
		deepDup:           "export const from = 'deep-read';\n",
		dmSecret:          "secret_dm = True\n",
	} {
		_ = os.WriteFile(path, []byte(body), 0o644)
	}

	proj, err := st.EnsureProject(ctx, "repo", repoDir)
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "Bare Filename Context Test"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	mustJSON := func(v any) string {
		b, _ := json.Marshal(v)
		return string(b)
	}
	now := time.Now().UTC()
	_, _ = st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, SenderType: store.SenderAgent, AgentID: "codex", SenderName: "Codex", Content: "checked earlier `runtime.py`",
		ToolEvents: []store.ToolEvent{{ID: "te-old", Type: "tool_use", ToolName: "Read", Input: mustJSON(map[string]any{"file_path": outsideRuntimeOld}), Status: "ok", Timestamp: now}},
		Status:     store.StatusComplete,
	})
	_, _ = st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, SenderType: store.SenderAgent, AgentID: "codex", SenderName: "Codex",
		Content: "1) `runtime.py` · group 构造\n参考 `" + outsideProseFile + "`",
		ToolEvents: []store.ToolEvent{
			{ID: "te-cwd", Type: "tool_use", ToolName: "run_command", Input: mustJSON(map[string]any{"cwd": cwdDir, "command": "python runner.py"}), Status: "ok", Timestamp: now},
			{ID: "te-deep", Type: "tool_use", ToolName: "Read", Input: mustJSON(map[string]any{"file_path": deepDup}), Status: "ok", Timestamp: now},
			{ID: "te-new", Type: "tool_use", ToolName: "read_file", Input: mustJSON(map[string]any{"Path": outsideRuntimeNew}), Status: "ok", Timestamp: now},
		},
		Status: store.StatusComplete,
	})
	// DM message path MUST NOT leak into public resolution.
	_, _ = st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, Channel: store.ChannelDM, RecipientAgentID: "claude", SenderType: store.SenderAgent, AgentID: "codex", SenderName: "Codex", Content: "private check",
		ToolEvents: []store.ToolEvent{{ID: "te-dm", Type: "tool_use", ToolName: "Read", Input: mustJSON(map[string]any{"file_path": dmSecret}), Status: "ok", Timestamp: now}},
		Status:     store.StatusComplete,
	})

	type previewResp struct {
		RelPath    string `json:"relPath"`
		Content    string `json:"content"`
		FocusStart int    `json:"focusStart"`
		Code       string `json:"code"`
	}
	fetch := func(ref string, want int) previewResp {
		t.Helper()
		var out previewResp
		doJSON(t, h, http.MethodGet, "/api/v1/topics/"+tp.ID+"/file?path="+url.QueryEscape(ref), nil, want, &out)
		return out
	}

	if pr := fetch("runtime.py:2", http.StatusOK); !strings.Contains(pr.Content, "fresh-outside") || pr.FocusStart != 2 {
		t.Fatalf("expected newest external runtime.py:2, got %+v", pr)
	}
	if pr := fetch("runner.py", http.StatusOK); !strings.Contains(pr.Content, "from-cwd") {
		t.Fatalf("expected runner.py via cwd, got %+v", pr)
	}
	if pr := fetch("notes_spec.md", http.StatusOK); !strings.Contains(pr.Content, "external prose spec") {
		t.Fatalf("expected notes_spec.md from prose, got %+v", pr)
	}
	if pr := fetch("dup.ts", http.StatusOK); !strings.Contains(pr.Content, "deep-read") || pr.RelPath != "services/v2/dup.ts" {
		t.Fatalf("expected topic-read services/v2/dup.ts, got %+v", pr)
	}

	// DM-only and unknown bare filenames return unresolved_path; missing explicit path returns not_found.
	missingAbs := filepath.Join(outsideDir, "definitely_deleted.py")
	if pr := fetch("dm_only.py", http.StatusNotFound); pr.Code != "unresolved_path" {
		t.Fatalf("dm_only.py expected unresolved_path, got %+v", pr)
	}
	if pr := fetch("never_seen.py", http.StatusNotFound); pr.Code != "unresolved_path" {
		t.Fatalf("never_seen.py expected unresolved_path, got %+v", pr)
	}
	if pr := fetch(missingAbs, http.StatusNotFound); pr.Code != "not_found" {
		t.Fatalf("missingAbs expected not_found, got %+v", pr)
	}

	// Reveal endpoint also distinguishes unresolved_path vs not_found.
	var r1, r2 previewResp
	postJSON(t, h, "/api/v1/topics/"+tp.ID+"/file/reveal", map[string]string{"path": "never_seen.py"}, http.StatusNotFound, &r1, withLocal)
	postJSON(t, h, "/api/v1/topics/"+tp.ID+"/file/reveal", map[string]string{"path": missingAbs}, http.StatusNotFound, &r2, withLocal)
	if r1.Code != "unresolved_path" || r2.Code != "not_found" {
		t.Fatalf("reveal error codes mismatch: bare=%q abs=%q", r1.Code, r2.Code)
	}

	// Remote tunnel never resolves outside files from topic context.
	doJSON(t, h, http.MethodGet, "/api/v1/topics/"+tp.ID+"/file?path="+url.QueryEscape("runtime.py"), nil, http.StatusNotFound, nil, withLocal, withRemoteTunnel)
}

func TestTopicFilePreviewLargeVideoLocalAndRemote(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, dbPath := newTestServer(t)
	eng.SetCLIEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder", dbPath)
	h := srv.Handler()
	tp, err := st.CreateTopic(ctx, store.Topic{}, nil)
	if err != nil {
		t.Fatal(err)
	}

	dir, err := eng.TopicAttachmentsDir(tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	_ = os.MkdirAll(dir, 0o755)
	largeVideo := filepath.Join(dir, "demo.mp4")
	largeWebM := filepath.Join(dir, "demo.webm")
	lanVideo := filepath.Join(dir, "lan-ok.mp4")
	smallVideo := filepath.Join(dir, "small.mp4")
	largeImage := filepath.Join(dir, "big.png")
	largeHTML := filepath.Join(dir, "big.html")

	createSizedFile(t, largeVideo, 65*1024*1024)
	createSizedFile(t, largeWebM, 65*1024*1024)
	createSizedFile(t, lanVideo, relay.MaxTunnelRawMediaBytes+1024*1024)
	createSizedFile(t, smallVideo, 1024)
	createSizedFile(t, largeImage, 17*1024*1024)
	createSizedFile(t, largeHTML, 21*1024*1024)

	getFile := func(path, query string, want int, opts ...func(*http.Request)) http.Header {
		t.Helper()
		rec := doJSON(t, h, http.MethodGet, "/api/v1/topics/"+tp.ID+"/file?path="+url.QueryEscape(path)+query, nil, want, nil, opts...)
		return rec.Header()
	}

	// Local >64 MiB video supports Range/206, 416 out-of-range, and download=1.
	if hdr := getFile(largeVideo, "&raw=1", http.StatusPartialContent, withLocal, withHeader("Range", "bytes=0-1")); hdr.Get("Content-Type") != "video/mp4" {
		t.Fatalf("mp4 ct=%q", hdr.Get("Content-Type"))
	}
	if hdr := getFile(largeWebM, "&raw=1", http.StatusPartialContent, withLocal, withHeader("Range", "bytes=0-1")); hdr.Get("Content-Type") != "video/webm" {
		t.Fatalf("webm ct=%q", hdr.Get("Content-Type"))
	}
	getFile(largeVideo, "&raw=1", http.StatusRequestedRangeNotSatisfiable, withLocal, withHeader("Range", "bytes=999999999-1000000000"))
	if hdr := getFile(largeVideo, "&download=1", http.StatusPartialContent, withLocal, withHeader("Range", "bytes=0-1")); hdr.Get("Content-Disposition") == "" {
		t.Fatalf("missing Content-Disposition on large video download")
	}

	// Localhost and direct LAN requests have no artificial size cap for video, images, or HTML.
	lanOpt := withRemoteAddr("192.168.1.20:54321")
	directTunnelOpt := func(r *http.Request) {
		*r = *r.WithContext(relay.WithDirectTunnel(relay.WithRemoteTunnel(r.Context())))
	}
	getFile(lanVideo, "&raw=1", http.StatusPartialContent, lanOpt, withHeader("Range", "bytes=0-15"))
	getFile(largeVideo, "&raw=1", http.StatusPartialContent, lanOpt, withHeader("Range", "bytes=0-15"))
	getFile(largeVideo, "&raw=1", http.StatusPartialContent, withLocal, directTunnelOpt, withHeader("Range", "bytes=0-15"))
	getFile(largeImage, "&raw=1", http.StatusOK, withLocal)
	getFile(largeHTML, "&raw=1&sandbox=1", http.StatusOK, withLocal)

	// Public relay tunnel rejects oversized MP4/WebM with remote_video_too_large, allows small video.
	for _, vp := range []string{largeVideo, largeWebM} {
		for _, q := range []string{"&raw=1", "&download=1"} {
			var payload map[string]any
			doJSON(t, h, http.MethodGet, "/api/v1/topics/"+tp.ID+"/file?path="+url.QueryEscape(vp)+q, nil, http.StatusRequestEntityTooLarge, &payload, withLocal, withRemoteTunnel, withHeader("Range", "bytes=0-1"))
			if payload["code"] != "remote_video_too_large" {
				t.Fatalf("remote %s %s code=%v", vp, q, payload["code"])
			}
		}
	}
	getFile(smallVideo, "&raw=1", http.StatusPartialContent, withLocal, withRemoteTunnel, withHeader("Range", "bytes=0-15"))
}

func TestTopicFilePreviewCanPublishLocalFlag(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, dbPath := newTestServer(t)
	eng.SetCLIEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder", dbPath)
	h := srv.Handler()
	tp, err := st.CreateTopic(ctx, store.Topic{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	attDir, err := eng.TopicAttachmentsDir(tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	_ = os.MkdirAll(attDir, 0o700)
	vidPath := filepath.Join(attDir, "clip.mp4")
	txtPath := filepath.Join(attDir, "note.txt")
	binPath := filepath.Join(attDir, "blob.bin")
	createSizedVideoStub(t, vidPath, 1024)
	_ = os.WriteFile(txtPath, []byte("hello world"), 0o600)
	_ = os.WriteFile(binPath, []byte{0, 1, 2, 3, 4, 5}, 0o600)

	for _, tc := range []struct {
		path, remoteAddr string
		want             bool
	}{
		{vidPath, "127.0.0.1:12345", true},
		{vidPath, "192.168.1.55:12345", false},
		{txtPath, "127.0.0.1:12345", true},
		{txtPath, "192.168.1.55:12345", false},
		{binPath, "127.0.0.1:12345", true},
		{binPath, "192.168.1.55:12345", false},
	} {
		var body map[string]any
		getJSON(t, h, "/api/v1/topics/"+tp.ID+"/file?path="+url.QueryEscape(filepath.ToSlash(tc.path)), &body, withLocal, withRemoteAddr(tc.remoteAddr))
		if got, ok := body["canPublishLocal"].(bool); !ok || got != tc.want {
			t.Fatalf("%s (%s): canPublishLocal=%v want %v", tc.path, tc.remoteAddr, body["canPublishLocal"], tc.want)
		}
	}
}
