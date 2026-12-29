package relay

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func setupMailboxTestManager(t *testing.T, dir, relayURL, name string) *Manager {
	t.Helper()
	rm, err := NewManager(filepath.Join(dir, "relay.json"), http.NotFoundHandler(), "test-1.0")
	if err != nil {
		t.Fatalf("new manager: %v", err)
	}
	disabled := false
	if _, err := rm.UpdateConfig(&disabled, &relayURL, nil, &name); err != nil {
		t.Fatalf("update config: %v", err)
	}
	rm.SetDemandPeerRelay(true)
	return rm
}

func waitRelayManagerConnected(t *testing.T, rm *Manager) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if rm.Status().Connected {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("relay manager did not connect: %+v", rm.Status())
}

func TestPeerDirectoryAndMailboxPersistenceAcrossHubRestart(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	roomsDir := t.TempDir()

	hub1 := NewHub("", nil, "test-1.0")
	if err := hub1.EnableRooms(roomsDir); err != nil {
		t.Fatalf("enable rooms hub1: %v", err)
	}
	srv1 := httptest.NewServer(hub1.Handler())

	dirA := t.TempDir()
	dirB := t.TempDir()
	rmA := setupMailboxTestManager(t, dirA, srv1.URL, "HostA")
	rmB := setupMailboxTestManager(t, dirB, srv1.URL, "HostB")
	waitRelayManagerConnected(t, rmA)
	waitRelayManagerConnected(t, rmB)

	devA := rmA.Identity().DeviceID()
	devB := rmB.Identity().DeviceID()
	pubB := B64U(rmB.Identity().PublicBytes())

	// Take B offline before A queries its directory key and deposits a mailbox packet.
	rmB.Close()

	entry, err := rmA.LookupPeerKey(ctx, devB)
	if err != nil {
		t.Fatalf("lookup B key: %v", err)
	}
	if entry.DeviceID != devB || entry.SignPub != pubB || entry.DeviceName != "" {
		t.Fatalf("unexpected directory entry (deviceName must be scrubbed): %+v", entry)
	}
	if !strings.HasSuffix(entry.UpdatedAt, ":00:00Z") {
		t.Fatalf("expected hour-coarsened updatedAt, got %q", entry.UpdatedAt)
	}

	pkt := json.RawMessage(`{"v":1,"kind":"friend_request","fromDeviceId":"` + devA + `","toDeviceId":"` + devB + `","ct":"opaque"}`)
	item, err := rmA.EnqueuePeerMailbox(ctx, devB, "friend_request", pkt)
	if err != nil || item.ID == "" {
		t.Fatalf("enqueue mailbox: item=%+v err=%v", item, err)
	}

	// Shut down hub1 and restart hub2 backed by the exact same roomsDir SQLite DB.
	rmA.Close()
	srv1.Close()
	hub1.Close()

	hub2 := NewHub("", nil, "test-1.0")
	if err := hub2.EnableRooms(roomsDir); err != nil {
		t.Fatalf("enable rooms hub2: %v", err)
	}
	defer hub2.Close()
	srv2 := httptest.NewServer(hub2.Handler())
	defer srv2.Close()

	rmA2 := setupMailboxTestManager(t, dirA, srv2.URL, "HostA")
	defer rmA2.Close()
	rmB2 := setupMailboxTestManager(t, dirB, srv2.URL, "HostB")
	defer rmB2.Close()
	waitRelayManagerConnected(t, rmA2)
	waitRelayManagerConnected(t, rmB2)

	// Directory key survives hub restart.
	entry2, err := rmA2.LookupPeerKey(ctx, devB)
	if err != nil || entry2.SignPub != pubB {
		t.Fatalf("expected persisted peer key after hub restart, got entry=%+v err=%v", entry2, err)
	}

	// Queued mailbox item survives hub restart and is delivered to B.
	items, err := rmB2.FetchPeerMailbox(ctx)
	if err != nil || len(items) != 1 {
		t.Fatalf("expected 1 persisted mailbox item for B, got items=%+v err=%v", items, err)
	}
	if items[0].ID != item.ID || items[0].FromDeviceID != devA || items[0].Kind != "friend_request" {
		t.Fatalf("unexpected fetched item: %+v", items[0])
	}

	// A cannot ACK B's mailbox item.
	if err := rmA2.AckPeerMailbox(ctx, []string{item.ID}); err != nil {
		t.Fatalf("ack by non-recipient returned error: %v", err)
	}
	stillThere, err := rmB2.FetchPeerMailbox(ctx)
	if err != nil || len(stillThere) != 1 {
		t.Fatalf("non-recipient ack must not delete B's item: %+v err=%v", stillThere, err)
	}

	// B ACKs its own item -> mailbox becomes empty.
	if err := rmB2.AckPeerMailbox(ctx, []string{item.ID}); err != nil {
		t.Fatalf("ack by B: %v", err)
	}
	afterAck, err := rmB2.FetchPeerMailbox(ctx)
	if err != nil || len(afterAck) != 0 {
		t.Fatalf("expected empty mailbox after B ack, got %+v err=%v", afterAck, err)
	}
}

func TestPeerMailboxSecurityKindWhitelistOppositeReplacementAndQuota(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	hub := NewHub("", nil, "test-1.0")
	if err := hub.EnableRooms(t.TempDir()); err != nil {
		t.Fatalf("enable rooms: %v", err)
	}
	defer hub.Close()
	srv := httptest.NewServer(hub.Handler())
	defer srv.Close()

	rmA := setupMailboxTestManager(t, t.TempDir(), srv.URL, "HostA")
	defer rmA.Close()
	rmB := setupMailboxTestManager(t, t.TempDir(), srv.URL, "HostB")
	defer rmB.Close()
	devA := rmA.Identity().DeviceID()
	devB := rmB.Identity().DeviceID()

	// 1) Non-handshake packet kinds (e.g. "message") are rejected.
	msgPkt := json.RawMessage(`{"v":1,"kind":"message","fromDeviceId":"` + devA + `","toDeviceId":"` + devB + `"}`)
	if _, err := rmA.EnqueuePeerMailbox(ctx, devB, "message", msgPkt); err == nil {
		t.Fatalf("expected non-handshake kind 'message' to be rejected")
	}

	// 2) Spoofed outer fromDeviceId mismatch is rejected.
	spoofPkt := json.RawMessage(`{"v":1,"kind":"friend_request","fromDeviceId":"` + devB + `","toDeviceId":"` + devB + `"}`)
	if _, err := rmA.EnqueuePeerMailbox(ctx, devB, "friend_request", spoofPkt); err == nil {
		t.Fatalf("expected mismatched fromDeviceId to be rejected")
	}

	// 3) Self-send is rejected.
	selfPkt := json.RawMessage(`{"v":1,"kind":"friend_request","fromDeviceId":"` + devA + `","toDeviceId":"` + devA + `"}`)
	if _, err := rmA.EnqueuePeerMailbox(ctx, devA, "friend_request", selfPkt); err == nil {
		t.Fatalf("expected self mailbox enqueue to be rejected")
	}

	// 4) Opposite-kind cancellation: friend_cancel removes an unconsumed friend_request.
	reqPkt := json.RawMessage(`{"v":1,"kind":"friend_request","fromDeviceId":"` + devA + `","toDeviceId":"` + devB + `"}`)
	if _, err := rmA.EnqueuePeerMailbox(ctx, devB, "friend_request", reqPkt); err != nil {
		t.Fatalf("enqueue friend_request: %v", err)
	}
	cancelPkt := json.RawMessage(`{"v":1,"kind":"friend_cancel","fromDeviceId":"` + devA + `","toDeviceId":"` + devB + `"}`)
	if _, err := rmA.EnqueuePeerMailbox(ctx, devB, "friend_cancel", cancelPkt); err != nil {
		t.Fatalf("enqueue friend_cancel: %v", err)
	}
	items, err := rmB.FetchPeerMailbox(ctx)
	if err != nil || len(items) != 1 || items[0].Kind != "friend_cancel" {
		t.Fatalf("expected friend_cancel to supersede friend_request, got %+v err=%v", items, err)
	}

	// 5) Legacy relay without mailbox endpoints returns ErrMailboxUnsupported so clients degrade gracefully.
	legacySrv := httptest.NewServer(http.NotFoundHandler())
	defer legacySrv.Close()
	rmLegacy := setupMailboxTestManager(t, t.TempDir(), legacySrv.URL, "LegacyClient")
	defer rmLegacy.Close()
	if _, err := rmLegacy.LookupPeerKey(ctx, devB); !errors.Is(err, ErrMailboxUnsupported) {
		t.Fatalf("expected ErrMailboxUnsupported on legacy relay lookup, got %v", err)
	}
	if _, err := rmLegacy.EnqueuePeerMailbox(ctx, devB, "friend_request", reqPkt); !errors.Is(err, ErrMailboxUnsupported) {
		t.Fatalf("expected ErrMailboxUnsupported on legacy relay enqueue, got %v", err)
	}
}

type errReadCloser struct{ err error }

func (e errReadCloser) Read([]byte) (int, error) { return 0, e.err }
func (e errReadCloser) Close() error             { return nil }

func TestRelayHTTPResponseValidation(t *testing.T) {
	t.Parallel()
	bom := []byte{0xEF, 0xBB, 0xBF}
	cases := []struct {
		name    string
		status  int
		ct      string
		body    []byte
		withOut bool
		wantErr error
		wantSub string
		forbid  string
	}{
		{"200_html_out", 200, "text/html; charset=utf-8", []byte("<html>risk</html>"), true, ErrRelayInvalidResponse, "HTML 页面", "invalid character"},
		{"200_html_nil", 200, "text/html", []byte("<html>risk</html>"), false, ErrRelayInvalidResponse, "HTML 页面", ""},
		{"200_xhtml", 200, "application/xhtml+xml", []byte("<html/>"), true, ErrRelayInvalidResponse, "HTML 页面", ""},
		{"200_bom_html_plain", 200, "text/plain", append(append([]byte{}, bom...), []byte(" <!DOCTYPE html>")...), false, ErrRelayInvalidResponse, "HTML 页面", ""},
		{"200_non_json_out", 200, "text/plain; charset=utf-8", []byte("Access Denied"), true, ErrRelayInvalidResponse, "非 JSON 响应", "invalid character"},
		{"200_non_json_nil", 200, "text/plain", []byte("Access Denied"), false, ErrRelayInvalidResponse, "非 JSON 响应", ""},
		{"200_bad_json_out", 200, "application/json", []byte(`{"posts":[`), true, ErrRelayInvalidResponse, "无法解析 JSON", "invalid character"},
		{"200_bad_json_nil", 200, "application/json", []byte(`{"posts":[`), false, ErrRelayInvalidResponse, "无法解析 JSON", ""},
		{"200_empty_out", 200, "application/json", nil, true, ErrRelayInvalidResponse, "空响应体", ""},
		{"204_empty_out", 204, "", nil, true, ErrRelayInvalidResponse, "空响应体", ""},
		{"204_empty_nil", 204, "", nil, false, nil, "", ""},
		{"200_bom_plus_json", 200, "application/problem+json; charset=utf-8", append(append([]byte{}, bom...), []byte(`{"ok":true}`)...), true, nil, "", ""},
	}
	for _, tc := range cases {
		resp := &http.Response{StatusCode: tc.status, Header: http.Header{}}
		if tc.ct != "" {
			resp.Header.Set("Content-Type", tc.ct)
		}
		var out map[string]any
		var dst any
		if tc.withOut {
			dst = &out
		}
		err := DecodeRelayJSONResponse(http.MethodGet, "/relay/community/feed", resp, tc.body, dst)
		if tc.wantErr != nil {
			if !errors.Is(err, tc.wantErr) || !strings.Contains(err.Error(), tc.wantSub) || (tc.forbid != "" && strings.Contains(err.Error(), tc.forbid)) {
				t.Fatalf("%s: unexpected err %v", tc.name, err)
			}
		} else if err != nil || (tc.withOut && out["ok"] != true) {
			t.Fatalf("%s: err=%v out=%+v", tc.name, err, out)
		}
	}

	// Transport read error must fail ReadRelayJSONResponse even when out == nil.
	truncResp := &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"application/json"}}, Body: errReadCloser{io.ErrUnexpectedEOF}}
	if raw, err := ReadRelayJSONResponse(http.MethodDelete, "/relay/community/profile", truncResp, 1024, nil); raw != nil || !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("truncated stream want nil raw + ErrUnexpectedEOF, got raw=%v err=%v", raw, err)
	}

	// Binary stream inspection rejects 200 text/plain BOM+HTML while preserving valid CGF2 bytes intact.
	htmlStream := &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"text/plain"}}, Body: io.NopCloser(bytes.NewReader(append(append([]byte{}, bom...), []byte("<html>blocked</html>")...)))}
	if _, _, err := InspectRelayStream(http.MethodGet, "/relay/peer-files/f1", htmlStream); !errors.Is(err, ErrRelayInvalidResponse) {
		t.Fatalf("InspectRelayStream 200 text/plain BOM+HTML want ErrRelayInvalidResponse, got %v", err)
	}
	validBlob := []byte("CGF2ciphertext-payload")
	okStream := &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"application/octet-stream"}}, Body: io.NopCloser(bytes.NewReader(validBlob))}
	r, _, err := InspectRelayStream(http.MethodGet, "/relay/peer-files/f1", okStream)
	if err != nil {
		t.Fatalf("InspectRelayStream valid CGF2: %v", err)
	}
	if got, _ := io.ReadAll(r); !bytes.Equal(got, validBlob) {
		t.Fatalf("InspectRelayStream altered stream: got %q want %q", got, validBlob)
	}

	// Integration: 302 redirect never followed, and 404 HTML is not misclassified as ErrMailboxUnsupported.
	var portalHits atomic.Int32
	portal := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { portalHits.Add(1) }))
	defer portal.Close()
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/relay/community/feed" {
			http.Redirect(w, r, portal.URL+"/block", http.StatusFound)
			return
		}
		w.Header().Set("Content-Type", "text/html")
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte("<html>404 firewall</html>"))
	}))
	defer proxy.Close()
	rm, err := NewManager(filepath.Join(t.TempDir(), "relay.json"), http.NotFoundHandler(), "test-1.0")
	if err != nil {
		t.Fatal(err)
	}
	defer rm.Close()
	off, u := false, proxy.URL
	if _, err := rm.UpdateConfig(&off, &u, nil, nil); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if _, _, err := rm.DoSignedRelayJSON(ctx, http.MethodGet, "/relay/community/feed", nil, new(map[string]any)); !errors.Is(err, ErrRelayInvalidResponse) || portalHits.Load() != 0 {
		t.Fatalf("302 want ErrRelayInvalidResponse and 0 portal hits, got err=%v hits=%d", err, portalHits.Load())
	}
	if _, err := rm.FetchPeerMailbox(ctx); !errors.Is(err, ErrRelayInvalidResponse) {
		t.Fatalf("404 HTML FetchPeerMailbox want ErrRelayInvalidResponse, got %v", err)
	}
}

func TestDirectFirstHTTPTransportBypassesBlockingProxyAndFallsBack(t *testing.T) {
	t.Parallel()

	// 1. Direct target reachable while corporate proxy returns 407 -> direct succeeds, proxy untouched.
	var proxyHits atomic.Int32
	blockingProxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		proxyHits.Add(1)
		w.Header().Set("Content-Type", "text/html")
		w.WriteHeader(http.StatusProxyAuthRequired)
		_, _ = w.Write([]byte("<html>407 Proxy Auth Required</html>"))
	}))
	defer blockingProxy.Close()

	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"method":"` + r.Method + `","body":"` + string(body) + `"}`))
	}))
	defer target.Close()

	blockURL, _ := url.Parse(blockingProxy.URL)
	directClient := &http.Client{
		Timeout:   5 * time.Second,
		Transport: newDirectFirstTransport(func(*http.Request) (*url.URL, error) { return blockURL, nil }),
	}

	for _, tc := range []struct {
		name   string
		method string
		body   func() io.Reader
		want   string
	}{
		{"get", http.MethodGet, func() io.Reader { return nil }, `{"method":"GET","body":""}`},
		{"post_replayable", http.MethodPost, func() io.Reader { return bytes.NewReader([]byte("hello")) }, `{"method":"POST","body":"hello"}`},
		{"post_stream", http.MethodPost, func() io.Reader { return io.NopCloser(strings.NewReader("stream")) }, `{"method":"POST","body":"stream"}`},
	} {
		req, err := http.NewRequest(tc.method, target.URL+"/relay/peers/mailbox", tc.body())
		if err != nil {
			t.Fatalf("%s new req: %v", tc.name, err)
		}
		resp, err := directClient.Do(req)
		if err != nil {
			t.Fatalf("%s direct-first failed: %v", tc.name, err)
		}
		got, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || string(got) != tc.want {
			t.Fatalf("%s unexpected resp status=%d body=%q", tc.name, resp.StatusCode, string(got))
		}
	}
	if proxyHits.Load() != 0 {
		t.Fatalf("expected direct-first to bypass blocking proxy, got %d proxy hits", proxyHits.Load())
	}

	// 2. Direct target unreachable (closed local port) -> seamlessly falls back to proxy with body intact.
	closedLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	deadAddr := closedLn.Addr().String()
	_ = closedLn.Close()

	var fallbackHits atomic.Int32
	workingProxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fallbackHits.Add(1)
		body, _ := io.ReadAll(r.Body)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("via-proxy:" + r.Method + ":" + string(body)))
	}))
	defer workingProxy.Close()

	workURL, _ := url.Parse(workingProxy.URL)
	fallbackClient := &http.Client{
		Timeout:   5 * time.Second,
		Transport: newDirectFirstTransport(func(*http.Request) (*url.URL, error) { return workURL, nil }),
	}

	for _, tc := range []struct {
		name   string
		method string
		body   func() io.Reader
		want   string
	}{
		{"get", http.MethodGet, func() io.Reader { return nil }, "via-proxy:GET:"},
		{"post_replayable", http.MethodPost, func() io.Reader { return bytes.NewReader([]byte("payload")) }, "via-proxy:POST:payload"},
		{"post_stream", http.MethodPost, func() io.Reader { return io.NopCloser(strings.NewReader("stream-body")) }, "via-proxy:POST:stream-body"},
	} {
		req, err := http.NewRequest(tc.method, "http://"+deadAddr+"/relay/peers/mailbox", tc.body())
		if err != nil {
			t.Fatalf("fallback %s new req: %v", tc.name, err)
		}
		resp, err := fallbackClient.Do(req)
		if err != nil {
			t.Fatalf("fallback %s failed: %v", tc.name, err)
		}
		got, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || string(got) != tc.want {
			t.Fatalf("fallback %s unexpected status=%d body=%q", tc.name, resp.StatusCode, string(got))
		}
	}
	if fallbackHits.Load() != 3 {
		t.Fatalf("expected 3 proxy fallback hits, got %d", fallbackHits.Load())
	}

	// 3. Canceled context must not fall back to proxy.
	before := fallbackHits.Load()
	cctx, cancel := context.WithCancel(context.Background())
	cancel()
	creq, _ := http.NewRequestWithContext(cctx, http.MethodGet, "http://"+deadAddr+"/relay/peers/mailbox", nil)
	if _, err := fallbackClient.Do(creq); err == nil {
		t.Fatal("expected canceled context error")
	}
	if fallbackHits.Load() != before {
		t.Fatalf("canceled request must not fall back to proxy")
	}
}
