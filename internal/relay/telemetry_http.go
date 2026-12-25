package relay

import (
	"encoding/json"
	"io"
	"net/http"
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
	telemetryRateWindow   = time.Minute
	telemetryRateMaxPerIP = 20
)

func (h *Hub) handleTelemetryIngest(w http.ResponseWriter, r *http.Request) {
	h.mu.RLock()
	ts := h.telemetry
	lim := h.telemetryLimit
	h.mu.RUnlock()

	if ts == nil {
		http.Error(w, "telemetry disabled", http.StatusNotFound)
		return
	}
	if lim != nil && !lim.allow(extractClientIP(r), time.Now()) {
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
