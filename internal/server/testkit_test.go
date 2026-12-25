package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func newTestServer(t testing.TB, agents ...store.Agent) (*Server, *store.Store, *engine.Engine, string) {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	for _, a := range agents {
		if _, err := st.CreateAgent(context.Background(), a); err != nil {
			t.Fatalf("create agent %s: %v", a.ID, err)
		}
	}
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	t.Cleanup(func() { _ = srv.Close() })
	return srv, st, eng, dbPath
}

func withHeader(k, v string) func(*http.Request) { return func(r *http.Request) { r.Header.Set(k, v) } }
func withLocal(r *http.Request)                  { r.RemoteAddr = "127.0.0.1:12345"; r.Host = "127.0.0.1:3030" }

func mustDecodeJSON(t testing.TB, data []byte, dst any) {
	t.Helper()
	if err := json.Unmarshal(data, dst); err != nil {
		t.Fatalf("decode json: %v (body=%s)", err, string(data))
	}
}

func doReq(t testing.TB, h http.Handler, method, target string, body any, opts ...func(*http.Request)) *httptest.ResponseRecorder {
	t.Helper()
	var r io.Reader
	var isJSON bool
	switch v := body.(type) {
	case nil:
	case io.Reader:
		r = v
	case string:
		s := strings.TrimSpace(v)
		r, isJSON = strings.NewReader(v), strings.HasPrefix(s, "{") || strings.HasPrefix(s, "[")
	case []byte:
		s := bytes.TrimSpace(v)
		r, isJSON = bytes.NewReader(v), len(s) > 0 && (s[0] == '{' || s[0] == '[')
	default:
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal body: %v", err)
		}
		r, isJSON = bytes.NewReader(b), true
	}
	req := httptest.NewRequest(method, target, r)
	if isJSON {
		req.Header.Set("Content-Type", "application/json")
	}
	for _, opt := range opts {
		opt(req)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func doJSON(t testing.TB, h http.Handler, method, target string, body any, want int, dst any, opts ...func(*http.Request)) *httptest.ResponseRecorder {
	t.Helper()
	rec := doReq(t, h, method, target, body, opts...)
	if rec.Code != want {
		t.Fatalf("%s %s: status=%d want=%d body=%s", method, target, rec.Code, want, rec.Body.String())
	}
	if dst != nil {
		mustDecodeJSON(t, rec.Body.Bytes(), dst)
	}
	return rec
}

func getJSON(t testing.TB, h http.Handler, target string, dst any, opts ...func(*http.Request)) *httptest.ResponseRecorder {
	t.Helper()
	return doJSON(t, h, http.MethodGet, target, nil, http.StatusOK, dst, opts...)
}
func postJSON(t testing.TB, h http.Handler, target string, body any, want int, dst any, opts ...func(*http.Request)) *httptest.ResponseRecorder {
	t.Helper()
	return doJSON(t, h, http.MethodPost, target, body, want, dst, opts...)
}
func patchJSON(t testing.TB, h http.Handler, target string, body any, dst any, opts ...func(*http.Request)) *httptest.ResponseRecorder {
	t.Helper()
	return doJSON(t, h, http.MethodPatch, target, body, http.StatusOK, dst, opts...)
}
func delReq(t testing.TB, h http.Handler, target string, want int, opts ...func(*http.Request)) *httptest.ResponseRecorder {
	t.Helper()
	return doJSON(t, h, http.MethodDelete, target, nil, want, nil, opts...)
}
