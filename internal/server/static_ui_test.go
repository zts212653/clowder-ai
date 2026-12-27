package server

import (
	"bytes"
	"compress/gzip"
	"io"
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

func TestStaticUIHandlerServesPrecompressedGzipAssets(t *testing.T) {
	t.Parallel()
	rawJS := "console.log('precompressed-ok');" + strings.Repeat("/*pad*/", 200)
	var gzBuf bytes.Buffer
	zw := gzip.NewWriter(&gzBuf)
	_, _ = zw.Write([]byte(rawJS))
	_ = zw.Close()

	sub := fstest.MapFS{
		"index.html":             {Data: []byte("<!doctype html><div id='root'></div>")},
		"assets/index-app.js.gz": {Data: gzBuf.Bytes()},
	}
	h := newStaticUIHandler(sub)

	cases := []struct {
		name         string
		method       string
		acceptEnc    string
		wantGzip     bool
		wantEmptyRaw bool
	}{
		{"gzip client gets compressed stream", http.MethodGet, "br, gzip, deflate", true, false},
		{"no accept-encoding gets transparent plain text", http.MethodGet, "", false, false},
		{"q=0 disables gzip", http.MethodGet, "gzip;q=0", false, false},
		{"HEAD with gzip returns headers only", http.MethodHead, "gzip", true, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, "/assets/index-app.js", nil)
			if tc.acceptEnc != "" {
				req.Header.Set("Accept-Encoding", tc.acceptEnc)
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d, want 200", rec.Code)
			}
			if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, "javascript") {
				t.Fatalf("Content-Type = %q, want javascript", ct)
			}
			if vary := rec.Header().Get("Vary"); !strings.Contains(vary, "Accept-Encoding") {
				t.Fatalf("Vary = %q, want Accept-Encoding", vary)
			}
			if cc := rec.Header().Get("Cache-Control"); !strings.Contains(cc, "immutable") {
				t.Fatalf("Cache-Control = %q, want immutable", cc)
			}
			gotEnc := rec.Header().Get("Content-Encoding")
			if tc.wantGzip && gotEnc != "gzip" {
				t.Fatalf("Content-Encoding = %q, want gzip", gotEnc)
			}
			if !tc.wantGzip && gotEnc != "" {
				t.Fatalf("Content-Encoding = %q, want empty", gotEnc)
			}
			if tc.wantEmptyRaw {
				if rec.Body.Len() != 0 {
					t.Fatalf("HEAD body len = %d, want 0", rec.Body.Len())
				}
				return
			}
			if tc.wantGzip {
				gr, err := gzip.NewReader(bytes.NewReader(rec.Body.Bytes()))
				if err != nil {
					t.Fatalf("invalid gzip body: %v", err)
				}
				plain, err := io.ReadAll(gr)
				_ = gr.Close()
				if err != nil || string(plain) != rawJS {
					t.Fatalf("decompressed mismatch: err=%v len=%d", err, len(plain))
				}
			} else if rec.Body.String() != rawJS {
				t.Fatalf("plain body mismatch: got len=%d want=%d", rec.Body.Len(), len(rawJS))
			}
		})
	}
}
