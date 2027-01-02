package diagnostics

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type storeTelemetryAdapter struct {
	st *store.Store
}

func (a storeTelemetryAdapter) GetSetting(ctx context.Context, key string) (string, error) {
	return a.st.GetSetting(ctx, key)
}

func (a storeTelemetryAdapter) SetSetting(ctx context.Context, key, value string) error {
	return a.st.SetSetting(ctx, key, value)
}

func (a storeTelemetryAdapter) CollectStats(ctx context.Context, since time.Time) (relay.TelemetryStats, []string, error) {
	s, clis, err := a.st.TelemetrySnapshot(ctx, since)
	if err != nil {
		return relay.TelemetryStats{}, nil, err
	}
	return relay.TelemetryStats{
		TopicsTotal:        s.TopicsTotal,
		ActiveTopics24h:    s.ActiveTopics24h,
		ProjectsTotal:      s.ProjectsTotal,
		AgentsTotal:        s.AgentsTotal,
		MessagesTotal:      s.MessagesTotal,
		AgentTurns24h:      s.AgentTurns24h,
		TokensTotal:        s.TokensTotal,
		Tokens24h:          s.Tokens24h,
		InputTokens24h:     s.InputTokens24h,
		OutputTokens24h:    s.OutputTokens24h,
		CacheReadTokens24h: s.CacheReadTokens24h,
		CLITokens24h:       s.CLITokens24h,
	}, clis, nil
}

func (a storeTelemetryAdapter) CurrentLocale(ctx context.Context) string {
	return string(a.st.GetResolvedLocale(ctx))
}

// TelemetryHandler encapsulates anonymous telemetry reporting and its HTTP endpoints.
type TelemetryHandler struct {
	reporter *relay.TelemetryReporter
}

// NewTelemetryHandler constructs a telemetry handler backed by st.
func NewTelemetryHandler(st *store.Store, version string, policyDisabled func() bool) *TelemetryHandler {
	if st == nil {
		return &TelemetryHandler{}
	}
	endpoint := ""
	if base := relay.DefaultRelayHTTPBase(); base != "" {
		endpoint = base + "/relay/telemetry"
	}
	return &TelemetryHandler{
		reporter: relay.NewTelemetryReporter(relay.TelemetryOptions{
			Store:          storeTelemetryAdapter{st: st},
			Endpoint:       endpoint,
			Version:        version,
			Mode:           "cli",
			PolicyDisabled: policyDisabled,
		}),
	}
}

func (h *TelemetryHandler) Reporter() *relay.TelemetryReporter {
	if h == nil {
		return nil
	}
	return h.reporter
}

func (h *TelemetryHandler) SetVersion(v string) {
	if h != nil && h.reporter != nil {
		h.reporter.SetVersion(v)
	}
}

func (h *TelemetryHandler) SetDesktopEmbedded(desktop bool) {
	if h != nil && h.reporter != nil {
		h.reporter.SetDesktopEmbedded(desktop)
	}
}

func (h *TelemetryHandler) Start() {
	if h != nil && h.reporter != nil {
		h.reporter.Start()
	}
}

func (h *TelemetryHandler) Stop() {
	if h != nil && h.reporter != nil {
		h.reporter.Stop()
	}
}

func (h *TelemetryHandler) NotifyActivity() {
	if h != nil && h.reporter != nil {
		h.reporter.NotifyActivity()
	}
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeErr(w http.ResponseWriter, status int, err error) {
	writeJSON(w, status, map[string]string{"error": err.Error()})
}

func (h *TelemetryHandler) HandleGet(w http.ResponseWriter, r *http.Request) {
	if h == nil || h.reporter == nil {
		writeJSON(w, http.StatusOK, relay.TelemetryStatus{})
		return
	}
	st, err := h.reporter.Status(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (h *TelemetryHandler) HandlePreview(w http.ResponseWriter, r *http.Request) {
	if h == nil || h.reporter == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("telemetry reporter unavailable"))
		return
	}
	payload, err := h.reporter.BuildPayload(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, payload)
}

func (h *TelemetryHandler) HandlePut(w http.ResponseWriter, r *http.Request) {
	if h == nil || h.reporter == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("telemetry reporter unavailable"))
		return
	}
	var body struct {
		Enabled *bool `json:"enabled"`
	}
	dec := json.NewDecoder(io.LimitReader(r.Body, 4<<20))
	if err := dec.Decode(&body); err != nil || body.Enabled == nil {
		writeErr(w, http.StatusBadRequest, errors.New("enabled boolean is required"))
		return
	}
	if err := h.reporter.SetEnabled(r.Context(), *body.Enabled); err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	st, err := h.reporter.Status(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, st)
}
