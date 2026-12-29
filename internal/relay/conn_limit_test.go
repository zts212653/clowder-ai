package relay

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestHubCapsConcurrentConnections(t *testing.T) {
	t.Parallel()
	hub := NewHub("", nil, "test")
	hub.SetMaxConnsPerIP(2)
	hub.conns.maxTotal = 6
	srv := httptest.NewServer(hub.Handler())
	defer srv.Close()
	defer hub.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	// dial connects through a simulated local reverse proxy; ip="" means no forwarded address.
	dial := func(path, ip string) (*websocket.Conn, int) {
		t.Helper()
		opts := &websocket.DialOptions{HTTPHeader: http.Header{}}
		if ip != "" {
			opts.HTTPHeader.Set("X-Forwarded-For", ip)
		}
		conn, resp, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http")+path, opts)
		if err != nil {
			if resp == nil {
				t.Fatalf("dial %s from %q: %v", path, ip, err)
			}
			return nil, resp.StatusCode
		}
		t.Cleanup(func() { _ = conn.CloseNow() })
		return conn, http.StatusSwitchingProtocols
	}
	expect := func(path, ip string, want int) *websocket.Conn {
		t.Helper()
		conn, got := dial(path, ip)
		if got != want {
			t.Fatalf("dial %s from %q = %d, want %d", path, ip, got, want)
		}
		return conn
	}

	const crowded, neighbor = "203.0.113.5", "203.0.113.6"
	first := expect("/relay/client", crowded, http.StatusSwitchingProtocols)
	expect("/relay/daemon", crowded, http.StatusSwitchingProtocols)
	// Both endpoints share one per-source budget, and other sources are unaffected.
	expect("/relay/client", crowded, http.StatusTooManyRequests)
	expect("/relay/daemon", crowded, http.StatusTooManyRequests)
	expect("/relay/client", neighbor, http.StatusSwitchingProtocols)

	// Closing a connection must hand its slot back.
	_ = first.CloseNow()
	for {
		if _, code := dial("/relay/client", crowded); code == http.StatusSwitchingProtocols {
			break
		}
		if ctx.Err() != nil {
			t.Fatal("slot was not released after disconnect")
		}
		time.Sleep(10 * time.Millisecond)
	}

	// A proxy that forwards no client address makes everyone look like loopback: only the
	// relay-wide cap may apply there, otherwise the whole relay would share one source budget.
	// The third one exceeds the per-source cap of 2, so it only connects because of the exemption.
	for range 3 {
		expect("/relay/client", "", http.StatusSwitchingProtocols)
	}
	expect("/relay/client", "", http.StatusServiceUnavailable)
	expect("/relay/client", neighbor, http.StatusServiceUnavailable)
}
