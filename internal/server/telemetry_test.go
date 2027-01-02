package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestTelemetryEndpointsAndRelayEndToEnd(t *testing.T) {
	t.Setenv("DO_NOT_TRACK", "")
	t.Setenv("CLOWDER_TELEMETRY", "")
	t.Setenv("CLOWDER_TELEMETRY_ALLOW_DEV", "")

	// Spin up an in-process official relay hub with telemetry enabled.
	relayDir := t.TempDir()
	hub := relay.NewHub("", nil, "v2.1.0")
	if err := hub.EnableTelemetry(relayDir); err != nil {
		t.Fatalf("EnableTelemetry: %v", err)
	}
	defer hub.Close()
	relayTS := httptest.NewServer(hub.Handler())
	defer relayTS.Close()

	t.Setenv("CLOWDER_TELEMETRY_URL", relayTS.URL+"/relay/telemetry")

	st, err := store.OpenTest(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	_, _ = st.CreateAgent(ctx, store.Agent{
		ID: "claude-1", Name: "Claude", DisplayName: "Claude", Adapter: "claude", Available: true,
	})
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "hello"}, nil)
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	_, _ = st.CreateMessage(ctx, store.Message{
		TopicID:    topic.ID,
		SenderType: store.SenderAgent,
		AgentID:    "claude-1",
		Content:    "world",
		Status:     store.StatusComplete,
		Usage:      &store.Usage{InputTokens: 600, OutputTokens: 150, Adapter: "claude"},
	})

	srv := New(st, nil, nil)
	defer srv.Close()
	srv.SetVersion("v2.1.0")
	srv.SetManagedByDesktop(true)

	// 1. GET /api/v1/telemetry -> enabled by default
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/telemetry", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/telemetry status=%d body=%s", rec.Code, rec.Body.String())
	}
	var status relay.TelemetryStatus
	if err := json.Unmarshal(rec.Body.Bytes(), &status); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	if !status.Enabled || !status.EffectiveEnabled {
		t.Fatalf("expected enabled & effectiveEnabled by default: %+v", status)
	}

	// 2. GET /api/v1/telemetry/preview -> exact payload with stats
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/telemetry/preview", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/telemetry/preview status=%d body=%s", rec.Code, rec.Body.String())
	}
	var preview relay.TelemetryPayload
	if err := json.Unmarshal(rec.Body.Bytes(), &preview); err != nil {
		t.Fatalf("decode preview: %v", err)
	}
	if preview.Mode != "desktop" || preview.Version != "v2.1.0" || preview.Stats.Tokens24h != 750 || preview.Stats.TopicsTotal != 1 {
		t.Fatalf("unexpected preview payload: %+v", preview)
	}

	// 3. Trigger real send to relay hub and verify SQLite row persisted on relay side
	if !srv.diagnostics.telemetry.Reporter().SendIfDue(ctx) {
		t.Fatalf("expected SendIfDue to transmit to test relay")
	}
	db, err := sql.Open("sqlite", filepath.ToSlash(filepath.Join(relayDir, "telemetry.db")))
	if err != nil {
		t.Fatalf("open relay telemetry.db: %v", err)
	}
	defer db.Close()
	var gotVersion, gotMode string
	var gotTokens int64
	if err := db.QueryRow(`SELECT version, mode, tokens_24h FROM telemetry_daily WHERE install_id = ?`, preview.InstallID).
		Scan(&gotVersion, &gotMode, &gotTokens); err != nil {
		t.Fatalf("query relay telemetry_daily: %v", err)
	}
	if gotVersion != "v2.1.0" || gotMode != "desktop" || gotTokens != 750 {
		t.Fatalf("unexpected relay persisted row: version=%s mode=%s tokens=%d", gotVersion, gotMode, gotTokens)
	}

	// 4. PUT /api/v1/telemetry -> disable persists
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/telemetry", bytes.NewReader([]byte(`{"enabled":false}`))))
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT /api/v1/telemetry status=%d body=%s", rec.Code, rec.Body.String())
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &status); err != nil {
		t.Fatalf("decode updated status: %v", err)
	}
	if status.Enabled || status.EffectiveEnabled {
		t.Fatalf("expected disabled after PUT false: %+v", status)
	}
}
