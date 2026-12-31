package server

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func newAttachmentTestServer(t testing.TB) (*Server, *store.Store, *engine.Engine, *runtime.MockRunner, string) {
	t.Helper()
	srv, st, eng, mock, dbPath := newMockTestServer(t, store.Agent{
		ID: "coder", Name: "Coder", DisplayName: "Coder", Adapter: "mock", Available: true,
	})
	eng.SetCLIEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder", dbPath)
	return srv, st, eng, mock, dbPath
}

func uploadMultipartFile(t *testing.T, handler http.Handler, topicID, filename string, data []byte) *httptest.ResponseRecorder {
	t.Helper()
	var fields map[string]string
	if topicID != "" {
		fields = map[string]string{"topicId": topicID}
	}
	return postMultipart(t, handler, "/api/v1/attachments", fields, []multipartFile{{name: filename, data: data}})
}

func TestAttachmentUploadCommitPreviewSearchAndCleanup(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, mock, dbPath := newAttachmentTestServer(t)
	h := srv.Handler()

	// 1. Upload PNG image to staging & verify preview
	rec := uploadMultipartFile(t, h, "", "截图-首页.png", test1x1PNG)
	if rec.Code != http.StatusCreated {
		t.Fatalf("upload png status=%d body=%s", rec.Code, rec.Body.String())
	}
	var imgAtt, txtAtt, tmpAtt store.Attachment
	mustDecodeJSON(t, rec.Body.Bytes(), &imgAtt)
	if !imgAtt.IsImage || imgAtt.MimeType != "image/png" || imgAtt.ID == "" {
		t.Fatalf("unexpected image metadata: %+v", imgAtt)
	}
	getStaged := doJSON(t, h, http.MethodGet, imgAtt.URL, nil, http.StatusOK, nil)
	if getStaged.Header().Get("Content-Type") != "image/png" {
		t.Fatalf("staged ct=%s", getStaged.Header().Get("Content-Type"))
	}

	// 2. Upload text file (valid multi-byte UTF-8 crossing the 8 KiB probe boundary) & delete discarded staged file
	cjkLine := strings.Repeat("中", 8192/3+1)
	recTxt := uploadMultipartFile(t, h, "", "error-trace.log", []byte(cjkLine+"\nline 2\nline 3\n"))
	if recTxt.Code != http.StatusCreated {
		t.Fatalf("upload txt status=%d body=%s", recTxt.Code, recTxt.Body.String())
	}
	mustDecodeJSON(t, recTxt.Body.Bytes(), &txtAtt)
	if txtAtt.IsImage || !txtAtt.IsText || txtAtt.Lines != 3 {
		t.Fatalf("unexpected text metadata: %+v", txtAtt)
	}

	recTmp := uploadMultipartFile(t, h, "", "discard.txt", []byte(cjkLine[:8192]))
	mustDecodeJSON(t, recTmp.Body.Bytes(), &tmpAtt)
	if tmpAtt.IsText || tmpAtt.Lines != 0 {
		t.Fatalf("expected truncated invalid UTF-8 file to stay non-text: %+v", tmpAtt)
	}
	delReq(t, h, "/api/v1/attachments/"+tmpAtt.ID, http.StatusNoContent)
	if _, err := os.Stat(tmpAtt.Path); !os.IsNotExist(err) {
		t.Fatalf("expected staged file removed, stat err=%v", err)
	}

	// 3. Create topic and send attachment-only message
	tp, err := st.CreateTopic(ctx, store.Topic{Title: ""}, nil)
	if err != nil {
		t.Fatal(err)
	}
	postJSON(t, h, "/api/v1/topics/"+tp.ID+"/messages", map[string]any{
		"content": "", "attachmentIds": []string{imgAtt.ID, txtAtt.ID},
	}, http.StatusCreated, nil)
	eng.Wait()

	if updatedTopic, err := st.GetTopic(ctx, tp.ID); err != nil || !strings.Contains(updatedTopic.Title, "截图-首页.png") {
		t.Fatalf("expected auto-derived title with filename, got %+v err=%v", updatedTopic, err)
	}
	if len(mock.Calls) == 0 || len(mock.Calls[0].Attachments) != 2 ||
		!strings.Contains(mock.Calls[0].Prompt, "截图-首页.png") || !strings.Contains(mock.Calls[0].Prompt, "error-trace.log") {
		t.Fatalf("unexpected mock runner call: %+v", mock.Calls)
	}
	attDir, _ := engine.TopicAttachmentsDir(dbPath, tp.ID)
	foundDir := false
	for _, d := range mock.Calls[0].AdditionalDirs {
		if d == attDir {
			foundDir = true
		}
	}
	if !foundDir {
		t.Fatalf("expected %q in AdditionalDirs %v", attDir, mock.Calls[0].AdditionalDirs)
	}

	// 4. Verify committed serving, text preview via /file, global search, and cleanup on topic delete
	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil || len(msgs) == 0 || len(msgs[0].Attachments) != 2 {
		t.Fatalf("expected persisted message attachments, got err=%v msgs=%+v", err, msgs)
	}
	if got := doJSON(t, h, http.MethodGet, msgs[0].Attachments[0].URL, nil, http.StatusOK, nil); !bytes.Equal(got.Body.Bytes(), test1x1PNG) {
		t.Fatalf("served image bytes mismatch")
	}
	var prev struct {
		Name    string `json:"name"`
		Content string `json:"content"`
	}
	getJSON(t, h, "/api/v1/topics/"+tp.ID+"/file?path="+url.QueryEscape(msgs[0].Attachments[1].Path), &prev)
	if prev.Name != "error-trace.log" || !strings.Contains(prev.Content, "line 2") {
		t.Fatalf("unexpected text attachment preview: %+v", prev)
	}
	if searchRes, err := st.Search(ctx, store.SearchOptions{Query: "error-trace"}); err != nil || len(searchRes.Messages) != 1 || !strings.Contains(searchRes.Messages[0].Snippet, "error-trace.log") {
		t.Fatalf("expected search hit on attachment filename, got %+v err=%v", searchRes.Messages, err)
	}

	vdir, _ := engine.TopicVisualDir(dbPath, tp.ID)
	_ = os.MkdirAll(vdir, 0o700)
	_ = os.WriteFile(filepath.Join(vdir, "demo.html"), []byte("<h1>hi</h1>"), 0o600)
	delReq(t, h, "/api/v1/topics/"+tp.ID, http.StatusNoContent)
	if _, err := os.Stat(attDir); !os.IsNotExist(err) {
		t.Fatalf("expected attachment dir cleaned up, err=%v", err)
	}
	if _, err := os.Stat(vdir); !os.IsNotExist(err) {
		t.Fatalf("expected visual dir cleaned up, err=%v", err)
	}
}

func TestAttachmentInvalidIDsRejected(t *testing.T) {
	t.Parallel()
	srv, st, _, _, _ := newAttachmentTestServer(t)
	h := srv.Handler()
	tp, _ := st.CreateTopic(context.Background(), store.Topic{Title: "t"}, nil)

	for _, badID := range []string{"../etc/passwd", "11111111-2222-3333-4444-555555555555"} {
		postJSON(t, h, "/api/v1/topics/"+tp.ID+"/messages", map[string]any{
			"content": "hi", "attachmentIds": []string{badID},
		}, http.StatusBadRequest, nil)
	}
}

func TestSearchTopicFilesFuzzyAndSkipIgnoredDirs(t *testing.T) {
	t.Parallel()
	srv, st, _, _, _ := newAttachmentTestServer(t)
	h := srv.Handler()

	repoDir := t.TempDir()
	for _, rel := range []string{"README.md", "web/src/components/Composer.tsx", "internal/engine/engine.go", "node_modules/pkg/Composer.tsx", ".git/HEAD"} {
		full := filepath.Join(repoDir, rel)
		_ = os.MkdirAll(filepath.Dir(full), 0o755)
		_ = os.WriteFile(full, []byte("x"), 0o644)
	}
	proj, err := st.EnsureProject(context.Background(), "demo", repoDir)
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(context.Background(), store.Topic{Title: "t"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	var out struct {
		Files []topicFileSearchHit `json:"files"`
	}
	getJSON(t, h, "/api/v1/topics/"+tp.ID+"/files/search?q=comp", &out)
	if len(out.Files) != 1 || out.Files[0].RelPath != "web/src/components/Composer.tsx" {
		t.Fatalf("expected only Composer.tsx (skipping node_modules/.git), got %+v", out.Files)
	}
}

func TestToolImageSnapshotAction(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, st, eng, _, _ := newAttachmentTestServer(t)
	h := s.Handler()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "snapshot"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	dir, err := eng.TopicAttachmentsDir(tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	id := "timg_e2c2f87fc6f8461c27893612"
	path := filepath.Join(dir, id+"__design-preview-light.png")
	if err = os.WriteFile(path, test1x1PNG, 0o600); err != nil {
		t.Fatal(err)
	}
	resolve := func(original string) string {
		var result struct{ Path string }
		getJSON(t, h, "/api/v1/topics/"+tp.ID+"/attachments/"+id+"?resolve=1&original="+url.QueryEscape(original), &result)
		return result.Path
	}
	sameResolved := func(a, b string) bool {
		if ea, err := procutil.EvalPath(a); err == nil {
			a = ea
		}
		if eb, err := procutil.EvalPath(b); err == nil {
			b = eb
		}
		return procutil.SamePath(a, b)
	}

	original := filepath.Join(dir, "original.png")
	if err = os.WriteFile(original, test1x1PNG, 0o600); err != nil {
		t.Fatal(err)
	}
	if gotOrig := resolve(original); !sameResolved(gotOrig, original) {
		t.Fatalf("existing original ignored: got %q want %q", gotOrig, original)
	}
	if err = os.Remove(original); err != nil {
		t.Fatal(err)
	}
	ref := resolve(original)
	if !sameResolved(ref, path) || !sameResolved(resolve(""), path) {
		t.Fatalf("snapshot unavailable: ref=%q empty=%q want=%q", ref, resolve(""), path)
	}
	if rec := doJSON(t, h, http.MethodGet, "/api/v1/topics/"+tp.ID+"/file?path="+url.QueryEscape(ref)+"&raw=1", nil, http.StatusOK, nil); !bytes.Equal(rec.Body.Bytes(), test1x1PNG) {
		t.Fatalf("snapshot raw mismatch")
	}
}

func TestQueuedAttachmentAndRejectedPost(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, _, _, _ := newAttachmentTestServer(t)
	h := srv.Handler()
	topic, err := st.CreateTopic(ctx, store.Topic{}, nil)
	if err != nil {
		t.Fatal(err)
	}

	rec := uploadMultipartFile(t, h, topic.ID, "draft.txt", []byte("draft"))
	var att store.Attachment
	mustDecodeJSON(t, rec.Body.Bytes(), &att)
	if _, _, err := st.EnqueueTopicEntry(ctx, store.QueueEntry{
		TopicID: topic.ID, PendingTargets: []string{"agent"}, Attachments: []store.Attachment{att},
	}); err != nil {
		t.Fatal(err)
	}

	if del := doReq(t, h, http.MethodDelete, "/api/v1/attachments/"+att.ID+"?topicId="+topic.ID, nil); del.Code >= 400 {
		t.Fatal(del.Code)
	}
	if get := doJSON(t, h, http.MethodGet, "/api/v1/topics/"+topic.ID+"/attachments/"+att.ID, nil, http.StatusOK, nil); get.Body.String() != "draft" {
		t.Fatalf("queued file unavailable: %s", get.Body.String())
	}
	var body map[string]any
	postJSON(t, h, "/api/v1/topics/"+topic.ID+"/messages", "{}", http.StatusBadRequest, &body)
	if body["messageSaved"] != false {
		t.Fatalf("expected messageSaved=false, got %v", body)
	}
}

func TestPostFailureAfterSaveReportsMessageID(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, _, _ := newAttachmentTestServer(t)
	topic, err := st.CreateTopic(ctx, store.Topic{LeadAgentID: "coder"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	eng.CancelAll()
	var body map[string]any
	postJSON(t, srv.Handler(), "/api/v1/topics/"+topic.ID+"/messages", `{"content":"hello"}`, http.StatusBadRequest, &body)
	msgs, err := st.ListMessages(ctx, topic.ID, 0)
	if err != nil || len(msgs) != 1 || body["messageSaved"] != true || body["messageId"] != msgs[0].ID {
		t.Fatalf("messages=%d err=%v body=%+v", len(msgs), err, body)
	}
}

func TestAttachmentSecurityHeadersAndActiveDocumentBlocking(t *testing.T) {
	t.Parallel()
	srv, st, _, _, _ := newAttachmentTestServer(t)
	h := srv.Handler()
	tp, err := st.CreateTopic(context.Background(), store.Topic{Title: "xss-check"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name, filename     string
		data               []byte
		wantDispositionPfx string
		wantCSP            string
		wantContentType    string
	}{
		{"html", "xss.html", []byte(`<html><body><script>document.body.innerHTML="XSS"</script></body></html>`), "attachment;", attachmentSandboxCSP, ""},
		{"htm", "xss.htm", []byte(`<html><body><script>alert(1)</script></body></html>`), "attachment;", attachmentSandboxCSP, ""},
		{"xhtml", "xss.xhtml", []byte(`<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>`), "attachment;", attachmentSandboxCSP, ""},
		{"shtml", "xss.shtml", []byte(`<html><body><script>alert(1)</script></body></html>`), "attachment;", attachmentSandboxCSP, ""},
		{"mhtml", "xss.mhtml", []byte("MIME-Version: 1.0\r\nContent-Type: multipart/related; boundary=\"b\"\r\n\r\n--b\r\nContent-Type: text/html\r\n\r\n<script>alert(1)</script>\r\n--b--"), "attachment;", attachmentSandboxCSP, ""},
		{"xml", "xss.xml", []byte(`<?xml version="1.0"?><root><script xmlns="http://www.w3.org/1999/xhtml">alert(1)</script></root>`), "attachment;", attachmentSandboxCSP, ""},
		{"xsl", "xss.xsl", []byte(`<?xml version="1.0"?><xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"/>`), "attachment;", attachmentSandboxCSP, ""},
		{"extensionless-html-sniffed", "payload-html", []byte(`<!doctype html><html><body><script>alert(1)</script></body></html>`), "attachment;", attachmentSandboxCSP, ""},
		{"extensionless-xml-sniffed", "payload-xml", []byte(`<?xml version="1.0"?><root><item/></root>`), "attachment;", attachmentSandboxCSP, ""},
		{"svg-sandboxed-image", "evil.svg", []byte(`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script></svg>`), "inline;", attachmentImageSandboxCSP, "image/svg+xml"},
		{"png-image", "shot.png", test1x1PNG, "inline;", attachmentImageSandboxCSP, "image/png"},
		{"plain-text", "notes.txt", []byte("plain text notes\nsecond line\n"), "inline;", attachmentSandboxCSP, "text/plain"},
		{"markdown", "readme.md", []byte("# Title\n\nhello\n"), "inline;", attachmentSandboxCSP, "text/markdown"},
		{"csv", "data.csv", []byte("a,b\n1,2\n"), "inline;", attachmentSandboxCSP, "text/csv"},
		{"tsv", "data.tsv", []byte("a\tb\n1\t2\n"), "inline;", attachmentSandboxCSP, "text/tab-separated-values"},
		{"yaml", "config.yaml", []byte("key: value\n"), "inline;", attachmentSandboxCSP, "text/plain"},
		{"typescript-not-video", "app.ts", []byte("export const x: number = 1;\n"), "inline;", attachmentSandboxCSP, "text/plain"},
		{"rust-not-xml", "main.rs", []byte("fn main() {}\n"), "inline;", attachmentSandboxCSP, "text/plain"},
		{"rtf", "memo.rtf", []byte(`{\rtf1\ansi hello}`), "inline;", attachmentSandboxCSP, "text/rtf"},
		{"pdf", "doc.pdf", []byte("%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n"), "inline;", attachmentSandboxCSP, "application/pdf"},
		{"mp4-video", "clip.mp4", []byte{0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm'}, "attachment;", attachmentSandboxCSP, "video/mp4"},
		{"mov-video", "clip.mov", []byte{0x00, 0x00, 0x00, 0x14, 'f', 't', 'y', 'p', 'q', 't', ' ', ' '}, "attachment;", attachmentSandboxCSP, "video/quicktime"},
		{"binary", "blob.bin", []byte{0x00, 0x01, 0x02, 0x03, 0xff}, "attachment;", attachmentSandboxCSP, ""},
	}

	assertHeaders := func(t *testing.T, label string, rec *httptest.ResponseRecorder, wantDispPfx, wantCSP, wantCT string) {
		t.Helper()
		if rec.Code != http.StatusOK {
			t.Fatalf("%s: status=%d body=%s", label, rec.Code, rec.Body.String())
		}
		csp := rec.Header().Get("Content-Security-Policy")
		if rec.Header().Get("X-Content-Type-Options") != "nosniff" || csp != wantCSP ||
			strings.Contains(csp, "allow-scripts") || strings.Contains(csp, "allow-same-origin") ||
			!strings.HasPrefix(rec.Header().Get("Content-Disposition"), wantDispPfx) {
			t.Fatalf("%s: bad security headers: %+v", label, rec.Header())
		}
		if wantCT != "" && rec.Header().Get("Content-Type") != wantCT {
			t.Fatalf("%s: Content-Type=%q want %q", label, rec.Header().Get("Content-Type"), wantCT)
		}
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			topicUpload := uploadMultipartFile(t, h, tp.ID, tc.filename, tc.data)
			if topicUpload.Code != http.StatusCreated {
				t.Fatalf("topic upload status=%d body=%s", topicUpload.Code, topicUpload.Body.String())
			}
			var topicAtt, stagedAtt store.Attachment
			mustDecodeJSON(t, topicUpload.Body.Bytes(), &topicAtt)
			if tc.wantContentType != "" && topicAtt.MimeType != tc.wantContentType {
				t.Fatalf("topic upload MimeType=%q want %q", topicAtt.MimeType, tc.wantContentType)
			}
			localRec := doReq(t, h, http.MethodGet, "/api/v1/topics/"+tp.ID+"/attachments/"+topicAtt.ID, nil)
			assertHeaders(t, "topic-route", localRec, tc.wantDispositionPfx, tc.wantCSP, tc.wantContentType)
			if cc := localRec.Header().Get("Cache-Control"); cc != "" {
				t.Fatalf("local topic-route should preserve uncached contract, got Cache-Control=%q", cc)
			}
			remoteRec := doReq(t, h, http.MethodGet, "/api/v1/topics/"+tp.ID+"/attachments/"+topicAtt.ID, nil, func(r *http.Request) {
				*r = *r.WithContext(relay.WithRemoteTunnel(r.Context()))
			})
			assertHeaders(t, "remote-topic-route", remoteRec, tc.wantDispositionPfx, tc.wantCSP, tc.wantContentType)
			if got := remoteRec.Header().Get("Cache-Control"); got != "private, max-age=31536000, immutable" {
				t.Fatalf("remote-topic-route Cache-Control=%q want immutable", got)
			}
			assertHeaders(t, "direct-topic-route", doReq(t, h, http.MethodGet, "/api/v1/attachments/"+topicAtt.ID+"?topicId="+tp.ID, nil), tc.wantDispositionPfx, tc.wantCSP, tc.wantContentType)

			stagedUpload := uploadMultipartFile(t, h, "", tc.filename, tc.data)
			if stagedUpload.Code != http.StatusCreated {
				t.Fatalf("staged upload status=%d body=%s", stagedUpload.Code, stagedUpload.Body.String())
			}
			mustDecodeJSON(t, stagedUpload.Body.Bytes(), &stagedAtt)
			if tc.wantContentType != "" && stagedAtt.MimeType != tc.wantContentType {
				t.Fatalf("staged upload MimeType=%q want %q", stagedAtt.MimeType, tc.wantContentType)
			}
			assertHeaders(t, "staged-route", doReq(t, h, http.MethodGet, "/api/v1/attachments/"+stagedAtt.ID, nil), tc.wantDispositionPfx, tc.wantCSP, tc.wantContentType)
			assertHeaders(t, "topic-download", doReq(t, h, http.MethodGet, "/api/v1/topics/"+tp.ID+"/attachments/"+topicAtt.ID+"?download=1", nil), "attachment;", tc.wantCSP, tc.wantContentType)
		})
	}
}

func TestDetectAttachmentMIMEDeterministicCrossPlatform(t *testing.T) {
	t.Parallel()
	// Conflicting client Content-Type headers must not override deterministic cross-platform MIME.
	for _, tc := range []struct {
		filename, headerCT, want string
		sample                   []byte
	}{
		{"DATA.CSV", "application/vnd.ms-excel", "text/csv", []byte("a,b\n1,2\n")},
		{"table.tsv", "application/octet-stream", "text/tab-separated-values", []byte("a\tb\n1\t2\n")},
		{"paper.tex", "application/x-tex", "text/plain", []byte(`\documentclass{article}`)},
		{"doc.rtf", "application/rtf", "text/rtf", []byte(`{\rtf1 hi}`)},
		{"index.ts", "video/mp2t", "text/plain", []byte("export const n = 1;")},
		{"lib.rs", "application/rls-services+xml", "text/plain", []byte("pub fn f() {}")},
		{"Cargo.toml", "", "text/plain", []byte("[package]")},
		{"pkg.json", "", "application/json", []byte(`{"ok":true}`)},
		{"clip.mov", "application/octet-stream", "video/quicktime", []byte{0x00, 0x00, 0x00, 0x14, 'f', 't', 'y', 'p'}},
		{"demo.mp4", "", "video/mp4", []byte{0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p'}},
	} {
		if got := detectAttachmentMIME(tc.filename, tc.headerCT, tc.sample); got != tc.want {
			t.Errorf("detectAttachmentMIME(%q, %q) = %q, want %q", tc.filename, tc.headerCT, got, tc.want)
		}
		if isActiveDocumentType(strings.ToLower(filepath.Ext(tc.filename)), tc.want) {
			t.Errorf("safe attachment %q (%q) classified as active document", tc.filename, tc.want)
		}
	}

	// Active document extensions must NEVER be mapped by deterministicAttachmentMIME or safeTextMIMEs.
	for ext := range activeDocumentExts {
		if m, ok := deterministicAttachmentMIME(ext); ok {
			t.Errorf("active document ext %q in deterministicAttachmentMIME (got %q)", ext, m)
		}
		if _, ok := safeTextMIMEs[ext]; ok {
			t.Errorf("active document ext %q in safeTextMIMEs", ext)
		}
		if !isActiveDocumentType(ext, detectAttachmentMIME("payload"+ext, "", []byte("<doc/>"))) {
			t.Errorf("active document ext %q lost active-document classification", ext)
		}
	}
}

func TestSanitizeCrossPlatformFileNameParity(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ raw, wantAttach, wantWork string }{
		{"a<b>.txt", "a_b_.txt", "a_b_.txt"},
		{"evil.html:stream", "evil.html_stream", "evil.html_stream"},
		{`a:b|c?d*e"f.txt`, "a_b_c_d_e_f.txt", "a_b_c_d_e_f.txt"},
		{"log 12:30:00.txt", "log 12_30_00.txt", "log 12_30_00.txt"},
		{"CON.txt", "_CON.txt", "_CON.txt"},
		{"con.tar.gz", "_con.tar.gz", "_con.tar.gz"},
		{"NUL", "_NUL", "_NUL"},
		{"PRN.md", "_PRN.md", "_PRN.md"},
		{"AUX", "_AUX", "_AUX"},
		{"CONIN$.txt", "_CONIN$.txt", "_CONIN$.txt"},
		{"CONOUT$", "_CONOUT$", "_CONOUT$"},
		{"COM1.log", "_COM1.log", "_COM1.log"},
		{"lpt9", "_lpt9", "_lpt9"},
		{"CON .txt", "_CON .txt", "_CON .txt"},
		{"foo. ", "foo", "foo"},
		{"foo...   ", "foo", "foo"},
		{".hidden.txt", "hidden.txt", "hidden.txt"},
		{"...", "attachment", "work.bin"},
		{" . . ", "attachment", "work.bin"},
		{"", "attachment", "work.bin"},
		{"/", "attachment", "work.bin"},
		{`\`, "attachment", "work.bin"},
		{"\x00\r\n", "attachment", "work.bin"},
		{`C:\Users\alice\a<b>.txt`, "a_b_.txt", "a_b_.txt"},
		{"../../CON.txt", "_CON.txt", "_CON.txt"},
		{"C:evil.txt", "C_evil.txt", "C_evil.txt"},
		{"foo\x00bar\n.txt", "foobar.txt", "foobar.txt"},
		{"截图-首页.png", "截图-首页.png", "截图-首页.png"},
		{"board (1).html", "board (1).html", "board (1).html"},
		{"archive.tar.gz", "archive.tar.gz", "archive.tar.gz"},
	} {
		if got := sanitizeAttachmentName(tc.raw); got != tc.wantAttach || procutil.ValidateFSSegment(got) != nil {
			t.Errorf("sanitizeAttachmentName(%q) = %q, want %q", tc.raw, got, tc.wantAttach)
		}
		if got := sanitizeWorkFileName(tc.raw); got != tc.wantWork || procutil.ValidateFSSegment(got) != nil {
			t.Errorf("sanitizeWorkFileName(%q) = %q, want %q", tc.raw, got, tc.wantWork)
		}
	}
	for _, raw := range []string{
		strings.Repeat("a", 115) + " . . .txt",
		strings.Repeat("猫", 200) + ".md",
		"CON." + strings.Repeat("a", 200),
		strings.Repeat("x", 119) + "   " + strings.Repeat("y", 50),
	} {
		for _, out := range []string{sanitizeAttachmentName(raw), sanitizeWorkFileName(raw)} {
			if err := procutil.ValidateFSSegment(out); err != nil {
				t.Errorf("sanitized long name %q -> %q invalid: %v", raw, out, err)
			}
		}
	}
}

func TestAttachmentUploadCrossPlatformNamesAndErrors(t *testing.T) {
	t.Parallel()
	srv, st, eng, _, dbPath := newAttachmentTestServer(t)
	h := srv.Handler()
	tp, err := st.CreateTopic(context.Background(), store.Topic{Title: "cross-platform"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		rawName string
		payload []byte
	}{
		{"a<b>.txt", []byte("angle-brackets-body")},
		{"evil.html:stream", []byte("test")},
		{"CON.txt", []byte("reserved-con-ext")},
		{"NUL", []byte("reserved-nul-bare")},
		{"foo. ", []byte("trailing-dot-space")},
		{`C:\Users\alice\report:v1?.txt`, []byte("windows-path-chars")},
	} {
		rec := uploadMultipartFile(t, h, tp.ID, tc.rawName, tc.payload)
		if rec.Code != http.StatusCreated {
			t.Fatalf("upload %q status=%d body=%s", tc.rawName, rec.Code, rec.Body.String())
		}
		var att store.Attachment
		mustDecodeJSON(t, rec.Body.Bytes(), &att)
		if err := procutil.ValidateFSSegment(att.Name); err != nil || strings.ContainsAny(att.Name, `<>:"|?*/\`) ||
			att.Size != int64(len(tc.payload)) || filepath.Base(att.Path) != att.ID+"__"+att.Name {
			t.Fatalf("invalid uploaded attachment %q: %+v err=%v", tc.rawName, att, err)
		}
		if got := doJSON(t, h, http.MethodGet, att.URL, nil, http.StatusOK, nil); !bytes.Equal(got.Body.Bytes(), tc.payload) {
			t.Fatalf("download mismatch for %q", tc.rawName)
		}
	}

	// Blocked stagingDir and worksRoot return 500 without leaking host paths.
	hostRoot := filepath.Dir(dbPath)
	stagingDir, err := eng.StagingAttachmentsDir()
	if err != nil {
		t.Fatal(err)
	}
	_ = os.MkdirAll(filepath.Dir(stagingDir), 0o700)
	if err := os.WriteFile(stagingDir, []byte("blocker"), 0o600); err != nil {
		t.Fatal(err)
	}
	rec := uploadMultipartFile(t, h, "", "plain.txt", []byte("hello"))
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 when stagingDir blocked, got %d", rec.Code)
	}
	assertJSONErrorNoPathLeak(t, "attachment upload error", rec.Body.Bytes(), hostRoot, stagingDir)

	worksRoot, err := eng.WorksRootDir()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(worksRoot, []byte("blocker"), 0o600); err != nil {
		t.Fatal(err)
	}
	wRec := postMultipart(t, h, "/api/v1/works", map[string]string{"slug": "blocked-root", "silent": "1"}, []multipartFile{{name: "plain.txt", data: []byte("hi")}})
	if wRec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 when worksRoot blocked, got %d", wRec.Code)
	}
	assertJSONErrorNoPathLeak(t, "work publish error", wRec.Body.Bytes(), hostRoot, worksRoot)
}

func TestAttachmentRemoteTunnelLimitAndVideoExt(t *testing.T) {
	t.Parallel()
	srv, st, _, _, _ := newAttachmentTestServer(t)
	h := srv.Handler()
	tp, err := st.CreateTopic(context.Background(), store.Topic{Title: "remote-limit"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	// Extensionless video with Content-Type should receive a matching video extension.
	if got := preferredExtForMIME("video/quicktime"); got != ".mov" {
		t.Fatalf("preferredExtForMIME(video/quicktime) = %q, want .mov", got)
	}

	payload := bytes.Repeat([]byte("v"), relay.MaxTunnelRawMediaBytes+1)
	// Over remote tunnel, >8 MiB is rejected with 413.
	remoteRec := postMultipart(t, h, "/api/v1/attachments", map[string]string{"topicId": tp.ID}, []multipartFile{{name: "clip.mp4", data: payload}}, func(r *http.Request) {
		*r = *r.WithContext(relay.WithRemoteTunnel(r.Context()))
	})
	if remoteRec.Code != http.StatusRequestEntityTooLarge || !strings.Contains(remoteRec.Body.String(), "8 MB") {
		t.Fatalf("remote upload >8MB: status=%d body=%s", remoteRec.Code, remoteRec.Body.String())
	}

	// Direct LAN E2EE tunnel bypasses the 8 MiB public-relay cap.
	directRec := postMultipart(t, h, "/api/v1/attachments", map[string]string{"topicId": tp.ID}, []multipartFile{{name: "clip.mp4", data: payload}}, func(r *http.Request) {
		*r = *r.WithContext(relay.WithDirectTunnel(relay.WithRemoteTunnel(r.Context())))
	})
	if directRec.Code != http.StatusCreated {
		t.Fatalf("direct LAN tunnel upload >8MB video: status=%d body=%s", directRec.Code, directRec.Body.String())
	}

	// Direct localhost upload of the same 8 MiB + 1 video succeeds without artificial local caps.
	localRec := uploadMultipartFile(t, h, tp.ID, "clip.mp4", payload)
	if localRec.Code != http.StatusCreated {
		t.Fatalf("local upload >8MB video: status=%d body=%s", localRec.Code, localRec.Body.String())
	}
	var att store.Attachment
	mustDecodeJSON(t, localRec.Body.Bytes(), &att)
	if att.IsImage || att.MimeType != "video/mp4" || att.Size != int64(len(payload)) {
		t.Fatalf("unexpected video attachment: %+v", att)
	}
}
