package relay

import (
	"encoding/json"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

// EnableTelemetry opens and attaches the anonymous usage telemetry store onto this hub.
func (h *Hub) EnableTelemetry(dir string) error {
	ts, err := OpenTelemetryStore(dir)
	if err != nil {
		return err
	}
	h.mu.Lock()
	old := h.telemetry
	h.telemetry = ts
	h.mu.Unlock()
	if old != nil {
		_ = old.Close()
	}
	return nil
}

func (h *Hub) closeTelemetry() {
	h.mu.Lock()
	ts := h.telemetry
	h.telemetry = nil
	h.mu.Unlock()
	if ts != nil {
		_ = ts.Close()
	}
}

const (
	telemetryRateWindow     = time.Minute
	telemetryRateMaxPerIP   = 20
	telemetryRateMaxEntries = 8192
)

type telemetryRateBucket struct {
	windowStart time.Time
	count       int
}

// telemetryLimiter keeps ephemeral in-memory IP counters solely to drop floods.
// IP addresses are never written to disk or logs.
type telemetryLimiter struct {
	mu      sync.Mutex
	buckets map[string]telemetryRateBucket
	max     int
	window  time.Duration
}

func newTelemetryLimiter(max int, window time.Duration) *telemetryLimiter {
	if max <= 0 {
		max = telemetryRateMaxPerIP
	}
	if window <= 0 {
		window = telemetryRateWindow
	}
	return &telemetryLimiter{
		buckets: make(map[string]telemetryRateBucket),
		max:     max,
		window:  window,
	}
}

func (l *telemetryLimiter) allow(ip string, now time.Time) bool {
	if l == nil {
		return true
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.buckets) >= telemetryRateMaxEntries {
		cutoff := now.Add(-l.window)
		for k, b := range l.buckets {
			if b.windowStart.Before(cutoff) {
				delete(l.buckets, k)
			}
		}
		if len(l.buckets) >= telemetryRateMaxEntries {
			// Hard cap memory even under distributed flood.
			l.buckets = make(map[string]telemetryRateBucket)
		}
	}
	b, ok := l.buckets[ip]
	if !ok || now.Sub(b.windowStart) >= l.window {
		l.buckets[ip] = telemetryRateBucket{windowStart: now, count: 1}
		return true
	}
	if b.count >= l.max {
		return false
	}
	b.count++
	l.buckets[ip] = b
	return true
}

func telemetryClientIP(r *http.Request) string {
	if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
		if idx := strings.IndexByte(xff, ','); idx >= 0 {
			xff = xff[:idx]
		}
		if ip := strings.TrimSpace(xff); ip != "" {
			return ip
		}
	}
	if xri := strings.TrimSpace(r.Header.Get("X-Real-IP")); xri != "" {
		return xri
	}
	host, _, err := net.SplitHostPort(strings.TrimSpace(r.RemoteAddr))
	if err == nil && host != "" {
		return host
	}
	return strings.TrimSpace(r.RemoteAddr)
}

func (h *Hub) handleTelemetryIngest(w http.ResponseWriter, r *http.Request) {
	h.mu.RLock()
	ts := h.telemetry
	lim := h.telemetryLimit
	h.mu.RUnlock()

	if ts == nil {
		http.Error(w, "telemetry disabled", http.StatusNotFound)
		return
	}
	if lim != nil && !lim.allow(telemetryClientIP(r), time.Now()) {
		http.Error(w, "rate limit exceeded", http.StatusTooManyRequests)
		return
	}

	rawBody, err := io.ReadAll(io.LimitReader(r.Body, TelemetryMaxPayloadBytes+1))
	if err != nil {
		http.Error(w, "invalid body", http.StatusBadRequest)
		return
	}
	if len(rawBody) == 0 || len(rawBody) > TelemetryMaxPayloadBytes {
		http.Error(w, "payload too large", http.StatusRequestEntityTooLarge)
		return
	}

	var payload TelemetryPayload
	if err := json.Unmarshal(rawBody, &payload); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	if err := ts.Record(r.Context(), payload, time.Now().UTC()); err != nil {
		http.Error(w, "invalid telemetry payload", http.StatusBadRequest)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
