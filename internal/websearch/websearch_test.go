package websearch

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func TestCodexSearchParsingAndFallback(t *testing.T) {
	t.Parallel()
	// 1. Mock Codex alpha/search endpoint
	codexFail := false
	codexSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if codexFail {
			http.Error(w, "rate limited", http.StatusTooManyRequests)
			return
		}
		if r.URL.Path != "/alpha/search" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer test-token" || r.Header.Get("ChatGPT-Account-Id") != "acct-1" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		outStr := "Go 1.24 Release (https://go.dev/blog/go1.24)\n\ue200cite\ue202r1\ue201 [wordlim: 50]\nGo 1.24 brings generic type aliases.\n" + strings.Repeat("-", 80) + "\nSecond Hit (https://example.com/2)\n\ue200cite\ue202r2\ue201\nAnother useful snippet."
		_ = json.NewEncoder(w).Encode(map[string]any{
			"output": outStr,
			"results": []map[string]any{
				{"ref_id": "r1", "title": "Go 1.24 Release", "url": "https://go.dev/blog/go1.24", "snippet": "fallback snippet"},
				{"ref_id": "r2", "title": "Second Hit", "url": "https://example.com/2", "snippet": "second snippet"},
			},
		})
	}))
	defer codexSrv.Close()

	// 2. Mock Context.dev keyless fallback endpoint
	ctxSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"results": []map[string]any{
				{"title": "Context Fallback", "url": "https://context.example/hit", "description": "Keyless fallback hit"},
			},
		})
	}))
	defer ctxSrv.Close()

	// Seed mock ~/.codex/auth.json
	codexHome := t.TempDir()
	authJSON := `{"tokens":{"access_token":"test-token","account_id":"acct-1"}}`
	if err := os.WriteFile(filepath.Join(codexHome, "auth.json"), []byte(authJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	svc := NewService()
	svc.codexHomeFn = func() string { return codexHome }
	svc.codexBaseURL = codexSrv.URL
	svc.contextURL = ctxSrv.URL
	svc.youFreeURL = "http://127.0.0.1:1/unused"

	// Priority 1: Codex succeeds
	res, err := svc.Search(context.Background(), SearchRequest{Query: "go 1.24", Count: 5})
	if err != nil {
		t.Fatalf("Search via Codex: %v", err)
	}
	if res.Source != "Codex 订阅搜索" || len(res.Results) != 2 {
		t.Fatalf("unexpected codex result: %+v", res)
	}
	if strings.Contains(res.Results[0].Snippet, "\ue200") || !strings.Contains(res.Results[0].Snippet, "generic type aliases") {
		t.Fatalf("unexpected snippet: %q", res.Results[0].Snippet)
	}

	// Priority 2: When Codex fails (429), automatically falls back to Context.dev keyless
	codexFail = true
	res2, err := svc.Search(context.Background(), SearchRequest{Query: "go 1.24", Count: 5})
	if err != nil {
		t.Fatalf("Search fallback: %v", err)
	}
	if res2.Source != "Context.dev (免 Key)" || len(res2.Results) != 1 || res2.Results[0].Title != "Context Fallback" {
		t.Fatalf("unexpected fallback result: %+v", res2)
	}
}

func TestFetchHTMLMarkdownPaginationAndSSRF(t *testing.T) {
	t.Parallel()
	pageSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(`<html><head><title>Demo Page</title><style>body{color:red}</style></head>
		<body><script>evil()</script><h1>Hello World</h1><p>Visit <a href="/docs">the docs</a> for details.</p></body></html>`))
	}))
	defer pageSrv.Close()

	// 1. Default service blocks loopback/private URLs (SSRF guard)
	strictSvc := NewService()
	if _, err := strictSvc.Fetch(context.Background(), FetchRequest{URL: pageSrv.URL}); err == nil {
		t.Fatalf("expected SSRF guard to block loopback URL %s", pageSrv.URL)
	}

	// 2. With allowPrivateFetch in unit test, verify HTML->Markdown + pagination
	svc := NewService()
	svc.allowPrivateFetch = true
	fetched, err := svc.Fetch(context.Background(), FetchRequest{URL: pageSrv.URL, MaxChars: 40, Offset: 0})
	if err != nil {
		t.Fatalf("Fetch: %v", err)
	}
	if !strings.Contains(fetched.Text, "# Demo Page") || fetched.NextOffset == 0 {
		t.Fatalf("unexpected first page fetch: %+v", fetched)
	}
	fetched2, err := svc.Fetch(context.Background(), FetchRequest{URL: pageSrv.URL, MaxChars: 200, Offset: fetched.NextOffset})
	if err != nil {
		t.Fatalf("Fetch page 2: %v", err)
	}
	full := fetched.Text + fetched2.Text
	if !strings.Contains(full, "[the docs]("+pageSrv.URL+"/docs)") || strings.Contains(full, "evil()") {
		t.Fatalf("unexpected markdown conversion:\n%s", full)
	}
}

func TestMCPStdioAndHTTPEndToEnd(t *testing.T) {
	t.Parallel()
	ctxSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"results": []map[string]any{
				{"title": "Clowder Hit", "url": "https://clowder.example", "description": "Found via MCP"},
			},
		})
	}))
	defer ctxSrv.Close()

	svc := NewService()
	svc.codexHomeFn = func() string { return "" }
	svc.contextURL = ctxSrv.URL

	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/v1/web-search/mcp", svc.ServeMCP)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"web_search","arguments":{"query":"clowder"}}}`,
	}, "\n") + "\n"

	var out bytes.Buffer
	if err := ServeStdio(strings.NewReader(input), &out, srv.URL); err != nil {
		t.Fatalf("ServeStdio: %v", err)
	}
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(lines) != 3 {
		t.Fatalf("expected 3 RPC responses, got %d:\n%s", len(lines), out.String())
	}
	if !strings.Contains(lines[1], `"web_search"`) || !strings.Contains(lines[1], `"web_fetch"`) {
		t.Fatalf("tools/list missing expected tools: %s", lines[1])
	}
	if !strings.Contains(lines[2], "Clowder Hit") {
		t.Fatalf("tools/call missing search hit: %s", lines[2])
	}
}

func TestCustomPriorityOrderAndSingleSourceTest(t *testing.T) {
	t.Parallel()
	ctxSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"results": []map[string]any{
				{"title": "From Context", "url": "https://context.example/1", "description": "ctx"},
			},
		})
	}))
	defer ctxSrv.Close()

	youSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"results": map[string]any{
				"web": []map[string]any{
					{"title": "From You", "url": "https://you.example/1", "description": "you"},
				},
			},
		})
	}))
	defer youSrv.Close()

	searxSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"results": []map[string]any{
				{"title": "From SearXNG", "url": "https://searx.example/1", "content": "sx"},
			},
		})
	}))
	defer searxSrv.Close()

	svc := NewService()
	svc.codexHomeFn = func() string { return "" }
	svc.contextURL = ctxSrv.URL
	svc.youFreeURL = youSrv.URL

	// 1. Legacy config without ID/Order normalizes deterministically (codex -> apis -> context -> you)
	norm := svc.SetConfig(Config{
		DefaultCount:      5,
		CodexEnabled:      false,
		ContextDevEnabled: true,
		YouFreeEnabled:    true,
		APIs: []SearchAPI{
			{Vendor: "searxng", URL: searxSrv.URL},
		},
	})
	if len(norm.APIs) != 1 || norm.APIs[0].ID != "api:searxng-1" {
		t.Fatalf("expected auto API id api:searxng-1, got %+v", norm.APIs)
	}
	wantDefault := []string{SourceIDCodex, "api:searxng-1", SourceIDContext, SourceIDYou}
	if strings.Join(norm.Order, ",") != strings.Join(wantDefault, ",") {
		t.Fatalf("unexpected default order: got %v, want %v", norm.Order, wantDefault)
	}
	st := svc.Status()
	if st.ActiveBackend != "SearXNG" {
		t.Fatalf("expected ActiveBackend SearXNG, got %q (backends=%v)", st.ActiveBackend, st.Backends)
	}

	// 2. Reordering moves You.com ahead of SearXNG and Context.dev in both Status and Search
	norm.Order = []string{SourceIDYou, "api:searxng-1", SourceIDContext, SourceIDCodex}
	svc.SetConfig(norm)
	st2 := svc.Status()
	if st2.ActiveBackend != "You.com" {
		t.Fatalf("expected reordered ActiveBackend You.com, got %q (backends=%v)", st2.ActiveBackend, st2.Backends)
	}
	res, err := svc.Search(context.Background(), SearchRequest{Query: "hello", Count: 3})
	if err != nil {
		t.Fatalf("Search after reorder: %v", err)
	}
	if res.Source != "You.com (免 Key)" || len(res.Results) != 1 || res.Results[0].Title != "From You" {
		t.Fatalf("expected hit from You.com first, got %+v", res)
	}

	// 3. Targeted single-source test hits the requested backend directly
	single, err := svc.Search(context.Background(), SearchRequest{Query: "hello", Count: 3, SourceID: "api:searxng-1"})
	if err != nil {
		t.Fatalf("single source search: %v", err)
	}
	if single.Source != "SearXNG" || len(single.Results) != 1 || single.Results[0].Title != "From SearXNG" {
		t.Fatalf("unexpected single source response: %+v", single)
	}
}

func TestIsNonPublicAddrAndPrivateIP(t *testing.T) {
	t.Parallel()
	blocked := []string{
		// IPv4 reserved / private / metadata ranges
		"0.0.0.0",
		"0.1.2.3",
		"10.0.0.1",
		"100.64.0.1",
		"100.100.100.200", // Alibaba Cloud metadata
		"100.127.255.254",
		"127.0.0.1",
		"169.254.169.254", // AWS/GCP/Azure metadata
		"172.16.0.1",
		"192.0.0.1",
		"192.0.2.1",
		"192.88.99.1",
		"192.168.1.1",
		"198.18.0.1",
		"198.19.255.254",
		"198.51.100.1",
		"203.0.113.1",
		"224.0.0.1",
		"240.0.0.1",
		"255.255.255.255",
		// IPv4-mapped IPv6
		"::ffff:100.100.100.200",
		"::ffff:127.0.0.1",
		"::ffff:0.0.0.0",
		"::ffff:169.254.169.254",
		"::ffff:198.18.0.1",
		// IPv6 reserved / special-purpose ranges
		"::",
		"::1",
		"::127.0.0.1",
		"::ffff:0:100.100.100.200",
		"64:ff9b::100.100.100.200",
		"64:ff9b:1::1",
		"100::1",
		"2001::1",
		"2001:2::1",
		"2001:10::1",
		"2001:20::1",
		"2001:db8::1",
		"2002:7f00:1::1",
		"fc00::1",
		"fd12:3456::1",
		"fe80::1",
		"fe80::1%eth0",
		"fec0::1",
		"ff02::1",
	}
	for _, raw := range blocked {
		addr, err := netip.ParseAddr(raw)
		if err != nil {
			t.Fatalf("ParseAddr(%q): %v", raw, err)
		}
		if !isNonPublicAddr(addr) {
			t.Errorf("isNonPublicAddr(%q) = false, want true", raw)
		}
		if ip := net.ParseIP(raw); ip != nil && !isPrivateIP(ip) {
			t.Errorf("isPrivateIP(%q) = false, want true", raw)
		}
	}
	if !isPrivateIP(nil) {
		t.Errorf("isPrivateIP(nil) = false, want true")
	}

	allowed := []string{
		"1.1.1.1",
		"8.8.8.8",
		"93.184.216.34",
		"100.63.255.255",
		"100.128.0.0",
		"198.17.255.255",
		"198.20.0.0",
		"::ffff:8.8.8.8",
		"2001:4860:4860::8888",
		"2606:4700:4700::1111",
	}
	for _, raw := range allowed {
		addr, err := netip.ParseAddr(raw)
		if err != nil {
			t.Fatalf("ParseAddr(%q): %v", raw, err)
		}
		if isNonPublicAddr(addr) {
			t.Errorf("isNonPublicAddr(%q) = true, want false (public IP)", raw)
		}
		if ip := net.ParseIP(raw); ip != nil && isPrivateIP(ip) {
			t.Errorf("isPrivateIP(%q) = true, want false (public IP)", raw)
		}
	}
}

func TestFetchSSRFBlocksReservedIPsAndMetadataHosts(t *testing.T) {
	t.Parallel()
	var dialCount atomic.Int32
	svc := NewService()
	svc.fetchLookupIPAddr = func(_ context.Context, host string) ([]net.IPAddr, error) {
		switch host {
		case "cgnat.example":
			return []net.IPAddr{{IP: net.ParseIP("100.100.100.200")}}, nil
		case "mixed.example":
			return []net.IPAddr{
				{IP: net.ParseIP("93.184.216.34")},
				{IP: net.ParseIP("100.100.100.200")},
			}, nil
		case "mapped6.example":
			return []net.IPAddr{{IP: net.ParseIP("::ffff:198.18.0.1")}}, nil
		default:
			return nil, &net.DNSError{Err: "no such host", Name: host}
		}
	}
	svc.fetchDialContext = func(_ context.Context, _, addr string) (net.Conn, error) {
		dialCount.Add(1)
		t.Errorf("unexpected dial attempt to %s", addr)
		return nil, net.ErrClosed
	}

	blockedURLs := []string{
		"http://100.100.100.200/latest/meta-data/",
		"http://100.64.0.1/",
		"http://198.18.0.1/",
		"http://0.0.0.0/",
		"http://0.1.2.3/",
		"http://240.0.0.1/",
		"http://192.0.0.1/",
		"http://192.0.2.1/",
		"http://198.51.100.1/",
		"http://203.0.113.1/",
		"http://100.100.100.200./latest/meta-data/",
		"http://[::ffff:100.100.100.200]/latest/meta-data/",
		"http://[0:0:0:0:0:ffff:6464:64c8]/latest/meta-data/",
		"http://[64:ff9b::100.100.100.200]/",
		"http://[fc00::1]/",
		"http://[fe80::1]/",
		"http://[fe80::1%25lo0]/",
		"http://localhost./",
		"http://LOCALHOST../",
		"http://api.localhost/",
		"http://api.localhost./",
		"http://printer.local./",
		"http://metadata.google.internal/computeMetadata/v1/",
		"http://metadata.google.internal./computeMetadata/v1/",
		"http://metadata.goog/",
		"http://metadata.tencentyun.com/latest/meta-data/",
		"http://instance-data/latest/meta-data/",
		"http://host.docker.internal/",
		"http://cgnat.example/meta",
		"http://mixed.example/meta",
		"http://mapped6.example/meta",
	}

	for _, rawURL := range blockedURLs {
		_, err := svc.Fetch(context.Background(), FetchRequest{URL: rawURL})
		if err == nil {
			t.Errorf("Fetch(%q) succeeded, want blocked error", rawURL)
			continue
		}
		if !strings.Contains(err.Error(), "blocked") {
			t.Errorf("Fetch(%q) err = %q, want message containing %q", rawURL, err.Error(), "blocked")
		}
	}
	if got := dialCount.Load(); got != 0 {
		t.Fatalf("expected 0 dial attempts for blocked URLs, got %d", got)
	}
}

func TestFetchSSRFBlocksRedirectsToPrivateTargets(t *testing.T) {
	t.Parallel()
	var redirectTarget atomic.Value
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/redirect":
			http.Redirect(w, r, redirectTarget.Load().(string), http.StatusFound)
		case "/public-ok":
			w.Header().Set("Content-Type", "text/plain")
			_, _ = w.Write([]byte("public page ok"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	srvAddr := srv.Listener.Addr().String()
	_, srvPort, err := net.SplitHostPort(srvAddr)
	if err != nil {
		t.Fatal(err)
	}

	var dialCount atomic.Int32
	svc := NewService()
	svc.fetchLookupIPAddr = func(_ context.Context, host string) ([]net.IPAddr, error) {
		switch host {
		case "public.example", "public2.example":
			return []net.IPAddr{{IP: net.ParseIP("93.184.216.34")}}, nil
		case "rebind.example":
			return []net.IPAddr{{IP: net.ParseIP("100.100.100.200")}}, nil
		case "mixed-rebind.example":
			return []net.IPAddr{
				{IP: net.ParseIP("93.184.216.34")},
				{IP: net.ParseIP("169.254.169.254")},
			}, nil
		default:
			return nil, &net.DNSError{Err: "no such host", Name: host}
		}
	}
	svc.fetchDialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		dialCount.Add(1)
		host, _, splitErr := net.SplitHostPort(addr)
		if splitErr != nil || host != "93.184.216.34" {
			t.Errorf("unexpected dial to non-public pinned addr %q", addr)
			return nil, net.ErrClosed
		}
		var d net.Dialer
		return d.DialContext(ctx, network, srvAddr)
	}

	blockedTargets := []string{
		"http://100.100.100.200/latest/meta-data/",
		"http://169.254.169.254/latest/meta-data/",
		"http://127.0.0.1:" + srvPort + "/public-ok",
		"http://[::ffff:100.100.100.200]/latest/meta-data/",
		"http://localhost./secret",
		"http://metadata.google.internal/computeMetadata/v1/",
		"http://rebind.example:" + srvPort + "/public-ok",
		"http://mixed-rebind.example:" + srvPort + "/public-ok",
		"file:///etc/passwd",
	}

	startURL := "http://public.example:" + srvPort + "/redirect"
	for _, target := range blockedTargets {
		dialCount.Store(0)
		redirectTarget.Store(target)
		_, fetchErr := svc.Fetch(context.Background(), FetchRequest{URL: startURL})
		if fetchErr == nil {
			t.Errorf("redirect to %q succeeded, want blocked error", target)
			continue
		}
		if !strings.Contains(fetchErr.Error(), "blocked") {
			t.Errorf("redirect to %q err = %q, want message containing %q", target, fetchErr.Error(), "blocked")
		}
		if got := dialCount.Load(); got != 1 {
			t.Errorf("redirect to %q made %d dial calls, want 1 (initial public hop only)", target, got)
		}
	}

	// Positive control: redirect to another public host succeeds
	redirectTarget.Store("http://public2.example:" + srvPort + "/public-ok")
	res, err := svc.Fetch(context.Background(), FetchRequest{URL: startURL})
	if err != nil {
		t.Fatalf("public-to-public redirect failed: %v", err)
	}
	if res.Text != "public page ok" {
		t.Fatalf("unexpected public redirect body: %q", res.Text)
	}
}

func TestFetchSSRFIgnoresHTTPProxyAndBlocksBypass(t *testing.T) {
	var proxyHits atomic.Int32
	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		proxyHits.Add(1)
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("leaked via proxy"))
	}))
	defer proxySrv.Close()

	originSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("direct public ok"))
	}))
	defer originSrv.Close()

	originAddr := originSrv.Listener.Addr().String()
	_, originPort, err := net.SplitHostPort(originAddr)
	if err != nil {
		t.Fatal(err)
	}

	svc := NewService()
	svc.fetchLookupIPAddr = func(_ context.Context, host string) ([]net.IPAddr, error) {
		switch host {
		case "public.example":
			return []net.IPAddr{{IP: net.ParseIP("93.184.216.34")}}, nil
		case "internal.example":
			return []net.IPAddr{{IP: net.ParseIP("100.100.100.200")}}, nil
		default:
			return nil, &net.DNSError{Err: "no such host", Name: host}
		}
	}
	svc.fetchDialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		host, _, splitErr := net.SplitHostPort(addr)
		if splitErr != nil || host != "93.184.216.34" {
			t.Errorf("unexpected dial to %q", addr)
			return nil, net.ErrClosed
		}
		var d net.Dialer
		return d.DialContext(ctx, network, originAddr)
	}

	for _, proxyVal := range []string{proxySrv.URL, "http://93.184.216.34:8080"} {
		t.Setenv("HTTP_PROXY", proxyVal)
		t.Setenv("http_proxy", proxyVal)
		t.Setenv("HTTPS_PROXY", proxyVal)
		t.Setenv("https_proxy", proxyVal)
		t.Setenv("ALL_PROXY", proxyVal)

		for _, blockedURL := range []string{
			"http://100.100.100.200/latest/meta-data/",
			"http://127.0.0.1:" + originPort + "/",
			"http://internal.example:" + originPort + "/",
		} {
			_, fetchErr := svc.Fetch(context.Background(), FetchRequest{URL: blockedURL})
			if fetchErr == nil || !strings.Contains(fetchErr.Error(), "blocked") {
				t.Errorf("with proxy=%q Fetch(%q) err = %v, want blocked error", proxyVal, blockedURL, fetchErr)
			}
		}

		res, fetchErr := svc.Fetch(context.Background(), FetchRequest{URL: "http://public.example:" + originPort + "/"})
		if fetchErr != nil {
			t.Fatalf("with proxy=%q direct public fetch failed: %v", proxyVal, fetchErr)
		}
		if res.Text != "direct public ok" {
			t.Fatalf("with proxy=%q got %q, want direct public ok", proxyVal, res.Text)
		}
	}

	if got := proxyHits.Load(); got != 0 {
		t.Fatalf("expected 0 requests sent to HTTP_PROXY, got %d", got)
	}
}

func TestMCPWebFetchBlocksAlibabaMetadata(t *testing.T) {
	t.Parallel()
	svc := NewService()
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/v1/web-search/mcp", svc.ServeMCP)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	body := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"web_fetch","arguments":{"url":"http://100.100.100.200/latest/meta-data/","max_chars":2000}}}`
	resp, err := http.Post(srv.URL+"/api/v1/web-search/mcp", "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatalf("POST mcp: %v", err)
	}
	defer resp.Body.Close()

	var rpc struct {
		Result struct {
			IsError bool `json:"isError"`
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
		} `json:"result"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&rpc); err != nil {
		t.Fatalf("decode mcp response: %v", err)
	}
	if !rpc.Result.IsError || len(rpc.Result.Content) == 0 || !strings.Contains(rpc.Result.Content[0].Text, "blocked") {
		t.Fatalf("expected blocked MCP tool error for 100.100.100.200, got %+v", rpc.Result)
	}
}

func TestSearchValidationSentinelErrors(t *testing.T) {
	t.Parallel()
	svc := NewService()
	svc.SetConfig(Config{
		CodexEnabled:      false,
		ContextDevEnabled: false,
		YouFreeEnabled:    false,
	})

	for _, q := range []string{"", "   ", "\t\n "} {
		_, err := svc.Search(context.Background(), SearchRequest{Query: q})
		if !errors.Is(err, ErrInvalidQuery) {
			t.Fatalf("Search(query=%q) err = %v, want ErrInvalidQuery", q, err)
		}
	}

	_, err := svc.Search(context.Background(), SearchRequest{Query: "golang", SourceID: "api:missing"})
	if !errors.Is(err, ErrUnknownSource) {
		t.Fatalf("Search(unknown sourceId) err = %v, want ErrUnknownSource", err)
	}
	if !strings.Contains(err.Error(), "unknown search source: api:missing") {
		t.Fatalf("unexpected error text: %v", err)
	}

	_, err = svc.Search(context.Background(), SearchRequest{Query: "golang"})
	if err == nil {
		t.Fatal("expected error when no backend is enabled")
	}
	if errors.Is(err, ErrInvalidQuery) || errors.Is(err, ErrUnknownSource) {
		t.Fatalf("expected non-validation backend error, got %v", err)
	}
}
