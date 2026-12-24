package server

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func newClientErrTestServer(t *testing.T) *Server {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "client-err.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	t.Cleanup(func() { srv.Close() })
	return srv
}

func TestHandleClientErrorLogsAndValidates(t *testing.T) {
	t.Parallel()
	s := newClientErrTestServer(t)

	var logged []string
	s.diagnostics.clientErr.logFn = func(line string) {
		logged = append(logged, line)
	}

	// Valid desktop React error report
	body := `{"kind":"react","message":"boom in ChatPane","stack":"TypeError: boom\n  at ChatPane","componentStack":"\n    at ChatPane\n    at App","url":"http://127.0.0.1:3030/?topic=t1","desktop":true}`
	req := httptest.NewRequest(http.MethodPost, "/api/v1/client-errors", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "Mozilla/5.0 AppleWebKit")
	rr := httptest.NewRecorder()
	s.Handler().ServeHTTP(rr, req)
	if rr.Code != http.StatusNoContent {
		t.Fatalf("expected 204, got %d", rr.Code)
	}
	if len(logged) != 1 {
		t.Fatalf("expected 1 logged line, got %d", len(logged))
	}
	if !strings.Contains(logged[0], "[desktop/react]") || !strings.Contains(logged[0], "boom in ChatPane") || !strings.Contains(logged[0], "componentStack:") {
		t.Fatalf("unexpected logged entry: %s", logged[0])
	}

	// Empty message -> 400
	reqBad := httptest.NewRequest(http.MethodPost, "/api/v1/client-errors", strings.NewReader(`{"kind":"error","message":"   "}`))
	rrBad := httptest.NewRecorder()
	s.Handler().ServeHTTP(rrBad, reqBad)
	if rrBad.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty message, got %d", rrBad.Code)
	}

	// Oversized body -> 413
	huge := bytes.Repeat([]byte("a"), maxClientErrorBodyBytes+100)
	reqBig := httptest.NewRequest(http.MethodPost, "/api/v1/client-errors", bytes.NewReader(huge))
	rrBig := httptest.NewRecorder()
	s.Handler().ServeHTTP(rrBig, reqBig)
	if rrBig.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for oversized body, got %d", rrBig.Code)
	}
}

func TestHandleClientErrorRateLimit(t *testing.T) {
	t.Parallel()
	s := newClientErrTestServer(t)

	var logged int
	s.diagnostics.clientErr.logFn = func(_ string) {
		logged++
	}

	for i := 0; i < maxClientErrorsPerMinute+10; i++ {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/client-errors", strings.NewReader(`{"kind":"error","message":"spam"}`))
		rr := httptest.NewRecorder()
		s.Handler().ServeHTTP(rr, req)
		if rr.Code != http.StatusNoContent {
			t.Fatalf("expected 204 on request %d, got %d", i, rr.Code)
		}
	}
	if logged != maxClientErrorsPerMinute {
		t.Fatalf("expected rate limit cap %d, got %d", maxClientErrorsPerMinute, logged)
	}
}
