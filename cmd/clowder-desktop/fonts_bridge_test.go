package main

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestNormalizeDesktopFonts(t *testing.T) {
	t.Parallel()
	raw := []desktopFontFamily{
		{Family: ".SF NS"},
		{Family: ".PingFang SC", DisplayName: "苹方-简"},
		{Family: "@Microsoft YaHei", DisplayName: "@微软雅黑"},
		{Family: "@DengXian"},
		{Family: "Bad\x00Font"},
		{Family: "  "},
		{Family: "Menlo", DisplayName: "Menlo", Monospace: false},
		{Family: "menlo", DisplayName: "Menlo", Monospace: true},
		{Family: "PingFang SC", DisplayName: ""},
		{Family: "pingfang sc", DisplayName: "苹方-简"},
		{Family: "DengXian", DisplayName: "等线"},
		{Family: "Cascadia Mono", DisplayName: "@ignored", Monospace: true},
	}

	got := normalizeDesktopFonts(raw)
	want := []desktopFontFamily{
		{Family: "Cascadia Mono", DisplayName: "", Monospace: true},
		{Family: "DengXian", DisplayName: "等线", Monospace: false},
		{Family: "Menlo", DisplayName: "", Monospace: true},
		{Family: "PingFang SC", DisplayName: "苹方-简", Monospace: false},
	}
	if len(got) != len(want) {
		t.Fatalf("got %d fonts (%+v), want %d (%+v)", len(got), got, len(want), want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("index %d: got %+v, want %+v", i, got[i], want[i])
		}
	}
}

func TestDesktopBridgeSystemFonts(t *testing.T) {
	t.Parallel()
	b, err := startDesktopBridge("http://127.0.0.1:3030", nil, nil)
	if err != nil {
		t.Fatalf("startDesktopBridge failed: %v", err)
	}
	defer b.Close()

	var calls atomic.Int32
	var failNext atomic.Bool
	b.fontsFn = func() ([]desktopFontFamily, bool, error) {
		calls.Add(1)
		if failNext.Load() {
			return nil, true, errors.New("probe boom")
		}
		return []desktopFontFamily{
			{Family: ".Hidden"},
			{Family: "@Vertical"},
			{Family: "Menlo", Monospace: true},
			{Family: "PingFang SC", DisplayName: "苹方-简"},
		}, true, nil
	}

	// Bootstrap advertises platform support without eagerly enumerating fonts.
	parsed, err := url.Parse(b.WindowURL("http://127.0.0.1:3030"))
	if err != nil {
		t.Fatalf("parse WindowURL: %v", err)
	}
	rawBoot, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(parsed.Fragment, desktopBridgeHashPrefix))
	if err != nil {
		t.Fatalf("decode bootstrap: %v", err)
	}
	var boot desktopBridgeBootstrap
	if err := json.Unmarshal(rawBoot, &boot); err != nil {
		t.Fatalf("unmarshal bootstrap: %v", err)
	}
	if boot.SupportsSystemFonts != supportsSystemFontsPlatform() {
		t.Fatalf("supportsSystemFonts=%v, want %v", boot.SupportsSystemFonts, supportsSystemFontsPlatform())
	}
	if calls.Load() != 0 {
		t.Fatalf("expected lazy enumeration (0 calls at startup), got %d", calls.Load())
	}

	// Reject bad origin, missing token, and wrong method.
	for _, tc := range []struct {
		name   string
		method string
		origin string
		token  string
		want   int
	}{
		{"bad-origin", http.MethodGet, "http://evil.example", b.token, http.StatusForbidden},
		{"no-token", http.MethodGet, "http://127.0.0.1:3030", "", http.StatusUnauthorized},
		{"post-method", http.MethodPost, "http://127.0.0.1:3030", b.token, http.StatusMethodNotAllowed},
	} {
		req, _ := http.NewRequest(tc.method, b.baseURL+"/fonts", nil)
		req.Header.Set("Origin", tc.origin)
		if tc.token != "" {
			req.Header.Set(desktopBridgeTokenHdr, tc.token)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s request failed: %v", tc.name, err)
		}
		resp.Body.Close()
		if resp.StatusCode != tc.want {
			t.Fatalf("%s: got status %d, want %d", tc.name, resp.StatusCode, tc.want)
		}
	}

	fetch := func(path string) (int, desktopFontsResponse) {
		t.Helper()
		req, _ := http.NewRequest(http.MethodGet, b.baseURL+path, nil)
		req.Header.Set("Origin", "http://127.0.0.1:3030")
		req.Header.Set(desktopBridgeTokenHdr, b.token)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("GET %s failed: %v", path, err)
		}
		defer resp.Body.Close()
		var body desktopFontsResponse
		_ = json.NewDecoder(resp.Body).Decode(&body)
		return resp.StatusCode, body
	}

	code, body := fetch("/fonts")
	if code != http.StatusOK || !body.Supported || len(body.Fonts) != 2 {
		t.Fatalf("first GET /fonts: code=%d body=%+v", code, body)
	}
	if calls.Load() != 1 {
		t.Fatalf("expected 1 native call, got %d", calls.Load())
	}

	// Second call hits cache.
	code, body = fetch("/fonts")
	if code != http.StatusOK || len(body.Fonts) != 2 || calls.Load() != 1 {
		t.Fatalf("cached GET /fonts: code=%d len=%d calls=%d", code, len(body.Fonts), calls.Load())
	}

	// Explicit refresh bypasses cache.
	code, _ = fetch("/fonts?refresh=1")
	if code != http.StatusOK || calls.Load() != 2 {
		t.Fatalf("refresh GET /fonts: code=%d calls=%d", code, calls.Load())
	}

	// Error propagation.
	failNext.Store(true)
	code, _ = fetch("/fonts?refresh=1")
	if code != http.StatusInternalServerError {
		t.Fatalf("expected 500 on native failure, got %d", code)
	}
}

func TestNativeSystemFontsEnumeration(t *testing.T) {
	t.Parallel()
	if !supportsSystemFontsPlatform() {
		t.Skipf("native system font enumeration unsupported on %s", runtime.GOOS)
	}
	start := time.Now()
	raw, supported, err := enumerateSystemFontsNative()
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("enumerateSystemFontsNative failed: %v", err)
	}
	if !supported {
		t.Fatalf("expected supported=true on %s", runtime.GOOS)
	}
	fonts := normalizeDesktopFonts(raw)
	if len(fonts) == 0 {
		t.Fatalf("expected non-empty font list on %s", runtime.GOOS)
	}

	byFamily := make(map[string]desktopFontFamily, len(fonts))
	monoCount := 0
	localizedCount := 0
	var sampleLocalized []string
	var sampleMono []string
	for _, f := range fonts {
		if isHiddenSystemFontName(f.Family) {
			t.Fatalf("hidden/vertical font leaked: %+v", f)
		}
		if f.Monospace {
			monoCount++
			if len(sampleMono) < 8 {
				sampleMono = append(sampleMono, f.Family)
			}
		}
		if f.DisplayName != "" {
			localizedCount++
			if len(sampleLocalized) < 8 {
				sampleLocalized = append(sampleLocalized, f.Family+"="+f.DisplayName)
			}
		}
		byFamily[strings.ToLower(f.Family)] = f
	}
	t.Logf("OS=%s elapsed=%v total=%d mono=%d localized=%d sampleMono=%v sampleLocalized=%v",
		runtime.GOOS, elapsed, len(fonts), monoCount, localizedCount, sampleMono, sampleLocalized)

	switch runtime.GOOS {
	case "darwin":
		if menlo, ok := byFamily["menlo"]; !ok || !menlo.Monospace {
			t.Fatalf("expected Menlo monospace=true on macOS, got %+v (found=%v)", menlo, ok)
		}
		if helv, ok := byFamily["helvetica"]; ok && helv.Monospace {
			t.Fatalf("expected Helvetica monospace=false on macOS, got %+v", helv)
		}
		if pf, ok := byFamily["pingfang sc"]; ok && pf.Monospace {
			t.Fatalf("expected PingFang SC monospace=false on macOS, got %+v", pf)
		}
	case "windows":
		if consolas, ok := byFamily["consolas"]; ok && !consolas.Monospace {
			t.Fatalf("expected Consolas monospace=true on Windows, got %+v", consolas)
		}
		if courier, ok := byFamily["courier new"]; ok && !courier.Monospace {
			t.Fatalf("expected Courier New monospace=true on Windows, got %+v", courier)
		}
		if segoe, ok := byFamily["segoe ui"]; ok && segoe.Monospace {
			t.Fatalf("expected Segoe UI monospace=false on Windows, got %+v", segoe)
		}
		if yahei, ok := byFamily["microsoft yahei"]; ok {
			if yahei.Monospace {
				t.Fatalf("expected Microsoft YaHei monospace=false on Windows, got %+v", yahei)
			}
			if yahei.DisplayName == "" {
				t.Fatalf("expected Microsoft YaHei localized Chinese displayName on Windows, got %+v", yahei)
			}
		}
		if deng, ok := byFamily["dengxian"]; ok {
			if deng.Monospace {
				t.Fatalf("expected DengXian monospace=false on Windows, got %+v", deng)
			}
			if deng.DisplayName == "" {
				t.Fatalf("expected DengXian localized Chinese displayName on Windows, got %+v", deng)
			}
		}
	}
}
