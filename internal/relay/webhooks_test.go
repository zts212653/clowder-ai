package relay

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestHubPublicWebhookZeroPlaintextRingBufferAndOnlineNotify(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	roomsDir := t.TempDir()

	hub := NewHub("", nil, "v-test")
	defer hub.Close()
	if err := hub.EnableRooms(roomsDir); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	hub.SetWebhookOptions(WebhookOptions{
		MaxItemsPerRoute:   100,
		MaxRoutesPerDevice: 2,
		MaxBodyBytes:       1024,
		IngestPerIPMin:     500,
		IngestPerTokenMin:  500,
	})
	ts := httptest.NewServer(hub.Handler())
	defer ts.Close()

	mgrA, err := NewManager(filepath.Join(t.TempDir(), "relay-a.json"), http.NewServeMux(), "test")
	if err != nil {
		t.Fatalf("new manager A: %v", err)
	}
	defer mgrA.Close()
	urlStr := ts.URL
	if _, err := mgrA.UpdateConfig(nil, &urlStr, nil, nil); err != nil {
		t.Fatalf("config A: %v", err)
	}

	mgrB, err := NewManager(filepath.Join(t.TempDir(), "relay-b.json"), http.NewServeMux(), "test")
	if err != nil {
		t.Fatalf("new manager B: %v", err)
	}
	defer mgrB.Close()
	if _, err := mgrB.UpdateConfig(nil, &urlStr, nil, nil); err != nil {
		t.Fatalf("config B: %v", err)
	}

	routeID := WebhookRouteID(mgrA.Identity().DeviceID(), "alerts")
	tok1, err := GenerateWebhookToken()
	if err != nil {
		t.Fatalf("gen token: %v", err)
	}
	if err := mgrA.RegisterWebhookRoute(ctx, routeID, HashWebhookToken(tok1)); err != nil {
		t.Fatalf("register route: %v", err)
	}

	// Route quota cap per device (max 2).
	route2 := WebhookRouteID(mgrA.Identity().DeviceID(), "ci")
	tok2, _ := GenerateWebhookToken()
	if err := mgrA.RegisterWebhookRoute(ctx, route2, HashWebhookToken(tok2)); err != nil {
		t.Fatalf("register route 2: %v", err)
	}
	route3 := WebhookRouteID(mgrA.Identity().DeviceID(), "extra")
	tok3, _ := GenerateWebhookToken()
	if err := mgrA.RegisterWebhookRoute(ctx, route3, HashWebhookToken(tok3)); err != ErrWebhookRouteLimit {
		t.Fatalf("expected ErrWebhookRouteLimit, got %v", err)
	}

	// Reject unknown token (404) and oversized body (413).
	postRaw := func(tok, body string) *http.Response {
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/wh/"+tok, strings.NewReader(body))
		req.Header.Set("Content-Type", "text/plain")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST /wh: %v", err)
		}
		return resp
	}
	if resp := postRaw("whk_nonexistent_token_1234567890", "hi"); resp.StatusCode != http.StatusNotFound {
		resp.Body.Close()
		t.Fatalf("unknown token expected 404, got %d", resp.StatusCode)
	} else {
		resp.Body.Close()
	}
	if resp := postRaw(tok1, strings.Repeat("x", 1025)); resp.StatusCode != http.StatusRequestEntityTooLarge {
		resp.Body.Close()
		t.Fatalf("oversized body expected 413, got %d", resp.StatusCode)
	} else {
		resp.Body.Close()
	}

	// Push 125 messages while device A is offline -> ring buffer retains newest 100, drops oldest 25.
	secretMarker := "TOP_SECRET_WEBHOOK_PLAINTEXT_999"
	for i := 1; i <= 125; i++ {
		body := fmt.Sprintf("%s #%03d", secretMarker, i)
		resp := postRaw(tok1, body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusAccepted {
			t.Fatalf("post #%d expected 202, got %d", i, resp.StatusCode)
		}
	}

	// Zero-plaintext-on-disk invariant: scan rooms.db (+ WAL/SHM) for plaintext body or raw token.
	for _, suffix := range []string{"", "-wal", "-shm"} {
		data, rErr := os.ReadFile(filepath.Join(roomsDir, "rooms.db"+suffix))
		if rErr != nil {
			continue
		}
		if bytes.Contains(data, []byte(secretMarker)) {
			t.Fatalf("rooms.db%s leaked plaintext webhook payload", suffix)
		}
		if bytes.Contains(data, []byte(tok1)) {
			t.Fatalf("rooms.db%s leaked raw webhook token", suffix)
		}
	}

	// Cross-device isolation: device B sees empty inbox and cannot read A's items.
	if inboxB, err := mgrB.FetchWebhookInbox(ctx); err != nil || len(inboxB) != 0 {
		t.Fatalf("device B expected empty inbox, got len=%d err=%v", len(inboxB), err)
	}

	// Device A fetches inbox: 25 dropped, newest 100 items (#026..#125), decryptable only by A.
	inbox, err := mgrA.FetchWebhookInbox(ctx)
	if err != nil {
		t.Fatalf("fetch inbox A: %v", err)
	}
	if len(inbox) != 1 || inbox[0].RouteID != routeID {
		t.Fatalf("unexpected inbox routes: %+v", inbox)
	}
	rb := inbox[0]
	if rb.DroppedCount != 25 || rb.DroppedFirstAt == "" || rb.DroppedLastAt == "" {
		t.Fatalf("expected dropped=25 with timestamps, got count=%d first=%q last=%q", rb.DroppedCount, rb.DroppedFirstAt, rb.DroppedLastAt)
	}
	if len(rb.Items) != 100 {
		t.Fatalf("expected 100 retained items, got %d", len(rb.Items))
	}

	// Wrong device cannot decrypt item ciphertext.
	if _, err := OpenWebhookBox(mgrB.Identity(), routeID, rb.Items[0].Ciphertext); err == nil {
		t.Fatal("device B must not decrypt device A webhook box")
	}

	decodeBody := func(it WebhookInboxItem) string {
		pt, err := OpenWebhookBox(mgrA.Identity(), routeID, it.Ciphertext)
		if err != nil {
			t.Fatalf("decrypt item %s: %v", it.ID, err)
		}
		var env WebhookPlainEnvelope
		if err := json.Unmarshal(pt, &env); err != nil {
			t.Fatalf("decode env: %v", err)
		}
		raw, err := base64.StdEncoding.DecodeString(env.BodyB64)
		if err != nil {
			t.Fatalf("b64 body: %v", err)
		}
		return string(raw)
	}
	if got := decodeBody(rb.Items[0]); got != secretMarker+" #026" {
		t.Fatalf("oldest retained item = %q, want #026", got)
	}
	if got := decodeBody(rb.Items[99]); got != secretMarker+" #125" {
		t.Fatalf("newest retained item = %q, want #125", got)
	}

	// Push 3 more messages BEFORE acking the previous 25 drops -> total drops become 28.
	// Acking only the 25 previously observed drops must leave 3 drops intact (no race loss).
	for i := 126; i <= 128; i++ {
		resp := postRaw(tok1, fmt.Sprintf("extra #%d", i))
		resp.Body.Close()
		if resp.StatusCode != http.StatusAccepted {
			t.Fatalf("extra post #%d expected 202, got %d", i, resp.StatusCode)
		}
	}
	ackIDs := make([]string, 0, len(rb.Items))
	for _, it := range rb.Items {
		ackIDs = append(ackIDs, it.ID)
	}
	if err := mgrA.AckWebhookInbox(ctx, ackIDs, []WebhookDroppedAck{{RouteID: routeID, Count: 25}}); err != nil {
		t.Fatalf("ack inbox: %v", err)
	}
	inbox2, err := mgrA.FetchWebhookInbox(ctx)
	if err != nil {
		t.Fatalf("fetch inbox2: %v", err)
	}
	if len(inbox2) != 1 || inbox2[0].DroppedCount != 3 || len(inbox2[0].Items) != 3 {
		t.Fatalf("expected 3 remaining drops & 3 new items after partial ack, got %+v", inbox2)
	}
	ackIDs2 := make([]string, 0, len(inbox2[0].Items))
	for _, it := range inbox2[0].Items {
		ackIDs2 = append(ackIDs2, it.ID)
	}
	if err := mgrA.AckWebhookInbox(ctx, ackIDs2, []WebhookDroppedAck{{RouteID: routeID, Count: 3}}); err != nil {
		t.Fatalf("ack inbox2: %v", err)
	}
	if inbox3, err := mgrA.FetchWebhookInbox(ctx); err != nil || len(inbox3) != 0 {
		t.Fatalf("expected empty inbox after full ack, got %+v err=%v", inbox3, err)
	}

	// Token rotation invalidates old token immediately.
	tokRotated, _ := GenerateWebhookToken()
	if err := mgrA.RegisterWebhookRoute(ctx, routeID, HashWebhookToken(tokRotated)); err != nil {
		t.Fatalf("rotate route token: %v", err)
	}
	if resp := postRaw(tok1, "stale"); resp.StatusCode != http.StatusNotFound {
		resp.Body.Close()
		t.Fatalf("old token after rotate expected 404, got %d", resp.StatusCode)
	} else {
		resp.Body.Close()
	}

	// Online WS push notification on incoming webhook.
	notifyCh := make(chan struct{}, 4)
	connCh := make(chan struct{}, 4)
	mgrA.SetWebhookHandler(
		func() {
			select {
			case notifyCh <- struct{}{}:
			default:
			}
		},
		func() {
			select {
			case connCh <- struct{}{}:
			default:
			}
		},
	)
	mgrA.SetDemandWebhookRelay(true)
	select {
	case <-connCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for daemon relay WS connection")
	}
	if resp := postRaw(tokRotated, "live ping"); resp.StatusCode != http.StatusAccepted {
		resp.Body.Close()
		t.Fatalf("live post expected 202, got %d", resp.StatusCode)
	} else {
		resp.Body.Close()
	}
	select {
	case <-notifyCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for live webhook_notify over WS")
	}
}

func TestHubPublicWebhookInMemoryTTLAndRateLimit(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	// Headless in-memory hub (no EnableRooms).
	hub := NewHub("", nil, "v-mem")
	defer hub.Close()
	hub.SetWebhookOptions(WebhookOptions{
		MaxItemsPerRoute:  10,
		ItemTTL:           80 * time.Millisecond,
		IngestPerIPMin:    100,
		IngestPerTokenMin: 2,
	})
	ts := httptest.NewServer(hub.Handler())
	defer ts.Close()

	mgr, err := NewManager(filepath.Join(t.TempDir(), "relay-mem.json"), http.NewServeMux(), "test")
	if err != nil {
		t.Fatalf("new manager: %v", err)
	}
	defer mgr.Close()
	u := ts.URL
	if _, err := mgr.UpdateConfig(nil, &u, nil, nil); err != nil {
		t.Fatalf("config: %v", err)
	}

	routeID := WebhookRouteID(mgr.Identity().DeviceID(), "mem")
	tok, _ := GenerateWebhookToken()
	if err := mgr.RegisterWebhookRoute(ctx, routeID, HashWebhookToken(tok)); err != nil {
		t.Fatalf("register: %v", err)
	}
	post := func(body string) int {
		resp, err := http.Post(ts.URL+"/wh/"+tok, "text/plain", strings.NewReader(body))
		if err != nil {
			t.Fatalf("post: %v", err)
		}
		defer resp.Body.Close()
		return resp.StatusCode
	}
	if code := post("one"); code != http.StatusAccepted {
		t.Fatalf("1st post expected 202, got %d", code)
	}
	if code := post("two"); code != http.StatusAccepted {
		t.Fatalf("2nd post expected 202, got %d", code)
	}
	if code := post("three"); code != http.StatusTooManyRequests {
		t.Fatalf("3rd post expected 429 rate limited, got %d", code)
	}

	// Wait past TTL and verify expired items are pruned on fetch.
	time.Sleep(110 * time.Millisecond)
	inbox, err := mgr.FetchWebhookInbox(ctx)
	if err != nil {
		t.Fatalf("fetch after ttl: %v", err)
	}
	if len(inbox) != 0 {
		t.Fatalf("expected expired items pruned, got %+v", inbox)
	}
}

func TestHubPublicWebhookBoundedPaginationAndCrossHubRevoke(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	hubA := NewHub("", nil, "v-page-a")
	defer hubA.Close()
	if err := hubA.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms A: %v", err)
	}
	hubA.SetWebhookOptions(WebhookOptions{MaxItemsPerRoute: 100, IngestPerIPMin: 500, IngestPerTokenMin: 500})
	tsA := httptest.NewServer(hubA.Handler())
	defer tsA.Close()

	hubB := NewHub("", nil, "v-page-b")
	defer hubB.Close()
	if err := hubB.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms B: %v", err)
	}
	tsB := httptest.NewServer(hubB.Handler())
	defer tsB.Close()

	mgr, err := NewManager(filepath.Join(t.TempDir(), "relay.json"), http.NewServeMux(), "test")
	if err != nil {
		t.Fatalf("new manager: %v", err)
	}
	defer mgr.Close()
	urlA := tsA.URL
	if _, err := mgr.UpdateConfig(nil, &urlA, nil, nil); err != nil {
		t.Fatalf("config A: %v", err)
	}

	route1 := WebhookRouteID(mgr.Identity().DeviceID(), "big")
	route2 := WebhookRouteID(mgr.Identity().DeviceID(), "small")
	tok1, _ := GenerateWebhookToken()
	tok2, _ := GenerateWebhookToken()
	if err := mgr.RegisterWebhookRoute(ctx, route1, HashWebhookToken(tok1)); err != nil {
		t.Fatalf("register route1: %v", err)
	}
	if err := mgr.RegisterWebhookRoute(ctx, route2, HashWebhookToken(tok2)); err != nil {
		t.Fatalf("register route2: %v", err)
	}

	// Push 100 x ~6 KiB notifications (>1.1 MiB JSON total) on route1 + 1 small item on route2.
	pad := strings.Repeat("A", 6*1024)
	for i := 1; i <= 100; i++ {
		resp, err := http.Post(tsA.URL+"/wh/"+tok1, "text/plain", strings.NewReader(fmt.Sprintf("msg-%03d %s", i, pad)))
		if err != nil {
			t.Fatalf("post %d: %v", i, err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusAccepted {
			t.Fatalf("post %d expected 202, got %d", i, resp.StatusCode)
		}
	}
	respSmall, err := http.Post(tsA.URL+"/wh/"+tok2, "text/plain", strings.NewReader("tiny-alert"))
	if err != nil {
		t.Fatalf("post small: %v", err)
	}
	respSmall.Body.Close()

	// Single page must be byte-bounded with HasMore=true (never overflowing the 1 MiB client read limit).
	page1, err := mgr.FetchWebhookInboxPage(ctx, "", 0)
	if err != nil {
		t.Fatalf("fetch page 1: %v", err)
	}
	if !page1.HasMore || page1.NextRoute == "" || page1.NextSeq <= 0 {
		t.Fatalf("expected multi-page split for 100x6KiB inbox, got hasMore=%v next=(%q,%d)", page1.HasMore, page1.NextRoute, page1.NextSeq)
	}
	if rawPage, _ := json.Marshal(page1); len(rawPage) >= 1<<20 {
		t.Fatalf("single page JSON %d bytes exceeded 1 MiB bound", len(rawPage))
	}

	// Full paginated FetchWebhookInbox seamlessly retrieves all 100 + 1 items with 0 drops.
	inbox, err := mgr.FetchWebhookInbox(ctx)
	if err != nil {
		t.Fatalf("fetch full paginated inbox: %v", err)
	}
	counts := map[string]int{}
	for _, rb := range inbox {
		if rb.DroppedCount != 0 {
			t.Fatalf("route %s expected 0 drops, got %d", rb.RouteID, rb.DroppedCount)
		}
		counts[rb.RouteID] = len(rb.Items)
	}
	if counts[route1] != 100 || counts[route2] != 1 {
		t.Fatalf("expected route1=100 route2=1, got %+v", counts)
	}

	// Register on hub B, then revoke all routes on old hub A -> A returns 404, B stays 202.
	urlB := tsB.URL
	if _, err := mgr.UpdateConfig(nil, &urlB, nil, nil); err != nil {
		t.Fatalf("config B: %v", err)
	}
	if err := mgr.RegisterWebhookRoute(ctx, route1, HashWebhookToken(tok1)); err != nil {
		t.Fatalf("register route1 on B: %v", err)
	}
	if err := mgr.DeleteAllWebhookRoutesAt(ctx, urlA, ""); err != nil {
		t.Fatalf("delete all routes on A: %v", err)
	}
	rA, _ := http.Post(tsA.URL+"/wh/"+tok1, "text/plain", strings.NewReader("after-revoke"))
	rA.Body.Close()
	rB, _ := http.Post(tsB.URL+"/wh/"+tok1, "text/plain", strings.NewReader("active-on-b"))
	rB.Body.Close()
	if rA.StatusCode != http.StatusNotFound || rB.StatusCode != http.StatusAccepted {
		t.Fatalf("expected hubA=404 hubB=202, got A=%d B=%d", rA.StatusCode, rB.StatusCode)
	}
}

func TestWebhookRelayLegacySPAFallbackVsProxyInterception(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	cases := []struct {
		name    string
		handler http.HandlerFunc
		wantErr error
	}{
		{
			name: "legacy relay SPA index.html maps to ErrWebhookUnsupported",
			handler: func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`<!doctype html><html><head><link rel="manifest" href="/site.webmanifest" /><title>猫咖 · Clowder</title></head><body><div id="root"></div></body></html>`))
			},
			wantErr: ErrWebhookUnsupported,
		},
		{
			name: "third-party proxy HTML interception stays ErrRelayInvalidResponse",
			handler: func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`<!doctype html><html><head><title>Corp Proxy Auth</title></head><body>Please login</body></html>`))
			},
			wantErr: ErrRelayInvalidResponse,
		},
		{
			name: "302 gateway redirect stays ErrRelayInvalidResponse",
			handler: func(w http.ResponseWriter, r *http.Request) {
				http.Redirect(w, r, "https://portal.example.com/login", http.StatusFound)
			},
			wantErr: ErrRelayInvalidResponse,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			ts := httptest.NewServer(tc.handler)
			defer ts.Close()
			mgr, err := NewManager(filepath.Join(t.TempDir(), "relay.json"), http.NewServeMux(), "test")
			if err != nil {
				t.Fatalf("new manager: %v", err)
			}
			defer mgr.Close()
			u := ts.URL
			if _, err := mgr.UpdateConfig(nil, &u, nil, nil); err != nil {
				t.Fatalf("config: %v", err)
			}
			if _, err := mgr.FetchWebhookInbox(ctx); !errors.Is(err, tc.wantErr) {
				t.Fatalf("FetchWebhookInbox err = %v, want %v", err, tc.wantErr)
			}
			if _, err := mgr.ListWebhookRoutes(ctx); !errors.Is(err, tc.wantErr) {
				t.Fatalf("ListWebhookRoutes err = %v, want %v", err, tc.wantErr)
			}
		})
	}
}
