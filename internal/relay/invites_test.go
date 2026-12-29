package relay

import (
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestQRSpecsHMatchesTotalCodewords(t *testing.T) {
	t.Parallel()
	for i, h := range qrSpecsH {
		l := qrSpecsL[i]
		if h.version != l.version {
			t.Fatalf("version mismatch at %d: H=%d L=%d", i, h.version, l.version)
		}
		totalH := h.g1Blocks*(h.g1Data+h.ecPerBlock) + h.g2Blocks*(h.g2Data+h.ecPerBlock)
		totalL := l.g1Blocks*(l.g1Data+l.ecPerBlock) + l.g2Blocks*(l.g2Data+l.ecPerBlock)
		if totalH != totalL {
			t.Fatalf("version %d total codewords mismatch: H=%d L=%d", h.version, totalH, totalL)
		}
	}
}

func TestRenderRoundedQRSVG(t *testing.T) {
	t.Parallel()
	svg, hasCenter, err := RenderRoundedQRSVG("CAT-7K9P-X3M2", true)
	if err != nil {
		t.Fatalf("RenderRoundedQRSVG short failed: %v", err)
	}
	if !hasCenter {
		t.Fatalf("expected hasCenter=true for short invite code")
	}
	if !strings.Contains(svg, `viewBox="0 0 29 29"`) {
		t.Fatalf("expected 25x25 + 2*2 quiet zone = 29x29 viewBox, got %s", svg[:min(len(svg), 120)])
	}

	// Long payload (> Level H v10 capacity of 119 bytes) should fall back cleanly to Level L without center gap.
	longText := "clowder-f2://" + strings.Repeat("A", 180)
	svgLong, hasCenterLong, err := RenderRoundedQRSVG(longText, true)
	if err != nil {
		t.Fatalf("RenderRoundedQRSVG long fallback failed: %v", err)
	}
	if hasCenterLong {
		t.Fatalf("expected hasCenter=false on Level L fallback")
	}
	if !strings.HasPrefix(svgLong, "<svg") || !strings.Contains(svgLong, "<path ") || strings.Contains(svgLong, "crispEdges") {
		t.Fatalf("expected high-density fallback to emit solid merged-path SVG without crispEdges")
	}
}

func TestHubBlindInviteLifecycleAndRateLimit(t *testing.T) {
	t.Parallel()
	hub := NewHub("secret-relay-token", nil, "test")
	ts := httptest.NewServer(hub.Handler())
	defer ts.Close()

	delSecret := "my-delete-secret-123"
	sum := sha256.Sum256([]byte(delSecret))
	delHash := hex.EncodeToString(sum[:])
	inviteID := "0123456789abcdef0123456789abcdef"

	// Unauthorized PUT rejected.
	req, _ := http.NewRequest(http.MethodPut, ts.URL+"/relay/invites/"+inviteID, strings.NewReader(`{"blob":"abc","deleteHash":"`+delHash+`"}`))
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without relay token, got %d", resp.StatusCode)
	}

	// Authorized PUT succeeds.
	req, _ = http.NewRequest(http.MethodPut, ts.URL+"/relay/invites/"+inviteID, strings.NewReader(`{"blob":"opaque-ciphertext","deleteHash":"`+delHash+`","ttlSec":300}`))
	req.Header.Set("Authorization", "Bearer secret-relay-token")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on PUT, got %d", resp.StatusCode)
	}

	// Overwrite with different deleteHash rejected (409).
	otherHash := strings.Repeat("a", 64)
	req, _ = http.NewRequest(http.MethodPut, ts.URL+"/relay/invites/"+inviteID, strings.NewReader(`{"blob":"hijack","deleteHash":"`+otherHash+`"}`))
	req.Header.Set("Authorization", "Bearer secret-relay-token")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 on unauthorized overwrite, got %d", resp.StatusCode)
	}

	// Wrong delete token rejected (403).
	req, _ = http.NewRequest(http.MethodDelete, ts.URL+"/relay/invites/"+inviteID, nil)
	req.Header.Set("Authorization", "Bearer secret-relay-token")
	req.Header.Set("X-Invite-Delete-Token", "wrong-secret")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 on wrong delete token, got %d", resp.StatusCode)
	}

	// GET rate limit kicks in after inviteGetPerMin requests from same IP.
	for i := 0; i < inviteGetPerMin; i++ {
		req, _ = http.NewRequest(http.MethodGet, ts.URL+"/relay/invites/"+inviteID, nil)
		req.Header.Set("Authorization", "Bearer secret-relay-token")
		// Attempt XFF spoofing prefix; rightmost real IP stays constant.
		req.Header.Set("X-Forwarded-For", "1.2.3."+string(rune('1'+i%9))+", 198.51.100.42")
		resp, err = http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET #%d expected 200, got %d", i+1, resp.StatusCode)
		}
	}
	req, _ = http.NewRequest(http.MethodGet, ts.URL+"/relay/invites/"+inviteID, nil)
	req.Header.Set("Authorization", "Bearer secret-relay-token")
	req.Header.Set("X-Forwarded-For", "9.9.9.9, 198.51.100.42")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("expected 429 after rate limit, got %d", resp.StatusCode)
	}

	// Correct DELETE succeeds.
	req, _ = http.NewRequest(http.MethodDelete, ts.URL+"/relay/invites/"+inviteID, nil)
	req.Header.Set("Authorization", "Bearer secret-relay-token")
	req.Header.Set("X-Invite-Delete-Token", delSecret)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on DELETE, got %d", resp.StatusCode)
	}

	// Confirm entry is gone (use fresh IP to bypass rate bucket).
	_, code, err := hub.invites.get("203.0.113.7", inviteID, time.Now())
	if code != http.StatusNotFound || err == nil {
		t.Fatalf("expected 404 after delete, got code=%d err=%v", code, err)
	}
}

func TestHubBlindInvitePersistsAcrossRestart(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	delSecret := "persist-secret-456"
	sum := sha256.Sum256([]byte(delSecret))
	delHash := hex.EncodeToString(sum[:])
	inviteID := "fedcba9876543210fedcba9876543210"

	hub1 := NewHub("", nil, "test-1")
	if err := hub1.EnableRooms(dir); err != nil {
		t.Fatalf("EnableRooms hub1: %v", err)
	}
	if _, code, err := hub1.invites.put("198.51.100.1", inviteID, "ciphertext-v1", delHash, 10*time.Minute, time.Now()); err != nil || code != http.StatusOK {
		t.Fatalf("put hub1: code=%d err=%v", code, err)
	}
	hub1.Close()

	// Re-open on same directory to simulate relay restart.
	hub2 := NewHub("", nil, "test-2")
	if err := hub2.EnableRooms(dir); err != nil {
		t.Fatalf("EnableRooms hub2: %v", err)
	}
	defer hub2.Close()

	entry, code, err := hub2.invites.get("198.51.100.2", inviteID, time.Now())
	if err != nil || code != http.StatusOK || entry.blob != "ciphertext-v1" {
		t.Fatalf("expected persisted invite after restart, got code=%d err=%v entry=%+v", code, err, entry)
	}
	if _, code, err := hub2.invites.put("198.51.100.2", inviteID, "hijack", strings.Repeat("b", 64), time.Minute, time.Now()); code != http.StatusConflict || err == nil {
		t.Fatalf("expected 409 conflict on persisted slot, got code=%d err=%v", code, err)
	}
	if code, err := hub2.invites.delete(inviteID, "wrong", time.Now()); code != http.StatusForbidden || err == nil {
		t.Fatalf("expected 403 wrong delete token, got code=%d err=%v", code, err)
	}
	if code, err := hub2.invites.delete(inviteID, delSecret, time.Now()); code != http.StatusOK || err != nil {
		t.Fatalf("expected 200 delete, got code=%d err=%v", code, err)
	}
	if _, code, err := hub2.invites.get("198.51.100.3", inviteID, time.Now()); code != http.StatusNotFound || err == nil {
		t.Fatalf("expected 404 after persisted delete, got code=%d err=%v", code, err)
	}
}
