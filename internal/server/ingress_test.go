package server

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupIngressTestServer(t *testing.T) (*Server, *engine.Engine) {
	t.Helper()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	_, err = st.CreateAgent(ctx, store.Agent{
		ID:          "codex",
		Name:        "Codex",
		DisplayName: "Codex",
		Adapter:     "mock",
		Available:   true,
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	t.Cleanup(func() { _ = srv.Close() })
	return srv, eng
}

func TestIngressSourceLifecycleAuthHMACAndDedup(t *testing.T) {
	t.Parallel()
	srv, eng := setupIngressTestServer(t)
	h := srv.Handler()

	// 1. Create ingress source via management API.
	createBody := `{"id":"github","name":"GitHub","hmacSecret":"topsecret","defaultTargets":["codex"],"defaultMode":"wake","maxWakesPerHour":5}`
	req := httptest.NewRequest(http.MethodPost, "/api/v1/ingress/sources", bytes.NewBufferString(createBody))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create source: status=%d body=%s", rec.Code, rec.Body.String())
	}
	var created struct {
		Source store.IngressSource `json:"source"`
		Token  string              `json:"token"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatalf("decode create response: %v", err)
	}
	if created.Token == "" || !created.Source.HasToken || !created.Source.HasHMACSecret {
		t.Fatalf("unexpected created response: %+v", created)
	}

	// 2. Reject missing/wrong token.
	evBody := `{"topicKey":"pr/10","title":"PR #10 评论","body":"请看下这里"}`
	reqNoAuth := httptest.NewRequest(http.MethodPost, "/api/v1/ingest/github", bytes.NewBufferString(evBody))
	recNoAuth := httptest.NewRecorder()
	h.ServeHTTP(recNoAuth, reqNoAuth)
	if recNoAuth.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without auth, got %d", recNoAuth.Code)
	}

	// 3. Accept valid Bearer token + Idempotency-Key.
	reqOK := httptest.NewRequest(http.MethodPost, "/api/v1/ingest/github", bytes.NewBufferString(evBody))
	reqOK.Header.Set("Authorization", "Bearer "+created.Token)
	reqOK.Header.Set("Idempotency-Key", "deliv-10")
	recOK := httptest.NewRecorder()
	h.ServeHTTP(recOK, reqOK)
	if recOK.Code != http.StatusAccepted {
		t.Fatalf("expected 202, got %d body=%s", recOK.Code, recOK.Body.String())
	}
	eng.Wait()

	// 4. Duplicate Idempotency-Key via valid HMAC signature returns 200 deduplicated.
	mac := hmac.New(sha256.New, []byte("topsecret"))
	mac.Write([]byte(evBody))
	sig := "sha256=" + hex.EncodeToString(mac.Sum(nil))
	reqHMAC := httptest.NewRequest(http.MethodPost, "/api/v1/ingest/github", bytes.NewBufferString(evBody))
	reqHMAC.Header.Set("X-Hub-Signature-256", sig)
	reqHMAC.Header.Set("Idempotency-Key", "deliv-10")
	recHMAC := httptest.NewRecorder()
	h.ServeHTTP(recHMAC, reqHMAC)
	if recHMAC.Code != http.StatusOK {
		t.Fatalf("expected 200 deduplicated with HMAC, got %d body=%s", recHMAC.Code, recHMAC.Body.String())
	}
	var dupRes engine.EventResult
	_ = json.Unmarshal(recHMAC.Body.Bytes(), &dupRes)
	if !dupRes.Deduplicated {
		t.Fatalf("expected deduplicated=true, got %+v", dupRes)
	}

	// 5. Rotate token invalidates old token.
	reqRot := httptest.NewRequest(http.MethodPost, "/api/v1/ingress/sources/github/rotate-token", nil)
	recRot := httptest.NewRecorder()
	h.ServeHTTP(recRot, reqRot)
	if recRot.Code != http.StatusOK {
		t.Fatalf("rotate token failed: %d %s", recRot.Code, recRot.Body.String())
	}
	reqOld := httptest.NewRequest(http.MethodPost, "/api/v1/ingest/github", bytes.NewBufferString(evBody))
	reqOld.Header.Set("Authorization", "Bearer "+created.Token)
	recOld := httptest.NewRecorder()
	h.ServeHTTP(recOld, reqOld)
	if recOld.Code != http.StatusUnauthorized {
		t.Fatalf("expected old token rejected after rotate, got %d", recOld.Code)
	}
}

func TestLocalEventsLoopbackGuardAndZeroConfig(t *testing.T) {
	t.Parallel()
	srv, eng := setupIngressTestServer(t)
	h := srv.Handler()

	// Non-loopback remote addr must be rejected.
	reqRemote := httptest.NewRequest(http.MethodPost, "/api/v1/local/events", bytes.NewBufferString(`{"source":"ci","body":"hello"}`))
	reqRemote.RemoteAddr = "203.0.113.5:55555"
	recRemote := httptest.NewRecorder()
	h.ServeHTTP(recRemote, reqRemote)
	if recRemote.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for non-loopback, got %d", recRemote.Code)
	}

	// Proxied loopback (X-Forwarded-For present) must also be rejected.
	reqProxied := httptest.NewRequest(http.MethodPost, "/api/v1/local/events", bytes.NewBufferString(`{"source":"ci","body":"hello"}`))
	reqProxied.RemoteAddr = "127.0.0.1:55555"
	reqProxied.Header.Set("X-Forwarded-For", "198.51.100.7")
	recProxied := httptest.NewRecorder()
	h.ServeHTTP(recProxied, reqProxied)
	if recProxied.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for proxied local event, got %d", recProxied.Code)
	}

	// Direct loopback works zero-config without pre-creating a source.
	reqLocal := httptest.NewRequest(http.MethodPost, "/api/v1/local/events", bytes.NewBufferString(`{"source":"ci","topicKey":"build-9","title":"Build 9","body":"tests passed","mode":"record"}`))
	reqLocal.Host = "127.0.0.1:3030"
	reqLocal.RemoteAddr = "127.0.0.1:55555"
	recLocal := httptest.NewRecorder()
	h.ServeHTTP(recLocal, reqLocal)
	if recLocal.Code != http.StatusAccepted {
		t.Fatalf("expected 202 for local event, got %d body=%s", recLocal.Code, recLocal.Body.String())
	}
	eng.Wait()
}

func TestIngressRateLimitAndLocalEndpointsUnthrottled(t *testing.T) {
	t.Parallel()
	srv, eng := setupIngressTestServer(t)

	// Install deterministic clock and low limit (3 req / 60s) for fast, flake-free testing.
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	limiter := newIngestRateLimiter(3, time.Minute)
	limiter.nowFn = func() time.Time { return now }
	srv.ingestLimiter = limiter

	h := srv.Handler()

	createSource := func(id string) string {
		t.Helper()
		body := `{"id":"` + id + `","name":"` + id + `","defaultMode":"record"}`
		req := httptest.NewRequest(http.MethodPost, "/api/v1/ingress/sources", bytes.NewBufferString(body))
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusCreated {
			t.Fatalf("create source %s: status=%d body=%s", id, rec.Code, rec.Body.String())
		}
		var out struct {
			Token string `json:"token"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatalf("decode source %s: %v", id, err)
		}
		return out.Token
	}

	tokenA := createSource("src-a")
	tokenB := createSource("src-b")

	postIngest := func(sourceID, token, payload string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/ingest/"+sourceID, bytes.NewBufferString(payload))
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}

	// 1. Unauthenticated spam must return 401 and must NOT consume source A's quota.
	for i := 0; i < 6; i++ {
		rec := postIngest("src-a", "bad-token", `{"title":"spam","body":"unauthorized"}`)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("unauth request #%d: expected 401, got %d", i+1, rec.Code)
		}
	}

	// 2. First 3 authenticated requests for src-a succeed within limit.
	for i := 0; i < 3; i++ {
		rec := postIngest("src-a", tokenA, `{"title":"ok","body":"within quota"}`)
		if rec.Code != http.StatusAccepted {
			t.Fatalf("src-a request #%d: expected 202, got %d body=%s", i+1, rec.Code, rec.Body.String())
		}
		now = now.Add(5 * time.Second)
	}

	// 3. 4th request inside the 60s window returns 429 with valid Retry-After header.
	recLimited := postIngest("src-a", tokenA, `{"title":"over","body":"throttled"}`)
	if recLimited.Code != http.StatusTooManyRequests {
		t.Fatalf("src-a 4th request: expected 429, got %d body=%s", recLimited.Code, recLimited.Body.String())
	}
	retryAfterRaw := recLimited.Header().Get("Retry-After")
	retrySecs, err := strconv.Atoi(retryAfterRaw)
	if err != nil || retrySecs < 1 || retrySecs > 60 {
		t.Fatalf("expected valid Retry-After seconds in [1,60], got %q", retryAfterRaw)
	}

	// 4. Independent source src-b is completely unaffected by src-a's 429.
	recB := postIngest("src-b", tokenB, `{"title":"ok-b","body":"independent bucket"}`)
	if recB.Code != http.StatusAccepted {
		t.Fatalf("src-b request: expected 202, got %d body=%s", recB.Code, recB.Body.String())
	}

	// 5. Advancing past the window restores src-a quota and lazily sweeps expired idle buckets.
	now = now.Add(65 * time.Second)
	recRecovered := postIngest("src-a", tokenA, `{"title":"recovered","body":"window expired"}`)
	if recRecovered.Code != http.StatusAccepted {
		t.Fatalf("src-a after window: expected 202, got %d body=%s", recRecovered.Code, recRecovered.Body.String())
	}
	limiter.mu.RLock()
	_, hasExpiredB := limiter.buckets["src-b"]
	limiter.mu.RUnlock()
	if hasExpiredB {
		t.Fatalf("expected lazy sweep to evict expired idle bucket src-b")
	}

	// 6. Deleting an ingress source drops its bucket immediately.
	reqDel := httptest.NewRequest(http.MethodDelete, "/api/v1/ingress/sources/src-a", nil)
	recDel := httptest.NewRecorder()
	h.ServeHTTP(recDel, reqDel)
	if recDel.Code != http.StatusOK {
		t.Fatalf("delete src-a: expected 200, got %d", recDel.Code)
	}
	limiter.mu.RLock()
	_, hasDeletedA := limiter.buckets["src-a"]
	limiter.mu.RUnlock()
	if hasDeletedA {
		t.Fatalf("expected deleted source bucket src-a to be evicted")
	}

	// 7. Loopback local endpoints (POST /api/v1/local/events & POST /api/v1/topics) are NEVER rate-limited.
	for i := 0; i < 6; i++ {
		reqLocal := httptest.NewRequest(http.MethodPost, "/api/v1/local/events", bytes.NewBufferString(`{"source":"local-ci","body":"burst ok","mode":"record"}`))
		reqLocal.Host = "127.0.0.1:3030"
		reqLocal.RemoteAddr = "127.0.0.1:44444"
		recLocal := httptest.NewRecorder()
		h.ServeHTTP(recLocal, reqLocal)
		if recLocal.Code != http.StatusAccepted {
			t.Fatalf("local/events #%d: expected 202 without rate limit, got %d body=%s", i+1, recLocal.Code, recLocal.Body.String())
		}

		reqTopic := httptest.NewRequest(http.MethodPost, "/api/v1/topics", bytes.NewBufferString(`{"title":"local burst topic"}`))
		reqTopic.Host = "127.0.0.1:3030"
		reqTopic.RemoteAddr = "127.0.0.1:44444"
		recTopic := httptest.NewRecorder()
		h.ServeHTTP(recTopic, reqTopic)
		if recTopic.Code != http.StatusCreated {
			t.Fatalf("POST /api/v1/topics #%d: expected 201 without rate limit, got %d body=%s", i+1, recTopic.Code, recTopic.Body.String())
		}
	}
	eng.Wait()
}
