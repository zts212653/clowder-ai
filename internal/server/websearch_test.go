package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"github.com/meow-club/clowder-ai-air/internal/websearch"
)

func TestWebSearchHTTPConfigEnableAndUninstall(t *testing.T) {
	t.Parallel()
	st, err := store.OpenTest(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	home := t.TempDir()
	_ = os.MkdirAll(filepath.Join(home, ".codex"), 0o755)
	_ = os.MkdirAll(filepath.Join(home, ".claude"), 0o755)

	mgr := library.NewManager(filepath.Join(home, ".clowder-l", "library"), library.Options{
		HomeDir:     home,
		DisablePATH: true,
	})
	srv := New(st, nil, runtime.NewDefaultRegistry())
	srv.SetLibraryManager(mgr)
	srv.SetBrowserEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder")
	defer srv.Close()

	doReq := func(method, path string, body any) *httptest.ResponseRecorder {
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req := httptest.NewRequest(method, path, &buf)
		req.Host = "127.0.0.1:3030"
		req.RemoteAddr = "127.0.0.1:54321"
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		return rec
	}

	// 1. Default status is keyless ready
	rec := doReq(http.MethodGet, "/api/v1/web-search/status", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET status: %d %s", rec.Code, rec.Body.String())
	}
	var stResp struct {
		Ready  bool             `json:"ready"`
		Config websearch.Config `json:"config"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &stResp); err != nil {
		t.Fatal(err)
	}
	if !stResp.Ready || !stResp.Config.CodexEnabled || !stResp.Config.ContextDevEnabled {
		t.Fatalf("unexpected default status: %+v", stResp)
	}

	// 2. Save config persists to SQLite and restores on restart
	newCfg := websearch.Config{
		DefaultCount:      8,
		CodexEnabled:      true,
		ContextDevEnabled: false,
		YouFreeEnabled:    true,
		APIs:              []websearch.SearchAPI{{Vendor: "searxng", URL: "https://search.local"}},
	}
	rec = doReq(http.MethodPut, "/api/v1/web-search/config", newCfg)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT config: %d %s", rec.Code, rec.Body.String())
	}
	srv2 := New(st, nil, runtime.NewDefaultRegistry())
	defer srv2.Close()
	if got := srv2.webSearch.Config(); got.DefaultCount != 8 || got.ContextDevEnabled || len(got.APIs) != 1 {
		t.Fatalf("persisted websearch config not restored: %+v", got)
	}

	// 3. Enable MCP registers clowder-web-search in Library
	rec = doReq(http.MethodPost, "/api/v1/web-search/enable-mcp", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST enable-mcp: %d %s", rec.Code, rec.Body.String())
	}
	view, _ := mgr.View()
	found := false
	for _, m := range view.MCP {
		if m.Name == "clowder-web-search" && m.Command == "/usr/local/bin/clowder" && len(m.Args) == 2 && m.Args[0] == "mcp" && m.Args[1] == "web-search" {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("clowder-web-search not found in library MCP: %+v", view.MCP)
	}

	// 4. Uninstall removes clowder-web-search from Library
	rec = doReq(http.MethodPost, "/api/v1/web-search/uninstall", map[string]any{"resetConfig": false})
	if rec.Code != http.StatusOK {
		t.Fatalf("POST uninstall: %d %s", rec.Code, rec.Body.String())
	}
	viewAfter, _ := mgr.View()
	for _, m := range viewAfter.MCP {
		if m.Name == "clowder-web-search" {
			t.Fatalf("clowder-web-search still present after uninstall")
		}
	}
}

func TestWebSearchDirectAndTestErrorMapping(t *testing.T) {
	t.Parallel()
	st, err := store.OpenTest(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	var upstreamFail atomic.Bool
	var lastQuery atomic.Value
	searxSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastQuery.Store(r.URL.Query().Get("q"))
		if upstreamFail.Load() {
			http.Error(w, "upstream down", http.StatusInternalServerError)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"results": []map[string]any{
				{"title": "Hit", "url": "https://example.com/1", "content": "snippet"},
			},
		})
	}))
	defer searxSrv.Close()

	srv := New(st, nil, runtime.NewDefaultRegistry())
	defer srv.Close()
	srv.webSearch.SetConfig(websearch.Config{
		DefaultCount:      5,
		CodexEnabled:      false,
		ContextDevEnabled: false,
		YouFreeEnabled:    false,
		APIs:              []websearch.SearchAPI{{Vendor: "searxng", URL: searxSrv.URL}},
	})

	doRaw := func(method, path, rawBody string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(rawBody))
		req.Host = "127.0.0.1:3030"
		req.RemoteAddr = "127.0.0.1:54321"
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		return rec
	}

	t.Run("direct search client validation returns 400", func(t *testing.T) {
		cases := []struct {
			name    string
			body    string
			wantErr string
		}{
			{name: "empty body", body: "", wantErr: "invalid search request"},
			{name: "empty object", body: `{}`, wantErr: "query is required"},
			{name: "empty query", body: `{"query":""}`, wantErr: "query is required"},
			{name: "whitespace query", body: `{"query":"   \t\n"}`, wantErr: "query is required"},
			{name: "null body", body: `null`, wantErr: "query is required"},
			{name: "wrong query type", body: `{"query":123}`, wantErr: "invalid search request"},
			{name: "malformed json", body: `{bad`, wantErr: "invalid search request"},
			{name: "unknown sourceId", body: `{"query":"golang","sourceId":"unknown-src"}`, wantErr: "unknown search source"},
		}
		for _, tc := range cases {
			rec := doRaw(http.MethodPost, "/api/v1/web-search/search", tc.body)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("%s: status = %d, want 400; body = %s", tc.name, rec.Code, rec.Body.String())
			}
			var errBody struct {
				Error string `json:"error"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &errBody); err != nil {
				t.Fatalf("%s: decode error json: %v (raw=%s)", tc.name, err, rec.Body.String())
			}
			if !strings.Contains(errBody.Error, tc.wantErr) {
				t.Fatalf("%s: error = %q, want substring %q", tc.name, errBody.Error, tc.wantErr)
			}
		}
	})

	t.Run("direct search success and upstream 502", func(t *testing.T) {
		upstreamFail.Store(false)
		rec := doRaw(http.MethodPost, "/api/v1/web-search/search", `{"query":"golang"}`)
		if rec.Code != http.StatusOK {
			t.Fatalf("valid search: status = %d, want 200; body = %s", rec.Code, rec.Body.String())
		}
		if got, _ := lastQuery.Load().(string); got != "golang" {
			t.Fatalf("upstream query = %q, want golang", got)
		}

		upstreamFail.Store(true)
		rec = doRaw(http.MethodPost, "/api/v1/web-search/search", `{"query":"golang"}`)
		if rec.Code != http.StatusBadGateway {
			t.Fatalf("upstream failure: status = %d, want 502; body = %s", rec.Code, rec.Body.String())
		}
		upstreamFail.Store(false)
	})

	t.Run("test endpoint keeps default query and maps client errors to 400", func(t *testing.T) {
		upstreamFail.Store(false)
		for _, raw := range []string{"", `{}`, `null`, `{"query":"   "}`} {
			rec := doRaw(http.MethodPost, "/api/v1/web-search/test", raw)
			if rec.Code != http.StatusOK {
				t.Fatalf("test body=%q: status = %d, want 200; body = %s", raw, rec.Code, rec.Body.String())
			}
			if got, _ := lastQuery.Load().(string); got != "Clowder AI" {
				t.Fatalf("test body=%q: upstream query = %q, want Clowder AI", raw, got)
			}
		}

		rec := doRaw(http.MethodPost, "/api/v1/web-search/test", `{"sourceId":"unknown-src"}`)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("test unknown sourceId: status = %d, want 400; body = %s", rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), "unknown search source") {
			t.Fatalf("test unknown sourceId body = %s", rec.Body.String())
		}

		rec = doRaw(http.MethodPost, "/api/v1/web-search/test", `{"query":123}`)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("test wrong type: status = %d, want 400; body = %s", rec.Code, rec.Body.String())
		}

		upstreamFail.Store(true)
		rec = doRaw(http.MethodPost, "/api/v1/web-search/test", `{"query":"golang"}`)
		if rec.Code != http.StatusBadGateway {
			t.Fatalf("test upstream failure: status = %d, want 502; body = %s", rec.Code, rec.Body.String())
		}
		upstreamFail.Store(false)
	})

	t.Run("direct search with no backends enabled returns 502", func(t *testing.T) {
		srv.webSearch.SetConfig(websearch.Config{
			CodexEnabled:      false,
			ContextDevEnabled: false,
			YouFreeEnabled:    false,
		})
		rec := doRaw(http.MethodPost, "/api/v1/web-search/search", `{"query":"golang"}`)
		if rec.Code != http.StatusBadGateway {
			t.Fatalf("no backends enabled: status = %d, want 502; body = %s", rec.Code, rec.Body.String())
		}
	})
}
