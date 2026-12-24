package usage

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestQuotaHTTPClientDefaults(t *testing.T) {
	t.Parallel()
	c := NewQuotaHTTPClient()
	if c.Timeout != 12*time.Second {
		t.Fatalf("timeout = %v, want 12s", c.Timeout)
	}
	rt, ok := c.Transport.(*quotaRetryTransport)
	if !ok {
		t.Fatalf("transport = %T, want *quotaRetryTransport", c.Transport)
	}
	base, ok := rt.base.(*http.Transport)
	if !ok {
		t.Fatalf("base transport = %T, want *http.Transport", rt.base)
	}
	if !base.DisableKeepAlives {
		t.Fatalf("DisableKeepAlives = false, want true")
	}
	if base.Proxy == nil {
		t.Fatalf("Proxy = nil, want netproxy.ProxyFunc")
	}
}

func TestQuotaRetryTransportRecoversFromRealEOFAndPreservesCache(t *testing.T) {
	t.Parallel()
	var hits atomic.Int32
	var dropLimit atomic.Int32
	dropLimit.Store(1)

	var lastAuth atomic.Value
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := hits.Add(1)
		lastAuth.Store(r.Header.Get("Authorization"))
		if n <= dropLimit.Load() {
			if hj, ok := w.(http.Hijacker); ok {
				if conn, _, err := hj.Hijack(); err == nil {
					_ = conn.Close()
					return
				}
			}
			t.Errorf("server does not support Hijack")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"data":{"level":"pro","limits":[{"type":"TOKENS_LIMIT","unit":3,"number":5,"percentage":23.5,"nextResetTime":4102444800000}]}}`)
	}))
	defer srv.Close()

	qs := isolateQuotaServiceForTest(t, nil)
	qs.zaiCNBaseURL = srv.URL
	qs.envLookupFn = func(k string) string {
		if k == "ZHIPU_API_KEY" {
			return "tok-1"
		}
		return ""
	}

	// First request drops the TCP connection (EOF), second succeeds transparently.
	resp := qs.GetQuotas(context.Background(), true, "zai", 0)
	if len(resp.Cards) != 1 {
		t.Fatalf("cards = %d, want 1", len(resp.Cards))
	}
	card := resp.Cards[0]
	if card.Error != "" {
		t.Fatalf("unexpected error after single EOF retry: %q", card.Error)
	}
	if card.Plan != "pro" || len(card.Windows) != 1 || card.Windows[0].UsedPercent != 23.5 {
		t.Fatalf("unexpected card: %+v", card)
	}
	if hits.Load() != 2 {
		t.Fatalf("server hits = %d, want 2", hits.Load())
	}
	if got, _ := lastAuth.Load().(string); got != "tok-1" {
		t.Fatalf("Authorization header = %q, want tok-1", got)
	}

	// Persistent EOF stops after one retry, keeps cached windows, and preserves the underlying error.
	hits.Store(0)
	dropLimit.Store(10)
	resp = qs.GetQuotas(context.Background(), true, "zai", 0)
	if len(resp.Cards) != 1 {
		t.Fatalf("cards = %d, want 1", len(resp.Cards))
	}
	card = resp.Cards[0]
	if hits.Load() != 2 {
		t.Fatalf("server hits on persistent EOF = %d, want 2", hits.Load())
	}
	if len(card.Windows) != 1 || card.Windows[0].UsedPercent != 23.5 {
		t.Fatalf("expected cached window to be preserved, got %+v", card.Windows)
	}
	if !strings.Contains(card.Error, "EOF") {
		t.Fatalf("expected underlying EOF error to be preserved, got %q", card.Error)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestQuotaRetryTransportSkipsNonGetAndCanceledContext(t *testing.T) {
	t.Parallel()
	t.Run("non-GET does not retry", func(t *testing.T) {
		var calls int
		rt := &quotaRetryTransport{
			base: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				calls++
				return nil, io.EOF
			}),
		}
		req, err := http.NewRequestWithContext(context.Background(), http.MethodPost, "http://example.invalid/quota", strings.NewReader("{}"))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := rt.RoundTrip(req); !errors.Is(err, io.EOF) {
			t.Fatalf("err = %v, want io.EOF", err)
		}
		if calls != 1 {
			t.Fatalf("calls = %d, want 1", calls)
		}
	})

	t.Run("canceled context does not retry", func(t *testing.T) {
		var calls int
		rt := &quotaRetryTransport{
			base: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				calls++
				return nil, io.EOF
			}),
		}
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://example.invalid/quota", nil)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := rt.RoundTrip(req); !errors.Is(err, io.EOF) {
			t.Fatalf("err = %v, want io.EOF", err)
		}
		if calls != 1 {
			t.Fatalf("calls = %d, want 1", calls)
		}
	})
}
