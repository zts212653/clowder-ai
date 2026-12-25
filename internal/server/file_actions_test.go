package server

import (
	"context"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestParseFileRefSpecCrossPlatform(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name      string
		raw       string
		wantPath  string
		wantStart int
		wantEnd   int
	}{
		{"posix file URI with line range", "file:///Users/alice/repo/DESIGN.md#L35-L37", filepath.Clean("/Users/alice/repo/DESIGN.md"), 35, 37},
		{"file URI with localhost", "file://localhost/Users/alice/repo/AGENTS.md#L8", filepath.Clean("/Users/alice/repo/AGENTS.md"), 8, 0},
		{"percent-encoded UTF-8 and spaces", "file:///Users/alice/Obsidian%E7%AC%94%E8%AE%B0/my%20note.md#L12-L20", filepath.Clean("/Users/alice/Obsidian笔记/my note.md"), 12, 20},
		{"windows triple-slash file URI", "file:///C:/Users/alice/repo/DESIGN.md#L10-L20", filepath.Clean("C:/Users/alice/repo/DESIGN.md"), 10, 20},
		{"windows two-slash file URI", "file://C:/Users/alice/repo/DESIGN.md#L10-L20", filepath.Clean("C:/Users/alice/repo/DESIGN.md"), 10, 20},
		{"windows lowercase two-slash URI", "file://c:/Users/alice/repo/DESIGN.md#L10-L20", filepath.Clean("c:/Users/alice/repo/DESIGN.md"), 10, 20},
		{"remote file URI untouched for UNC rejection", "file://192.0.2.1/share/secret.md#L10", "file://192.0.2.1/share/secret.md#L10", 0, 0},
		{"windows path with line and col", `C:\Users\alice\repo\main.go:42:7`, filepath.Clean(`C:\Users\alice\repo\main.go`), 42, 0},
		{"relative path with backslashes", `internal\engine\engine.go:100-120`, filepath.Clean("internal/engine/engine.go"), 100, 120},
		{"bare filename with colon line", "LeadRoster.tsx:457", filepath.Clean("LeadRoster.tsx"), 457, 0},
		{"colon L-prefixed range", "web/src/components/LeadRoster.tsx:L457-L460", filepath.Clean("web/src/components/LeadRoster.tsx"), 457, 460},
		{"colon L-prefixed line with col", "web/src/components/LeadRoster.tsx:L457:12", filepath.Clean("web/src/components/LeadRoster.tsx"), 457, 0},
		{"hash fragment with col suffix", "file:///Users/alice/repo/LeadRoster.tsx#L457C12", filepath.Clean("/Users/alice/repo/LeadRoster.tsx"), 457, 0},
		{"hash fragment range with col suffixes", "file:///Users/alice/repo/LeadRoster.tsx#L457C1-L460C20", filepath.Clean("/Users/alice/repo/LeadRoster.tsx"), 457, 460},
		{"hash fragment with colon col", "web/src/components/LeadRoster.tsx#L457:12", filepath.Clean("web/src/components/LeadRoster.tsx"), 457, 0},
	} {
		gotPath, gotStart, gotEnd := parseFileRefSpec(tc.raw)
		if gotPath != tc.wantPath || gotStart != tc.wantStart || gotEnd != tc.wantEnd {
			t.Errorf("%s: parseFileRefSpec(%q) = (%q, %d, %d), want (%q, %d, %d)",
				tc.name, tc.raw, gotPath, gotStart, gotEnd, tc.wantPath, tc.wantStart, tc.wantEnd)
		}
	}
}

func TestTopicFileRichPreviewAndLocalActionsEndpoints(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, dbPath := newTestServer(t)
	eng.SetCLIEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder", dbPath)
	h := srv.Handler()

	tmp := t.TempDir()
	repoDir, outsideDir := filepath.Join(tmp, "repo"), filepath.Join(tmp, "outside")
	_ = os.MkdirAll(filepath.Join(repoDir, "docs"), 0o755)
	_ = os.MkdirAll(outsideDir, 0o755)
	_ = os.WriteFile(filepath.Join(repoDir, "docs", "spec.pdf"), []byte("%PDF-1.4\n%%EOF\n"), 0o644)
	_ = os.WriteFile(filepath.Join(repoDir, "docs", "demo.html"), []byte("<!doctype html><h1>Hi</h1>"), 0o644)
	_ = os.WriteFile(filepath.Join(repoDir, "docs", "clip.mp4"), []byte("fake-mp4-bytes"), 0o644)
	_ = os.WriteFile(filepath.Join(repoDir, "docs", "note.go"), []byte("package docs\n"), 0o644)
	outsideFile := filepath.Join(outsideDir, "memo.md")
	_ = os.WriteFile(outsideFile, []byte("# Outside\n"), 0o644)

	var revealed []string
	srv.osHooks.revealFile = func(p string) error {
		revealed = append(revealed, p)
		return nil
	}

	proj, err := st.EnsureProject(ctx, "repo", repoDir)
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "File Actions Test"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Health includes host OS.
	var health struct{ OS string }
	getJSON(t, h, "/api/v1/health", &health)
	if health.OS != goruntime.GOOS {
		t.Fatalf("health os=%q want %q", health.OS, goruntime.GOOS)
	}

	// 2. PDF preview metadata + raw application/pdf.
	var pdfMeta struct {
		PreviewKind string `json:"previewKind"`
		MimeType    string `json:"mimeType"`
		RawURL      string `json:"rawUrl"`
		DownloadURL string `json:"downloadUrl"`
	}
	getJSON(t, h, "/api/v1/topics/"+tp.ID+"/file?path="+url.QueryEscape("docs/spec.pdf"), &pdfMeta)
	if pdfMeta.PreviewKind != "pdf" || pdfMeta.MimeType != "application/pdf" || pdfMeta.RawURL == "" || pdfMeta.DownloadURL == "" {
		t.Fatalf("unexpected pdf metadata: %+v", pdfMeta)
	}
	if r := doJSON(t, h, http.MethodGet, pdfMeta.RawURL, nil, http.StatusOK, nil); r.Header().Get("Content-Type") != "application/pdf" {
		t.Fatalf("raw pdf ct=%q", r.Header().Get("Content-Type"))
	}

	// 3. HTML preview provides sandboxUrl with strict CSP.
	var htmlMeta struct {
		PreviewKind string `json:"previewKind"`
		SandboxURL  string `json:"sandboxUrl"`
	}
	getJSON(t, h, "/api/v1/topics/"+tp.ID+"/file?path="+url.QueryEscape("docs/demo.html"), &htmlMeta)
	if htmlMeta.PreviewKind != "html" || htmlMeta.SandboxURL == "" {
		t.Fatalf("unexpected html metadata: %+v", htmlMeta)
	}
	assertWorksHTMLCSP(t, doJSON(t, h, http.MethodGet, htmlMeta.SandboxURL, nil, http.StatusOK, nil).Header().Get("Content-Security-Policy"))

	// 4. Directory preview returns entries.
	var dirMeta struct {
		PreviewKind string      `json:"previewKind"`
		IsDir       bool        `json:"isDir"`
		Entries     []treeEntry `json:"entries"`
	}
	getJSON(t, h, "/api/v1/topics/"+tp.ID+"/file?path="+url.QueryEscape("docs"), &dirMeta)
	if !dirMeta.IsDir || dirMeta.PreviewKind != "dir" || len(dirMeta.Entries) < 4 {
		t.Fatalf("unexpected dir preview: %+v", dirMeta)
	}

	// 5. ?download=1 for workspace and outside files.
	dlRec := doJSON(t, h, http.MethodGet, "/api/v1/topics/"+tp.ID+"/file?path="+url.QueryEscape("docs/note.go")+"&download=1", nil, http.StatusOK, nil)
	if !strings.Contains(dlRec.Header().Get("Content-Disposition"), "attachment") || dlRec.Body.String() != "package docs\n" {
		t.Fatalf("unexpected download: cd=%q body=%q", dlRec.Header().Get("Content-Disposition"), dlRec.Body.String())
	}
	if outDL := doJSON(t, h, http.MethodGet, "/api/v1/topics/"+tp.ID+"/file?path="+url.QueryEscape(outsideFile)+"&download=1", nil, http.StatusOK, nil); outDL.Body.String() != "# Outside\n" {
		t.Fatalf("unexpected outside download: %q", outDL.Body.String())
	}

	// 6. POST /file/reveal accepts file:// URI & outside file on loopback, rejects non-loopback LAN.
	noteAbs := filepath.Join(repoDir, "docs", "note.go")
	fileURI := (&url.URL{Scheme: "file", Path: "/" + strings.TrimPrefix(filepath.ToSlash(noteAbs), "/"), Fragment: "L1-L1"}).String()
	postJSON(t, h, "/api/v1/topics/"+tp.ID+"/file/reveal", map[string]string{"path": fileURI}, http.StatusOK, nil, withLocal)
	postJSON(t, h, "/api/v1/topics/"+tp.ID+"/file/reveal", map[string]string{"path": outsideFile}, http.StatusOK, nil, withLocal)
	if len(revealed) != 2 {
		t.Fatalf("expected 2 revealed paths, got %v", revealed)
	}
	postJSON(t, h, "/api/v1/topics/"+tp.ID+"/file/reveal", `{"path":"docs/note.go"}`, http.StatusForbidden, nil, withRemoteAddr("192.168.1.99:54321"))
}

func TestLocalOpenURLEndpoint(t *testing.T) {
	t.Parallel()
	srv, _, _, _ := newTestServer(t)
	h := srv.Handler()

	var opened []string
	srv.osHooks.openURL = func(u string) error {
		if u == "https://example.org/busy" {
			return opener.ErrBrowserProfileInUse
		}
		opened = append(opened, u)
		return nil
	}

	var busyBody struct{ Code string }
	postJSON(t, h, "/api/v1/local/open-url", map[string]string{"url": "https://example.org/busy"}, http.StatusInternalServerError, &busyBody, withLocal)
	if busyBody.Code != "browser_profile_in_use" {
		t.Fatalf("unexpected launch failure code: %+v", busyBody)
	}

	for _, okURL := range []string{"https://github.com/org/repo", "mailto:hi@example.com"} {
		postJSON(t, h, "/api/v1/local/open-url", map[string]string{"url": okURL}, http.StatusOK, nil, withLocal)
	}
	for _, badURL := range []string{"javascript:alert(1)", "file:///tmp/a", "data:text/html,hi", "https://example.org/\x00", "tel:", ""} {
		postJSON(t, h, "/api/v1/local/open-url", map[string]string{"url": badURL}, http.StatusBadRequest, nil, withLocal)
	}
	if len(opened) != 2 {
		t.Fatalf("expected 2 opened URLs, got %v", opened)
	}

	// Non-loopback LAN and remote relay tunnel rejected with 403.
	postJSON(t, h, "/api/v1/local/open-url", `{"url":"https://example.com"}`, http.StatusForbidden, nil, withRemoteAddr("10.0.0.5:12345"))
	tunnelRec := postJSON(t, h, "/api/v1/local/open-url", `{"url":"https://example.com"}`, http.StatusForbidden, nil, withLocal, withRemoteTunnel)
	if !strings.Contains(tunnelRec.Body.String(), "endpoint blocked over remote tunnel") {
		t.Fatalf("unexpected remote tunnel body: %s", tunnelRec.Body.String())
	}
}

func TestTopicFileOpenSecurityGuards(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, dbPath := newTestServer(t)
	eng.SetCLIEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder", dbPath)
	h := srv.Handler()

	repoDir := t.TempDir()
	docsDir := filepath.Join(repoDir, "docs")
	_ = os.MkdirAll(docsDir, 0o755)

	harmlessFiles := []string{"readme.txt", "shot.png", "spec.pdf", "report.docx", "sheet.xlsx", "deck.pptx"}
	for _, name := range harmlessFiles {
		_ = os.WriteFile(filepath.Join(docsDir, name), []byte("ok"), 0o644)
	}
	dangerousFiles := []string{
		"tool.exe", "probe.hta", "run.js", "run.jse", "run.wsf", "run.wsh", "run.ws",
		"shortcut.lnk", "site.url", "snapin.msc", "panel.cpl", "explorer.scf", "setup.inf",
		"clickonce.application", "ref.appref-ms", "lib.library-ms", "find.search-ms", "cfg.settingcontent-ms",
		"diag.diagcab", "widget.gadget", "help.chm", "app.jar", "launch.jnlp",
		"patch.msp", "transform.mst", "update.msu", "s.ps2", "s.psc1", "s.psm1", "s.psd1",
		"run.sh", "run.bash", "run.zsh", "inst.pkg", "disk.dmg", "auto.scpt", "auto.osascript",
	}
	for _, name := range dangerousFiles {
		_ = os.WriteFile(filepath.Join(docsDir, name), []byte("payload"), 0o644)
	}
	_ = os.MkdirAll(filepath.Join(docsDir, "Evil.app"), 0o755)
	_ = os.MkdirAll(filepath.Join(docsDir, "Auto.workflow"), 0o755)

	symlinkSupported := os.Symlink(filepath.Join(docsDir, "probe.hta"), filepath.Join(docsDir, "innocent.txt")) == nil
	if symlinkSupported {
		_ = os.Symlink(filepath.Join(docsDir, "readme.txt"), filepath.Join(docsDir, "sneaky.hta"))
		_ = os.Symlink(filepath.Join(docsDir, "readme.txt"), filepath.Join(docsDir, "safe-link.txt"))
	}

	var opened, revealed []string
	srv.osHooks.openFile = func(p string) error {
		opened = append(opened, p)
		return nil
	}
	srv.osHooks.revealFile = func(p string) error {
		revealed = append(revealed, p)
		return nil
	}

	proj, err := st.EnsureProject(ctx, "repo", repoDir)
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "Open Security Test"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	openEndpoint := "/api/v1/topics/" + tp.ID + "/file/open"
	revealEndpoint := "/api/v1/topics/" + tp.ID + "/file/reveal"
	assertBlocked := func(endpoint, relPath, wantSub string, opts ...func(*http.Request)) {
		t.Helper()
		rec := postJSON(t, h, endpoint, map[string]string{"path": relPath}, http.StatusForbidden, nil, append([]func(*http.Request){withLocal}, opts...)...)
		if !strings.Contains(rec.Body.String(), wantSub) {
			t.Errorf("POST %s %q: body=%s want %q", endpoint, relPath, rec.Body.String(), wantSub)
		}
	}

	for _, name := range dangerousFiles {
		assertBlocked(openEndpoint, "docs/"+name, "executable files cannot be launched directly")
	}
	for _, p := range []string{"docs/Evil.app", "docs/Auto.workflow", "docs/probe.hta.", "docs/probe.hta...", "docs/probe.hta. . "} {
		assertBlocked(openEndpoint, p, "executable files cannot be launched directly")
	}
	for _, ads := range []string{"docs/readme.txt:evil.hta", "docs/probe.hta:stream", "docs/probe.hta::$DATA"} {
		assertBlocked(openEndpoint, ads, "executable files cannot be launched directly")
		assertBlocked(revealEndpoint, ads, "permission denied")
	}
	if symlinkSupported {
		for _, link := range []string{"docs/innocent.txt", "docs/sneaky.hta"} {
			assertBlocked(openEndpoint, link, "executable files cannot be launched directly")
		}
	}
	assertBlocked(openEndpoint, "docs/readme.txt", "endpoint blocked over remote tunnel", withRemoteTunnel)
	assertBlocked(revealEndpoint, "docs/readme.txt", "endpoint blocked over remote tunnel", withRemoteTunnel)
	if len(opened) != 0 || len(revealed) != 0 {
		t.Fatalf("blocked requests invoked callbacks: opened=%v revealed=%v", opened, revealed)
	}

	for _, name := range harmlessFiles {
		postJSON(t, h, openEndpoint, map[string]string{"path": "docs/" + name}, http.StatusOK, nil, withLocal)
	}
	wantOpened := len(harmlessFiles)
	if symlinkSupported {
		postJSON(t, h, openEndpoint, map[string]string{"path": "docs/safe-link.txt"}, http.StatusOK, nil, withLocal)
		wantOpened++
	}
	if len(opened) != wantOpened {
		t.Fatalf("expected %d opened harmless files, got %d (%v)", wantOpened, len(opened), opened)
	}
}
