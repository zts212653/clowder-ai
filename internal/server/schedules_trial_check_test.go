package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/scheduler"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// TestServerTestScheduleCheckIsReadOnlyTrial proves the HTTP test-check endpoint
// still calls the read-only trial path: the script observes CLOWDER_SCHEDULE_DRY_RUN=1
// and no CLOWDER_CHECK_PENDING, a saved schedule's trial receives the store-derived
// CLOWDER_CHECK_STATE path (draft has none), and no state file is written.
// serial: spawns PowerShell check script with wall-clock timeout on Windows
func TestServerTestScheduleCheckIsReadOnlyTrial(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "mock", Name: "mock", DisplayName: "MockCat", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatal(err)
	}
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	t.Cleanup(func() { _ = srv.Close() })
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	wd := t.TempDir()
	dryMarker := filepath.Join(wd, "dry.txt")
	pendingMarker := filepath.Join(wd, "pending.txt")
	var script string
	if goruntime.GOOS == "windows" {
		script = "if ($env:CLOWDER_SCHEDULE_DRY_RUN) { Set-Content -Path '" + dryMarker + "' -Value 'dry-set' } else { Set-Content -Path '" + dryMarker + "' -Value 'dry-unset' }; " +
			"if ($env:CLOWDER_CHECK_PENDING) { Set-Content -Path '" + pendingMarker + "' -Value 'pending-set' } else { Set-Content -Path '" + pendingMarker + "' -Value 'pending-unset' }; " +
			"Write-Output ('state=[' + $env:CLOWDER_CHECK_STATE + ']'); exit 0"
	} else {
		script = "if [ -n \"$CLOWDER_SCHEDULE_DRY_RUN\" ]; then printf 'dry-set' > '" + dryMarker + "'; else printf 'dry-unset' > '" + dryMarker + "'; fi; " +
			"if [ -n \"$CLOWDER_CHECK_PENDING\" ]; then printf 'pending-set' > '" + pendingMarker + "'; else printf 'pending-unset' > '" + pendingMarker + "'; fi; " +
			"printf 'state=[%s]\\n' \"$CLOWDER_CHECK_STATE\"; exit 0"
	}

	draft := map[string]any{
		"name":            "trial-http-draft",
		"checkCmd":        script,
		"checkTimeoutSec": 10,
		"projectPaths":    []string{wd},
	}
	raw, _ := json.Marshal(draft)
	resp, err := http.Post(ts.URL+"/api/v1/schedules/test-check", "application/json", strings.NewReader(string(raw)))
	if err != nil {
		t.Fatal(err)
	}
	var draftRes struct {
		Status string `json:"status"`
		Stdout string `json:"stdout"`
	}
	err = json.NewDecoder(resp.Body).Decode(&draftRes)
	resp.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK || draftRes.Status != "matched" {
		t.Fatalf("expected matched draft trial, got %d %+v", resp.StatusCode, draftRes)
	}
	if got, _ := os.ReadFile(dryMarker); strings.TrimSpace(string(got)) != "dry-set" {
		t.Fatalf("draft test-check must pass CLOWDER_SCHEDULE_DRY_RUN=1, got %q", string(got))
	}
	if got, _ := os.ReadFile(pendingMarker); strings.TrimSpace(string(got)) != "pending-unset" {
		t.Fatalf("draft test-check must not pass CLOWDER_CHECK_PENDING, got %q", string(got))
	}
	if !strings.Contains(draftRes.Stdout, "state=[]") {
		t.Fatalf("draft test-check must have no state path, stdout=%q", draftRes.Stdout)
	}

	// Saved schedule's trial receives the store-derived read-only state path.
	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "trial-http-saved",
		CronExpr:        "0 10 * * *",
		Timezone:        "UTC",
		Prompt:          "p",
		CheckCmd:        script,
		CheckTimeoutSec: 10,
		ProjectPaths:    []string{wd},
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}
	expectedState := scheduler.ScheduleCheckStatePath(dbPath, sc.ID)
	if expectedState == "" {
		t.Fatalf("expected store-derived state path for file-backed db")
	}
	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/schedules/"+sc.ID+"/test-check", strings.NewReader(`{}`))
	req.Header.Set("Content-Type", "application/json")
	resp2, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	var savedRes struct {
		Status string `json:"status"`
		Stdout string `json:"stdout"`
	}
	err = json.NewDecoder(resp2.Body).Decode(&savedRes)
	resp2.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	if resp2.StatusCode != http.StatusOK || savedRes.Status != "matched" {
		t.Fatalf("expected matched saved trial, got %d %+v", resp2.StatusCode, savedRes)
	}
	if !strings.Contains(savedRes.Stdout, "state=["+expectedState+"]") {
		t.Fatalf("saved test-check must receive store-derived state path %q, stdout=%q", expectedState, savedRes.Stdout)
	}
	if got, _ := os.ReadFile(dryMarker); strings.TrimSpace(string(got)) != "dry-set" {
		t.Fatalf("saved test-check must pass CLOWDER_SCHEDULE_DRY_RUN=1, got %q", string(got))
	}
	if got, _ := os.ReadFile(pendingMarker); strings.TrimSpace(string(got)) != "pending-unset" {
		t.Fatalf("saved test-check must not pass CLOWDER_CHECK_PENDING, got %q", string(got))
	}
	if _, err := os.Stat(expectedState); err == nil {
		t.Fatalf("trial test-check must not create state file %s", expectedState)
	}
	entries, _ := os.ReadDir(filepath.Dir(expectedState))
	if len(entries) != 0 {
		t.Fatalf("trial test-check must not write state files, got %v", entries)
	}
}
