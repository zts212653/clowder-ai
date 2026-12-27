package relay

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
	"testing/fstest"
)

var reTemplatePlaceholder = regexp.MustCompile(`\{\{[A-Z0-9_]+\}\}`)

func TestHubProtocolDocContentNegotiationAndRoutes(t *testing.T) {
	t.Parallel()
	webFS := fstest.MapFS{
		"index.html":    &fstest.MapFile{Data: []byte("<!doctype html><html><body>PWA</body></html>")},
		"assets/app.js": &fstest.MapFile{Data: []byte("console.log('pwa');")},
	}
	hub := NewHub("super-secret-relay-token", webFS, "v2.1.0")
	defer hub.Close()
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	handler := hub.Handler()

	doReq := func(method, target, host, remoteAddr, accept, ua, xfp string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, target, nil)
		if host != "" {
			req.Host = host
		}
		if remoteAddr != "" {
			req.RemoteAddr = remoteAddr
		}
		if accept != "" {
			req.Header.Set("Accept", accept)
		}
		if ua != "" {
			req.Header.Set("User-Agent", ua)
		}
		if xfp != "" {
			req.Header.Set("X-Forwarded-Proto", xfp)
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		return rec
	}

	// 1. Default curl to "/" returns self-describing Markdown protocol with real HTTPS/WSS URLs.
	curlRec := doReq(http.MethodGet, "/", "clowder.shrc.babelgo.cn", "127.0.0.1:41234", "*/*", "curl/8.7.1", "https")
	if curlRec.Code != http.StatusOK {
		t.Fatalf("curl /: status=%d", curlRec.Code)
	}
	if ct := curlRec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/markdown") {
		t.Fatalf("curl /: unexpected Content-Type %q", ct)
	}
	doc := curlRec.Body.String()
	if m := reTemplatePlaceholder.FindString(doc); m != "" {
		t.Fatalf("protocol doc contains unreplaced placeholder %q", m)
	}
	if strings.Contains(doc, "super-secret-relay-token") {
		t.Fatalf("protocol doc must never leak raw relay token")
	}
	for _, want := range []string{
		"https://clowder.shrc.babelgo.cn",
		"wss://clowder.shrc.babelgo.cn/relay/daemon",
		"**Version**: `v2.1.0`",
		"**Access Token Required**: `true`",
		"**Group Rooms Enabled**: `true`",
		HeaderRoomDeviceID,
		HeaderRoomSignPub,
		HeaderRoomTimestamp,
		HeaderRoomBodyHash,
		HeaderRoomSignature,
		HeaderPeerFileRecipient,
		"clowder-relay-v1:reg|",
		"clowder-room-v1|",
		"clowder-friends-v1|",
		"clowder-group-v1|",
		"CGF1",
		"/relay/peers/{deviceId}/key",
		"/relay/peers/mailbox",
		"/relay/rooms/{id}/messages",
		"/relay/peer-files",
	} {
		if !strings.Contains(doc, want) {
			t.Errorf("protocol doc missing expected contract snippet %q", want)
		}
	}

	// 2. Real browser navigation to "/" still gets the mobile PWA HTML + Link discovery header.
	browserAccept := "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8"
	browserRec := doReq(http.MethodGet, "/", "clowder.shrc.babelgo.cn", "127.0.0.1:41234", browserAccept, "Mozilla/5.0", "https")
	if browserRec.Code != http.StatusOK {
		t.Fatalf("browser /: status=%d", browserRec.Code)
	}
	if ct := browserRec.Header().Get("Content-Type"); !strings.Contains(ct, "text/html") {
		t.Fatalf("browser /: expected text/html, got %q", ct)
	}
	if !strings.Contains(browserRec.Body.String(), "PWA") {
		t.Fatalf("browser /: expected PWA HTML body, got %q", browserRec.Body.String())
	}
	if link := browserRec.Header().Get("Link"); !strings.Contains(link, `</relay/protocol>`) || !strings.Contains(link, `</llms.txt>`) {
		t.Fatalf("browser /: expected Link discovery header, got %q", link)
	}

	// 3. AI agent web_fetch (advertises text/markdown alongside text/html) gets Markdown protocol.
	agentAccept := "text/html,application/xhtml+xml,text/markdown,text/plain;q=0.9,*/*;q=0.5"
	agentRec := doReq(http.MethodGet, "/", "clowder.shrc.babelgo.cn", "127.0.0.1:41234", agentAccept, "Mozilla/5.0 (compatible; Clowder-AI/2.0)", "https")
	if ct := agentRec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/markdown") {
		t.Fatalf("agent web_fetch /: expected text/markdown, got %q", ct)
	}

	// 4. Explicit format query overrides.
	if rec := doReq(http.MethodGet, "/?format=md", "clowder.shrc.babelgo.cn", "127.0.0.1:41234", browserAccept, "Mozilla/5.0", "https"); !strings.HasPrefix(rec.Header().Get("Content-Type"), "text/markdown") {
		t.Fatalf("?format=md should return text/markdown, got %q", rec.Header().Get("Content-Type"))
	}
	if rec := doReq(http.MethodGet, "/?format=html", "clowder.shrc.babelgo.cn", "127.0.0.1:41234", "*/*", "curl/8.7.1", "https"); !strings.Contains(rec.Header().Get("Content-Type"), "text/html") {
		t.Fatalf("?format=html should return text/html, got %q", rec.Header().Get("Content-Type"))
	}

	// 5. Explicit protocol endpoints always return Markdown even for browsers.
	for _, p := range []string{"/relay/protocol", "/relay/protocol.md", "/llms.txt"} {
		rec := doReq(http.MethodGet, p, "clowder.shrc.babelgo.cn", "127.0.0.1:41234", browserAccept, "Mozilla/5.0", "https")
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s: status=%d", p, rec.Code)
		}
		if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/markdown") {
			t.Fatalf("GET %s: unexpected Content-Type %q", p, ct)
		}
		if rec.Body.String() != doc {
			t.Fatalf("GET %s: body diverged from GET /", p)
		}
	}

	// 6. HEAD / returns headers with empty body; POST / is rejected; static subpaths are untouched.
	headRec := doReq(http.MethodHead, "/", "clowder.shrc.babelgo.cn", "127.0.0.1:41234", "*/*", "curl/8.7.1", "https")
	if headRec.Code != http.StatusOK || !strings.HasPrefix(headRec.Header().Get("Content-Type"), "text/markdown") || headRec.Body.Len() != 0 {
		t.Fatalf("HEAD /: status=%d ct=%q len=%d", headRec.Code, headRec.Header().Get("Content-Type"), headRec.Body.Len())
	}
	postRec := doReq(http.MethodPost, "/", "clowder.shrc.babelgo.cn", "127.0.0.1:41234", "*/*", "curl/8.7.1", "https")
	if postRec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST /: expected 405, got %d", postRec.Code)
	}
	assetRec := doReq(http.MethodGet, "/assets/app.js", "clowder.shrc.babelgo.cn", "127.0.0.1:41234", "*/*", "curl/8.7.1", "https")
	if assetRec.Code != http.StatusOK || !strings.Contains(assetRec.Body.String(), "console.log('pwa')") {
		t.Fatalf("GET /assets/app.js broken: status=%d body=%q", assetRec.Code, assetRec.Body.String())
	}

	// 7. /relay/health advertises protocolUrl.
	healthRec := doReq(http.MethodGet, "/relay/health", "clowder.shrc.babelgo.cn", "127.0.0.1:41234", "*/*", "curl/8.7.1", "https")
	var health map[string]any
	if err := json.Unmarshal(healthRec.Body.Bytes(), &health); err != nil {
		t.Fatalf("decode health: %v", err)
	}
	if health["protocolUrl"] != "/relay/protocol" {
		t.Fatalf("expected protocolUrl=/relay/protocol in /relay/health, got %+v", health)
	}
}

func TestHubProtocolDocHeadlessAndHostSafety(t *testing.T) {
	t.Parallel()
	hub := NewHub("", nil, "test-headless")
	defer hub.Close()
	handler := hub.Handler()

	// Headless "/" with curl gets Markdown protocol with roomsEnabled=false and tokenRequired=false.
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Host = "relay.example.com"
	req.RemoteAddr = "203.0.113.10:55555"
	req.Header.Set("X-Forwarded-Proto", "https") // untrusted public peer must be ignored
	req.Header.Set("Accept", "*/*")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.HasPrefix(rec.Header().Get("Content-Type"), "text/markdown") {
		t.Fatalf("headless curl /: status=%d ct=%q", rec.Code, rec.Header().Get("Content-Type"))
	}
	body := rec.Body.String()
	if !strings.Contains(body, "http://relay.example.com") || !strings.Contains(body, "ws://relay.example.com/relay/daemon") {
		t.Fatalf("untrusted X-Forwarded-Proto should not upgrade scheme; got:\n%s", body[:300])
	}
	if !strings.Contains(body, "**Access Token Required**: `false`") || !strings.Contains(body, "**Group Rooms Enabled**: `false`") {
		t.Fatalf("expected tokenRequired=false and roomsEnabled=false")
	}

	// Malformed Host header safely falls back to placeholder instead of injecting into Markdown.
	badHostReq := httptest.NewRequest(http.MethodGet, "/relay/protocol", nil)
	badHostReq.Host = "evil.com/path?x=1"
	badHostRec := httptest.NewRecorder()
	handler.ServeHTTP(badHostRec, badHostReq)
	if !strings.Contains(badHostRec.Body.String(), "https://<relay-host>") {
		t.Fatalf("expected fallback placeholder for invalid Host header")
	}

	// Headless "/" with explicit Accept: application/json keeps legacy JSON response.
	jsonReq := httptest.NewRequest(http.MethodGet, "/", nil)
	jsonReq.Header.Set("Accept", "application/json")
	jsonRec := httptest.NewRecorder()
	handler.ServeHTTP(jsonRec, jsonReq)
	if ct := jsonRec.Header().Get("Content-Type"); !strings.Contains(ct, "application/json") {
		t.Fatalf("headless Accept: application/json expected json, got %q", ct)
	}
}

func TestHubStaticWebServesPrecompressedGzipAsset(t *testing.T) {
	t.Parallel()
	rawCSS := "body{background:#fff;}" + strings.Repeat("/*c*/", 300)
	var gzBuf bytes.Buffer
	zw := gzip.NewWriter(&gzBuf)
	_, _ = zw.Write([]byte(rawCSS))
	_ = zw.Close()

	hub := NewHub("", fstest.MapFS{
		"index.html":              {Data: []byte("<!doctype html>")},
		"assets/index-abc.css.gz": {Data: gzBuf.Bytes()},
	}, "v-test")
	defer hub.Close()
	h := hub.Handler()

	reqGz := httptest.NewRequest(http.MethodGet, "/assets/index-abc.css", nil)
	reqGz.Header.Set("Accept-Encoding", "gzip")
	recGz := httptest.NewRecorder()
	h.ServeHTTP(recGz, reqGz)
	if recGz.Code != http.StatusOK || recGz.Header().Get("Content-Encoding") != "gzip" || !strings.Contains(recGz.Header().Get("Content-Type"), "text/css") {
		t.Fatalf("relay gzip asset: status=%d enc=%q ct=%q", recGz.Code, recGz.Header().Get("Content-Encoding"), recGz.Header().Get("Content-Type"))
	}

	reqPlain := httptest.NewRequest(http.MethodGet, "/assets/index-abc.css", nil)
	recPlain := httptest.NewRecorder()
	h.ServeHTTP(recPlain, reqPlain)
	if recPlain.Code != http.StatusOK || recPlain.Header().Get("Content-Encoding") != "" || recPlain.Body.String() != rawCSS {
		t.Fatalf("relay plain fallback: status=%d enc=%q len=%d", recPlain.Code, recPlain.Header().Get("Content-Encoding"), recPlain.Body.Len())
	}
}
