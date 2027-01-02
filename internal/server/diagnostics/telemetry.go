package diagnostics

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/server/httpx"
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

func (h *TelemetryHandler) HandleGet(w http.ResponseWriter, r *http.Request) {
	if h == nil || h.reporter == nil {
		httpx.WriteJSON(w, http.StatusOK, relay.TelemetryStatus{})
		return
	}
	st, err := h.reporter.Status(r.Context())
	if err != nil {
		httpx.WriteErr(w, http.StatusInternalServerError, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, st)
}

func (h *TelemetryHandler) HandlePreview(w http.ResponseWriter, r *http.Request) {
	if h == nil || h.reporter == nil {
		httpx.WriteErr(w, http.StatusServiceUnavailable, errors.New("telemetry reporter unavailable"))
		return
	}
	payload, err := h.reporter.BuildPayload(r.Context())
	if err != nil {
		httpx.WriteErr(w, http.StatusInternalServerError, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, payload)
}

func (h *TelemetryHandler) HandlePut(w http.ResponseWriter, r *http.Request) {
	if h == nil || h.reporter == nil {
		httpx.WriteErr(w, http.StatusServiceUnavailable, errors.New("telemetry reporter unavailable"))
		return
	}
	var body struct {
		Enabled *bool `json:"enabled"`
	}
	if err := httpx.DecodeJSON(r, &body); err != nil {
		httpx.WriteDecodeErr(w, err, "enabled boolean is required")
		return
	}
	if body.Enabled == nil {
		httpx.WriteErr(w, http.StatusBadRequest, errors.New("enabled boolean is required"))
		return
	}
	if err := h.reporter.SetEnabled(r.Context(), *body.Enabled); err != nil {
		httpx.WriteErr(w, http.StatusInternalServerError, err)
		return
	}
	st, err := h.reporter.Status(r.Context())
	if err != nil {
		httpx.WriteErr(w, http.StatusInternalServerError, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, st)
}
