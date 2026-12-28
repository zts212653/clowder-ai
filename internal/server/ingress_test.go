package server

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupIngressTestServer(t *testing.T) (*Server, *engine.Engine) {
	t.Helper()
	srv, _, eng, _ := newTestServer(t, store.Agent{
		ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true,
	})
	return srv, eng
}

func TestIngressSourceLifecycleAuthHMACAndDedup(t *testing.T) {
	t.Parallel()
	srv, eng := setupIngressTestServer(t)
	h := srv.Handler()

	// 1. Create ingress source via management API.
	var created struct {
		Source store.IngressSource `json:"source"`
		Token  string              `json:"token"`
	}
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", map[string]any{
		"id": "github", "name": "GitHub", "hmacSecret": "topsecret",
		"defaultTargets": []string{"codex"}, "defaultMode": "wake", "maxWakesPerHour": 5,
	}), http.StatusCreated, &created)
	if created.Token == "" || !created.Source.HasToken || !created.Source.HasHMACSecret {
		t.Fatalf("unexpected created response: %+v", created)
	}

	// 2. Reject missing/wrong token.
	evBody := `{"topicKey":"pr/10","title":"PR #10 评论","body":"请看下这里"}`
	if rec := doReq(t, h, http.MethodPost, "/api/v1/ingest/github", evBody); rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without auth, got %d", rec.Code)
	}

	// 3. Accept valid Bearer token + Idempotency-Key.
	if rec := doReq(t, h, http.MethodPost, "/api/v1/ingest/github", evBody,
		withHeader("Authorization", "Bearer "+created.Token), withHeader("Idempotency-Key", "deliv-10")); rec.Code != http.StatusAccepted {
		t.Fatalf("expected 202, got %d body=%s", rec.Code, rec.Body.String())
	}
	eng.Wait()

	// 4. Duplicate Idempotency-Key via valid HMAC signature returns 200 deduplicated.
	mac := hmac.New(sha256.New, []byte("topsecret"))
	mac.Write([]byte(evBody))
	sig := "sha256=" + hex.EncodeToString(mac.Sum(nil))
	var dupRes engine.EventResult
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/ingest/github", evBody,
		withHeader("X-Hub-Signature-256", sig), withHeader("Idempotency-Key", "deliv-10")), http.StatusOK, &dupRes)
	if !dupRes.Deduplicated {
		t.Fatalf("expected deduplicated=true, got %+v", dupRes)
	}

	// 5. Rotate token invalidates old token.
	if rec := doReq(t, h, http.MethodPost, "/api/v1/ingress/sources/github/rotate-token", nil); rec.Code != http.StatusOK {
		t.Fatalf("rotate token failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(t, h, http.MethodPost, "/api/v1/ingest/github", evBody, withHeader("Authorization", "Bearer "+created.Token)); rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected old token rejected after rotate, got %d", rec.Code)
	}
}

func TestLocalEventsLoopbackGuardAndZeroConfig(t *testing.T) {
	t.Parallel()
	srv, eng := setupIngressTestServer(t)
	h := srv.Handler()

	// Non-loopback and proxied loopback must be rejected with 403.
	if rec := doReq(t, h, http.MethodPost, "/api/v1/local/events", `{"source":"ci","body":"hello"}`, withRemoteAddr("203.0.113.5:55555")); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for non-loopback, got %d", rec.Code)
	}
	if rec := doReq(t, h, http.MethodPost, "/api/v1/local/events", `{"source":"ci","body":"hello"}`,
		withRemoteAddr("127.0.0.1:55555"), withHeader("X-Forwarded-For", "198.51.100.7")); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for proxied local event, got %d", rec.Code)
	}

	// Direct loopback works zero-config without pre-creating a source.
	if rec := doReq(t, h, http.MethodPost, "/api/v1/local/events",
		`{"source":"ci","topicKey":"build-9","title":"Build 9","body":"tests passed","mode":"record"}`, withLocal); rec.Code != http.StatusAccepted {
		t.Fatalf("expected 202 for local event, got %d body=%s", rec.Code, rec.Body.String())
	}
	eng.Wait()
}

func TestIngressRateLimitAndLocalEndpointsUnthrottled(t *testing.T) {
	t.Parallel()
	srv, eng := setupIngressTestServer(t)

	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	limiter := newIngestRateLimiter(3, time.Minute)
	limiter.nowFn = func() time.Time { return now }
	srv.ingestLimiter = limiter
	h := srv.Handler()

	createSource := func(id string) string {
		t.Helper()
		var out struct {
			Token string `json:"token"`
		}
		mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", map[string]any{
			"id": id, "name": id, "defaultMode": "record",
		}), http.StatusCreated, &out)
		return out.Token
	}
	tokenA, tokenB := createSource("src-a"), createSource("src-b")
	postIngest := func(sourceID, token, payload string) *httptest.ResponseRecorder {
		var opts []func(*http.Request)
		if token != "" {
			opts = append(opts, withHeader("Authorization", "Bearer "+token))
		}
		return doReq(t, h, http.MethodPost, "/api/v1/ingest/"+sourceID, payload, opts...)
	}

	// 1. Unauthenticated spam returns 401 and must NOT consume source A's quota.
	for i := 0; i < 6; i++ {
		if rec := postIngest("src-a", "bad-token", `{"title":"spam","body":"unauthorized"}`); rec.Code != http.StatusUnauthorized {
			t.Fatalf("unauth request #%d: expected 401, got %d", i+1, rec.Code)
		}
	}

	// 2. First 3 authenticated requests for src-a succeed within limit; 4th returns 429 with valid Retry-After.
	for i := 0; i < 3; i++ {
		if rec := postIngest("src-a", tokenA, `{"title":"ok","body":"within quota"}`); rec.Code != http.StatusAccepted {
			t.Fatalf("src-a request #%d: expected 202, got %d body=%s", i+1, rec.Code, rec.Body.String())
		}
		now = now.Add(5 * time.Second)
	}
	recLimited := postIngest("src-a", tokenA, `{"title":"over","body":"throttled"}`)
	if recLimited.Code != http.StatusTooManyRequests {
		t.Fatalf("src-a 4th request: expected 429, got %d body=%s", recLimited.Code, recLimited.Body.String())
	}
	if retrySecs, err := strconv.Atoi(recLimited.Header().Get("Retry-After")); err != nil || retrySecs < 1 || retrySecs > 60 {
		t.Fatalf("expected valid Retry-After seconds in [1,60], got %q", recLimited.Header().Get("Retry-After"))
	}

	// 3. Independent source src-b is unaffected.
	if rec := postIngest("src-b", tokenB, `{"title":"ok-b","body":"independent bucket"}`); rec.Code != http.StatusAccepted {
		t.Fatalf("src-b request: expected 202, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 4. Advancing past the window restores src-a quota and lazily sweeps expired idle buckets.
	now = now.Add(65 * time.Second)
	if rec := postIngest("src-a", tokenA, `{"title":"recovered","body":"window expired"}`); rec.Code != http.StatusAccepted {
		t.Fatalf("src-a after window: expected 202, got %d body=%s", rec.Code, rec.Body.String())
	}
	limiter.mu.RLock()
	_, hasExpiredB := limiter.buckets["src-b"]
	limiter.mu.RUnlock()
	if hasExpiredB {
		t.Fatal("expected lazy sweep to evict expired idle bucket src-b")
	}

	// 5. Deleting an ingress source drops its bucket immediately.
	if rec := doReq(t, h, http.MethodDelete, "/api/v1/ingress/sources/src-a", nil); rec.Code != http.StatusOK {
		t.Fatalf("delete src-a: expected 200, got %d", rec.Code)
	}
	limiter.mu.RLock()
	_, hasDeletedA := limiter.buckets["src-a"]
	limiter.mu.RUnlock()
	if hasDeletedA {
		t.Fatal("expected deleted source bucket src-a to be evicted")
	}

	// 6. Loopback local endpoints are NEVER rate-limited.
	for i := 0; i < 6; i++ {
		if rec := doReq(t, h, http.MethodPost, "/api/v1/local/events", `{"source":"local-ci","body":"burst ok","mode":"record"}`, withLocal); rec.Code != http.StatusAccepted {
			t.Fatalf("local/events #%d: expected 202, got %d body=%s", i+1, rec.Code, rec.Body.String())
		}
		if rec := doReq(t, h, http.MethodPost, "/api/v1/topics", `{"title":"local burst topic"}`, withLocal); rec.Code != http.StatusCreated {
			t.Fatalf("POST /api/v1/topics #%d: expected 201, got %d body=%s", i+1, rec.Code, rec.Body.String())
		}
	}
	eng.Wait()
}

func TestIngressSourceReplyCommandValidationAndPatch(t *testing.T) {
	t.Parallel()
	srv, _ := setupIngressTestServer(t)
	h := srv.Handler()

	if rec := doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", map[string]any{
		"id": "pilot", "replyCommand": []string{"node", "bridge.mjs"},
	}); rec.Code != http.StatusForbidden {
		t.Fatalf("remote command configuration: %d", rec.Code)
	}
	if rec := doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", map[string]any{
		"id": "pilot", "replyCommand": []string{"node"},
	}, withLocal); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for single-token replyCommand, got %d body=%s", rec.Code, rec.Body.String())
	}

	var created struct {
		Source store.IngressSource `json:"source"`
	}
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/ingress/sources", map[string]any{
		"id": "pilot", "name": "Pilot",
		"replyCommand": []string{"node", "pilot.mjs", "send", "--peer", "alice"},
	}, withLocal), http.StatusCreated, &created)
	if len(created.Source.ReplyCommand) != 5 || created.Source.ReplyCommand[1] != "pilot.mjs" {
		t.Fatalf("replyCommand not persisted on create: %+v", created.Source.ReplyCommand)
	}

	// PATCH without replyCommand keeps the saved command.
	var patched struct {
		Source store.IngressSource `json:"source"`
	}
	mustJSON(t, doReq(t, h, http.MethodPatch, "/api/v1/ingress/sources/pilot", map[string]any{
		"name": "Pilot Mail",
	}), http.StatusOK, &patched)
	if patched.Source.Name != "Pilot Mail" || len(patched.Source.ReplyCommand) != 5 {
		t.Fatalf("PATCH dropped replyCommand: %+v", patched.Source)
	}

	// PATCH with an explicit empty list clears it (fresh decoder target: json keeps
	// absent slice fields untouched, so reusing the struct would hide the clear).
	var cleared struct {
		Source store.IngressSource `json:"source"`
	}
	mustJSON(t, doReq(t, h, http.MethodPatch, "/api/v1/ingress/sources/pilot", map[string]any{
		"replyCommand": []string{},
	}, withLocal), http.StatusOK, &cleared)
	if len(cleared.Source.ReplyCommand) != 0 {
		t.Fatalf("expected replyCommand cleared, got %+v", cleared.Source.ReplyCommand)
	}

	// Oversized argv is rejected.
	many := make([]string, store.MaxReplyCommandArgs+1)
	for i := range many {
		many[i] = "x"
	}
	if rec := doReq(t, h, http.MethodPatch, "/api/v1/ingress/sources/pilot", map[string]any{
		"replyCommand": many,
	}, withLocal); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for oversized replyCommand, got %d", rec.Code)
	}
}
