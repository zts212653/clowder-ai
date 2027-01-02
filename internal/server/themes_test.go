package server

import (
	"bytes"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/plugins"
)

func testThemeRoutes(t *testing.T) {
	srv, pm, _ := newPluginTestServer(t)
	pm.SetBundledDirs()
	pm.Reload()
	h := srv.Handler()
	const origin = "http://127.0.0.1:3030"
	req := func(method, path, typ, tag string, body io.Reader, status int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, origin+"/api/v1/themes"+path, body)
		r.RemoteAddr = "127.0.0.1:54321"
		r.Header.Set("Origin", origin)
		if tag == "proxied" {
			r.Header.Set("X-Forwarded-For", "192.0.2.1")
		}
		if tag == "other-site" {
			r.Header.Set("Origin", "http://localhost:5000")
		}
		r.Header.Set("Content-Type", typ)
		r.Header.Set("If-Match", tag)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("%s %s got %d want %d: %.240s", method, path, w.Code, status, w.Body.String())
		}
		return w
	}
	req("GET", "/capabilities", "", "other-site", nil, 403)
	req("GET", "/capabilities", "", "proxied", nil, 403)
	req("POST", "/import", "", "", nil, 428)
	req("GET", "/capabilities", "", "", nil, 200)
	const jt = "application/json"
	req("POST", "", jt, "", strings.NewReader(`{"name":"test","source":"catcafe","hook":{}}`), 422)
	w := req("GET", "/minimal/editor?template=1", "", "", nil, 200)
	c := plugins.ThemeChange{Name: "Evening", Template: true, Source: "minimal", Revision: w.Header().Get("ETag"), Values: plugins.ThemeValues{Light: map[string]string{"paper": "#eeeedd"}}}
	payload, _ := json.Marshal(c)
	w = req("POST", "", jt, "", bytes.NewReader(payload), 201)
	var created struct{ ID string }
	if json.Unmarshal(w.Body.Bytes(), &created) != nil || created.ID == "" {
		t.Fatal(w.Body.String())
	}
	id := "/" + created.ID
	req("PUT", id, jt, "", bytes.NewReader(payload), 428)
	req("PUT", id, jt, "old", bytes.NewReader(payload), 412)
	req("PUT", id, jt, w.Header().Get("ETag"), bytes.NewReader(payload), 200)
	out := req("GET", id+"/export", "", "", nil, 200)
	if out.Header().Get("Content-Type") != "application/zip" {
		t.Fatal(out.Header())
	}
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	f, err := mw.CreateFormFile("file", "demo.zip")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.Write(out.Body.Bytes()); err != nil {
		t.Fatal(err)
	}
	if err = mw.WriteField("mode", "create"); err != nil {
		t.Fatal(err)
	}
	if err = mw.Close(); err != nil {
		t.Fatal(err)
	}
	inspect := req("POST", "/inspect", mw.FormDataContentType(), "", bytes.NewReader(body.Bytes()), 200)
	if !strings.Contains(inspect.Body.String(), `"conflict":true`) {
		t.Fatal("duplicate not reported")
	}
	req("POST", "/import", mw.FormDataContentType(), inspect.Header().Get("ETag"), bytes.NewReader(body.Bytes()), 409)
	req("POST", "/inspect", "text/plain", "", strings.NewReader("x"), 422)
	var large bytes.Buffer
	large.Grow(plugins.ThemeUploadLimit + 1024)
	big := multipart.NewWriter(&large)
	stream, err := big.CreateFormFile("file", "large.zip")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = stream.Write(make([]byte, plugins.ThemeUploadLimit+1)); err != nil {
		t.Fatal(err)
	}
	if err = big.Close(); err != nil {
		t.Fatal(err)
	}
	req("POST", "/inspect", big.FormDataContentType(), "", &large, 413)
	if len(pm.List()) != 1 {
		t.Fatal("expected one installed package")
	}
}

func TestThemeSourceInspectAndImportFromWork(t *testing.T) {
	t.Parallel()
	srv, pm, home := newPluginTestServer(t)
	srv.engine.SetCLIEnv("http://127.0.0.1:3030", "clowder", filepath.Join(home, "clowder.db"))
	pm.SetBundledDirs()
	pm.Reload()
	h := srv.Handler()
	const origin = "http://127.0.0.1:3030"

	publishWork := func(fileName string, content []byte, slug string) (workID string, ver int) {
		t.Helper()
		var buf bytes.Buffer
		mw := multipart.NewWriter(&buf)
		fw, err := mw.CreateFormFile("file", fileName)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := fw.Write(content); err != nil {
			t.Fatal(err)
		}
		_ = mw.WriteField("slug", slug)
		_ = mw.WriteField("title", "Retro Theme")
		if err := mw.Close(); err != nil {
			t.Fatal(err)
		}
		r := httptest.NewRequest("POST", origin+"/api/v1/works", &buf)
		r.RemoteAddr = "127.0.0.1:54321"
		r.Header.Set("Content-Type", mw.FormDataContentType())
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != 201 && w.Code != 200 {
			t.Fatalf("publish work got %d: %s", w.Code, w.Body.String())
		}
		var doc struct {
			Work struct {
				ID            string `json:"id"`
				LatestVersion int    `json:"latestVersion"`
			} `json:"work"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &doc); err != nil || doc.Work.ID == "" {
			t.Fatalf("decode publish work: %v body=%s", err, w.Body.String())
		}
		return doc.Work.ID, doc.Work.LatestVersion
	}

	callSource := func(path, etag, remoteAddr string, payload map[string]string, want int) *httptest.ResponseRecorder {
		t.Helper()
		b, _ := json.Marshal(payload)
		r := httptest.NewRequest("POST", origin+path, bytes.NewReader(b))
		r.RemoteAddr = remoteAddr
		r.Header.Set("Origin", origin)
		r.Header.Set("Content-Type", "application/json")
		if etag != "" {
			r.Header.Set("If-Match", etag)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("POST %s got %d want %d: %s", path, w.Code, want, w.Body.String())
		}
		return w
	}

	z1, _, err := plugins.BuildThemeZip("minimal", "theme-retro", "复古报纸", "banban", "v1", "1.0.0", plugins.ThemeValues{
		Light: map[string]string{"paper": "#faf6ee", "blue": "#1f7a6e"},
	})
	if err != nil {
		t.Fatal(err)
	}
	workID, v1 := publishWork("theme-retro.clowder-theme.zip", z1, "retro")
	src1 := "/api/v1/works/" + workID + "/versions/1/raw"
	if v1 != 1 {
		t.Fatalf("expected v1, got %d", v1)
	}

	// Inspect succeeds and exposes swatches + effectiveCss.
	insp1 := callSource("/api/v1/themes/inspect-source", "", "127.0.0.1:54321", map[string]string{"sourceUrl": src1}, 200)
	var p1 plugins.ThemePreview
	if err := json.Unmarshal(insp1.Body.Bytes(), &p1); err != nil {
		t.Fatal(err)
	}
	if p1.Swatches == nil || p1.Swatches.Light.Paper != "#faf6ee" || !strings.Contains(p1.EffectiveCSS, "#faf6ee") {
		t.Fatalf("unexpected preview: swatches=%+v", p1.Swatches)
	}

	// Import requires loopback and If-Match.
	callSource("/api/v1/themes/import-source", "", "127.0.0.1:54321", map[string]string{"sourceUrl": src1, "mode": "create"}, 428)
	callSource("/api/v1/themes/import-source", insp1.Header().Get("ETag"), "203.0.113.5:54321", map[string]string{"sourceUrl": src1, "mode": "create"}, 403)
	callSource("/api/v1/themes/import-source", insp1.Header().Get("ETag"), "127.0.0.1:54321", map[string]string{"sourceUrl": src1, "mode": "create"}, 201)

	// Publish v2 with same ID; inspect reports same_id conflict; mode=update upgrades cleanly.
	z2, _, err := plugins.BuildThemeZip("minimal", "theme-retro", "复古报纸", "banban", "v2", "1.1.0", plugins.ThemeValues{
		Light: map[string]string{"paper": "#f5efe1", "blue": "#1a685e"},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, v2 := publishWork("theme-retro.clowder-theme.zip", z2, "retro")
	if v2 != 2 {
		t.Fatalf("expected v2, got %d", v2)
	}
	src2 := "/api/v1/works/" + workID + "/versions/2/raw"
	insp2 := callSource("/api/v1/themes/inspect-source", "", "127.0.0.1:54321", map[string]string{"sourceUrl": src2}, 200)
	var p2 plugins.ThemePreview
	if err := json.Unmarshal(insp2.Body.Bytes(), &p2); err != nil {
		t.Fatal(err)
	}
	if !p2.Conflict || p2.ConflictKind != "same_id" || p2.Existing == nil || p2.Existing.ID != "theme-retro" || p2.Existing.Revision == "" {
		t.Fatalf("expected same_id conflict with existing revision, got %+v", p2)
	}
	// Missing targetRevision returns 428; stale targetRevision returns 412; matching targetRevision succeeds.
	callSource("/api/v1/themes/import-source", insp2.Header().Get("ETag"), "127.0.0.1:54321", map[string]string{"sourceUrl": src2, "mode": "update"}, 428)
	callSource("/api/v1/themes/import-source", insp2.Header().Get("ETag"), "127.0.0.1:54321", map[string]string{"sourceUrl": src2, "mode": "update", "targetRevision": "stale"}, 412)
	callSource("/api/v1/themes/import-source", insp2.Header().Get("ETag"), "127.0.0.1:54321", map[string]string{"sourceUrl": src2, "mode": "update", "targetRevision": p2.Existing.Revision}, 200)
	// Re-submitting the old targetRevision after v2 succeeded is now rejected as stale (412).
	callSource("/api/v1/themes/import-source", insp2.Header().Get("ETag"), "127.0.0.1:54321", map[string]string{"sourceUrl": src2, "mode": "update", "targetRevision": p2.Existing.Revision}, 412)

	// Multipart /api/v1/themes/import with mode=update also requires targetRevision (428 when omitted).
	var mp bytes.Buffer
	mw := multipart.NewWriter(&mp)
	fw, _ := mw.CreateFormFile("file", "theme-retro.clowder-theme.zip")
	_, _ = fw.Write(z2)
	_ = mw.WriteField("mode", "update")
	_ = mw.Close()
	mpReq := httptest.NewRequest("POST", origin+"/api/v1/themes/import", &mp)
	mpReq.RemoteAddr = "127.0.0.1:54321"
	mpReq.Header.Set("Origin", origin)
	mpReq.Header.Set("Content-Type", mw.FormDataContentType())
	mpReq.Header.Set("If-Match", insp2.Header().Get("ETag"))
	mpRec := httptest.NewRecorder()
	h.ServeHTTP(mpRec, mpReq)
	if mpRec.Code != 428 {
		t.Fatalf("multipart update without targetRevision got %d want 428: %s", mpRec.Code, mpRec.Body.String())
	}

	// Non-theme file disguised with .clowder-theme.zip suffix is rejected by verifyTheme (422).
	badID, _ := publishWork("fake.clowder-theme.zip", []byte("not a zip"), "fake")
	callSource("/api/v1/themes/inspect-source", "", "127.0.0.1:54321", map[string]string{"sourceUrl": "/api/v1/works/" + badID + "/versions/1/raw"}, 422)
}
