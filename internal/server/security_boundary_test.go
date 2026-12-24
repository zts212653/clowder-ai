package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func newTestSecurityServer(t *testing.T) (*Server, *store.Store) {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	t.Cleanup(func() { _ = srv.Close() })
	return srv, st
}

func TestLoopbackHostAndOriginGuard(t *testing.T) {
	t.Parallel()
	srv, st := newTestSecurityServer(t)
	h := srv.Handler()

	// 1. Cross-origin POST (e.g. text/plain CSRF from evil website) must be rejected with 403 and NOT execute.
	csrfReq := httptest.NewRequest(http.MethodPost, "/api/v1/topics", bytes.NewBufferString(`{"title":"pwned"}`))
	csrfReq.Host = "127.0.0.1:3030"
	csrfReq.RemoteAddr = "127.0.0.1:54321"
	csrfReq.Header.Set("Origin", "https://evil.example.com")
	csrfReq.Header.Set("Content-Type", "text/plain")
	csrfRec := httptest.NewRecorder()
	h.ServeHTTP(csrfRec, csrfReq)
	if csrfRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for foreign origin POST, got %d (%s)", csrfRec.Code, csrfRec.Body.String())
	}
	topics, err := st.ListTopics(context.Background())
	if err != nil {
		t.Fatalf("list topics: %v", err)
	}
	if len(topics) != 0 {
		t.Fatalf("expected foreign origin POST not to create topic, got %d topics", len(topics))
	}

	// 2. Null origin (sandboxed iframe) must also be rejected.
	nullReq := httptest.NewRequest(http.MethodPost, "/api/v1/topics", bytes.NewBufferString(`{"title":"null-origin"}`))
	nullReq.Host = "127.0.0.1:3030"
	nullReq.RemoteAddr = "127.0.0.1:54322"
	nullReq.Header.Set("Origin", "null")
	nullRec := httptest.NewRecorder()
	h.ServeHTTP(nullRec, nullReq)
	if nullRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for null origin, got %d", nullRec.Code)
	}

	// 3. DNS rebinding: direct loopback connection with foreign domain Host header must be rejected.
	rebindReq := httptest.NewRequest(http.MethodGet, "/api/v1/topics", nil)
	rebindReq.Host = "rebind.evil.example:3030"
	rebindReq.RemoteAddr = "127.0.0.1:54323"
	rebindRec := httptest.NewRecorder()
	h.ServeHTTP(rebindRec, rebindReq)
	if rebindRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for DNS rebinding Host header, got %d (%s)", rebindRec.Code, rebindRec.Body.String())
	}

	// 4. Allowed local origins (Vite dev server, Wails desktop, same-origin LAN IP, same-origin reverse proxy) pass cleanly.
	for _, tc := range []struct {
		name       string
		host       string
		remoteAddr string
		origin     string
	}{
		{"vite-localhost", "127.0.0.1:3030", "127.0.0.1:54324", "http://localhost:5173"},
		{"wails-desktop", "127.0.0.1:3030", "127.0.0.1:54325", "wails://wails.localhost"},
		{"same-origin-lan", "192.168.1.20:3030", "192.168.1.50:54326", "http://192.168.1.20:3030"},
		{"same-origin-proxy", "clowder.example.internal", "127.0.0.1:54327", "https://clowder.example.internal"},
	} {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/topics", nil)
		req.Host = tc.host
		req.RemoteAddr = tc.remoteAddr
		req.Header.Set("Origin", tc.origin)
		if tc.name == "same-origin-proxy" {
			req.Header.Set("X-Forwarded-For", "10.0.0.5")
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s: expected 200, got %d (%s)", tc.name, rec.Code, rec.Body.String())
		}
		if got := rec.Header().Get("Access-Control-Allow-Origin"); got != tc.origin {
			t.Fatalf("%s: expected ACAO=%q, got %q", tc.name, tc.origin, got)
		}
	}
}

func TestIngressModeCannotEscalateBeyondSourceDefault(t *testing.T) {
	t.Parallel()
	srv, _ := newTestSecurityServer(t)
	h := srv.Handler()

	createReq := httptest.NewRequest(http.MethodPost, "/api/v1/ingress/sources", bytes.NewBufferString(`{"id":"alerts","name":"监控告警","defaultMode":"notify","enabled":true}`))
	createRec := httptest.NewRecorder()
	h.ServeHTTP(createRec, createReq)
	if createRec.Code != http.StatusCreated {
		t.Fatalf("create ingress source: status=%d body=%s", createRec.Code, createRec.Body.String())
	}
	var created struct {
		Source store.IngressSource `json:"source"`
		Token  string              `json:"token"`
	}
	if err := json.Unmarshal(createRec.Body.Bytes(), &created); err != nil {
		t.Fatalf("decode create source: %v", err)
	}

	// Escalating notify -> wake must be rejected with 403.
	escBody, _ := json.Marshal(map[string]any{
		"title": "尝试提权",
		"body":  "wake me up",
		"mode":  "wake",
	})
	escReq := httptest.NewRequest(http.MethodPost, "/api/v1/ingest/"+created.Source.ID, bytes.NewReader(escBody))
	escReq.Header.Set("Authorization", "Bearer "+created.Token)
	escReq.Header.Set("Content-Type", "application/json")
	escRec := httptest.NewRecorder()
	h.ServeHTTP(escRec, escReq)
	if escRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 when external payload tries to escalate mode, got %d (%s)", escRec.Code, escRec.Body.String())
	}

	// Downgrading notify -> record is allowed.
	downBody, _ := json.Marshal(map[string]any{
		"title": "静默记录",
		"body":  "just log",
		"mode":  "record",
	})
	downReq := httptest.NewRequest(http.MethodPost, "/api/v1/ingest/"+created.Source.ID, bytes.NewReader(downBody))
	downReq.Header.Set("Authorization", "Bearer "+created.Token)
	downReq.Header.Set("Content-Type", "application/json")
	downRec := httptest.NewRecorder()
	h.ServeHTTP(downRec, downReq)
	if downRec.Code != http.StatusAccepted {
		t.Fatalf("expected 202 when downgrading mode, got %d (%s)", downRec.Code, downRec.Body.String())
	}
}
