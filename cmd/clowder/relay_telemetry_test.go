package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
)

func TestRunRelayTelemetryCLI(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	ts, err := relay.OpenTelemetryStore(dir)
	if err != nil {
		t.Fatalf("OpenTelemetryStore: %v", err)
	}
	ctx := context.Background()
	id1, _ := relay.NewTelemetryInstallID()
	idTest, _ := relay.NewTelemetryInstallID()

	now := time.Now().UTC()
	if err := ts.Record(ctx, relay.TelemetryPayload{
		InstallID:   id1,
		Version:     "v2.0.51-beta.5",
		OS:          "darwin",
		Arch:        "arm64",
		Mode:        "desktop",
		Locale:      "zh-CN",
		EnabledCLIs: []string{"codex", "deepseek"},
		Stats: relay.TelemetryStats{
			TopicsTotal:        12,
			ActiveTopics24h:    3,
			ProjectsTotal:      2,
			AgentsTotal:        6,
			MessagesTotal:      150,
			AgentTurns24h:      45,
			TokensTotal:        120_000_000,
			Tokens24h:          80_000_000,
			CacheReadTokens24h: 72_000_000,
			CLITokens24h:       map[string]int64{"codex": 60_000_000, "deepseek": 20_000_000},
		},
	}, now); err != nil {
		t.Fatalf("Record real: %v", err)
	}
	if err := ts.Record(ctx, relay.TelemetryPayload{
		InstallID:   idTest,
		Version:     "v2.9.9-test",
		OS:          "windows",
		Arch:        "amd64",
		Mode:        "cli",
		Locale:      "zh-CN",
		EnabledCLIs: []string{"codex"},
	}, now); err != nil {
		t.Fatalf("Record test: %v", err)
	}
	_ = ts.Close()

	healthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(relayHealthSnapshot{
			Status:           "ok",
			Version:          "clowder v2.0.51-beta.5",
			OnlineDevices:    11,
			ActiveSessions:   1,
			TelemetryEnabled: true,
			UptimeSec:        3600,
		})
	}))
	defer healthSrv.Close()

	var textBuf bytes.Buffer
	if err := runRelayCLI([]string{"telemetry", "--dir", dir, "--health-url", healthSrv.URL}, &textBuf); err != nil {
		t.Fatalf("runRelayCLI text: %v", err)
	}
	out := textBuf.String()
	if !strings.Contains(out, id1[:8]) || strings.Contains(out, idTest[:8]) {
		t.Fatalf("expected real install %s and hidden test install %s in output:\n%s", id1[:8], idTest[:8], out)
	}
	if !strings.Contains(out, "11") || !strings.Contains(out, "codex") {
		t.Fatalf("expected health onlineDevices and CLI breakdown in output:\n%s", out)
	}

	var jsonBuf bytes.Buffer
	if err := runRelayCLI([]string{"telemetry", "--dir", dir, "--health-url", healthSrv.URL, "--json"}, &jsonBuf); err != nil {
		t.Fatalf("runRelayCLI json: %v", err)
	}
	var parsed relayTelemetryJSONOutput
	if err := json.Unmarshal(jsonBuf.Bytes(), &parsed); err != nil {
		t.Fatalf("decode json output: %v\n%s", err, jsonBuf.String())
	}
	if parsed.Health == nil || parsed.Health.OnlineDevices != 11 {
		t.Fatalf("unexpected health: %+v", parsed.Health)
	}
	if parsed.Summary.Overview.TotalInstalls != 1 || parsed.Summary.Overview.ActiveChatters1d != 1 || parsed.Summary.ExcludedTestCount != 1 {
		t.Fatalf("unexpected summary: %+v", parsed.Summary.Overview)
	}

	var pruneBuf bytes.Buffer
	if err := runRelayCLI([]string{"telemetry", "--dir", dir, "--prune-test", "--json"}, &pruneBuf); err != nil {
		t.Fatalf("runRelayCLI prune: %v", err)
	}
	var prunedParsed relayTelemetryJSONOutput
	if err := json.Unmarshal(pruneBuf.Bytes(), &prunedParsed); err != nil {
		t.Fatalf("decode prune json: %v", err)
	}
	if prunedParsed.Pruned == nil || prunedParsed.Pruned.DeletedInstalls != 1 || prunedParsed.Summary.ExcludedTestCount != 0 {
		t.Fatalf("unexpected prune output: %+v", prunedParsed)
	}
}
