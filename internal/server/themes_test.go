package server

import (
	"bytes"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http/httptest"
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
