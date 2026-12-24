package server

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"mime/multipart"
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

const test1x1PNGBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="

func newAttachmentTestServer(t testing.TB) (*Server, *store.Store, *engine.Engine, *runtime.MockRunner, string) {
	t.Helper()
	tmpDir := t.TempDir()
	dbPath := filepath.Join(tmpDir, "clowder.db")

	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	mock := runtime.NewMockRunner()
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	_, err = st.CreateAgent(context.Background(), store.Agent{
		ID:          "coder",
		Name:        "Coder",
		DisplayName: "Coder",
		Adapter:     "mock",
		Available:   true,
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}

	eng := engine.New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder", dbPath)
	srv := New(st, eng, reg)
	t.Cleanup(func() { _ = srv.Close() })
	return srv, st, eng, mock, dbPath
}

func uploadMultipartFile(t *testing.T, handler http.Handler, topicID, filename string, data []byte) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	if topicID != "" {
		if err := mw.WriteField("topicId", topicID); err != nil {
			t.Fatalf("write topicId field: %v", err)
		}
	}
	fw, err := mw.CreateFormFile("file", filename)
	if err != nil {
		t.Fatalf("create form file: %v", err)
	}
	if _, err := fw.Write(data); err != nil {
		t.Fatalf("write file data: %v", err)
	}
	if err := mw.Close(); err != nil {
		t.Fatalf("close multipart: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/v1/attachments", &buf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec
}

func TestAttachmentUploadCommitPreviewSearchAndCleanup(t *testing.T) {
	t.Parallel()
	srv, st, eng, mock, dbPath := newAttachmentTestServer(t)
	h := srv.Handler()

	// 1. Upload PNG image to staging (simulating NewTopicDraft before topic creation)
	pngBytes, err := base64.StdEncoding.DecodeString(test1x1PNGBase64)
	if err != nil {
		t.Fatalf("decode png: %v", err)
	}
	rec := uploadMultipartFile(t, h, "", "截图-首页.png", pngBytes)
	if rec.Code != http.StatusCreated {
		t.Fatalf("upload png status=%d body=%s", rec.Code, rec.Body.String())
	}
	var imgAtt store.Attachment
	if err := json.Unmarshal(rec.Body.Bytes(), &imgAtt); err != nil {
		t.Fatalf("unmarshal img att: %v", err)
	}
	if !imgAtt.IsImage || imgAtt.MimeType != "image/png" || imgAtt.ID == "" {
		t.Fatalf("unexpected image metadata: %+v", imgAtt)
	}

	// Verify staging preview works
	getStaged := httptest.NewRecorder()
	h.ServeHTTP(getStaged, httptest.NewRequest(http.MethodGet, imgAtt.URL, nil))
	if getStaged.Code != http.StatusOK || getStaged.Header().Get("Content-Type") != "image/png" {
		t.Fatalf("staged get failed: code=%d ct=%s", getStaged.Code, getStaged.Header().Get("Content-Type"))
	}

	// 2. Upload text file to staging and delete another unsent one
	txtData := []byte("line 1\nline 2\nline 3\n")
	recTxt := uploadMultipartFile(t, h, "", "error-trace.log", txtData)
	if recTxt.Code != http.StatusCreated {
		t.Fatalf("upload txt status=%d body=%s", recTxt.Code, recTxt.Body.String())
	}
	var txtAtt store.Attachment
	_ = json.Unmarshal(recTxt.Body.Bytes(), &txtAtt)
	if txtAtt.IsImage || !txtAtt.IsText || txtAtt.Lines != 3 {
		t.Fatalf("unexpected text metadata: %+v", txtAtt)
	}

	recTmp := uploadMultipartFile(t, h, "", "discard.txt", []byte("temp"))
	var tmpAtt store.Attachment
	_ = json.Unmarshal(recTmp.Body.Bytes(), &tmpAtt)
	delTmp := httptest.NewRecorder()
	h.ServeHTTP(delTmp, httptest.NewRequest(http.MethodDelete, "/api/v1/attachments/"+tmpAtt.ID, nil))
	if delTmp.Code != http.StatusNoContent {
		t.Fatalf("delete staged status=%d", delTmp.Code)
	}
	if _, err := os.Stat(tmpAtt.Path); !os.IsNotExist(err) {
		t.Fatalf("expected staged file removed, stat err=%v", err)
	}

	// 3. Create topic and send an attachment-only message (empty content)
	tp, err := st.CreateTopic(context.Background(), store.Topic{Title: ""}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	postBody, _ := json.Marshal(map[string]any{
		"content":       "",
		"attachmentIds": []string{imgAtt.ID, txtAtt.ID},
	})
	postRec := httptest.NewRecorder()
	postReq := httptest.NewRequest(http.MethodPost, "/api/v1/topics/"+tp.ID+"/messages", bytes.NewReader(postBody))
	postReq.Header.Set("Content-Type", "application/json")
	h.ServeHTTP(postRec, postReq)
	if postRec.Code != http.StatusCreated {
		t.Fatalf("post attachment-only message failed: code=%d body=%s", postRec.Code, postRec.Body.String())
	}
	eng.Wait()

	// Verify auto-title derived from first attachment
	updatedTopic, err := st.GetTopic(context.Background(), tp.ID)
	if err != nil {
		t.Fatalf("get topic: %v", err)
	}
	if !strings.Contains(updatedTopic.Title, "截图-首页.png") {
		t.Fatalf("expected auto-derived title with filename, got %q", updatedTopic.Title)
	}

	// Verify mock runner received attachments and additional dir
	if len(mock.Calls) == 0 {
		t.Fatalf("expected mock agent called")
	}
	call := mock.Calls[0]
	if len(call.Attachments) != 2 {
		t.Fatalf("expected 2 attachments passed to runner, got %d", len(call.Attachments))
	}
	if !strings.Contains(call.Prompt, "截图-首页.png") || !strings.Contains(call.Prompt, "error-trace.log") {
		t.Fatalf("expected prompt to list attachments, got %q", call.Prompt)
	}
	attDir, _ := engine.TopicAttachmentsDir(dbPath, tp.ID)
	foundDir := false
	for _, d := range call.AdditionalDirs {
		if d == attDir {
			foundDir = true
		}
	}
	if !foundDir {
		t.Fatalf("expected topic attachment dir %q in AdditionalDirs %v", attDir, call.AdditionalDirs)
	}

	// 4. Verify committed topic attachment serving and text preview via /file
	msgs, err := st.ListMessages(context.Background(), tp.ID, 0)
	if err != nil || len(msgs) == 0 || len(msgs[0].Attachments) != 2 {
		t.Fatalf("expected persisted message attachments, got err=%v msgs=%+v", err, msgs)
	}
	committedImg := msgs[0].Attachments[0]
	committedTxt := msgs[0].Attachments[1]

	getCommitted := httptest.NewRecorder()
	h.ServeHTTP(getCommitted, httptest.NewRequest(http.MethodGet, committedImg.URL, nil))
	if getCommitted.Code != http.StatusOK {
		t.Fatalf("get committed image failed: code=%d", getCommitted.Code)
	}
	bodyBytes, _ := io.ReadAll(getCommitted.Body)
	if !bytes.Equal(bodyBytes, pngBytes) {
		t.Fatalf("served image bytes mismatch")
	}

	filePrevRec := httptest.NewRecorder()
	h.ServeHTTP(filePrevRec, httptest.NewRequest(http.MethodGet, "/api/v1/topics/"+tp.ID+"/file?path="+committedTxt.Path, nil))
	if filePrevRec.Code != http.StatusOK {
		t.Fatalf("preview text attachment failed: code=%d body=%s", filePrevRec.Code, filePrevRec.Body.String())
	}
	var prev struct {
		Name    string `json:"name"`
		RelPath string `json:"relPath"`
		Content string `json:"content"`
	}
	_ = json.Unmarshal(filePrevRec.Body.Bytes(), &prev)
	if prev.Name != "error-trace.log" || !strings.Contains(prev.Content, "line 2") {
		t.Fatalf("unexpected text attachment preview: %+v", prev)
	}

	// 5. Verify global search matches attachment filename on attachment-only message
	searchRes, err := st.Search(context.Background(), store.SearchOptions{Query: "error-trace"})
	if err != nil {
		t.Fatalf("search failed: %v", err)
	}
	if len(searchRes.Messages) != 1 || !strings.Contains(searchRes.Messages[0].Snippet, "error-trace.log") {
		t.Fatalf("expected search hit on attachment filename, got %+v", searchRes.Messages)
	}

	// 6. Verify deleting topic removes both .attachments/<id> and .visuals/<id>
	vdir, _ := engine.TopicVisualDir(dbPath, tp.ID)
	_ = os.MkdirAll(vdir, 0o700)
	_ = os.WriteFile(filepath.Join(vdir, "demo.html"), []byte("<h1>hi</h1>"), 0o600)

	delRec := httptest.NewRecorder()
	h.ServeHTTP(delRec, httptest.NewRequest(http.MethodDelete, "/api/v1/topics/"+tp.ID, nil))
	if delRec.Code != http.StatusNoContent {
		t.Fatalf("delete topic status=%d", delRec.Code)
	}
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

	// Path traversal attempt in attachment ID
	postBody, _ := json.Marshal(map[string]any{
		"content":       "hi",
		"attachmentIds": []string{"../etc/passwd"},
	})
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/topics/"+tp.ID+"/messages", bytes.NewReader(postBody)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid attachment id, got %d", rec.Code)
	}

	// Non-existent attachment ID
	postBody2, _ := json.Marshal(map[string]any{
		"content":       "hi",
		"attachmentIds": []string{"11111111-2222-3333-4444-555555555555"},
	})
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, httptest.NewRequest(http.MethodPost, "/api/v1/topics/"+tp.ID+"/messages", bytes.NewReader(postBody2)))
	if rec2.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for missing attachment id, got %d", rec2.Code)
	}
}

func TestSearchTopicFilesFuzzyAndSkipIgnoredDirs(t *testing.T) {
	t.Parallel()
	srv, st, _, _, _ := newAttachmentTestServer(t)
	h := srv.Handler()

	repoDir := t.TempDir()
	mustWrite := func(rel string) {
		full := filepath.Join(repoDir, rel)
		_ = os.MkdirAll(filepath.Dir(full), 0o755)
		_ = os.WriteFile(full, []byte("x"), 0o644)
	}
	mustWrite("README.md")
	mustWrite("web/src/components/Composer.tsx")
	mustWrite("internal/engine/engine.go")
	mustWrite("node_modules/pkg/Composer.tsx")
	mustWrite(".git/HEAD")

	proj, err := st.EnsureProject(context.Background(), "demo", repoDir)
	if err != nil {
		t.Fatalf("ensure project: %v", err)
	}
	tp, err := st.CreateTopic(context.Background(), store.Topic{Title: "t"}, []string{proj.ID})
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/topics/"+tp.ID+"/files/search?q=comp", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("search files status=%d body=%s", rec.Code, rec.Body.String())
	}
	var out struct {
		Files []topicFileSearchHit `json:"files"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	if len(out.Files) != 1 || out.Files[0].RelPath != "web/src/components/Composer.tsx" {
		t.Fatalf("expected only Composer.tsx (skipping node_modules/.git), got %+v", out.Files)
	}
}

func TestToolImageSnapshotAction(t *testing.T) {
	t.Parallel()
	s, st, eng, _, _ := newAttachmentTestServer(t)
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "snapshot"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	dir, err := eng.TopicAttachmentsDir(tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	id := "timg_e2c2f87fc6f8461c27893612"
	path := filepath.Join(dir, id+"__design-preview-light.png")
	data, _ := base64.StdEncoding.DecodeString(test1x1PNGBase64)
	if err = os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	resolve := func(original string) string {
		r := httptest.NewRequest("GET", "/attachments/"+id+"?resolve=1&original="+url.QueryEscape(original), nil)
		r.SetPathValue("id", tp.ID)
		r.SetPathValue("attId", id)
		w := httptest.NewRecorder()
		s.handleGetTopicAttachment(w, r)
		var result struct{ Path string }
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		return result.Path
	}
	sameResolved := func(a, b string) bool {
		if ea, err := filepath.EvalSymlinks(a); err == nil {
			a = ea
		}
		if eb, err := filepath.EvalSymlinks(b); err == nil {
			b = eb
		}
		return procutil.SamePath(a, b)
	}
	original := filepath.Join(dir, "original.png")
	if err = os.WriteFile(original, data, 0600); err != nil {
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
	got, _, err := s.resolveTopicLocalActionPath(ctx, tp.ID, ref)
	if err != nil || !sameResolved(got, path) {
		t.Fatalf("got %q want %q err=%v", got, path, err)
	}
	r := httptest.NewRequest("GET", "/file?path="+url.QueryEscape(ref)+"&raw=1", nil)
	r.SetPathValue("id", tp.ID)
	w := httptest.NewRecorder()
	s.handleGetTopicFile(w, r)
	if !bytes.Equal(w.Body.Bytes(), data) {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
}

func TestQueuedAttachmentAndRejectedPost(t *testing.T) {
	t.Parallel()
	srv, st, _, _, _ := newAttachmentTestServer(t)
	ctx := context.Background()
	topic, err := st.CreateTopic(ctx, store.Topic{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	h := srv.Handler()
	rec := uploadMultipartFile(t, h, topic.ID, "draft.txt", []byte("draft"))
	var att store.Attachment
	if err := json.Unmarshal(rec.Body.Bytes(), &att); err != nil || att.ID == "" {
		t.Fatal(rec.Body.String())
	}
	_, _, err = st.EnqueueTopicEntry(ctx, store.QueueEntry{
		TopicID: topic.ID, PendingTargets: []string{"agent"}, Attachments: []store.Attachment{att},
	})
	if err != nil {
		t.Fatal(err)
	}
	base := "/api/v1/topics/" + topic.ID
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/attachments/"+att.ID+"?topicId="+topic.ID, nil))
	if rec.Code >= 400 {
		t.Fatal(rec.Code)
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, base+"/attachments/"+att.ID, nil))
	if rec.Code != http.StatusOK || rec.Body.String() != "draft" {
		t.Fatalf("queued file unavailable: %d %s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, base+"/messages", bytes.NewBufferString("{}")))
	var body map[string]any
	if json.Unmarshal(rec.Body.Bytes(), &body) != nil || rec.Code != 400 || body["messageSaved"] != false {
		t.Fatal(rec.Code, rec.Body.String())
	}
}

func TestPostFailureAfterSaveReportsMessageID(t *testing.T) {
	t.Parallel()
	srv, st, eng, _, _ := newAttachmentTestServer(t)
	ctx := context.Background()
	topic, err := st.CreateTopic(ctx, store.Topic{LeadAgentID: "coder"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	eng.CancelAll()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/v1/topics/"+topic.ID+"/messages", bytes.NewBufferString(`{"content":"hello"}`))
	srv.Handler().ServeHTTP(rec, req)
	var body map[string]any
	msgs, err := st.ListMessages(ctx, topic.ID, 0)
	if err != nil || len(msgs) != 1 || rec.Code != 400 || json.Unmarshal(rec.Body.Bytes(), &body) != nil ||
		body["messageSaved"] != true || body["messageId"] != msgs[0].ID {
		t.Fatalf("messages=%d err=%v status=%d body=%s", len(msgs), err, rec.Code, rec.Body.String())
	}
}

func TestAttachmentSecurityHeadersAndActiveDocumentBlocking(t *testing.T) {
	t.Parallel()
	srv, st, _, _, _ := newAttachmentTestServer(t)
	h := srv.Handler()
	tp, err := st.CreateTopic(context.Background(), store.Topic{Title: "xss-check"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	pngBytes, err := base64.StdEncoding.DecodeString(test1x1PNGBase64)
	if err != nil {
		t.Fatalf("decode png: %v", err)
	}

	cases := []struct {
		name               string
		filename           string
		data               []byte
		wantDispositionPfx string
		wantCSP            string
		wantContentType    string
	}{
		{
			name:               "html",
			filename:           "xss.html",
			data:               []byte(`<html><body><script>document.body.innerHTML="XSS"</script></body></html>`),
			wantDispositionPfx: "attachment;",
			wantCSP:            attachmentSandboxCSP,
		},
		{
			name:               "htm",
			filename:           "xss.htm",
			data:               []byte(`<html><body><script>alert(1)</script></body></html>`),
			wantDispositionPfx: "attachment;",
			wantCSP:            attachmentSandboxCSP,
		},
		{
			name:               "xhtml",
			filename:           "xss.xhtml",
			data:               []byte(`<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>`),
			wantDispositionPfx: "attachment;",
			wantCSP:            attachmentSandboxCSP,
		},
		{
			name:               "shtml",
			filename:           "xss.shtml",
			data:               []byte(`<html><body><script>alert(1)</script></body></html>`),
			wantDispositionPfx: "attachment;",
			wantCSP:            attachmentSandboxCSP,
		},
		{
			name:               "mhtml",
			filename:           "xss.mhtml",
			data:               []byte("MIME-Version: 1.0\r\nContent-Type: multipart/related; boundary=\"b\"\r\n\r\n--b\r\nContent-Type: text/html\r\n\r\n<script>alert(1)</script>\r\n--b--"),
			wantDispositionPfx: "attachment;",
			wantCSP:            attachmentSandboxCSP,
		},
		{
			name:               "xml",
			filename:           "xss.xml",
			data:               []byte(`<?xml version="1.0"?><root><script xmlns="http://www.w3.org/1999/xhtml">alert(1)</script></root>`),
			wantDispositionPfx: "attachment;",
			wantCSP:            attachmentSandboxCSP,
		},
		{
			name:               "xsl",
			filename:           "xss.xsl",
			data:               []byte(`<?xml version="1.0"?><xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"/>`),
			wantDispositionPfx: "attachment;",
			wantCSP:            attachmentSandboxCSP,
		},
		{
			name:               "extensionless-html-sniffed",
			filename:           "payload-html",
			data:               []byte(`<!doctype html><html><body><script>alert(1)</script></body></html>`),
			wantDispositionPfx: "attachment;",
			wantCSP:            attachmentSandboxCSP,
		},
		{
			name:               "extensionless-xml-sniffed",
			filename:           "payload-xml",
			data:               []byte(`<?xml version="1.0"?><root><item/></root>`),
			wantDispositionPfx: "attachment;",
			wantCSP:            attachmentSandboxCSP,
		},
		{
			name:               "svg-sandboxed-image",
			filename:           "evil.svg",
			data:               []byte(`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script></svg>`),
			wantDispositionPfx: "inline;",
			wantCSP:            attachmentImageSandboxCSP,
			wantContentType:    "image/svg+xml",
		},
		{
			name:               "png-image",
			filename:           "shot.png",
			data:               pngBytes,
			wantDispositionPfx: "inline;",
			wantCSP:            attachmentImageSandboxCSP,
			wantContentType:    "image/png",
		},
		{
			name:               "plain-text",
			filename:           "notes.txt",
			data:               []byte("plain text notes\nsecond line\n"),
			wantDispositionPfx: "inline;",
			wantCSP:            attachmentSandboxCSP,
			wantContentType:    "text/plain",
		},
		{
			name:               "markdown",
			filename:           "readme.md",
			data:               []byte("# Title\n\nhello\n"),
			wantDispositionPfx: "inline;",
			wantCSP:            attachmentSandboxCSP,
			wantContentType:    "text/markdown",
		},
		{
			name:               "csv",
			filename:           "data.csv",
			data:               []byte("a,b\n1,2\n"),
			wantDispositionPfx: "inline;",
			wantCSP:            attachmentSandboxCSP,
			wantContentType:    "text/csv",
		},
		{
			name:               "tsv",
			filename:           "data.tsv",
			data:               []byte("a\tb\n1\t2\n"),
			wantDispositionPfx: "inline;",
			wantCSP:            attachmentSandboxCSP,
			wantContentType:    "text/tab-separated-values",
		},
		{
			name:               "yaml",
			filename:           "config.yaml",
			data:               []byte("key: value\n"),
			wantDispositionPfx: "inline;",
			wantCSP:            attachmentSandboxCSP,
			wantContentType:    "text/plain",
		},
		{
			name:               "typescript-not-video",
			filename:           "app.ts",
			data:               []byte("export const x: number = 1;\n"),
			wantDispositionPfx: "inline;",
			wantCSP:            attachmentSandboxCSP,
			wantContentType:    "text/plain",
		},
		{
			name:               "rust-not-xml",
			filename:           "main.rs",
			data:               []byte("fn main() {}\n"),
			wantDispositionPfx: "inline;",
			wantCSP:            attachmentSandboxCSP,
			wantContentType:    "text/plain",
		},
		{
			name:               "rtf",
			filename:           "memo.rtf",
			data:               []byte(`{\rtf1\ansi hello}`),
			wantDispositionPfx: "inline;",
			wantCSP:            attachmentSandboxCSP,
			wantContentType:    "text/rtf",
		},
		{
			name:               "pdf",
			filename:           "doc.pdf",
			data:               []byte("%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n"),
			wantDispositionPfx: "inline;",
			wantCSP:            attachmentSandboxCSP,
			wantContentType:    "application/pdf",
		},
		{
			name:               "binary",
			filename:           "blob.bin",
			data:               []byte{0x00, 0x01, 0x02, 0x03, 0xff},
			wantDispositionPfx: "attachment;",
			wantCSP:            attachmentSandboxCSP,
		},
	}

	assertHeaders := func(t *testing.T, label string, rec *httptest.ResponseRecorder, wantDispPfx, wantCSP, wantCT string) {
		t.Helper()
		if rec.Code != http.StatusOK {
			t.Fatalf("%s: status=%d body=%s", label, rec.Code, rec.Body.String())
		}
		if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
			t.Fatalf("%s: X-Content-Type-Options=%q want %q", label, got, "nosniff")
		}
		if got := rec.Header().Get("Content-Security-Policy"); got != wantCSP {
			t.Fatalf("%s: Content-Security-Policy=%q want %q", label, got, wantCSP)
		}
		if strings.Contains(rec.Header().Get("Content-Security-Policy"), "allow-scripts") ||
			strings.Contains(rec.Header().Get("Content-Security-Policy"), "allow-same-origin") {
			t.Fatalf("%s: CSP must not allow scripts or same-origin: %q", label, rec.Header().Get("Content-Security-Policy"))
		}
		if got := rec.Header().Get("Content-Disposition"); !strings.HasPrefix(got, wantDispPfx) {
			t.Fatalf("%s: Content-Disposition=%q want prefix %q", label, got, wantDispPfx)
		}
		if wantCT != "" {
			if got := rec.Header().Get("Content-Type"); got != wantCT {
				t.Fatalf("%s: Content-Type=%q want %q", label, got, wantCT)
			}
		}
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			// Upload directly to topic and verify both /api/v1/topics/{id}/attachments/{attId}
			// and /api/v1/attachments/{attId}?topicId={id} as well as staging /api/v1/attachments/{attId}.
			topicUpload := uploadMultipartFile(t, h, tp.ID, tc.filename, tc.data)
			if topicUpload.Code != http.StatusCreated {
				t.Fatalf("topic upload status=%d body=%s", topicUpload.Code, topicUpload.Body.String())
			}
			var topicAtt store.Attachment
			if err := json.Unmarshal(topicUpload.Body.Bytes(), &topicAtt); err != nil {
				t.Fatalf("decode topic att: %v", err)
			}
			if tc.wantContentType != "" && topicAtt.MimeType != tc.wantContentType {
				t.Fatalf("topic upload MimeType=%q want %q", topicAtt.MimeType, tc.wantContentType)
			}

			topicGet := httptest.NewRecorder()
			h.ServeHTTP(topicGet, httptest.NewRequest(http.MethodGet, "/api/v1/topics/"+tp.ID+"/attachments/"+topicAtt.ID, nil))
			assertHeaders(t, "topic-route", topicGet, tc.wantDispositionPfx, tc.wantCSP, tc.wantContentType)

			directGet := httptest.NewRecorder()
			h.ServeHTTP(directGet, httptest.NewRequest(http.MethodGet, "/api/v1/attachments/"+topicAtt.ID+"?topicId="+tp.ID, nil))
			assertHeaders(t, "direct-topic-route", directGet, tc.wantDispositionPfx, tc.wantCSP, tc.wantContentType)

			stagedUpload := uploadMultipartFile(t, h, "", tc.filename, tc.data)
			if stagedUpload.Code != http.StatusCreated {
				t.Fatalf("staged upload status=%d body=%s", stagedUpload.Code, stagedUpload.Body.String())
			}
			var stagedAtt store.Attachment
			if err := json.Unmarshal(stagedUpload.Body.Bytes(), &stagedAtt); err != nil {
				t.Fatalf("decode staged att: %v", err)
			}
			if tc.wantContentType != "" && stagedAtt.MimeType != tc.wantContentType {
				t.Fatalf("staged upload MimeType=%q want %q", stagedAtt.MimeType, tc.wantContentType)
			}
			stagedGet := httptest.NewRecorder()
			h.ServeHTTP(stagedGet, httptest.NewRequest(http.MethodGet, "/api/v1/attachments/"+stagedAtt.ID, nil))
			assertHeaders(t, "staged-route", stagedGet, tc.wantDispositionPfx, tc.wantCSP, tc.wantContentType)

			// Explicit ?download=1 must always force attachment disposition while preserving sandbox CSP + nosniff.
			dlGet := httptest.NewRecorder()
			h.ServeHTTP(dlGet, httptest.NewRequest(http.MethodGet, "/api/v1/topics/"+tp.ID+"/attachments/"+topicAtt.ID+"?download=1", nil))
			assertHeaders(t, "topic-download", dlGet, "attachment;", tc.wantCSP, tc.wantContentType)
		})
	}
}

func TestDetectAttachmentMIMEDeterministicCrossPlatform(t *testing.T) {
	t.Parallel()

	// Common plain-text, structured-text, config, and code extensions must resolve
	// deterministically without consulting OS MIME tables (e.g. Windows HKCR\.csv ->
	// application/vnd.ms-excel or /etc/mime.types .ts -> video/mp2t, .rs -> +xml),
	// even when a client sends a conflicting Content-Type header.
	cases := []struct {
		filename string
		headerCT string
		sample   []byte
		want     string
	}{
		{filename: "data.csv", headerCT: "", sample: []byte("a,b\n1,2\n"), want: "text/csv"},
		{filename: "DATA.CSV", headerCT: "application/vnd.ms-excel", sample: []byte("a,b\n1,2\n"), want: "text/csv"},
		{filename: "table.tsv", headerCT: "application/octet-stream", sample: []byte("a\tb\n1\t2\n"), want: "text/tab-separated-values"},
		{filename: "notes.txt", headerCT: "", sample: []byte("hello"), want: "text/plain"},
		{filename: "README.md", headerCT: "", sample: []byte("# hi"), want: "text/markdown"},
		{filename: "guide.markdown", headerCT: "", sample: []byte("# hi"), want: "text/markdown"},
		{filename: "app.log", headerCT: "", sample: []byte("INFO ok"), want: "text/plain"},
		{filename: "ci.yaml", headerCT: "", sample: []byte("a: 1"), want: "text/plain"},
		{filename: "ci.yml", headerCT: "", sample: []byte("a: 1"), want: "text/plain"},
		{filename: "Cargo.toml", headerCT: "", sample: []byte("[package]"), want: "text/plain"},
		{filename: "php.ini", headerCT: "", sample: []byte("k=v"), want: "text/plain"},
		{filename: "app.cfg", headerCT: "", sample: []byte("k=v"), want: "text/plain"},
		{filename: "nginx.conf", headerCT: "", sample: []byte("events {}"), want: "text/plain"},
		{filename: "local.env", headerCT: "", sample: []byte("A=1"), want: "text/plain"},
		{filename: "app.properties", headerCT: "", sample: []byte("a=1"), want: "text/plain"},
		{filename: "paper.tex", headerCT: "application/x-tex", sample: []byte(`\documentclass{article}`), want: "text/plain"},
		{filename: "doc.rtf", headerCT: "application/rtf", sample: []byte(`{\rtf1 hi}`), want: "text/rtf"},
		{filename: "index.ts", headerCT: "video/mp2t", sample: []byte("export const n = 1;"), want: "text/plain"},
		{filename: "lib.rs", headerCT: "application/rls-services+xml", sample: []byte("pub fn f() {}"), want: "text/plain"},
		{filename: "pkg.json", headerCT: "", sample: []byte(`{"ok":true}`), want: "application/json"},
		{filename: "report.pdf", headerCT: "", sample: []byte("%PDF-1.4\n"), want: "application/pdf"},
	}
	for _, tc := range cases {
		if got := detectAttachmentMIME(tc.filename, tc.headerCT, tc.sample); got != tc.want {
			t.Errorf("detectAttachmentMIME(%q, %q) = %q, want %q", tc.filename, tc.headerCT, got, tc.want)
		}
		ext := strings.ToLower(filepath.Ext(tc.filename))
		if isActiveDocumentType(ext, tc.want) {
			t.Errorf("safe attachment %q (%q) unexpectedly classified as active document", tc.filename, tc.want)
		}
	}

	// Active document extensions must NEVER be mapped by deterministicAttachmentMIME
	// and must always remain blocked by isActiveDocumentType.
	for ext := range activeDocumentExts {
		if m, ok := deterministicAttachmentMIME(ext); ok {
			t.Errorf("active document ext %q must not appear in deterministicAttachmentMIME (got %q)", ext, m)
		}
		if _, ok := safeTextMIMEs[ext]; ok {
			t.Errorf("active document ext %q must not appear in safeTextMIMEs", ext)
		}
		if !isActiveDocumentType(ext, detectAttachmentMIME("payload"+ext, "", []byte("<doc/>"))) {
			t.Errorf("active document ext %q lost active-document classification", ext)
		}
	}

	// Verify serveTopicFileDownload also uses deterministic MIME (e.g. .csv -> text/csv, .ts -> text/plain).
	tmp := t.TempDir()
	for _, tc := range []struct {
		name   string
		wantCT string
	}{
		{name: "data.csv", wantCT: "text/csv"},
		{name: "app.ts", wantCT: "text/plain"},
	} {
		p := filepath.Join(tmp, tc.name)
		if err := os.WriteFile(p, []byte("a,b\n1,2\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		info, err := os.Stat(p)
		if err != nil {
			t.Fatal(err)
		}
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/download", nil)
		serveTopicFileDownload(rec, req, tc.name, p, tc.name, strings.ToLower(filepath.Ext(tc.name)), "", info, true, false, false)
		if rec.Code != http.StatusOK {
			t.Fatalf("serveTopicFileDownload(%s): status=%d", tc.name, rec.Code)
		}
		if got := rec.Header().Get("Content-Type"); got != tc.wantCT {
			t.Fatalf("serveTopicFileDownload(%s): Content-Type=%q want %q", tc.name, got, tc.wantCT)
		}
	}
}
