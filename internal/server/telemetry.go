package server

import (
	"context"
	"errors"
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

func (s *Server) initTelemetryReporter() {
	if s.store == nil {
		return
	}
	endpoint := ""
	if base := relay.DefaultRelayHTTPBase(); base != "" {
		endpoint = base + "/relay/telemetry"
	}
	s.diagnostics.telemetry = relay.NewTelemetryReporter(relay.TelemetryOptions{
		Store:    storeTelemetryAdapter{st: s.store},
		Endpoint: endpoint,
		Version:  s.serverVersion(),
		Mode:     "cli",
		PolicyDisabled: func() bool {
			return s.currentHostRelayPolicy().DisablePublicRelay
		},
	})
}

// SetDesktopEmbedded informs subsystems (such as anonymous telemetry) whether this server
// is hosted inside clowder-desktop rather than running as a standalone CLI daemon.
func (s *Server) SetDesktopEmbedded(desktop bool) {
	if s.diagnostics.telemetry != nil {
		s.diagnostics.telemetry.SetDesktopEmbedded(desktop)
	}
}

func (s *Server) notifyTelemetryActivity() {
	if s.diagnostics.telemetry != nil {
		s.diagnostics.telemetry.NotifyActivity()
	}
}

func (s *Server) handleGetTelemetry(w http.ResponseWriter, r *http.Request) {
	if s.diagnostics.telemetry == nil {
		writeJSON(w, http.StatusOK, relay.TelemetryStatus{})
		return
	}
	st, err := s.diagnostics.telemetry.Status(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (s *Server) handleGetTelemetryPreview(w http.ResponseWriter, r *http.Request) {
	if s.diagnostics.telemetry == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("telemetry reporter unavailable"))
		return
	}
	payload, err := s.diagnostics.telemetry.BuildPayload(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, payload)
}

func (s *Server) handlePutTelemetry(w http.ResponseWriter, r *http.Request) {
	if s.diagnostics.telemetry == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("telemetry reporter unavailable"))
		return
	}
	var body struct {
		Enabled *bool `json:"enabled"`
	}
	if err := decodeJSON(r, &body); err != nil || body.Enabled == nil {
		writeErr(w, http.StatusBadRequest, errors.New("enabled boolean is required"))
		return
	}
	if err := s.diagnostics.telemetry.SetEnabled(r.Context(), *body.Enabled); err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	st, err := s.diagnostics.telemetry.Status(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, st)
}
