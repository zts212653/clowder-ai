package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func uploadMultipartWork(t *testing.T, tsURL string, fields map[string]string, fileName string, content []byte) *http.Response {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	for k, v := range fields {
		if err := mw.WriteField(k, v); err != nil {
			t.Fatal(err)
		}
	}
	part, err := mw.CreateFormFile("file", fileName)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write(content); err != nil {
		t.Fatal(err)
	}
	if err := mw.Close(); err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequest(http.MethodPost, tsURL+"/api/v1/works", &body)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	return resp
}

func assertWorksHTMLCSP(t *testing.T, csp string) {
	t.Helper()
	directives := map[string]string{}
	for _, part := range strings.Split(csp, ";") {
		fields := strings.Fields(part)
		if len(fields) == 0 {
			continue
		}
		directives[fields[0]] = strings.Join(fields[1:], " ")
	}
	if got := directives["sandbox"]; got != "allow-scripts allow-downloads" {
		t.Fatalf("expected sandbox allow-scripts allow-downloads only, got %q in %q", got, csp)
	}
	if got := directives["default-src"]; got != "'none'" {
		t.Fatalf("expected default-src 'none', got %q in %q", got, csp)
	}
	if got := directives["connect-src"]; got != "'none'" {
		t.Fatalf("expected connect-src 'none', got %q in %q", got, csp)
	}
}

func TestWorksPublishVersionRawAndDelete(t *testing.T) {
	t.Parallel()
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "clowder.db")

	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	_, err = st.CreateAgent(ctx, store.Agent{ID: "codex", Name: "Codex", DisplayName: "大橘", Adapter: "mock", Available: true})
	if err != nil {
		t.Fatal(err)
	}
	proj, err := st.EnsureProject(ctx, "clowder-ai", tmp)
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "作品测试话题"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	eng.SetCLIEnv(ts.URL, "clowder", dbPath)

	// 1. Publish v1 HTML work
	resp1 := uploadMultipartWork(t, ts.URL, map[string]string{
		"slug":    "perf-board",
		"title":   "性能看板",
		"note":    "初版",
		"topicId": topic.ID,
		"agentId": "codex",
	}, "board.html", []byte("<!doctype html><h1>v1 board</h1>"))
	defer resp1.Body.Close()
	if resp1.StatusCode != http.StatusCreated {
		b, _ := io.ReadAll(resp1.Body)
		t.Fatalf("publish v1 status=%d body=%s", resp1.StatusCode, string(b))
	}
	var pub1 struct {
		Work      store.Work        `json:"work"`
		Version   store.WorkVersion `json:"version"`
		MessageID string            `json:"messageId"`
	}
	if err := json.NewDecoder(resp1.Body).Decode(&pub1); err != nil {
		t.Fatal(err)
	}
	if pub1.Work.LatestVersion != 1 || pub1.Work.Kind != store.WorkKindHTML || pub1.MessageID == "" {
		t.Fatalf("unexpected v1 payload: %+v", pub1)
	}

	// Verify inline work card message was created on the topic
	msgs, err := st.ListMessages(ctx, topic.ID, 0)
	if err != nil || len(msgs) != 1 || len(msgs[0].WorkRefs) != 1 || msgs[0].WorkRefs[0].WorkID != pub1.Work.ID {
		t.Fatalf("expected inline work card message, got %+v err=%v", msgs, err)
	}

	// 2. Publish v2 reusing the same slug
	resp2 := uploadMultipartWork(t, ts.URL, map[string]string{
		"slug":    "perf-board",
		"title":   "性能看板终稿",
		"note":    "补充 P95",
		"topicId": topic.ID,
		"agentId": "codex",
	}, "board-v2.html", []byte("<!doctype html><h1>v2 board</h1>"))
	defer resp2.Body.Close()
	if resp2.StatusCode != http.StatusCreated {
		t.Fatalf("publish v2 status=%d", resp2.StatusCode)
	}
	var pub2 struct {
		Work    store.Work        `json:"work"`
		Version store.WorkVersion `json:"version"`
	}
	if err := json.NewDecoder(resp2.Body).Decode(&pub2); err != nil {
		t.Fatal(err)
	}
	if pub2.Work.ID != pub1.Work.ID || pub2.Work.LatestVersion != 2 || len(pub2.Work.Versions) != 2 {
		t.Fatalf("unexpected v2 payload: %+v", pub2)
	}

	// 3. Raw serving serves both v1 and v2 snapshots with CSP sandbox header
	rawV1, err := http.Get(ts.URL + pub2.Work.Versions[1].RawURL)
	if err != nil {
		t.Fatal(err)
	}
	defer rawV1.Body.Close()
	b1, _ := io.ReadAll(rawV1.Body)
	if rawV1.StatusCode != http.StatusOK || !strings.Contains(string(b1), "v1 board") {
		t.Fatalf("v1 raw mismatch: status=%d body=%s", rawV1.StatusCode, string(b1))
	}
	assertWorksHTMLCSP(t, rawV1.Header.Get("Content-Security-Policy"))

	// 4. Publish markdown doc and confirm automatic excerpt extraction
	resp3 := uploadMultipartWork(t, ts.URL, map[string]string{
		"topicId": topic.ID,
		"agentId": "codex",
		"silent":  "1",
	}, "report.md", []byte("# 压测结论\n\n整体 P95 稳定在 42ms 以内。\n"))
	defer resp3.Body.Close()
	if resp3.StatusCode != http.StatusCreated {
		t.Fatalf("publish doc status=%d", resp3.StatusCode)
	}
	var pub3 struct {
		Work    store.Work        `json:"work"`
		Version store.WorkVersion `json:"version"`
	}
	if err := json.NewDecoder(resp3.Body).Decode(&pub3); err != nil {
		t.Fatal(err)
	}
	if pub3.Work.Kind != store.WorkKindDoc || !strings.Contains(pub3.Version.Excerpt, "压测结论") {
		t.Fatalf("expected doc kind and excerpt, got %+v", pub3)
	}

	// 5. Delete work removes DB record and snapshot directory
	worksRoot, _ := eng.WorksRootDir()
	workDir := filepath.Join(worksRoot, pub1.Work.ID)
	if _, err := os.Stat(workDir); err != nil {
		t.Fatalf("expected snapshot dir %s to exist: %v", workDir, err)
	}
	delReq, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/v1/works/"+pub1.Work.ID, nil)
	delResp, err := http.DefaultClient.Do(delReq)
	if err != nil {
		t.Fatal(err)
	}
	delResp.Body.Close()
	if delResp.StatusCode != http.StatusOK {
		t.Fatalf("delete status=%d", delResp.StatusCode)
	}
	if _, err := os.Stat(workDir); !os.IsNotExist(err) {
		t.Fatalf("expected snapshot dir removed after delete, stat err=%v", err)
	}
}

func TestWorksPublishDuringDMTurnDoesNotPollutePublicTimeline(t *testing.T) {
	t.Parallel()
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "clowder.db")

	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	_, err = st.CreateAgent(ctx, store.Agent{ID: "codex", Name: "Codex", DisplayName: "砚砚", Adapter: "mock", Available: true})
	if err != nil {
		t.Fatal(err)
	}
	_, err = st.CreateAgent(ctx, store.Agent{ID: "antigravity", Name: "Antigravity", DisplayName: "斑斑", Adapter: "mock", Available: true})
	if err != nil {
		t.Fatal(err)
	}
	proj, err := st.EnsureProject(ctx, "stream-lm", tmp)
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "DM 交稿隔离测试"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	dmStarted := make(chan struct{})
	dmRelease := make(chan struct{})
	mock := runtime.NewMockRunner()
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-dm-work"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "publishing inside DM"})
		close(dmStarted)
		select {
		case <-dmRelease:
		case <-ctx.Done():
		}
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	eng.SetCLIEnv(ts.URL, "clowder", dbPath)

	if _, err := eng.SendPeerDM(ctx, engine.PeerDMInput{
		TopicID:     topic.ID,
		FromAgentID: "codex",
		ToAgentID:   "antigravity",
		Content:     "please check chart",
	}); err != nil {
		t.Fatalf("SendPeerDM: %v", err)
	}
	select {
	case <-dmStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for DM turn to start")
	}

	resp := uploadMultipartWork(t, ts.URL, map[string]string{
		"slug":    "dm-chart",
		"title":   "DM 产出的图表",
		"topicId": topic.ID,
		"agentId": "antigravity",
	}, "chart.html", []byte("<!doctype html><h1>chart</h1>"))
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("publish during DM status=%d body=%s", resp.StatusCode, string(b))
	}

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

func TestWorksSavePreviewSilently(t *testing.T) {
	t.Parallel()
	srv, st, _, _, _ := newAttachmentTestServer(t)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	ctx := context.Background()
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "preview"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	resp := uploadMultipartWork(t, ts.URL, map[string]string{"topicId": topic.ID, "silent": "1", "slug": "saved-example"}, "preview.html", []byte("<b>Example</b>"))
	defer resp.Body.Close()
	var result struct{ Work store.Work }
	if err = json.NewDecoder(resp.Body).Decode(&result); err != nil || resp.StatusCode != http.StatusCreated || result.Work.TopicID != topic.ID || result.Work.Kind != store.WorkKindHTML {
		t.Fatalf("publish: %d %+v %v", resp.StatusCode, result, err)
	}
	messages, err := st.ListMessages(ctx, topic.ID, 0)
	if err != nil || len(messages) != 0 {
		t.Fatalf("unexpected timeline: %v %v", messages, err)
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
	db := filepath.Join(t.TempDir(), "clowder.db")
	st, err := store.Open(db)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	eng.SetCLIEnv(ts.URL, "clowder", db)
	root, err := eng.WorksRootDir()
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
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
		for _, method := range []string{"GET", "PATCH"} {
			req, err := http.NewRequest(method, ts.URL+"/api/v1/works/"+w.ID, strings.NewReader(`{"title":"新标题"}`))
			if err != nil {
				t.Fatal(err)
			}
			res, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer res.Body.Close()
			var got store.Work
			if err := json.NewDecoder(res.Body).Decode(&got); err != nil || got.Latest == nil || got.Latest.Excerpt != "标题\n正文" || len(got.Versions) != 1 || got.Versions[0].Excerpt != got.Latest.Excerpt {
				t.Fatalf("%s %d %+v %v", method, res.StatusCode, got, err)
			}
		}
		saved, err := st.GetWork(ctx, w.ID)
		if err != nil || saved.Latest.Excerpt != "" {
			t.Fatalf("stored %+v %v", saved, err)
		}
	}
	res, err := http.Get(ts.URL + "/api/v1/works")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var list struct{ Works []store.Work }
	if err := json.NewDecoder(res.Body).Decode(&list); err != nil || len(list.Works) != 4 {
		t.Fatalf("%+v %v", list, err)
	}
	for _, w := range list.Works {
		if (w.Latest.FileName == "legacy.md") != (w.Latest.Excerpt != "") {
			t.Errorf("%+v", w.Latest)
		}
	}
}

func TestWorksOpenEventAndPublishOpen(t *testing.T) {
	t.Parallel()
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "原型对比"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	eng.SetCLIEnv(ts.URL, "clowder", dbPath)

	events, cancel := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer cancel()

	// 1. Publish with open=1 emits both work_published and work_open
	resp := uploadMultipartWork(t, ts.URL, map[string]string{
		"topicId": topic.ID,
		"slug":    "proto-open",
		"title":   "可点击原型",
		"open":    "1",
	}, "proto.html", []byte("<!doctype html><html><body>ok</body></html>"))
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("publish with open=1 status = %d", resp.StatusCode)
	}
	var pub workPublication
	if err := json.NewDecoder(resp.Body).Decode(&pub); err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()

	sawOpen := false
	deadline := time.After(2 * time.Second)
	for !sawOpen {
		select {
		case ev := <-events:
			if ev.Type == "work_open" {
				oe, ok := ev.Data.(workOpenEvent)
				if !ok {
					t.Fatalf("unexpected work_open payload type %T", ev.Data)
				}
				if oe.Work.ID != pub.Work.ID || oe.Version != 1 || oe.TopicID != topic.ID {
					t.Fatalf("unexpected work_open payload: %+v", oe)
				}
				sawOpen = true
			}
		case <-deadline:
			t.Fatal("timed out waiting for work_open SSE event after publish open=1")
		}
	}

	// 2. Explicit POST /api/v1/works/{slug}/open emits work_open
	openResp, err := http.Post(ts.URL+"/api/v1/works/proto-open/open", "application/json", strings.NewReader(`{"version":1}`))
	if err != nil {
		t.Fatal(err)
	}
	defer openResp.Body.Close()
	if openResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /open status = %d", openResp.StatusCode)
	}
	select {
	case ev := <-events:
		if ev.Type != "work_open" {
			t.Fatalf("expected work_open, got %q", ev.Type)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for explicit work_open SSE event")
	}

	// 3. Missing work returns 404
	notFoundResp, err := http.Post(ts.URL+"/api/v1/works/nonexistent-slug/open", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	_ = notFoundResp.Body.Close()
	if notFoundResp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for missing work, got %d", notFoundResp.StatusCode)
	}
}

func TestWorksRawSecurityHeadersForActiveDocuments(t *testing.T) {
	t.Parallel()
	srv, st, _, _, _ := newAttachmentTestServer(t)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	topic, err := st.CreateTopic(context.Background(), store.Topic{Title: "work-xss"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	publish := func(slug, name string, data []byte) workPublication {
		t.Helper()
		resp := uploadMultipartWork(t, ts.URL, map[string]string{
			"topicId": topic.ID,
			"slug":    slug,
			"silent":  "1",
		}, name, data)
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusCreated {
			b, _ := io.ReadAll(resp.Body)
			t.Fatalf("publish %s status=%d body=%s", name, resp.StatusCode, string(b))
		}
		var pub workPublication
		if err := json.NewDecoder(resp.Body).Decode(&pub); err != nil {
			t.Fatal(err)
		}
		return pub
	}

	// 1. Active XHTML document must never render inline without sandbox CSP.
	xhtmlPub := publish("evil-xhtml", "evil.xhtml", []byte(`<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>`))
	if xhtmlPub.Work.Latest == nil || xhtmlPub.Work.Latest.RawURL == "" {
		t.Fatalf("missing Latest.RawURL: %+v", xhtmlPub.Work)
	}
	xhtmlResp, err := http.Get(ts.URL + xhtmlPub.Work.Latest.RawURL)
	if err != nil {
		t.Fatal(err)
	}
	xhtmlResp.Body.Close()
	if xhtmlResp.StatusCode != http.StatusOK {
		t.Fatalf("xhtml raw status=%d", xhtmlResp.StatusCode)
	}
	if got := xhtmlResp.Header.Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("xhtml nosniff=%q", got)
	}
	if got := xhtmlResp.Header.Get("Content-Security-Policy"); got != attachmentSandboxCSP {
		t.Fatalf("xhtml CSP=%q want %q", got, attachmentSandboxCSP)
	}
	if got := xhtmlResp.Header.Get("Content-Disposition"); !strings.HasPrefix(got, "attachment") {
		t.Fatalf("xhtml Content-Disposition=%q want attachment", got)
	}

	// 2. SVG work keeps strict sandbox CSP without allow-scripts or allow-same-origin.
	svgPub := publish("evil-svg", "evil.svg", []byte(`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script></svg>`))
	svgResp, err := http.Get(ts.URL + svgPub.Work.Latest.RawURL)
	if err != nil {
		t.Fatal(err)
	}
	svgResp.Body.Close()
	svgCSP := svgResp.Header.Get("Content-Security-Policy")
	if svgResp.StatusCode != http.StatusOK || !strings.Contains(svgCSP, "sandbox;") || !strings.Contains(svgCSP, "default-src 'none'") ||
		strings.Contains(svgCSP, "allow-scripts") || strings.Contains(svgCSP, "allow-same-origin") {
		t.Fatalf("unexpected svg response: status=%d csp=%q", svgResp.StatusCode, svgCSP)
	}

	// 3. HTML work keeps sandboxed visualHTMLCSP inline and strict sandbox CSP + attachment on ?download=1.
	htmlPub := publish("proto-html", "proto.html", []byte(`<!doctype html><html><body><script>console.log(1)</script></body></html>`))
	htmlResp, err := http.Get(ts.URL + htmlPub.Work.Latest.RawURL)
	if err != nil {
		t.Fatal(err)
	}
	htmlResp.Body.Close()
	assertWorksHTMLCSP(t, htmlResp.Header.Get("Content-Security-Policy"))

	htmlDL, err := http.Get(ts.URL + htmlPub.Work.Latest.RawURL + "?download=1")
	if err != nil {
		t.Fatal(err)
	}
	htmlDL.Body.Close()
	if got := htmlDL.Header.Get("Content-Security-Policy"); got != attachmentSandboxCSP {
		t.Fatalf("html download CSP=%q want %q", got, attachmentSandboxCSP)
	}
	if got := htmlDL.Header.Get("Content-Disposition"); !strings.HasPrefix(got, "attachment") {
		t.Fatalf("html download Content-Disposition=%q want attachment", got)
	}
}

func TestWorksRawSecurityHeadersAcrossVersions(t *testing.T) {
	t.Parallel()
	srv, st, _, _, _ := newAttachmentTestServer(t)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	topic, err := st.CreateTopic(context.Background(), store.Topic{Title: "work-cross-version-csp"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	publish := func(slug, name string, data []byte) workPublication {
		t.Helper()
		resp := uploadMultipartWork(t, ts.URL, map[string]string{
			"topicId": topic.ID,
			"slug":    slug,
			"silent":  "1",
		}, name, data)
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusCreated {
			b, _ := io.ReadAll(resp.Body)
			t.Fatalf("publish %s (%s) status=%d body=%s", slug, name, resp.StatusCode, string(b))
		}
		var pub workPublication
		if err := json.NewDecoder(resp.Body).Decode(&pub); err != nil {
			t.Fatal(err)
		}
		return pub
	}

	getRaw := func(rawURL string) *http.Response {
		t.Helper()
		resp, err := http.Get(ts.URL + rawURL)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = resp.Body.Close() })
		if resp.StatusCode != http.StatusOK {
			b, _ := io.ReadAll(resp.Body)
			t.Fatalf("GET %s status=%d body=%s", rawURL, resp.StatusCode, string(b))
		}
		if got := resp.Header.Get("X-Content-Type-Options"); got != "nosniff" {
			t.Fatalf("GET %s X-Content-Type-Options=%q want nosniff", rawURL, got)
		}
		return resp
	}

	htmlBody := []byte(`<!doctype html><html><body><h1>v2 board</h1><script>console.log(1)</script></body></html>`)

	// 1. Non-HTML active documents published as v1 must stay attachment + attachmentSandboxCSP
	// even after v2 switches work.Kind to WorkKindHTML.
	activeDocs := []struct {
		slug     string
		fileName string
		data     []byte
	}{
		{"cross-xhtml-xml", "evil.xhtml", []byte(`<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>`)},
		{"cross-xhtml-sniff", "evil-no-prolog.xhtml", []byte(`<html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>`)},
		{"cross-xml", "feed.xml", []byte(`<?xml version="1.0"?><root><script xmlns="http://www.w3.org/1999/xhtml">alert(1)</script></root>`)},
		{"cross-xsl", "style.xsl", []byte(`<?xml version="1.0"?><xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"/>`)},
		{"cross-shtml", "page.shtml", []byte(`<html><body><script>alert(1)</script></body></html>`)},
		{"cross-svgz", "vector.svgz", []byte{0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00}},
	}
	for _, tc := range activeDocs {
		v1 := publish(tc.slug, tc.fileName, tc.data)
		if v1.Work.Kind == store.WorkKindHTML {
			t.Fatalf("%s (%s) must not be classified as WorkKindHTML", tc.slug, tc.fileName)
		}
		v2 := publish(tc.slug, "board.html", htmlBody)
		if v2.Work.Kind != store.WorkKindHTML || v2.Work.LatestVersion != 2 {
			t.Fatalf("%s v2 expected WorkKindHTML latest=2, got %+v", tc.slug, v2.Work)
		}

		v1Raw := getRaw(v1.Work.Latest.RawURL)
		csp := v1Raw.Header.Get("Content-Security-Policy")
		if csp != attachmentSandboxCSP || strings.Contains(csp, "allow-scripts") {
			t.Fatalf("%s v1 (%s) CSP=%q want %q", tc.slug, tc.fileName, csp, attachmentSandboxCSP)
		}
		if disp := v1Raw.Header.Get("Content-Disposition"); !strings.HasPrefix(disp, "attachment") {
			t.Fatalf("%s v1 (%s) Content-Disposition=%q want attachment", tc.slug, tc.fileName, disp)
		}

		v2Raw := getRaw(v2.Work.Latest.RawURL)
		assertWorksHTMLCSP(t, v2Raw.Header.Get("Content-Security-Policy"))
	}

	// 2. SVG v1 followed by HTML v2 must keep strict scriptless SVG sandbox CSP.
	svgV1 := publish("cross-svg", "evil.svg", []byte(`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script></svg>`))
	svgV2 := publish("cross-svg", "board.html", htmlBody)
	if svgV2.Work.Kind != store.WorkKindHTML {
		t.Fatalf("cross-svg v2 kind=%q want html", svgV2.Work.Kind)
	}
	svgV1Raw := getRaw(svgV1.Work.Latest.RawURL)
	svgCSP := svgV1Raw.Header.Get("Content-Security-Policy")
	if svgCSP != workSVGSandboxCSP || strings.Contains(svgCSP, "allow-scripts") || strings.Contains(svgCSP, "allow-same-origin") {
		t.Fatalf("cross-svg v1 CSP=%q want %q", svgCSP, workSVGSandboxCSP)
	}
	assertWorksHTMLCSP(t, getRaw(svgV2.Work.Latest.RawURL).Header.Get("Content-Security-Policy"))

	// 3. Reverse cross-version: HTML v1 followed by doc/image/media must keep visualHTMLCSP for v1
	// while each newer version gets its own per-version security headers.
	pngHeader := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0, 0, 0, 0}
	revV1 := publish("cross-reverse", "board.html", htmlBody)
	revV2 := publish("cross-reverse", "notes.md", []byte("# Summary\n\nPlain markdown\n"))
	revV3 := publish("cross-reverse", "shot.png", pngHeader)
	revV4 := publish("cross-reverse", "demo.mp4", []byte{0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'm', 'p', '4', '2'})
	if revV4.Work.Kind != store.WorkKindMedia || revV4.Work.LatestVersion != 4 {
		t.Fatalf("cross-reverse v4 kind=%q latest=%d", revV4.Work.Kind, revV4.Work.LatestVersion)
	}

	assertWorksHTMLCSP(t, getRaw(revV1.Work.Latest.RawURL).Header.Get("Content-Security-Policy"))
	revV1DL := getRaw(revV1.Work.Latest.RawURL + "?download=1")
	if got := revV1DL.Header.Get("Content-Security-Policy"); got != attachmentSandboxCSP {
		t.Fatalf("cross-reverse v1 download CSP=%q want %q", got, attachmentSandboxCSP)
	}
	if got := revV1DL.Header.Get("Content-Disposition"); !strings.HasPrefix(got, "attachment") {
		t.Fatalf("cross-reverse v1 download Content-Disposition=%q want attachment", got)
	}
	if got := getRaw(revV2.Work.Latest.RawURL).Header.Get("Content-Security-Policy"); got != attachmentSandboxCSP {
		t.Fatalf("cross-reverse v2 (.md) CSP=%q want %q", got, attachmentSandboxCSP)
	}
	if got := getRaw(revV3.Work.Latest.RawURL).Header.Get("Content-Security-Policy"); got != attachmentImageSandboxCSP {
		t.Fatalf("cross-reverse v3 (.png) CSP=%q want %q", got, attachmentImageSandboxCSP)
	}
	if got := getRaw(revV4.Work.Latest.RawURL).Header.Get("Content-Security-Policy"); got != "" {
		t.Fatalf("cross-reverse v4 (.mp4) CSP=%q want empty", got)
	}

	// 4. Plain text v1 followed by PNG v2 must not inherit WorkKindImage CSP, and PDF v1
	// followed by HTML v2 must not inherit visualHTMLCSP.
	txtV1 := publish("cross-txt-img", "notes.txt", []byte("hello world\n"))
	_ = publish("cross-txt-img", "shot.png", pngHeader)
	if got := getRaw(txtV1.Work.Latest.RawURL).Header.Get("Content-Security-Policy"); got != attachmentSandboxCSP {
		t.Fatalf("cross-txt-img v1 (.txt) CSP=%q want %q", got, attachmentSandboxCSP)
	}

	pdfV1 := publish("cross-pdf-html", "report.pdf", []byte("%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n"))
	_ = publish("cross-pdf-html", "board.html", htmlBody)
	if got := getRaw(pdfV1.Work.Latest.RawURL).Header.Get("Content-Security-Policy"); got != "" {
		t.Fatalf("cross-pdf-html v1 (.pdf) CSP=%q want empty", got)
	}
}

func TestWorksVersionRawCanceledRequestReturns499Without5xxLog(t *testing.T) {
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "clowder.db")

	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	proj, err := st.EnsureProject(ctx, "clowder-ai", tmp)
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "作品取消读取测试"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	eng.SetCLIEnv(ts.URL, "clowder", dbPath)

	htmlBody := []byte("<!doctype html><html><body><h1>canceled-read-regression</h1></body></html>")
	pubResp := uploadMultipartWork(t, ts.URL, map[string]string{
		"slug":    "cancel-read-html",
		"title":   "取消读取回归测试",
		"topicId": topic.ID,
		"silent":  "1",
	}, "page.html", htmlBody)
	defer pubResp.Body.Close()
	if pubResp.StatusCode != http.StatusCreated {
		b, _ := io.ReadAll(pubResp.Body)
		t.Fatalf("publish status=%d body=%s", pubResp.StatusCode, string(b))
	}
	var pub workPublication
	if err := json.NewDecoder(pubResp.Body).Decode(&pub); err != nil {
		t.Fatal(err)
	}

	handler := srv.Handler()
	rawPath := pub.Work.Latest.RawURL

	var logBuf bytes.Buffer
	restoreLog := applog.SetOutputForTest(&logBuf)
	defer restoreLog()

	// 1. Canceled request on raw version & related work query paths returns 499 without request.5xx.
	for _, tc := range []struct {
		name   string
		method string
		path   string
	}{
		{name: "raw", method: http.MethodGet, path: rawPath},
		{name: "list", method: http.MethodGet, path: "/api/v1/works"},
		{name: "get", method: http.MethodGet, path: "/api/v1/works/" + pub.Work.ID},
		{name: "download", method: http.MethodPost, path: "/api/v1/works/" + pub.Work.ID + "/versions/1/download"},
	} {
		logBuf.Reset()
		canceledCtx, cancel := context.WithCancel(context.Background())
		cancel()
		req := httptest.NewRequest(tc.method, "http://127.0.0.1"+tc.path, nil).WithContext(canceledCtx)
		req.RemoteAddr = "127.0.0.1:12345"
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != statusClientClosedRequest {
			t.Fatalf("%s canceled status=%d want %d body=%s", tc.name, rec.Code, statusClientClosedRequest, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), "request canceled") {
			t.Fatalf("%s canceled body=%s want request canceled", tc.name, rec.Body.String())
		}
		if strings.Contains(logBuf.String(), "request.5xx") {
			t.Fatalf("%s canceled unexpectedly logged request.5xx: %s", tc.name, logBuf.String())
		}
	}

	// 2. Subsequent normal read succeeds with 200, exact body, and security headers intact.
	logBuf.Reset()
	recOK := httptest.NewRecorder()
	handler.ServeHTTP(recOK, httptest.NewRequest(http.MethodGet, "http://127.0.0.1"+rawPath, nil))
	if recOK.Code != http.StatusOK {
		t.Fatalf("normal reread status=%d body=%s", recOK.Code, recOK.Body.String())
	}
	if !bytes.Equal(recOK.Body.Bytes(), htmlBody) {
		t.Fatalf("normal reread body=%q want %q", recOK.Body.String(), string(htmlBody))
	}
	if got := recOK.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("normal reread X-Content-Type-Options=%q want nosniff", got)
	}
	assertWorksHTMLCSP(t, recOK.Header().Get("Content-Security-Policy"))

	// 3. Range request returns 206 Partial Content with security headers intact.
	rangeReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1"+rawPath, nil)
	rangeReq.Header.Set("Range", "bytes=0-14")
	recRange := httptest.NewRecorder()
	handler.ServeHTTP(recRange, rangeReq)
	if recRange.Code != http.StatusPartialContent {
		t.Fatalf("range status=%d body=%s", recRange.Code, recRange.Body.String())
	}
	if !bytes.Equal(recRange.Body.Bytes(), htmlBody[:15]) {
		t.Fatalf("range body=%q want %q", recRange.Body.String(), string(htmlBody[:15]))
	}
	if got := recRange.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("range X-Content-Type-Options=%q want nosniff", got)
	}
	assertWorksHTMLCSP(t, recRange.Header().Get("Content-Security-Policy"))

	// 4. Missing version returns 404; version 0 returns 400; neither logs request.5xx.
	rec404 := httptest.NewRecorder()
	handler.ServeHTTP(rec404, httptest.NewRequest(http.MethodGet, "http://127.0.0.1/api/v1/works/"+pub.Work.ID+"/versions/99/raw", nil))
	if rec404.Code != http.StatusNotFound {
		t.Fatalf("missing version status=%d want 404", rec404.Code)
	}
	rec400 := httptest.NewRecorder()
	handler.ServeHTTP(rec400, httptest.NewRequest(http.MethodGet, "http://127.0.0.1/api/v1/works/"+pub.Work.ID+"/versions/0/raw", nil))
	if rec400.Code != http.StatusBadRequest {
		t.Fatalf("version 0 status=%d want 400", rec400.Code)
	}
	if strings.Contains(logBuf.String(), "request.5xx") {
		t.Fatalf("normal/404/400 requests unexpectedly logged request.5xx: %s", logBuf.String())
	}

	// 5. Real storage failure (closed DB) with live context still returns 500 and logs request.5xx.
	if err := st.Close(); err != nil {
		t.Fatalf("close store: %v", err)
	}
	logBuf.Reset()
	rec500 := httptest.NewRecorder()
	handler.ServeHTTP(rec500, httptest.NewRequest(http.MethodGet, "http://127.0.0.1"+rawPath, nil))
	if rec500.Code != http.StatusInternalServerError {
		t.Fatalf("closed db status=%d want 500 body=%s", rec500.Code, rec500.Body.String())
	}
	if !strings.Contains(logBuf.String(), "ERR [http] request.5xx") {
		t.Fatalf("closed db expected request.5xx log, got: %s", logBuf.String())
	}
}

func TestDeleteWorkDoesNotFollowSymlinkToAnotherWorkSnapshot(t *testing.T) {
	t.Parallel()
	srv, _, eng, _, _ := newAttachmentTestServer(t)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	worksRoot, err := eng.WorksRootDir()
	if err != nil {
		t.Fatal(err)
	}
	publish := func(slug string) store.Work {
		resp := uploadMultipartWork(t, ts.URL, map[string]string{"slug": slug, "title": slug}, "note.md", []byte("fixture-"+slug))
		defer resp.Body.Close()
		var out workPublication
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil || out.Work.ID == "" {
			t.Fatalf("publish %s failed: status=%d err=%v", slug, resp.StatusCode, err)
		}
		return out.Work
	}

	workA := publish("work-a")
	workB := publish("work-b")
	dirA := filepath.Join(worksRoot, workA.ID)
	dirB := filepath.Join(worksRoot, workB.ID)

	if err := os.Rename(dirA, dirA+"-moved"); err != nil {
		t.Fatal(err)
	}
	if err := procutil.LinkDir(dirB, dirA); err != nil {
		t.Fatalf("LinkDir: %v", err)
	}

	if _, err := srv.deleteWork(t.Context(), workA.ID); err != nil {
		t.Fatalf("deleteWork(A): %v", err)
	}
	if _, err := os.Lstat(dirA); !os.IsNotExist(err) {
		t.Fatalf("expected symlink dirA to be detached, err=%v", err)
	}
	snapB := filepath.Join(dirB, "v1", "note.md")
	got, err := os.ReadFile(snapB)
	if err != nil || string(got) != "fixture-work-b" {
		t.Fatalf("deleting linked work A destroyed work B snapshot: data=%q err=%v", string(got), err)
	}
}
