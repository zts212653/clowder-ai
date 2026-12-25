package server

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
	_ "modernc.org/sqlite"
)

func publishWorkHTTP(t testing.TB, h http.Handler, fields map[string]string, fileName string, content []byte) workPublication {
	t.Helper()
	rec := postMultipart(t, h, "/api/v1/works", fields, []multipartFile{{name: fileName, data: content}})
	if rec.Code != http.StatusCreated {
		t.Fatalf("publish %s status=%d body=%s", fileName, rec.Code, rec.Body.String())
	}
	var pub workPublication
	mustDecodeJSON(t, rec.Body.Bytes(), &pub)
	return pub
}

func assertWorksHTMLCSP(t *testing.T, csp string) {
	t.Helper()
	directives := map[string]string{}
	for _, part := range strings.Split(csp, ";") {
		if fields := strings.Fields(part); len(fields) > 0 {
			directives[fields[0]] = strings.Join(fields[1:], " ")
		}
	}
	for k, want := range map[string]string{
		"sandbox":     "allow-scripts allow-downloads",
		"default-src": "'none'",
		"connect-src": "'none'",
	} {
		if got := directives[k]; got != want {
			t.Fatalf("expected %s %s, got %q in %q", k, want, got, csp)
		}
	}
}

func TestWorksPublishVersionRawAndDelete(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, dbPath := newTestServer(t, store.Agent{ID: "codex", Name: "Codex", DisplayName: "大橘", Adapter: "mock", Available: true})
	eng.SetCLIEnv("http://127.0.0.1:3030", "clowder", dbPath)
	h := srv.Handler()

	proj, err := st.EnsureProject(ctx, "clowder-ai", filepath.Dir(dbPath))
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "作品测试话题"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Publish v1 HTML work
	pub1 := publishWorkHTTP(t, h, map[string]string{
		"slug": "perf-board", "title": "性能看板", "note": "初版", "topicId": topic.ID, "agentId": "codex",
	}, "board.html", []byte("<!doctype html><h1>v1 board</h1>"))
	if pub1.Work.LatestVersion != 1 || pub1.Work.Kind != store.WorkKindHTML || pub1.MessageID == "" {
		t.Fatalf("unexpected v1 payload: %+v", pub1)
	}
	if msgs, err := st.ListMessages(ctx, topic.ID, 0); err != nil || len(msgs) != 1 || len(msgs[0].WorkRefs) != 1 || msgs[0].WorkRefs[0].WorkID != pub1.Work.ID {
		t.Fatalf("expected inline work card message, got %+v err=%v", msgs, err)
	}

	// 2. Publish v2 reusing the same slug
	pub2 := publishWorkHTTP(t, h, map[string]string{
		"slug": "perf-board", "title": "性能看板终稿", "note": "补充 P95", "topicId": topic.ID, "agentId": "codex",
	}, "board-v2.html", []byte("<!doctype html><h1>v2 board</h1>"))
	if pub2.Work.ID != pub1.Work.ID || pub2.Work.LatestVersion != 2 || len(pub2.Work.Versions) != 2 {
		t.Fatalf("unexpected v2 payload: %+v", pub2)
	}

	// 3. Raw serving serves v1 snapshot with CSP sandbox header
	recV1 := doJSON(t, h, http.MethodGet, pub2.Work.Versions[1].RawURL, nil, http.StatusOK, nil)
	if !strings.Contains(recV1.Body.String(), "v1 board") {
		t.Fatalf("v1 raw mismatch: %s", recV1.Body.String())
	}
	assertWorksHTMLCSP(t, recV1.Result().Header.Get("Content-Security-Policy"))

	// 4. Silent publish extracts doc excerpt and appends zero messages to the topic timeline
	msgsBefore, _ := st.ListMessages(ctx, topic.ID, 0)
	pub3 := publishWorkHTTP(t, h, map[string]string{"topicId": topic.ID, "agentId": "codex", "silent": "1"}, "report.md", []byte("# 压测结论\n\n整体 P95 稳定在 42ms 以内。\n"))
	if pub3.Work.Kind != store.WorkKindDoc || !strings.Contains(pub3.Version.Excerpt, "压测结论") {
		t.Fatalf("expected doc kind and excerpt, got %+v", pub3)
	}
	if msgsAfter, err := st.ListMessages(ctx, topic.ID, 0); err != nil || len(msgsAfter) != len(msgsBefore) {
		t.Fatalf("silent publish mutated topic timeline: before=%d after=%d err=%v", len(msgsBefore), len(msgsAfter), err)
	}

	// 5. Delete work removes DB record and snapshot directory
	worksRoot, _ := eng.WorksRootDir()
	workDir := filepath.Join(worksRoot, pub1.Work.ID)
	if _, err := os.Stat(workDir); err != nil {
		t.Fatalf("expected snapshot dir %s to exist: %v", workDir, err)
	}
	delReq(t, h, "/api/v1/works/"+pub1.Work.ID, http.StatusOK)
	if _, err := os.Stat(workDir); !os.IsNotExist(err) {
		t.Fatalf("expected snapshot dir removed after delete, stat err=%v", err)
	}
}

func TestWorksPublishDuringDMTurnDoesNotPollutePublicTimeline(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, mock, dbPath := newMockTestServer(t,
		store.Agent{ID: "codex", Name: "Codex", DisplayName: "砚砚", Adapter: "mock", Available: true},
		store.Agent{ID: "antigravity", Name: "Antigravity", DisplayName: "斑斑", Adapter: "mock", Available: true},
	)
	eng.SetCLIEnv("http://127.0.0.1:3030", "clowder", dbPath)

	proj, err := st.EnsureProject(ctx, "stream-lm", filepath.Dir(dbPath))
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "DM 交稿隔离测试"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	dmStarted, dmRelease := make(chan struct{}), make(chan struct{})
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-dm-work"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "publishing inside DM"})
		close(dmStarted)
		select {
		case <-dmRelease:
		case <-ctx.Done():
		}
	}

	if _, err := eng.SendPeerDM(ctx, engine.PeerDMInput{
		TopicID: topic.ID, FromAgentID: "codex", ToAgentID: "antigravity", Content: "please check chart",
	}); err != nil {
		t.Fatalf("SendPeerDM: %v", err)
	}
	select {
	case <-dmStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for DM turn to start")
	}

	publishWorkHTTP(t, srv.Handler(), map[string]string{
		"slug": "dm-chart", "title": "DM 产出的图表", "topicId": topic.ID, "agentId": "antigravity",
	}, "chart.html", []byte("<!doctype html><h1>chart</h1>"))

	close(dmRelease)
	eng.Wait()

	msgs, err := st.ListMessages(ctx, topic.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	attachedToDM := false
	for _, m := range msgs {
		if m.Channel == store.ChannelPublic {
			t.Fatalf("unexpected public timeline message created from DM work publish: %+v", m)
		}
		if m.Channel == store.ChannelDM && m.AgentID == "antigravity" && len(m.WorkRefs) == 1 && m.WorkRefs[0].Slug == "dm-chart" {
			attachedToDM = true
		}
	}
	if !attachedToDM {
		t.Fatalf("expected work card to attach onto active DM reply message, msgs=%+v", msgs)
	}
}

func TestDocExcerpt(t *testing.T) {
	t.Parallel()
	for _, char := range []string{"猫", "🐈"} {
		for cut := 0; cut < len(char); cut++ {
			data := []byte("# 标题\n" + strings.Repeat(" ", 4096-cut-len("# 标题\n")) + char)[:4096]
			if got := extractDocExcerpt(data, true, true); got != "标题" {
				t.Errorf("%s cut %d: %q", char, cut, got)
			}
		}
	}
	for _, tc := range []struct {
		raw, want string
		md        bool
	}{
		{"**包含 `code` 的粗体**", "包含 code 的粗体", true},
		{strings.Repeat("猫", 219) + "\n尾", strings.Repeat("猫", 219) + "…", true},
		{"a\x00b", "", true}, {"a\xffb", "", true}, {"a\xe4", "", true},
		{"\ufeff---\r\na: b\r\n...\r\n# 标题\r> - [x] **完成** [链接](u) ![图](p)", "标题\n完成 链接 图", true},
		{"---\n1) __正文__ ~~旧~~ *斜体* `x`", "正文 旧 斜体 x", true},
		{"~~~js\ncode\n~~~\n正文", "正文", true}, {"```go\na := b * c\n```", "a := b * c", true},
		{"| 名字 | 数量 |\n|:---|---:|\n| 猫 | 3 |", "名字 · 数量\n猫 · 3", true},
		{"# **标题**\r\n\n- 文本", "# **标题**\n- 文本", false},
	} {
		if got := extractDocExcerpt([]byte(tc.raw), false, tc.md); got != tc.want {
			t.Errorf("%q: %q", tc.raw, got)
		}
	}
}

func TestWorksLegacyExcerpt(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, db := newTestServer(t)
	eng.SetCLIEnv("http://127.0.0.1", "clowder", db)
	root, err := eng.WorksRootDir()
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"legacy.md", "missing.md", "binary.docx", "binary.pdf"} {
		w, _, err := st.PublishWork(ctx, store.PublishWorkParams{Slug: name, FileName: name, MimeType: "text/plain", Kind: store.WorkKindDoc}, func(id string, v int) (string, int64, error) {
			dir := filepath.Join(root, id, "v1")
			if err := os.MkdirAll(dir, 0700); err != nil {
				return "", 0, err
			}
			data := []byte("# 标题\n正文")
			var err error
			if name != "missing.md" {
				err = os.WriteFile(filepath.Join(dir, name), data, 0600)
			}
			return id + "/v1/" + name, int64(len(data)), err
		})
		if err != nil {
			t.Fatal(err)
		}
		if name != "legacy.md" {
			continue
		}
		for _, method := range []string{http.MethodGet, http.MethodPatch} {
			var got store.Work
			doJSON(t, srv.Handler(), method, "/api/v1/works/"+w.ID, `{"title":"新标题"}`, http.StatusOK, &got)
			if got.Latest == nil || got.Latest.Excerpt != "标题\n正文" || len(got.Versions) != 1 || got.Versions[0].Excerpt != got.Latest.Excerpt {
				t.Fatalf("%s %+v", method, got)
			}
		}
		if saved, err := st.GetWork(ctx, w.ID); err != nil || saved.Latest.Excerpt != "" {
			t.Fatalf("stored %+v %v", saved, err)
		}
	}
	var list struct{ Works []store.Work }
	getJSON(t, srv.Handler(), "/api/v1/works", &list)
	if len(list.Works) != 4 {
		t.Fatalf("%+v", list)
	}
	for _, w := range list.Works {
		if (w.Latest.FileName == "legacy.md") != (w.Latest.Excerpt != "") {
			t.Errorf("%+v", w.Latest)
		}
	}
}

func TestWorksOpenEventAndPublishOpen(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv, st, eng, dbPath := newTestServer(t)
	eng.SetCLIEnv("http://127.0.0.1:3030", "clowder", dbPath)
	h := srv.Handler()

	topic, err := st.CreateTopic(ctx, store.Topic{Title: "原型对比"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	events, cancel := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer cancel()

	// 1. Publish with open=1 emits work_open
	pub := publishWorkHTTP(t, h, map[string]string{
		"topicId": topic.ID, "slug": "proto-open", "title": "可点击原型", "open": "1",
	}, "proto.html", []byte("<!doctype html><html><body>ok</body></html>"))

	sawOpen := false
	deadline := time.After(2 * time.Second)
	for !sawOpen {
		select {
		case ev := <-events:
			if ev.Type == "work_open" {
				oe, ok := ev.Data.(workOpenEvent)
				if !ok || oe.Work.ID != pub.Work.ID || oe.Version != 1 || oe.TopicID != topic.ID {
					t.Fatalf("unexpected work_open payload: %T %+v", ev.Data, ev.Data)
				}
				sawOpen = true
			}
		case <-deadline:
			t.Fatal("timed out waiting for work_open SSE event after publish open=1")
		}
	}

	// 2. Explicit POST /works/{slug}/open emits work_open; missing work returns 404.
	postJSON(t, h, "/api/v1/works/proto-open/open", `{"version":1}`, http.StatusOK, nil)
	select {
	case ev := <-events:
		if ev.Type != "work_open" {
			t.Fatalf("expected work_open, got %q", ev.Type)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for explicit work_open SSE event")
	}
	postJSON(t, h, "/api/v1/works/nonexistent-slug/open", nil, http.StatusNotFound, nil)
}

func TestWorksRawSecurityHeadersAcrossVersions(t *testing.T) {
	t.Parallel()
	srv, st, eng, dbPath := newTestServer(t)
	eng.SetCLIEnv("http://127.0.0.1:3030", "clowder", dbPath)
	h := srv.Handler()

	topic, err := st.CreateTopic(context.Background(), store.Topic{Title: "work-cross-version-csp"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	publish := func(slug, name string, data []byte) workPublication {
		return publishWorkHTTP(t, h, map[string]string{"topicId": topic.ID, "slug": slug, "silent": "1"}, name, data)
	}
	getRaw := func(rawURL string) http.Header {
		t.Helper()
		rec := doJSON(t, h, http.MethodGet, rawURL, nil, http.StatusOK, nil)
		hdr := rec.Result().Header
		if got := hdr.Get("X-Content-Type-Options"); got != "nosniff" {
			t.Fatalf("GET %s X-Content-Type-Options=%q want nosniff", rawURL, got)
		}
		return hdr
	}

	htmlBody := []byte(`<!doctype html><html><body><h1>v2 board</h1><script>console.log(1)</script></body></html>`)

	// 1. Non-HTML active documents stay attachment + attachmentSandboxCSP even after v2 switches to HTML.
	for _, tc := range []struct {
		slug, fileName string
		data           []byte
	}{
		{"cross-xhtml-xml", "evil.xhtml", []byte(`<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>`)},
		{"cross-xhtml-sniff", "evil-no-prolog.xhtml", []byte(`<html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>`)},
		{"cross-xml", "feed.xml", []byte(`<?xml version="1.0"?><root><script xmlns="http://www.w3.org/1999/xhtml">alert(1)</script></root>`)},
		{"cross-xsl", "style.xsl", []byte(`<?xml version="1.0"?><xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"/>`)},
		{"cross-shtml", "page.shtml", []byte(`<html><body><script>alert(1)</script></body></html>`)},
		{"cross-svgz", "vector.svgz", []byte{0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00}},
	} {
		v1 := publish(tc.slug, tc.fileName, tc.data)
		if v1.Work.Kind == store.WorkKindHTML {
			t.Fatalf("%s (%s) must not be classified as WorkKindHTML", tc.slug, tc.fileName)
		}
		v2 := publish(tc.slug, "board.html", htmlBody)
		if v2.Work.Kind != store.WorkKindHTML || v2.Work.LatestVersion != 2 {
			t.Fatalf("%s v2 expected WorkKindHTML latest=2, got %+v", tc.slug, v2.Work)
		}
		v1Hdr := getRaw(v1.Work.Latest.RawURL)
		if csp := v1Hdr.Get("Content-Security-Policy"); csp != attachmentSandboxCSP || strings.Contains(csp, "allow-scripts") {
			t.Fatalf("%s v1 (%s) CSP=%q want %q", tc.slug, tc.fileName, csp, attachmentSandboxCSP)
		}
		if disp := v1Hdr.Get("Content-Disposition"); !strings.HasPrefix(disp, "attachment") {
			t.Fatalf("%s v1 (%s) Content-Disposition=%q want attachment", tc.slug, tc.fileName, disp)
		}
		assertWorksHTMLCSP(t, getRaw(v2.Work.Latest.RawURL).Get("Content-Security-Policy"))
	}

	// 2. SVG v1 followed by HTML v2 keeps strict scriptless SVG sandbox CSP.
	svgV1 := publish("cross-svg", "evil.svg", []byte(`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script></svg>`))
	svgV2 := publish("cross-svg", "board.html", htmlBody)
	if svgV2.Work.Kind != store.WorkKindHTML {
		t.Fatalf("cross-svg v2 kind=%q want html", svgV2.Work.Kind)
	}
	if svgCSP := getRaw(svgV1.Work.Latest.RawURL).Get("Content-Security-Policy"); svgCSP != workSVGSandboxCSP || strings.Contains(svgCSP, "allow-scripts") || strings.Contains(svgCSP, "allow-same-origin") {
		t.Fatalf("cross-svg v1 CSP=%q want %q", svgCSP, workSVGSandboxCSP)
	}
	assertWorksHTMLCSP(t, getRaw(svgV2.Work.Latest.RawURL).Get("Content-Security-Policy"))

	// 3. Reverse cross-version: HTML v1 -> doc/image/media keeps per-version headers.
	pngHeader := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0, 0, 0, 0}
	revV1 := publish("cross-reverse", "board.html", htmlBody)
	revV2 := publish("cross-reverse", "notes.md", []byte("# Summary\n\nPlain markdown\n"))
	revV3 := publish("cross-reverse", "shot.png", pngHeader)
	revV4 := publish("cross-reverse", "demo.mp4", []byte{0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'm', 'p', '4', '2'})
	if revV4.Work.Kind != store.WorkKindMedia || revV4.Work.LatestVersion != 4 {
		t.Fatalf("cross-reverse v4 kind=%q latest=%d", revV4.Work.Kind, revV4.Work.LatestVersion)
	}
	assertWorksHTMLCSP(t, getRaw(revV1.Work.Latest.RawURL).Get("Content-Security-Policy"))
	revV1DL := getRaw(revV1.Work.Latest.RawURL + "?download=1")
	if revV1DL.Get("Content-Security-Policy") != attachmentSandboxCSP || !strings.HasPrefix(revV1DL.Get("Content-Disposition"), "attachment") {
		t.Fatalf("cross-reverse v1 download headers mismatch: csp=%q disp=%q", revV1DL.Get("Content-Security-Policy"), revV1DL.Get("Content-Disposition"))
	}
	if got := getRaw(revV2.Work.Latest.RawURL).Get("Content-Security-Policy"); got != attachmentSandboxCSP {
		t.Fatalf("cross-reverse v2 (.md) CSP=%q want %q", got, attachmentSandboxCSP)
	}
	if got := getRaw(revV3.Work.Latest.RawURL).Get("Content-Security-Policy"); got != attachmentImageSandboxCSP {
		t.Fatalf("cross-reverse v3 (.png) CSP=%q want %q", got, attachmentImageSandboxCSP)
	}
	if got := getRaw(revV4.Work.Latest.RawURL).Get("Content-Security-Policy"); got != "" {
		t.Fatalf("cross-reverse v4 (.mp4) CSP=%q want empty", got)
	}

	// 4. Plain text -> PNG and PDF -> HTML keep original version headers.
	txtV1 := publish("cross-txt-img", "notes.txt", []byte("hello world\n"))
	_ = publish("cross-txt-img", "shot.png", pngHeader)
	if got := getRaw(txtV1.Work.Latest.RawURL).Get("Content-Security-Policy"); got != attachmentSandboxCSP {
		t.Fatalf("cross-txt-img v1 (.txt) CSP=%q want %q", got, attachmentSandboxCSP)
	}
	pdfV1 := publish("cross-pdf-html", "report.pdf", []byte("%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n"))
	_ = publish("cross-pdf-html", "board.html", htmlBody)
	if got := getRaw(pdfV1.Work.Latest.RawURL).Get("Content-Security-Policy"); got != "" {
		t.Fatalf("cross-pdf-html v1 (.pdf) CSP=%q want empty", got)
	}
}

func TestWorksVersionRawCanceledRequestReturns499Without5xxLog(t *testing.T) {
	ctx := context.Background()
	srv, st, eng, dbPath := newTestServer(t)
	eng.SetCLIEnv("http://127.0.0.1:3030", "clowder", dbPath)
	handler := srv.Handler()

	proj, err := st.EnsureProject(ctx, "clowder-ai", filepath.Dir(dbPath))
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "作品取消读取测试"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	htmlBody := []byte("<!doctype html><html><body><h1>canceled-read-regression</h1></body></html>")
	pub := publishWorkHTTP(t, handler, map[string]string{"slug": "cancel-read-html", "title": "取消读取回归测试", "topicId": topic.ID, "silent": "1"}, "page.html", htmlBody)
	rawPath := pub.Work.Latest.RawURL

	var logBuf bytes.Buffer
	defer applog.SetOutputForTest(&logBuf)()

	// 1. Canceled requests return 499 without request.5xx.
	for _, tc := range []struct{ name, method, path string }{
		{"raw", http.MethodGet, rawPath},
		{"raw-download", http.MethodGet, rawPath + "?download=1"},
		{"list", http.MethodGet, "/api/v1/works"},
		{"get", http.MethodGet, "/api/v1/works/" + pub.Work.ID},
	} {
		logBuf.Reset()
		canceledCtx, cancel := context.WithCancel(context.Background())
		cancel()
		rec := doJSON(t, handler, tc.method, "http://127.0.0.1"+tc.path, nil, statusClientClosedRequest, nil, withLocal, func(r *http.Request) { *r = *r.WithContext(canceledCtx) })
		if !strings.Contains(rec.Body.String(), "request canceled") || strings.Contains(logBuf.String(), "request.5xx") {
			t.Fatalf("%s canceled mismatch: body=%s log=%s", tc.name, rec.Body.String(), logBuf.String())
		}
	}

	// 2. Subsequent normal and Range/206 reads succeed with headers intact.
	logBuf.Reset()
	recOK := doJSON(t, handler, http.MethodGet, "http://127.0.0.1"+rawPath, nil, http.StatusOK, nil)
	if !bytes.Equal(recOK.Body.Bytes(), htmlBody) || recOK.Result().Header.Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("normal reread mismatch")
	}
	assertWorksHTMLCSP(t, recOK.Result().Header.Get("Content-Security-Policy"))

	recRange := doJSON(t, handler, http.MethodGet, "http://127.0.0.1"+rawPath, nil, http.StatusPartialContent, nil, withHeader("Range", "bytes=0-14"))
	if !bytes.Equal(recRange.Body.Bytes(), htmlBody[:15]) || recRange.Result().Header.Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("range mismatch")
	}
	assertWorksHTMLCSP(t, recRange.Result().Header.Get("Content-Security-Policy"))

	// 3. Missing version -> 404, version 0 -> 400 without 5xx log; closed DB -> 500 with request.5xx.
	doJSON(t, handler, http.MethodGet, "http://127.0.0.1/api/v1/works/"+pub.Work.ID+"/versions/99/raw", nil, http.StatusNotFound, nil)
	doJSON(t, handler, http.MethodGet, "http://127.0.0.1/api/v1/works/"+pub.Work.ID+"/versions/0/raw", nil, http.StatusBadRequest, nil)
	if strings.Contains(logBuf.String(), "request.5xx") {
		t.Fatalf("normal/404/400 logged request.5xx: %s", logBuf.String())
	}

	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	logBuf.Reset()
	doJSON(t, handler, http.MethodGet, "http://127.0.0.1"+rawPath, nil, http.StatusInternalServerError, nil)
	if !strings.Contains(logBuf.String(), "ERR [http] request.5xx") {
		t.Fatalf("closed db expected request.5xx log, got: %s", logBuf.String())
	}
}

func TestDeleteWorkDoesNotFollowSymlinkToAnotherWorkSnapshot(t *testing.T) {
	t.Parallel()
	srv, _, eng, dbPath := newTestServer(t)
	eng.SetCLIEnv("http://127.0.0.1:3030", "clowder", dbPath)
	h := srv.Handler()

	worksRoot, err := eng.WorksRootDir()
	if err != nil {
		t.Fatal(err)
	}
	workA := publishWorkHTTP(t, h, map[string]string{"slug": "work-a", "title": "work-a"}, "note.md", []byte("fixture-work-a")).Work
	workB := publishWorkHTTP(t, h, map[string]string{"slug": "work-b", "title": "work-b"}, "note.md", []byte("fixture-work-b")).Work
	dirA, dirB := filepath.Join(worksRoot, workA.ID), filepath.Join(worksRoot, workB.ID)

	if err := os.Rename(dirA, dirA+"-moved"); err != nil {
		t.Fatal(err)
	}
	if err := procutil.LinkDir(dirB, dirA); err != nil {
		t.Fatalf("LinkDir: %v", err)
	}
	delReq(t, h, "/api/v1/works/"+workA.ID, http.StatusOK)
	if _, err := os.Lstat(dirA); !os.IsNotExist(err) {
		t.Fatalf("expected symlink dirA to be detached, err=%v", err)
	}
	if got, err := os.ReadFile(filepath.Join(dirB, "v1", "note.md")); err != nil || string(got) != "fixture-work-b" {
		t.Fatalf("deleting linked work A destroyed work B snapshot: data=%q err=%v", string(got), err)
	}
}

func TestWorkPublishCrossPlatformNamesDownloadAndRoundTrip(t *testing.T) {
	t.Parallel()
	srv, _, eng, dbPath := newTestServer(t)
	eng.SetCLIEnv("http://127.0.0.1:3030", "clowder", dbPath)
	h := srv.Handler()

	for _, tc := range []struct {
		slug, rawName string
		payload       []byte
	}{
		{"bad-angle", "a<b>.txt", []byte("work-angle")},
		{"bad-ads", "evil.html:stream", []byte("work-ads-data")},
		{"bad-con", "CON.txt", []byte("work-con")},
		{"bad-nul", "NUL", []byte("work-nul")},
		{"bad-trail", "foo. ", []byte("work-trail")},
	} {
		t.Run(tc.rawName, func(t *testing.T) {
			pub := publishWorkHTTP(t, h, map[string]string{"slug": tc.slug, "title": tc.slug}, tc.rawName, tc.payload)
			if err := procutil.ValidateFSSegment(pub.Version.FileName); err != nil {
				t.Fatalf("filename %q failed validation: %v", pub.Version.FileName, err)
			}
			if pub.Version.SizeBytes != int64(len(tc.payload)) {
				t.Fatalf("version size=%d want %d", pub.Version.SizeBytes, len(tc.payload))
			}
			rawRec := doJSON(t, h, http.MethodGet, "/api/v1/works/"+pub.Work.ID+"/versions/1/raw", nil, http.StatusOK, nil)
			if !bytes.Equal(rawRec.Body.Bytes(), tc.payload) {
				t.Fatalf("raw body=%q want %q", rawRec.Body.Bytes(), tc.payload)
			}
			dlRec := doJSON(t, h, http.MethodGet, "/api/v1/works/"+pub.Work.ID+"/versions/1/raw?download=1", nil, http.StatusOK, nil)
			if !bytes.Equal(dlRec.Body.Bytes(), tc.payload) {
				t.Fatalf("download body=%q want %q", dlRec.Body.Bytes(), tc.payload)
			}
			disp, params, err := mime.ParseMediaType(dlRec.Header().Get("Content-Disposition"))
			if err != nil || disp != "attachment" || params["filename"] != pub.Version.FileName {
				t.Fatalf("Content-Disposition=%q err=%v", dlRec.Header().Get("Content-Disposition"), err)
			}
		})
	}
}

func TestWorkPublishFailureCleansUpEmptyDirsAndPreservesHistory(t *testing.T) {
	t.Parallel()
	srv, _, eng, dbPath := newTestServer(t)
	eng.SetCLIEnv("http://127.0.0.1:3030", "clowder", dbPath)
	h := srv.Handler()
	worksRoot, err := eng.WorksRootDir()
	if err != nil {
		t.Fatal(err)
	}
	postWork := func(slug, name, data string) *http.Response {
		return postMultipart(t, h, "/api/v1/works", map[string]string{"slug": slug, "silent": "1"}, []multipartFile{{name: name, data: []byte(data)}}).Result()
	}

	// 1. Rename EINVAL on v1: returns sanitized 400 and leaves worksRoot empty.
	srv.osHooks.workSnapshotRename = func(oldPath, newPath string) error {
		return &os.LinkError{Op: "rename", Old: oldPath, New: newPath, Err: syscall.EINVAL}
	}
	rec1 := postMultipart(t, h, "/api/v1/works", map[string]string{"slug": "fail-v1", "silent": "1"}, []multipartFile{{name: "report.txt", data: []byte("v1")}})
	if rec1.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on EINVAL rename, got %d body=%s", rec1.Code, rec1.Body.String())
	}
	assertJSONErrorNoPathLeak(t, "rename error", rec1.Body.Bytes(), worksRoot, filepath.Dir(dbPath))
	if entries, err := os.ReadDir(worksRoot); err != nil || len(entries) != 0 {
		t.Fatalf("expected empty worksRoot, got %v err=%v", entries, err)
	}

	// 2. Publish healthy v1, then inject rename failure on v2 -> v2 dir cleaned up, v1 intact.
	srv.osHooks.workSnapshotRename = nil
	work := publishWorkHTTP(t, h, map[string]string{"slug": "keep-history", "silent": "1"}, "report.txt", []byte("v1-good")).Work
	v1File := filepath.Join(worksRoot, work.ID, "v1", "report.txt")
	if got, err := os.ReadFile(v1File); err != nil || string(got) != "v1-good" {
		t.Fatalf("expected v1 file intact: %q err=%v", string(got), err)
	}

	srv.osHooks.workSnapshotRename = func(oldPath, newPath string) error {
		return &os.LinkError{Op: "rename", Old: oldPath, New: newPath, Err: errors.New("simulated io failure")}
	}
	recV2 := postMultipart(t, h, "/api/v1/works", map[string]string{"slug": "keep-history", "silent": "1"}, []multipartFile{{name: "report-v2.txt", data: []byte("v2-bad")}})
	if recV2.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 on v2 io failure, got %d body=%s", recV2.Code, recV2.Body.String())
	}
	assertJSONErrorNoPathLeak(t, "v2 rename error", recV2.Body.Bytes(), worksRoot)
	if _, err := os.Stat(filepath.Join(worksRoot, work.ID, "v2")); !os.IsNotExist(err) {
		t.Fatalf("expected failed v2 dir removed, stat err=%v", err)
	}
	if got, err := os.ReadFile(v1File); err != nil || string(got) != "v1-good" {
		t.Fatalf("expected v1 preserved after v2 failure: %q err=%v", string(got), err)
	}

	// 3. DB insert failure after snapshot move cleans up moved file & empty dirs for both new work and v2.
	srv.osHooks.workSnapshotRename = nil
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer rawDB.Close()
	if _, err := rawDB.Exec(`CREATE TRIGGER fail_work_version_insert BEFORE INSERT ON work_versions BEGIN SELECT RAISE(ABORT, 'injected db failure'); END;`); err != nil {
		t.Fatal(err)
	}
	if r := postWork("db-fail-new", "new.txt", "new-data"); r.StatusCode != http.StatusInternalServerError {
		t.Fatalf("expected 500 on db failure for new work, got %d", r.StatusCode)
	}
	if rootEntries, err := os.ReadDir(worksRoot); err != nil || len(rootEntries) != 1 || rootEntries[0].Name() != work.ID {
		t.Fatalf("expected only %s in worksRoot, got %v err=%v", work.ID, rootEntries, err)
	}
	if r := postWork("keep-history", "v2.txt", "v2-data"); r.StatusCode != http.StatusInternalServerError {
		t.Fatalf("expected 500 on db failure for v2, got %d", r.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(worksRoot, work.ID, "v2")); !os.IsNotExist(err) {
		t.Fatalf("expected db-failed v2 dir removed, stat err=%v", err)
	}
	if got, err := os.ReadFile(v1File); err != nil || string(got) != "v1-good" {
		t.Fatalf("expected v1 preserved after db-failed v2: %q err=%v", string(got), err)
	}
}
