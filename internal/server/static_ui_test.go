package server

import (
	"io/fs"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
)

func TestStaticAssetPathAlwaysPOSIX(t *testing.T) {
	t.Parallel()
	cases := []struct {
		in   string
		want string
	}{
		{"/", "index.html"},
		{"", "index.html"},
		{"/assets/index-ABC.js", "assets/index-ABC.js"},
		{"/assets/sub/chunk.css", "assets/sub/chunk.css"},
		{"/avatars/cat.png", "avatars/cat.png"},
		{"/../../etc/passwd", "etc/passwd"},
		{"assets/no-leading-slash.js", "assets/no-leading-slash.js"},
	}
	for _, tc := range cases {
		got := staticAssetPath(tc.in)
		if got != tc.want {
			t.Errorf("staticAssetPath(%q) = %q, want %q", tc.in, got, tc.want)
		}
		if !fs.ValidPath(got) {
			t.Errorf("staticAssetPath(%q) = %q is not a valid io/fs path", tc.in, got)
		}
	}
}

func TestStaticUIHandlerServesAssetsAndSPAFallback(t *testing.T) {
	t.Parallel()
	sub := fstest.MapFS{
		"index.html":          {Data: []byte("<!doctype html><div id='root'></div>")},
		"assets/index-app.js": {Data: []byte("console.log('ok');")},
		"assets/style.css":    {Data: []byte("body{margin:0}")},
	}
	h := newStaticUIHandler(sub)

	t.Run("nested js asset returns js not index.html", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/assets/index-app.js", nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", rec.Code)
		}
		if !strings.Contains(rec.Body.String(), "console.log('ok')") {
			t.Fatalf("expected js body, got %q", rec.Body.String())
		}
		ct := rec.Header().Get("Content-Type")
		if strings.Contains(ct, "text/html") {
			t.Fatalf("js asset must not be served as text/html, got Content-Type=%q", ct)
		}
	})

	t.Run("root index.html disables caching", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", rec.Code)
		}
		if got := rec.Header().Get("Cache-Control"); got != "no-cache, no-store, must-revalidate" {
			t.Fatalf("Cache-Control = %q, want no-cache, no-store, must-revalidate", got)
		}
	})

	t.Run("unknown SPA route falls back to index.html with no-store", func(t *testing.T) {
		for _, target := range []string{"/topics/123", "/projects/my.repo"} {
			req := httptest.NewRequest(http.MethodGet, target, nil)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				t.Fatalf("%s status = %d, want 200", target, rec.Code)
			}
			if !strings.Contains(rec.Body.String(), "<div id='root'>") {
				t.Fatalf("%s expected index.html fallback, got %q", target, rec.Body.String())
			}
			if got := rec.Header().Get("Cache-Control"); got != "no-cache, no-store, must-revalidate" {
				t.Fatalf("%s Cache-Control = %q, want no-cache, no-store, must-revalidate", target, got)
			}
		}
	})

	t.Run("missing hashed asset returns 404 instead of index.html", func(t *testing.T) {
		for _, target := range []string{"/assets/index-oldhash.js", "/assets/style-oldhash.css", "/assets", "/missing.js"} {
			req := httptest.NewRequest(http.MethodGet, target, nil)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusNotFound {
				t.Fatalf("%s status = %d, want 404 (body=%q)", target, rec.Code, rec.Body.String())
			}
			if strings.Contains(rec.Header().Get("Content-Type"), "text/html") {
				t.Fatalf("%s must not return text/html, got %q", target, rec.Header().Get("Content-Type"))
			}
			if got := rec.Header().Get("Cache-Control"); got != "no-store" {
				t.Fatalf("%s Cache-Control = %q, want no-store", target, got)
			}
		}
	})

	t.Run("legacy family avatar .png falls back to .webp", func(t *testing.T) {
		webpBytes := []byte("RIFF\x10\x00\x00\x00WEBPVP8 \x04\x00\x00\x00\x00\x00\x00\x00")
		subWithAvatar := fstest.MapFS{
			"index.html":               {Data: []byte("<!doctype html>")},
			"avatars/family/opus.webp": {Data: webpBytes},
		}
		ah := newStaticUIHandler(subWithAvatar)

		req := httptest.NewRequest(http.MethodGet, "/avatars/family/opus.png", nil)
		rec := httptest.NewRecorder()
		ah.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", rec.Code)
		}
		if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "image/webp") {
			t.Fatalf("Content-Type = %q, want image/webp", ct)
		}
		if rec.Body.String() != string(webpBytes) {
			t.Fatalf("body mismatch for webp fallback")
		}

		// Missing avatar still returns 404 (not index.html).
		miss := httptest.NewRecorder()
		ah.ServeHTTP(miss, httptest.NewRequest(http.MethodGet, "/avatars/family/missing.png", nil))
		if miss.Code != http.StatusNotFound {
			t.Fatalf("missing avatar status = %d, want 404", miss.Code)
		}
	})

	t.Run("unknown api route returns 404 json", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/nope", nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("status = %d, want 404", rec.Code)
		}
	})
}
