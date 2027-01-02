package relay

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakeTelemetryStore struct {
	mu       sync.Mutex
	settings map[string]string
	stats    TelemetryStats
	clis     []string
	locale   string
}

func newFakeTelemetryStore() *fakeTelemetryStore {
	return &fakeTelemetryStore{
		settings: make(map[string]string),
		locale:   "zh-CN",
	}
}

func (f *fakeTelemetryStore) GetSetting(_ context.Context, key string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.settings[key], nil
}

func (f *fakeTelemetryStore) SetSetting(_ context.Context, key, value string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.settings[key] = value
	return nil
}

func (f *fakeTelemetryStore) CollectStats(_ context.Context, _ time.Time) (TelemetryStats, []string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.stats, append([]string(nil), f.clis...), nil
}

func (f *fakeTelemetryStore) CurrentLocale(_ context.Context) string {
	return f.locale
}

func TestIsDevTelemetryVersion(t *testing.T) {
	t.Parallel()
	for _, v := range []string{"", "dev", "DEV", "dev-abc", "v2.1.0-dirty", "v2.1.0-3-gabcdef", "abcdef1"} {
		if !IsDevTelemetryVersion(v) {
			t.Errorf("expected IsDevTelemetryVersion(%q)=true", v)
		}
	}
	for _, v := range []string{"v2.1.0", "2.1.0", "v2.1.0-beta.1", "v2.1.0-rc.2"} {
		if IsDevTelemetryVersion(v) {
			t.Errorf("expected IsDevTelemetryVersion(%q)=false", v)
		}
	}
}

func TestNormalizeTelemetryPayloadSanitizesAndRejectsBadInputs(t *testing.T) {
	t.Parallel()
	id, err := NewTelemetryInstallID()
	if err != nil {
		t.Fatalf("NewTelemetryInstallID: %v", err)
	}
	got, err := NormalizeTelemetryPayload(TelemetryPayload{
		InstallID:   id,
		Version:     "v2.1.0",
		OS:          "Darwin",
		Arch:        "ARM64",
		Mode:        "unknown",
		Locale:      "zh-CN",
		EnabledCLIs: []string{"Codex", "claude", "codex", "bad cli!", ""},
		Stats: TelemetryStats{
			TopicsTotal: -5,
			Tokens24h:   1234,
			CLITokens24h: map[string]int64{
				"Claude":  100,
				"claude":  50,
				"bad key": 999,
				"zero":    0,
				"neg":     -10,
			},
		},
	})
	if err != nil {
		t.Fatalf("NormalizeTelemetryPayload: %v", err)
	}
	if got.SchemaVersion != TelemetrySchemaVersion || got.OS != "darwin" || got.Arch != "arm64" || got.Mode != "cli" {
		t.Fatalf("unexpected normalized core fields: %+v", got)
	}
	if len(got.EnabledCLIs) != 2 || got.EnabledCLIs[0] != "claude" || got.EnabledCLIs[1] != "codex" {
		t.Fatalf("unexpected enabledClis: %+v", got.EnabledCLIs)
	}
	if got.Stats.TopicsTotal != 0 || got.Stats.CLITokens24h["claude"] != 150 || len(got.Stats.CLITokens24h) != 1 {
		t.Fatalf("unexpected stats: %+v", got.Stats)
	}

	if _, err := NormalizeTelemetryPayload(TelemetryPayload{InstallID: "not-a-uuid", Version: "v2.1.0", OS: "darwin", Arch: "arm64"}); err == nil {
		t.Fatalf("expected invalid installId error")
	}
}

func TestTelemetryReporterSendCadenceAndControls(t *testing.T) {
	t.Setenv("DO_NOT_TRACK", "")
	t.Setenv("CLOWDER_TELEMETRY", "")
	t.Setenv("CLOWDER_TELEMETRY_URL", "")
	t.Setenv("CLOWDER_TELEMETRY_ALLOW_DEV", "")

	var hits atomic.Int32
	var received TelemetryPayload
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(body, &received)
		hits.Add(1)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()

	st := newFakeTelemetryStore()
	st.clis = []string{"claude", "codex"}
	st.stats = TelemetryStats{
		TopicsTotal:   12,
		MessagesTotal: 88,
		TokensTotal:   50000,
		Tokens24h:     4200,
		CLITokens24h:  map[string]int64{"claude": 4200},
	}

	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	rep := NewTelemetryReporter(TelemetryOptions{
		Store:       st,
		Endpoint:    srv.URL,
		Version:     "v2.1.0",
		Mode:        "desktop",
		MinInterval: 24 * time.Hour,
		Now:         func() time.Time { return now },
	})

	if d := rep.initialDelayForStart(context.Background()); d < telemetryFirstRunDelay || d > telemetryFirstRunDelay+telemetryJitterMin+telemetryJitterSpan {
		t.Fatalf("expected first-run initial delay around %s, got %s", telemetryFirstRunDelay, d)
	}
	if !rep.SendIfDue(context.Background()) {
		t.Fatalf("expected first SendIfDue to succeed")
	}
	if d := rep.initialDelayForStart(context.Background()); d < telemetryJitterMin || d > telemetryJitterMin+telemetryJitterSpan {
		t.Fatalf("expected returning initial delay in [%s,%s], got %s", telemetryJitterMin, telemetryJitterMin+telemetryJitterSpan, d)
	}
	if hits.Load() != 1 || received.Mode != "desktop" || received.Stats.Tokens24h != 4200 {
		t.Fatalf("unexpected first send: hits=%d payload=%+v", hits.Load(), received)
	}

	now = now.Add(23 * time.Hour)
	if rep.SendIfDue(context.Background()) {
		t.Fatalf("expected second SendIfDue within 24h to be skipped")
	}
	if hits.Load() != 1 {
		t.Fatalf("expected hits=1, got %d", hits.Load())
	}

	// Proxy returning 200 text/plain BOM+HTML must NOT mark telemetry as sent (relay contract is 204).
	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write(append([]byte{0xEF, 0xBB, 0xBF}, []byte("<html>blocked</html>")...))
	}))
	defer proxySrv.Close()
	proxyRep := NewTelemetryReporter(TelemetryOptions{Store: newFakeTelemetryStore(), Endpoint: proxySrv.URL, Version: "v2.1.0", Mode: "desktop", Now: func() time.Time { return now }})
	if proxyRep.SendIfDue(context.Background()) {
		t.Fatalf("expected 200 HTML proxy response not to count as successful telemetry send")
	}

	firstID := received.InstallID
	now = now.Add(2 * time.Hour)
	if !rep.SendIfDue(context.Background()) {
		t.Fatalf("expected SendIfDue after 24h to succeed")
	}
	if hits.Load() != 2 || received.InstallID != firstID {
		t.Fatalf("expected stable installId=%s, got %s (hits=%d)", firstID, received.InstallID, hits.Load())
	}

	if err := rep.SetEnabled(context.Background(), false); err != nil {
		t.Fatalf("SetEnabled(false): %v", err)
	}
	now = now.Add(48 * time.Hour)
	if rep.SendIfDue(context.Background()) {
		t.Fatalf("expected SendIfDue to be skipped when disabled")
	}
	if hits.Load() != 2 {
		t.Fatalf("expected hits to remain 2, got %d", hits.Load())
	}
}

func TestTelemetryReporterRespectsDoNotTrackAndDevVersion(t *testing.T) {
	t.Setenv("DO_NOT_TRACK", "")
	t.Setenv("CLOWDER_TELEMETRY", "")
	t.Setenv("CLOWDER_TELEMETRY_ALLOW_DEV", "")

	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()

	st := newFakeTelemetryStore()
	rep := NewTelemetryReporter(TelemetryOptions{
		Store:    st,
		Endpoint: srv.URL,
		Version:  "dev",
	})
	for _, suppressedVer := range []string{"dev", "v2.9.9-test", "v2.9.9-port-test"} {
		rep.SetVersion(suppressedVer)
		status, err := rep.Status(context.Background())
		if err != nil {
			t.Fatalf("Status(%s): %v", suppressedVer, err)
		}
		if !status.DevSuppressed || status.EffectiveEnabled {
			t.Fatalf("expected %s to be suppressed: %+v", suppressedVer, status)
		}
		if rep.SendIfDue(context.Background()) {
			t.Fatalf("expected %s version to be suppressed", suppressedVer)
		}
	}

	rep.SetVersion("v2.1.0")
	t.Setenv("DO_NOT_TRACK", "1")
	status, err := rep.Status(context.Background())
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	if !status.EnvDisabled || status.EffectiveEnabled || status.EnvDisabledReason != "DO_NOT_TRACK" {
		t.Fatalf("expected DO_NOT_TRACK to disable telemetry: %+v", status)
	}
	if rep.SendIfDue(context.Background()) || hits.Load() != 0 {
		t.Fatalf("expected 0 hits under DO_NOT_TRACK, got %d", hits.Load())
	}
}

func TestTelemetryStoreUpsertAndDailyAggregation(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	ts, err := OpenTelemetryStore(dir)
	if err != nil {
		t.Fatalf("OpenTelemetryStore: %v", err)
	}
	defer ts.Close()

	id1, _ := NewTelemetryInstallID()
	day1 := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
	day2 := time.Date(2026, 12, 23, 14, 0, 0, 0, time.UTC)

	p1 := TelemetryPayload{
		SchemaVersion: 1,
		InstallID:     id1,
		Version:       "v2.1.0",
		OS:            "darwin",
		Arch:          "arm64",
		Mode:          "desktop",
		Locale:        "zh-CN",
		EnabledCLIs:   []string{"claude", "codex"},
		Stats: TelemetryStats{
			TopicsTotal:        10,
			ActiveTopics24h:    3,
			ProjectsTotal:      2,
			AgentsTotal:        4,
			MessagesTotal:      100,
			AgentTurns24h:      12,
			TokensTotal:        200000,
			Tokens24h:          30000,
			InputTokens24h:     20000,
			OutputTokens24h:    5000,
			CacheReadTokens24h: 5000,
			CLITokens24h:       map[string]int64{"claude": 20000, "codex": 10000},
		},
	}
	if err := ts.Record(context.Background(), p1, day1); err != nil {
		t.Fatalf("Record day1: %v", err)
	}
	p1.Stats.Tokens24h = 45000
	p1.Stats.TokensTotal = 215000
	if err := ts.Record(context.Background(), p1, day1.Add(2*time.Hour)); err != nil {
		t.Fatalf("Record day1 update: %v", err)
	}
	p1.Version = "v2.1.1"
	p1.Stats.TokensTotal = 300000
	p1.Stats.Tokens24h = 85000
	if err := ts.Record(context.Background(), p1, day2); err != nil {
		t.Fatalf("Record day2: %v", err)
	}

	db, err := sql.Open("sqlite", filepath.ToSlash(filepath.Join(dir, "telemetry.db")))
	if err != nil {
		t.Fatalf("reopen telemetry.db: %v", err)
	}
	defer db.Close()

	var firstDay, lastDay, ver string
	var pings int
	var tokensTotal int64
	if err := db.QueryRow(`SELECT first_seen_day, last_seen_day, ping_count, version, tokens_total FROM telemetry_installs WHERE install_id = ?`, id1).
		Scan(&firstDay, &lastDay, &pings, &ver, &tokensTotal); err != nil {
		t.Fatalf("query telemetry_installs: %v", err)
	}
	if firstDay != "2026-12-22" || lastDay != "2026-12-23" || pings != 3 || ver != "v2.1.1" || tokensTotal != 300000 {
		t.Fatalf("unexpected installs row: first=%s last=%s pings=%d ver=%s tokens=%d", firstDay, lastDay, pings, ver, tokensTotal)
	}

	var dailyRows int
	var sumTokens24h int64
	if err := db.QueryRow(`SELECT COUNT(*), SUM(tokens_24h) FROM telemetry_daily WHERE install_id = ?`, id1).
		Scan(&dailyRows, &sumTokens24h); err != nil {
		t.Fatalf("query telemetry_daily: %v", err)
	}
	if dailyRows != 2 || sumTokens24h != 130000 {
		t.Fatalf("unexpected daily aggregation: rows=%d sumTokens24h=%d", dailyRows, sumTokens24h)
	}
}

func TestHubTelemetryIngestHTTPGuards(t *testing.T) {
	t.Parallel()
	hub := NewHub("secret-relay-token", nil, "v2.1.0")
	defer hub.Close()
	handler := hub.Handler()

	id, _ := NewTelemetryInstallID()
	validBody, _ := json.Marshal(TelemetryPayload{
		SchemaVersion: 1,
		InstallID:     id,
		Version:       "v2.1.0",
		OS:            "darwin",
		Arch:          "arm64",
		Mode:          "desktop",
		Locale:        "zh-CN",
		EnabledCLIs:   []string{"claude"},
		Stats:         TelemetryStats{TopicsTotal: 5, TokensTotal: 1000, Tokens24h: 200},
	})

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/relay/telemetry", bytes.NewReader(validBody))
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 when telemetry disabled, got %d", rec.Code)
	}

	dir := t.TempDir()
	if err := hub.EnableTelemetry(dir); err != nil {
		t.Fatalf("EnableTelemetry: %v", err)
	}
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/relay/telemetry", bytes.NewReader(validBody))
	req.RemoteAddr = "203.0.113.10:12345"
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("expected 204 for valid telemetry payload, got %d: %s", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/relay/telemetry", strings.NewReader(`{"installId":"bad"}`))
	req.RemoteAddr = "203.0.113.11:12345"
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for bad payload, got %d", rec.Code)
	}

	huge := bytes.Repeat([]byte("a"), TelemetryMaxPayloadBytes+10)
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/relay/telemetry", bytes.NewReader(huge))
	req.RemoteAddr = "203.0.113.12:12345"
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for oversized payload, got %d", rec.Code)
	}

	hub.limits.telemetryLimit = newRateCounterLimiter(2, time.Minute)
	for i := 0; i < 3; i++ {
		rec = httptest.NewRecorder()
		req = httptest.NewRequest(http.MethodPost, "/relay/telemetry", bytes.NewReader(validBody))
		req.RemoteAddr = "203.0.113.99:5555"
		handler.ServeHTTP(rec, req)
		if i < 2 && rec.Code != http.StatusNoContent {
			t.Fatalf("call %d expected 204, got %d", i, rec.Code)
		}
		if i == 2 && rec.Code != http.StatusTooManyRequests {
			t.Fatalf("call %d expected 429, got %d", i, rec.Code)
		}
	}
}

func TestIsTestTelemetryVersion(t *testing.T) {
	t.Parallel()
	for _, v := range []string{"", "dev", "v2.0.51-dirty", "v2.0.51-3-gabcdef", "v2.9.9-test", "v2.9.9-test.1", "v2.0.51-beta.test"} {
		if !IsTestTelemetryVersion(v) {
			t.Errorf("expected IsTestTelemetryVersion(%q)=true", v)
		}
	}
	for _, v := range []string{"v2.0.51", "2.0.51", "v2.0.51-beta.5", "v2.0.51-rc.1"} {
		if IsTestTelemetryVersion(v) {
			t.Errorf("expected IsTestTelemetryVersion(%q)=false", v)
		}
	}
	if !IsTestTelemetryRecord("v2.1.2", []string{"mock"}) || !IsTestTelemetryRecord("v3.0.0", []string{"codex", "mock"}) {
		t.Errorf("expected mock adapter records to be classified as test")
	}
	if IsTestTelemetryRecord("v2.1.1-publicfix1", []string{"codex", "deepseek"}) {
		t.Errorf("expected custom non-mock release suffix not to be misclassified as test")
	}
}

func TestTelemetryReporterActivationRefreshAndMockGuard(t *testing.T) {
	t.Setenv("DO_NOT_TRACK", "")
	t.Setenv("CLOWDER_TELEMETRY", "")
	t.Setenv("CLOWDER_TELEMETRY_URL", "")
	t.Setenv("CLOWDER_TELEMETRY_ALLOW_DEV", "")

	var hits atomic.Int32
	var lastMu sync.Mutex
	var last TelemetryPayload
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		var p TelemetryPayload
		_ = json.Unmarshal(body, &p)
		lastMu.Lock()
		last = p
		lastMu.Unlock()
		hits.Add(1)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()

	st := newFakeTelemetryStore()
	st.clis = []string{"mock"}
	now := time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC)
	rep := NewTelemetryReporter(TelemetryOptions{
		Store:              st,
		Endpoint:           srv.URL,
		Version:            "v2.1.2",
		Mode:               "desktop",
		MinInterval:        24 * time.Hour,
		InitialDelay:       time.Hour,
		CheckInterval:      time.Hour,
		ActivationDebounce: 15 * time.Millisecond,
		Now:                func() time.Time { return now },
	})

	// Mock adapter instances are suppressed even on release version tags.
	if rep.SendIfDue(context.Background()) || hits.Load() != 0 {
		t.Fatalf("expected mock adapter payload to be suppressed, hits=%d", hits.Load())
	}

	// Real install sends an initial empty heartbeat (0 messages, 0 tokens).
	st.mu.Lock()
	st.clis = []string{"codex"}
	st.stats = TelemetryStats{TopicsTotal: 1, AgentsTotal: 1}
	st.mu.Unlock()
	if !rep.SendIfDue(context.Background()) || hits.Load() != 1 {
		t.Fatalf("expected initial empty heartbeat to send once, hits=%d", hits.Load())
	}

	// Within 24h cooldown, still-empty stats must NOT send a duplicate empty heartbeat.
	now = now.Add(10 * time.Minute)
	if rep.SendIfDue(context.Background()) || hits.Load() != 1 {
		t.Fatalf("expected no duplicate empty heartbeat within cooldown, hits=%d", hits.Load())
	}

	// Once real activity occurs, NotifyActivity triggers one debounced activation refresh within 24h.
	rep.Start()
	defer rep.Stop()
	st.mu.Lock()
	st.stats = TelemetryStats{TopicsTotal: 1, AgentsTotal: 1, MessagesTotal: 2, AgentTurns24h: 1, TokensTotal: 1500, Tokens24h: 1500}
	st.mu.Unlock()
	rep.NotifyActivity()

	deadline := time.Now().Add(2 * time.Second)
	for hits.Load() < 2 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if hits.Load() != 2 {
		t.Fatalf("expected activation refresh heartbeat after NotifyActivity, hits=%d", hits.Load())
	}
	lastMu.Lock()
	gotMsgs := last.Stats.MessagesTotal
	lastMu.Unlock()
	if gotMsgs != 2 {
		t.Fatalf("expected refreshed payload with MessagesTotal=2, got %d", gotMsgs)
	}

	// After the one-time activation refresh, normal 24h cooldown applies strictly.
	now = now.Add(time.Hour)
	rep.NotifyActivity()
	if rep.SendIfDue(context.Background()) || hits.Load() != 2 {
		t.Fatalf("expected strict 24h cooldown after activation refresh, hits=%d", hits.Load())
	}
}

func TestTelemetryQuerySummaryAndPrune(t *testing.T) {
	t.Parallel()
	missingDir := filepath.Join(t.TempDir(), "does-not-exist")
	if _, err := OpenTelemetryStoreReadOnly(missingDir); err == nil {
		t.Fatalf("expected error opening missing telemetry db read-only")
	}

	dir := t.TempDir()
	ts, err := OpenTelemetryStore(dir)
	if err != nil {
		t.Fatalf("OpenTelemetryStore: %v", err)
	}
	defer ts.Close()

	ctx := context.Background()
	idReal1, _ := NewTelemetryInstallID()
	idReal2, _ := NewTelemetryInstallID()
	idStale, _ := NewTelemetryInstallID()
	idIdle24h, _ := NewTelemetryInstallID()
	idMock, _ := NewTelemetryInstallID()
	idTest, _ := NewTelemetryInstallID()

	tStale := time.Date(2026, 12, 20, 9, 0, 0, 0, time.UTC)
	t1 := time.Date(2026, 12, 23, 9, 0, 0, 0, time.UTC)
	t2 := time.Date(2026, 12, 24, 1, 30, 0, 0, time.UTC)

	if err := ts.Record(ctx, TelemetryPayload{
		InstallID:   idReal1,
		Version:     "v2.0.51-beta.3",
		OS:          "windows",
		Arch:        "amd64",
		Mode:        "desktop",
		Locale:      "zh-CN",
		EnabledCLIs: []string{"codex", "deepseek"},
		Stats: TelemetryStats{
			TopicsTotal:        10,
			ActiveTopics24h:    4,
			ProjectsTotal:      2,
			AgentsTotal:        5,
			MessagesTotal:      100,
			AgentTurns24h:      40,
			TokensTotal:        500000,
			Tokens24h:          200000,
			InputTokens24h:     30000,
			OutputTokens24h:    10000,
			CacheReadTokens24h: 160000,
			CLITokens24h:       map[string]int64{"codex": 120000, "deepseek": 80000},
		},
	}, t1); err != nil {
		t.Fatalf("Record real1: %v", err)
	}
	if err := ts.Record(ctx, TelemetryPayload{
		InstallID:   idReal2,
		Version:     "v2.0.51-beta.5",
		OS:          "darwin",
		Arch:        "arm64",
		Mode:        "cli",
		Locale:      "zh-CN",
		EnabledCLIs: []string{"codex"},
		Stats: TelemetryStats{
			TopicsTotal:     2,
			ActiveTopics24h: 1,
			ProjectsTotal:   1,
			AgentsTotal:     3,
			MessagesTotal:   5,
			AgentTurns24h:   2,
			TokensTotal:     10000,
			Tokens24h:       10000,
			CLITokens24h:    map[string]int64{"codex": 10000},
		},
	}, t2); err != nil {
		t.Fatalf("Record real2: %v", err)
	}
	if err := ts.Record(ctx, TelemetryPayload{
		InstallID:   idStale,
		Version:     "v2.0.51",
		OS:          "linux",
		Arch:        "amd64",
		Mode:        "cli",
		Locale:      "zh-CN",
		EnabledCLIs: []string{"claude"},
		Stats: TelemetryStats{
			TopicsTotal:        3,
			ActiveTopics24h:    3,
			ProjectsTotal:      1,
			AgentsTotal:        2,
			MessagesTotal:      20,
			AgentTurns24h:      99,
			TokensTotal:        90000,
			Tokens24h:          90000,
			CacheReadTokens24h: 80000,
			CLITokens24h:       map[string]int64{"claude": 90000},
		},
	}, tStale); err != nil {
		t.Fatalf("Record stale: %v", err)
	}
	if err := ts.Record(ctx, TelemetryPayload{
		InstallID:   idIdle24h,
		Version:     "v2.1.2",
		OS:          "windows",
		Arch:        "amd64",
		Mode:        "desktop",
		Locale:      "zh-CN",
		EnabledCLIs: []string{"codex"},
		Stats:       TelemetryStats{TopicsTotal: 1, AgentsTotal: 1},
	}, t2); err != nil {
		t.Fatalf("Record idle24h: %v", err)
	}
	if err := ts.Record(ctx, TelemetryPayload{
		InstallID:   idMock,
		Version:     "v2.1.2",
		OS:          "darwin",
		Arch:        "arm64",
		Mode:        "cli",
		Locale:      "zh-CN",
		EnabledCLIs: []string{"mock"},
		Stats:       TelemetryStats{TopicsTotal: 2, MessagesTotal: 2, AgentTurns24h: 1},
	}, t2); err != nil {
		t.Fatalf("Record mock: %v", err)
	}
	if err := ts.Record(ctx, TelemetryPayload{
		InstallID:   idTest,
		Version:     "v2.9.9-test",
		OS:          "darwin",
		Arch:        "arm64",
		Mode:        "cli",
		Locale:      "zh-CN",
		EnabledCLIs: []string{"codex"},
	}, t1); err != nil {
		t.Fatalf("Record test: %v", err)
	}

	ro, err := OpenTelemetryStoreReadOnly(dir)
	if err != nil {
		t.Fatalf("OpenTelemetryStoreReadOnly: %v", err)
	}
	defer ro.Close()

	now := time.Date(2026, 12, 24, 2, 0, 0, 0, time.UTC)
	sum, err := ro.QuerySummary(ctx, TelemetryQueryOptions{Days: 7, Now: now})
	if err != nil {
		t.Fatalf("QuerySummary: %v", err)
	}
	if sum.Overview.TotalInstalls != 4 || sum.ExcludedTestCount != 2 {
		t.Fatalf("unexpected counts: total=%d excluded=%d", sum.Overview.TotalInstalls, sum.ExcludedTestCount)
	}
	// Stale install (>24h old) counts toward lifetime TokensTotal, not rolling 24h metrics.
	// idIdle24h counts in Active1d (3) but NOT ActiveChatters1d (2).
	if sum.Overview.Active1d != 3 || sum.Overview.ActiveChatters1d != 2 || sum.Overview.TokensTotal != 600000 || sum.Overview.Tokens24hLatest != 210000 || sum.Overview.AgentTurnsLatest != 42 || sum.Overview.ActiveTopicsLatest != 5 || sum.Overview.CacheReadLatest != 160000 {
		t.Fatalf("unexpected overview: %+v", sum.Overview)
	}
	if len(sum.Daily) != 3 || sum.Daily[0].Day != "2026-12-24" || sum.Daily[1].Day != "2026-12-23" {
		t.Fatalf("unexpected daily rollups: %+v", sum.Daily)
	}
	if len(sum.ByCLITokens24h) != 2 || sum.ByCLITokens24h[0].CLI != "codex" || sum.ByCLITokens24h[0].Tokens != 130000 {
		t.Fatalf("unexpected cli tokens breakdown: %+v", sum.ByCLITokens24h)
	}

	sumAll, err := ro.QuerySummary(ctx, TelemetryQueryOptions{Days: 7, IncludeTest: true, Now: now})
	if err != nil {
		t.Fatalf("QuerySummary includeTest: %v", err)
	}
	if sumAll.Overview.TotalInstalls != 6 || sumAll.ExcludedTestCount != 0 {
		t.Fatalf("unexpected includeTest counts: total=%d excluded=%d", sumAll.Overview.TotalInstalls, sumAll.ExcludedTestCount)
	}

	pruned, err := ts.PruneTestVersions(ctx)
	if err != nil {
		t.Fatalf("PruneTestVersions: %v", err)
	}
	// Pruning removes both v2.9.9-test and the v2.1.2 mock row WITHOUT harming real v2.1.2 idIdle24h.
	if pruned.DeletedInstalls != 2 || pruned.DeletedDaily != 2 || len(pruned.PrunedVersions) != 2 {
		t.Fatalf("unexpected prune result: %+v", pruned)
	}

	after, err := ro.QuerySummary(ctx, TelemetryQueryOptions{Days: 7, IncludeTest: true, Now: now})
	if err != nil {
		t.Fatalf("QuerySummary after prune: %v", err)
	}
	if after.Overview.TotalInstalls != 4 {
		t.Fatalf("expected 4 real installs remaining after prune (including real v2.1.2), got %d", after.Overview.TotalInstalls)
	}

	// Cohort maturity: install first seen <24h before now must not inflate D1 denominator.
	idImmature, _ := NewTelemetryInstallID()
	_ = ts.Record(ctx, TelemetryPayload{InstallID: idImmature, Version: "v2.1.1", OS: "darwin", Arch: "arm64", Mode: "desktop"}, time.Date(2026, 12, 23, 20, 0, 0, 0, time.UTC))
	_ = ts.Record(ctx, TelemetryPayload{InstallID: idReal1, Version: "v2.1.1", OS: "windows", Arch: "amd64", Mode: "desktop"}, time.Date(2026, 12, 24, 9, 30, 0, 0, time.UTC))
	matSum, err := ro.QuerySummary(ctx, TelemetryQueryOptions{Days: 7, Now: time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)})
	if err != nil {
		t.Fatalf("QuerySummary maturity: %v", err)
	}
	// Stale (Dec 20, missed D1) + real1 (Dec 23 09:00, hit D1) are matured; immature (Dec 23 20:00, only 16h old) is excluded.
	if matSum.Overview.D1RetainedNum != 1 || matSum.Overview.D1RetainedDen != 2 {
		t.Fatalf("expected matured D1=1/2, got %d/%d (cohorts=%+v)", matSum.Overview.D1RetainedNum, matSum.Overview.D1RetainedDen, matSum.Cohorts)
	}
}

func TestTelemetryDashboardAuthFiltersAndCohorts(t *testing.T) {
	t.Parallel()
	dir := filepath.Join(t.TempDir(), "telemetry")
	hub := NewHub("", nil, "v2.1.2-test")
	defer hub.Close()
	if err := hub.EnableTelemetry(dir); err != nil {
		t.Fatalf("EnableTelemetry: %v", err)
	}

	srv := httptest.NewServer(hub.Handler())
	defer srv.Close()

	// Without admin token configured, all dashboard endpoints must return 404.
	for _, path := range []string{"/relay/telemetry", "/relay/telemetry/api/summary"} {
		resp, err := http.Get(srv.URL + path)
		if err != nil {
			t.Fatalf("GET %s: %v", path, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("expected 404 for %s without token, got %d", path, resp.StatusCode)
		}
	}

	// Seed 2 real installs + 1 test install across 2 days to verify funnel, D1 retention, and filters.
	ctx := context.Background()
	idA, _ := NewTelemetryInstallID()
	idB, _ := NewTelemetryInstallID()
	idTest, _ := NewTelemetryInstallID()
	day1 := time.Date(2026, 12, 24, 10, 0, 0, 0, time.UTC)
	day2 := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)

	seed := []struct {
		p TelemetryPayload
		t time.Time
	}{
		{TelemetryPayload{InstallID: idA, Version: "v2.1.0", OS: "darwin", Arch: "arm64", Mode: "desktop", EnabledCLIs: []string{"codex"}, Stats: TelemetryStats{TopicsTotal: 4, ProjectsTotal: 1, MessagesTotal: 30, AgentTurns24h: 12, TokensTotal: 20_000_000, Tokens24h: 5_000_000, CacheReadTokens24h: 4_000_000, CLITokens24h: map[string]int64{"codex": 5_000_000}}}, day1},
		{TelemetryPayload{InstallID: idA, Version: "v2.1.1", OS: "darwin", Arch: "arm64", Mode: "desktop", EnabledCLIs: []string{"codex"}, Stats: TelemetryStats{TopicsTotal: 5, ProjectsTotal: 1, MessagesTotal: 40, AgentTurns24h: 15, TokensTotal: 25_000_000, Tokens24h: 5_000_000, CacheReadTokens24h: 4_200_000, CLITokens24h: map[string]int64{"codex": 5_000_000}}}, day2},
		{TelemetryPayload{InstallID: idB, Version: "v2.1.0", OS: "windows", Arch: "amd64", Mode: "cli", EnabledCLIs: []string{"deepseek"}, Stats: TelemetryStats{TopicsTotal: 1}}, day1},
		{TelemetryPayload{InstallID: idTest, Version: "v2.9.9-test", OS: "linux", Arch: "amd64", Mode: "cli"}, day2},
	}
	for _, s := range seed {
		if err := hub.telemetry.Record(ctx, s.p, s.t); err != nil {
			t.Fatalf("seed Record: %v", err)
		}
	}

	const adminTok = "super-secret-telemetry-token"
	hub.SetTelemetryAdminToken(adminTok)

	// Dashboard HTML loads with security headers and contains no leaked telemetry data.
	pageResp, err := http.Get(srv.URL + "/relay/telemetry")
	if err != nil {
		t.Fatalf("GET dashboard: %v", err)
	}
	pageBytes, _ := io.ReadAll(pageResp.Body)
	_ = pageResp.Body.Close()
	if pageResp.StatusCode != http.StatusOK || pageResp.Header.Get("X-Frame-Options") != "DENY" || strings.Contains(string(pageBytes), idA) {
		t.Fatalf("unexpected dashboard response: status=%d xfo=%q", pageResp.StatusCode, pageResp.Header.Get("X-Frame-Options"))
	}

	// Unauthenticated summary returns 401.
	unauthResp, err := http.Get(srv.URL + "/relay/telemetry/api/summary")
	if err != nil {
		t.Fatalf("GET unauth summary: %v", err)
	}
	_ = unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 unauth summary, got %d", unauthResp.StatusCode)
	}

	// Wrong token rejected; correct token sets HttpOnly signed cookie.
	badResp, err := http.Post(srv.URL+"/relay/telemetry/api/auth", "application/json", strings.NewReader(`{"token":"wrong"}`))
	if err != nil {
		t.Fatalf("POST bad auth: %v", err)
	}
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 bad auth, got %d", badResp.StatusCode)
	}

	authResp, err := http.Post(srv.URL+"/relay/telemetry/api/auth", "application/json", strings.NewReader(`{"token":"`+adminTok+`"}`))
	if err != nil {
		t.Fatalf("POST auth: %v", err)
	}
	cookies := authResp.Cookies()
	_ = authResp.Body.Close()
	if authResp.StatusCode != http.StatusOK || len(cookies) != 1 || !cookies[0].HttpOnly || strings.Contains(cookies[0].Value, adminTok) {
		t.Fatalf("unexpected auth cookie: status=%d cookies=%+v", authResp.StatusCode, cookies)
	}

	// Query full summary via cookie: check funnel, D1 retention (1/2), dbPath redaction.
	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/relay/telemetry/api/summary?days=14", nil)
	req.AddCookie(cookies[0])
	sumResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET summary: %v", err)
	}
	var body struct {
		Health  map[string]any   `json:"health"`
		Summary TelemetrySummary `json:"summary"`
	}
	if err := json.NewDecoder(sumResp.Body).Decode(&body); err != nil {
		_ = sumResp.Body.Close()
		t.Fatalf("decode summary: %v", err)
	}
	_ = sumResp.Body.Close()
	if sumResp.StatusCode != http.StatusOK || body.Summary.DBPath != "" {
		t.Fatalf("unexpected summary status/dbPath: %d %q", sumResp.StatusCode, body.Summary.DBPath)
	}
	ov := body.Summary.Overview
	if ov.TotalInstalls != 2 || ov.SetupInstalls != 1 || ov.ActivatedInstalls != 1 || ov.HeavyInstalls != 1 || ov.D1RetainedNum != 1 || ov.D1RetainedDen != 2 {
		t.Fatalf("unexpected funnel/cohort overview: %+v", ov)
	}
	if len(body.Summary.Cohorts) == 0 || body.Summary.ExcludedTestCount != 1 {
		t.Fatalf("expected cohorts & excludedTestCount=1, got cohorts=%d excluded=%d", len(body.Summary.Cohorts), body.Summary.ExcludedTestCount)
	}

	// Cross-filter via Bearer header (platform=windows/amd64 -> 1 unactivated install).
	fReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/relay/telemetry/api/summary?platform=windows/amd64", nil)
	fReq.Header.Set("Authorization", "Bearer "+adminTok)
	fResp, err := http.DefaultClient.Do(fReq)
	if err != nil {
		t.Fatalf("GET filtered summary: %v", err)
	}
	var fBody struct {
		Summary TelemetrySummary `json:"summary"`
	}
	_ = json.NewDecoder(fResp.Body).Decode(&fBody)
	_ = fResp.Body.Close()
	if fResp.StatusCode != http.StatusOK || fBody.Summary.Overview.TotalInstalls != 1 || fBody.Summary.Overview.ActivatedInstalls != 0 {
		t.Fatalf("unexpected filtered summary: status=%d overview=%+v", fResp.StatusCode, fBody.Summary.Overview)
	}

	// Prune test versions via API requires auth & clears test row.
	pReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/relay/telemetry/api/prune-test", strings.NewReader(`{}`))
	pReq.Header.Set("Content-Type", "application/json")
	pReq.AddCookie(cookies[0])
	pResp, err := http.DefaultClient.Do(pReq)
	if err != nil {
		t.Fatalf("POST prune-test: %v", err)
	}
	var pRes TelemetryPruneResult
	_ = json.NewDecoder(pResp.Body).Decode(&pRes)
	_ = pResp.Body.Close()
	if pResp.StatusCode != http.StatusOK || pRes.DeletedInstalls != 1 || pRes.DBPath != "" {
		t.Fatalf("unexpected prune API response: status=%d res=%+v", pResp.StatusCode, pRes)
	}

	// Existing POST /relay/telemetry ingest remains open without admin token.
	idC, _ := NewTelemetryInstallID()
	rawIngest, _ := json.Marshal(TelemetryPayload{InstallID: idC, Version: "v2.1.2", OS: "darwin", Arch: "arm64", Mode: "cli"})
	ingResp, err := http.Post(srv.URL+"/relay/telemetry", "application/json", bytes.NewReader(rawIngest))
	if err != nil {
		t.Fatalf("POST ingest: %v", err)
	}
	_ = ingResp.Body.Close()
	if ingResp.StatusCode != http.StatusNoContent {
		t.Fatalf("expected 204 ingest, got %d", ingResp.StatusCode)
	}
}
