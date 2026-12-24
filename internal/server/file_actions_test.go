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
	goruntime "runtime"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestParseFileRefSpecCrossPlatform(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name      string
		raw       string
		wantPath  string
		wantStart int
		wantEnd   int
	}{
		{
			name:      "posix file URI with line range",
			raw:       "file:///Users/alice/repo/DESIGN.md#L35-L37",
			wantPath:  filepath.Clean("/Users/alice/repo/DESIGN.md"),
			wantStart: 35,
			wantEnd:   37,
		},
		{
			name:      "file URI with localhost host",
			raw:       "file://localhost/Users/alice/repo/AGENTS.md#L8",
			wantPath:  filepath.Clean("/Users/alice/repo/AGENTS.md"),
			wantStart: 8,
			wantEnd:   0,
		},
		{
			name:      "file URI with percent-encoded UTF-8 and spaces",
			raw:       "file:///Users/alice/Obsidian%E7%AC%94%E8%AE%B0/my%20note.md#L12-L20",
			wantPath:  filepath.Clean("/Users/alice/Obsidian笔记/my note.md"),
			wantStart: 12,
			wantEnd:   20,
		},
		{
			name:      "windows file URI strips leading slash before drive letter",
			raw:       "file:///C:/Users/alice/repo/DESIGN.md#L10-L20",
			wantPath:  filepath.Clean("C:/Users/alice/repo/DESIGN.md"),
			wantStart: 10,
			wantEnd:   20,
		},
		{
			name:      "windows two-slash file URI preserves drive letter without UNC prefix",
			raw:       "file://C:/Users/alice/repo/DESIGN.md#L10-L20",
			wantPath:  filepath.Clean("C:/Users/alice/repo/DESIGN.md"),
			wantStart: 10,
			wantEnd:   20,
		},
		{
			name:      "windows lowercase two-slash file URI preserves drive letter",
			raw:       "file://c:/Users/alice/repo/DESIGN.md#L10-L20",
			wantPath:  filepath.Clean("c:/Users/alice/repo/DESIGN.md"),
			wantStart: 10,
			wantEnd:   20,
		},
		{
			name:      "remote file URI remains untouched for upstream UNC rejection",
			raw:       "file://192.0.2.1/share/secret.md#L10",
			wantPath:  "file://192.0.2.1/share/secret.md#L10",
			wantStart: 0,
			wantEnd:   0,
		},
		{
			name:      "windows path with line and col keeps drive letter",
			raw:       `C:\Users\alice\repo\main.go:42:7`,
			wantPath:  filepath.Clean(`C:\Users\alice\repo\main.go`),
			wantStart: 42,
			wantEnd:   0,
		},
		{
			name:      "relative path with backslashes",
			raw:       `internal\engine\engine.go:100-120`,
			wantPath:  filepath.Clean("internal/engine/engine.go"),
			wantStart: 100,
			wantEnd:   120,
		},
		{
			name:      "bare filename with colon line",
			raw:       "LeadRoster.tsx:457",
			wantPath:  filepath.Clean("LeadRoster.tsx"),
			wantStart: 457,
			wantEnd:   0,
		},
		{
			name:      "colon L-prefixed single line and range",
			raw:       "web/src/components/LeadRoster.tsx:L457-L460",
			wantPath:  filepath.Clean("web/src/components/LeadRoster.tsx"),
			wantStart: 457,
			wantEnd:   460,
		},
		{
			name:      "colon L-prefixed line with column",
			raw:       "web/src/components/LeadRoster.tsx:L457:12",
			wantPath:  filepath.Clean("web/src/components/LeadRoster.tsx"),
			wantStart: 457,
			wantEnd:   0,
		},
		{
			name:      "hash fragment with line and column suffix",
			raw:       "file:///Users/alice/repo/LeadRoster.tsx#L457C12",
			wantPath:  filepath.Clean("/Users/alice/repo/LeadRoster.tsx"),
			wantStart: 457,
			wantEnd:   0,
		},
		{
			name:      "hash fragment range with column suffixes",
			raw:       "file:///Users/alice/repo/LeadRoster.tsx#L457C1-L460C20",
			wantPath:  filepath.Clean("/Users/alice/repo/LeadRoster.tsx"),
			wantStart: 457,
			wantEnd:   460,
		},
		{
			name:      "hash fragment with colon column",
			raw:       "web/src/components/LeadRoster.tsx#L457:12",
			wantPath:  filepath.Clean("web/src/components/LeadRoster.tsx"),
			wantStart: 457,
			wantEnd:   0,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			gotPath, gotStart, gotEnd := parseFileRefSpec(tc.raw)
			if gotPath != tc.wantPath || gotStart != tc.wantStart || gotEnd != tc.wantEnd {
				t.Fatalf("parseFileRefSpec(%q) = (%q, %d, %d), want (%q, %d, %d)",
					tc.raw, gotPath, gotStart, gotEnd, tc.wantPath, tc.wantStart, tc.wantEnd)
			}
		})
	}
}

func TestTopicFileRichPreviewAndLocalActionsEndpoints(t *testing.T) {
	t.Parallel()
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "clowder.db")
	repoDir := filepath.Join(tmp, "repo")
	outsideDir := filepath.Join(tmp, "outside")
	if err := os.MkdirAll(filepath.Join(repoDir, "docs"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outsideDir, 0755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(repoDir, "docs", "spec.pdf"), []byte("%PDF-1.4\n%%EOF\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "docs", "demo.html"), []byte("<!doctype html><h1>Hi</h1>"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "docs", "clip.mp4"), []byte("fake-mp4-bytes"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "docs", "note.go"), []byte("package docs\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "docs", "tool.exe"), []byte("MZ\x00\x00"), 0644); err != nil {
		t.Fatal(err)
	}
	outsideFile := filepath.Join(outsideDir, "memo.md")
	if err := os.WriteFile(outsideFile, []byte("# Outside\n"), 0644); err != nil {
		t.Fatal(err)
	}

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

	var revealed []string
	var opened []string
	srv.osHooks.revealFile = func(p string) error {
		revealed = append(revealed, p)
		return nil
	}
	srv.osHooks.openFile = func(p string) error {
		opened = append(opened, p)
		return nil
	}

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	ctx := context.Background()
	proj, err := st.EnsureProject(ctx, "repo", repoDir)
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "File Actions Test"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Health includes host OS.
	hResp, err := http.Get(ts.URL + "/api/v1/health")
	if err != nil {
		t.Fatal(err)
	}
	var health struct {
		OS string `json:"os"`
	}
	_ = json.NewDecoder(hResp.Body).Decode(&health)
	hResp.Body.Close()
	if health.OS != goruntime.GOOS {
		t.Fatalf("expected health os=%q, got %q", goruntime.GOOS, health.OS)
	}

	// 2. PDF preview metadata + raw application/pdf.
	resp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + url.QueryEscape("docs/spec.pdf"))
	if err != nil {
		t.Fatal(err)
	}
	var pdfMeta struct {
		PreviewKind string `json:"previewKind"`
		MimeType    string `json:"mimeType"`
		RawURL      string `json:"rawUrl"`
		DownloadURL string `json:"downloadUrl"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&pdfMeta)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || pdfMeta.PreviewKind != "pdf" || pdfMeta.MimeType != "application/pdf" || pdfMeta.RawURL == "" || pdfMeta.DownloadURL == "" {
		t.Fatalf("unexpected pdf metadata: status=%d %+v", resp.StatusCode, pdfMeta)
	}

	rawPDF, err := http.Get(ts.URL + pdfMeta.RawURL)
	if err != nil {
		t.Fatal(err)
	}
	rawPDF.Body.Close()
	if rawPDF.StatusCode != http.StatusOK || rawPDF.Header.Get("Content-Type") != "application/pdf" {
		t.Fatalf("expected 200 application/pdf, got %d %q", rawPDF.StatusCode, rawPDF.Header.Get("Content-Type"))
	}

	// 3. HTML preview provides sandboxUrl with strict CSP.
	resp, err = http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + url.QueryEscape("docs/demo.html"))
	if err != nil {
		t.Fatal(err)
	}
	var htmlMeta struct {
		PreviewKind string `json:"previewKind"`
		SandboxURL  string `json:"sandboxUrl"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&htmlMeta)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || htmlMeta.PreviewKind != "html" || htmlMeta.SandboxURL == "" {
		t.Fatalf("unexpected html metadata: status=%d %+v", resp.StatusCode, htmlMeta)
	}
	rawHTML, err := http.Get(ts.URL + htmlMeta.SandboxURL)
	if err != nil {
		t.Fatal(err)
	}
	rawHTML.Body.Close()
	if rawHTML.StatusCode != http.StatusOK {
		t.Fatalf("expected sandboxed HTML response, got %d csp=%q", rawHTML.StatusCode, rawHTML.Header.Get("Content-Security-Policy"))
	}
	assertWorksHTMLCSP(t, rawHTML.Header.Get("Content-Security-Policy"))

	// 4. Directory preview returns entries.
	resp, err = http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + url.QueryEscape("docs"))
	if err != nil {
		t.Fatal(err)
	}
	var dirMeta struct {
		PreviewKind string      `json:"previewKind"`
		IsDir       bool        `json:"isDir"`
		Entries     []treeEntry `json:"entries"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&dirMeta)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !dirMeta.IsDir || dirMeta.PreviewKind != "dir" || len(dirMeta.Entries) < 4 {
		t.Fatalf("unexpected dir preview: status=%d %+v", resp.StatusCode, dirMeta)
	}

	// 5. ?download=1 works for non-image allowed files and sets Content-Disposition attachment.
	dlResp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + url.QueryEscape("docs/note.go") + "&download=1")
	if err != nil {
		t.Fatal(err)
	}
	dlBody, _ := io.ReadAll(dlResp.Body)
	dlResp.Body.Close()
	if dlResp.StatusCode != http.StatusOK || !strings.Contains(dlResp.Header.Get("Content-Disposition"), "attachment") || string(dlBody) != "package docs\n" {
		t.Fatalf("unexpected download response: status=%d cd=%q body=%q", dlResp.StatusCode, dlResp.Header.Get("Content-Disposition"), string(dlBody))
	}

	// 6. Outside workspace file preview and download both succeed.
	outResp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/file?path=" + url.QueryEscape(outsideFile))
	if err != nil {
		t.Fatal(err)
	}
	var outMeta struct {
		Content     string `json:"content"`
		DownloadURL string `json:"downloadUrl"`
	}
	_ = json.NewDecoder(outResp.Body).Decode(&outMeta)
	outResp.Body.Close()
	if outResp.StatusCode != http.StatusOK || outMeta.Content != "# Outside\n" || outMeta.DownloadURL == "" {
		t.Fatalf("expected 200 outside file preview, got %d %+v", outResp.StatusCode, outMeta)
	}
	outDLResp, err := http.Get(ts.URL + outMeta.DownloadURL)
	if err != nil {
		t.Fatal(err)
	}
	outDLBody, _ := io.ReadAll(outDLResp.Body)
	outDLResp.Body.Close()
	if outDLResp.StatusCode != http.StatusOK || string(outDLBody) != "# Outside\n" {
		t.Fatalf("expected 200 outside file download, got %d %q", outDLResp.StatusCode, string(outDLBody))
	}

	// 7. POST /file/reveal accepts file:// URI with line range AND existing absolute path outside workspace on loopback.
	postJSON := func(endpoint string, payload any) *http.Response {
		b, _ := json.Marshal(payload)
		r, err := http.Post(ts.URL+endpoint, "application/json", bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	noteAbs := filepath.Join(repoDir, "docs", "note.go")
	fileURI := (&url.URL{Scheme: "file", Path: "/" + strings.TrimPrefix(filepath.ToSlash(noteAbs), "/"), Fragment: "L1-L1"}).String()
	r1 := postJSON("/api/v1/topics/"+tp.ID+"/file/reveal", map[string]string{"path": fileURI})
	r1.Body.Close()
	if r1.StatusCode != http.StatusOK || len(revealed) != 1 {
		t.Fatalf("expected reveal 200 for file URI, got %d revealed=%v", r1.StatusCode, revealed)
	}

	r2 := postJSON("/api/v1/topics/"+tp.ID+"/file/reveal", map[string]string{"path": outsideFile})
	r2.Body.Close()
	if r2.StatusCode != http.StatusOK || len(revealed) != 2 {
		t.Fatalf("expected loopback reveal 200 for existing outside file, got %d revealed=%v", r2.StatusCode, revealed)
	}

	// 8. POST /file/open opens regular file and blocks executable (.exe).
	r3 := postJSON("/api/v1/topics/"+tp.ID+"/file/open", map[string]string{"path": "docs/spec.pdf"})
	r3.Body.Close()
	if r3.StatusCode != http.StatusOK || len(opened) != 1 {
		t.Fatalf("expected open 200 for pdf, got %d opened=%v", r3.StatusCode, opened)
	}

	r4 := postJSON("/api/v1/topics/"+tp.ID+"/file/open", map[string]string{"path": "docs/tool.exe"})
	r4.Body.Close()
	if r4.StatusCode != http.StatusForbidden || len(opened) != 1 {
		t.Fatalf("expected open 403 for .exe, got %d opened=%v", r4.StatusCode, opened)
	}

	// 9. Remote non-loopback request is rejected for reveal/open.
	req := httptest.NewRequest(http.MethodPost, "/api/v1/topics/"+tp.ID+"/file/reveal", strings.NewReader(`{"path":"docs/note.go"}`))
	req.RemoteAddr = "192.168.1.99:54321"
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for remote reveal, got %d", rec.Code)
	}
}

func TestLocalOpenURLEndpoint(t *testing.T) {
	t.Parallel()
	tmp := t.TempDir()
	st, err := store.Open(filepath.Join(tmp, "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	var opened []string
	srv.osHooks.openURL = func(u string) error {
		if u == "https://example.org/busy" {
			return opener.ErrBrowserProfileInUse
		}
		opened = append(opened, u)
		return nil
	}

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	post := func(raw string) int {
		t.Helper()
		b, _ := json.Marshal(map[string]string{"url": raw})
		resp, err := http.Post(ts.URL+"/api/v1/local/open-url", "application/json", bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if raw == "https://example.org/busy" {
			var body struct{ Code string }
			if err := json.NewDecoder(resp.Body).Decode(&body); err != nil || body.Code != "browser_profile_in_use" {
				t.Fatalf("unexpected launch failure: %+v %v", body, err)
			}
		}
		return resp.StatusCode
	}
	if code := post("https://example.org/busy"); code != http.StatusInternalServerError {
		t.Fatalf("unexpected status %d", code)
	}

	if code := post("https://github.com/org/repo"); code != http.StatusOK {
		t.Fatalf("expected 200 for https, got %d", code)
	}
	if code := post("mailto:hi@example.com"); code != http.StatusOK {
		t.Fatalf("expected 200 for mailto, got %d", code)
	}
	for _, bad := range []string{"javascript:alert(1)", "file:///tmp/a", "data:text/html,hi", "https://example.org/\x00", "tel:", ""} {
		if code := post(bad); code != http.StatusBadRequest {
			t.Fatalf("expected 400 for %q, got %d", bad, code)
		}
	}
	if len(opened) != 2 {
		t.Fatalf("expected 2 opened URLs, got %v", opened)
	}

	// Non-loopback rejected
	req := httptest.NewRequest(http.MethodPost, "/api/v1/local/open-url", strings.NewReader(`{"url":"https://example.com"}`))
	req.RemoteAddr = "10.0.0.5:12345"
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for remote open-url, got %d", rec.Code)
	}

	// Remote relay tunnel on loopback RemoteAddr is also rejected.
	tunnelReq := httptest.NewRequest(http.MethodPost, "/api/v1/local/open-url", strings.NewReader(`{"url":"https://example.com"}`))
	tunnelReq = tunnelReq.WithContext(relay.WithRemoteTunnel(tunnelReq.Context()))
	tunnelReq.Host = "127.0.0.1:3030"
	tunnelReq.RemoteAddr = "127.0.0.1:54321"
	tunnelReq.Header.Set("Content-Type", "application/json")
	tunnelRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(tunnelRec, tunnelReq)
	if tunnelRec.Code != http.StatusForbidden || !strings.Contains(tunnelRec.Body.String(), "endpoint blocked over remote tunnel") {
		t.Fatalf("expected 403 remote tunnel guard for open-url, got %d body=%s", tunnelRec.Code, tunnelRec.Body.String())
	}
}

func TestTopicFileOpenSecurityGuards(t *testing.T) {
	t.Parallel()
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "clowder.db")
	repoDir := filepath.Join(tmp, "repo")
	docsDir := filepath.Join(repoDir, "docs")
	if err := os.MkdirAll(docsDir, 0755); err != nil {
		t.Fatal(err)
	}

	// Create harmless files.
	harmlessFiles := []string{"readme.txt", "shot.png", "spec.pdf", "report.docx", "sheet.xlsx", "deck.pptx"}
	for _, name := range harmlessFiles {
		if err := os.WriteFile(filepath.Join(docsDir, name), []byte("ok"), 0644); err != nil {
			t.Fatal(err)
		}
	}

	// Create dangerous files covering the expanded blocklist.
	dangerousFiles := []string{
		"probe.hta", "run.js", "run.jse", "run.wsf", "run.wsh", "run.ws",
		"shortcut.lnk", "site.url", "snapin.msc", "panel.cpl", "explorer.scf", "setup.inf",
		"clickonce.application", "ref.appref-ms", "lib.library-ms", "find.search-ms", "cfg.settingcontent-ms",
		"diag.diagcab", "widget.gadget", "help.chm", "app.jar", "launch.jnlp",
		"patch.msp", "transform.mst", "update.msu", "s.ps2", "s.psc1", "s.psm1", "s.psd1",
		"run.sh", "run.bash", "run.zsh", "inst.pkg", "disk.dmg", "auto.scpt", "auto.osascript",
	}
	for _, name := range dangerousFiles {
		if err := os.WriteFile(filepath.Join(docsDir, name), []byte("payload"), 0644); err != nil {
			t.Fatal(err)
		}
	}

	// Executable bundle directory (.app / .workflow).
	if err := os.MkdirAll(filepath.Join(docsDir, "Evil.app"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(docsDir, "Auto.workflow"), 0755); err != nil {
		t.Fatal(err)
	}

	// Symlink bypasses.
	symlinkSupported := true
	if err := os.Symlink(filepath.Join(docsDir, "probe.hta"), filepath.Join(docsDir, "innocent.txt")); err != nil {
		symlinkSupported = false
	} else {
		_ = os.Symlink(filepath.Join(docsDir, "readme.txt"), filepath.Join(docsDir, "sneaky.hta"))
		_ = os.Symlink(filepath.Join(docsDir, "readme.txt"), filepath.Join(docsDir, "safe-link.txt"))
	}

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

	var opened []string
	var revealed []string
	srv.osHooks.openFile = func(p string) error {
		opened = append(opened, p)
		return nil
	}
	srv.osHooks.revealFile = func(p string) error {
		revealed = append(revealed, p)
		return nil
	}

	ctx := context.Background()
	proj, err := st.EnsureProject(ctx, "repo", repoDir)
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "Open Security Test"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	doLocalPost := func(endpoint, relPath string, remoteTunnel bool) *httptest.ResponseRecorder {
		t.Helper()
		b, _ := json.Marshal(map[string]string{"path": relPath})
		req := httptest.NewRequest(http.MethodPost, endpoint, bytes.NewReader(b))
		req.Host = "127.0.0.1:3030"
		req.RemoteAddr = "127.0.0.1:54321"
		req.Header.Set("Content-Type", "application/json")
		if remoteTunnel {
			req = req.WithContext(relay.WithRemoteTunnel(req.Context()))
		}
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		return rec
	}

	openEndpoint := "/api/v1/topics/" + tp.ID + "/file/open"
	revealEndpoint := "/api/v1/topics/" + tp.ID + "/file/reveal"

	// 1. All dangerous extensions must return 403 with the executable-block error.
	for _, name := range dangerousFiles {
		rec := doLocalPost(openEndpoint, "docs/"+name, false)
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "executable files cannot be launched directly") {
			t.Errorf("POST /file/open %q: got status %d body=%s, want 403 executable block", name, rec.Code, rec.Body.String())
		}
	}

	// 2. Executable bundle directories must return 403.
	for _, dirName := range []string{"docs/Evil.app", "docs/Auto.workflow"} {
		rec := doLocalPost(openEndpoint, dirName, false)
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "executable files cannot be launched directly") {
			t.Errorf("POST /file/open dir %q: got status %d body=%s, want 403 executable block", dirName, rec.Code, rec.Body.String())
		}
	}

	// 3. Trailing dot / whitespace bypasses must return 403.
	for _, bypass := range []string{"docs/probe.hta.", "docs/probe.hta...", "docs/probe.hta. . "} {
		rec := doLocalPost(openEndpoint, bypass, false)
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "executable files cannot be launched directly") {
			t.Errorf("POST /file/open bypass %q: got status %d body=%s, want 403 executable block", bypass, rec.Code, rec.Body.String())
		}
	}

	// 4. Windows NTFS ADS paths must return 403 on both open and reveal.
	for _, ads := range []string{"docs/readme.txt:evil.hta", "docs/probe.hta:stream", "docs/probe.hta::$DATA"} {
		if rec := doLocalPost(openEndpoint, ads, false); rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "executable files cannot be launched directly") {
			t.Errorf("POST /file/open ADS %q: got status %d body=%s, want 403 executable block", ads, rec.Code, rec.Body.String())
		}
		if rec := doLocalPost(revealEndpoint, ads, false); rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "permission denied") {
			t.Errorf("POST /file/reveal ADS %q: got status %d body=%s, want 403 permission denied", ads, rec.Code, rec.Body.String())
		}
	}

	// 5. Symlink bypasses must return 403.
	if symlinkSupported {
		for _, link := range []string{"docs/innocent.txt", "docs/sneaky.hta"} {
			rec := doLocalPost(openEndpoint, link, false)
			if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "executable files cannot be launched directly") {
				t.Errorf("POST /file/open symlink %q: got status %d body=%s, want 403 executable block", link, rec.Code, rec.Body.String())
			}
		}
	}

	// 6. Remote relay tunnel must be rejected with 403 on both /file/open and /file/reveal even for harmless files.
	if rec := doLocalPost(openEndpoint, "docs/readme.txt", true); rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "endpoint blocked over remote tunnel") {
		t.Errorf("POST /file/open via remote tunnel: got status %d body=%s, want 403 remote tunnel guard", rec.Code, rec.Body.String())
	}
	if rec := doLocalPost(revealEndpoint, "docs/readme.txt", true); rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "endpoint blocked over remote tunnel") {
		t.Errorf("POST /file/reveal via remote tunnel: got status %d body=%s, want 403 remote tunnel guard", rec.Code, rec.Body.String())
	}

	if len(opened) != 0 || len(revealed) != 0 {
		t.Fatalf("blocked requests must not invoke opener callbacks: opened=%v revealed=%v", opened, revealed)
	}

	// 7. Harmless files and safe symlinks must still succeed on local loopback.
	for _, name := range harmlessFiles {
		rec := doLocalPost(openEndpoint, "docs/"+name, false)
		if rec.Code != http.StatusOK {
			t.Errorf("POST /file/open harmless %q: got status %d, want 200 (body=%s)", name, rec.Code, rec.Body.String())
		}
	}
	wantOpened := len(harmlessFiles)
	if symlinkSupported {
		rec := doLocalPost(openEndpoint, "docs/safe-link.txt", false)
		if rec.Code != http.StatusOK {
			t.Errorf("POST /file/open safe symlink: got status %d, want 200 (body=%s)", rec.Code, rec.Body.String())
		}
		wantOpened++
	}
	if len(opened) != wantOpened {
		t.Fatalf("expected %d opened harmless files, got %d (%v)", wantOpened, len(opened), opened)
	}
}
