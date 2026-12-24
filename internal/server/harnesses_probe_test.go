package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func isolateHarnessProbeTestEnv(t *testing.T) (homeDir, binDir string) {
	t.Helper()
	tmp := t.TempDir()
	homeDir = filepath.Join(tmp, "home")
	binDir = filepath.Join(tmp, "bin")
	for _, dir := range []string{homeDir, binDir} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for k, v := range map[string]string{
		"PATH":            binDir,
		"HOME":            homeDir,
		"USERPROFILE":     homeDir,
		"XDG_DATA_HOME":   filepath.Join(homeDir, ".local", "share"),
		"XDG_CONFIG_HOME": filepath.Join(homeDir, ".config"),
		"APPDATA":         filepath.Join(homeDir, "AppData", "Roaming"),
		"LOCALAPPDATA":    filepath.Join(homeDir, "AppData", "Local"),
	} {
		t.Setenv(k, v)
	}
	for _, k := range strings.Fields(
		"CODEX_HOME CLAUDE_CONFIG_DIR GROK_HOME KIMI_SHARE_DIR GEMINI_CLI_HOME DSH_HOME " +
			"DSH_DESKTOP_ROOT GROK_BIN_DIR KIMI_INSTALL_DIR NVM_DIR NVM_HOME NVM_SYMLINK " +
			"FNM_DIR PNPM_HOME VOLTA_HOME NPM_CONFIG_PREFIX PI_CODING_AGENT_DIR " +
			"ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN " +
			"OPENAI_API_KEY CODEX_API_KEY GEMINI_API_KEY GOOGLE_API_KEY OPENROUTER_API_KEY " +
			"DEEPSEEK_API_KEY KIMI_API_KEY MOONSHOT_API_KEY XAI_API_KEY",
	) {
		t.Setenv(k, "")
	}
	return homeDir, binDir
}

// serial: mutates process PATH/HOME via isolateHarnessProbeTestEnv
func TestHarnessesSlowCLIProbeDoesNotBlockHTTPOrFastCLIs(t *testing.T) {
	sleepBin := "/bin/sleep"
	if goruntime.GOOS != "windows" {
		if p, err := exec.LookPath("sleep"); err == nil && p != "" {
			sleepBin = p
		}
	}
	homeDir, binDir := isolateHarnessProbeTestEnv(t)

	// Seed a non-empty Devin credential file so checkDevinAuth also invokes `devin auth status`
	// and hits the 10s slow subprocess alongside --version and ProbeModels.
	credPath := runtime.DevinCredPath()
	if credPath == "" {
		credPath = filepath.Join(homeDir, ".local", "share", "devin", "credentials.toml")
	}
	if err := os.MkdirAll(filepath.Dir(credPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(credPath, []byte("api_key = \"test-key\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	ext := ""
	fastClaude := "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo \"2.9.9 (Claude Code)\"; exit 0; fi\nexit 1\n"
	slowDevin := "#!/bin/sh\nexec \"" + sleepBin + "\" 10\n"
	if goruntime.GOOS == "windows" {
		ext = ".cmd"
		fastClaude = "@echo off\r\nif \"%1\"==\"--version\" (echo 2.9.9 ^(Claude Code^) & exit /b 0)\r\nexit /b 1\r\n"
		slowDevin = "@echo off\r\n%SystemRoot%\\System32\\ping.exe -n 11 127.0.0.1 >nul\r\n"
	}
	if err := os.WriteFile(filepath.Join(binDir, "claude"+ext), []byte(fastClaude), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(binDir, "devin"+ext), []byte(slowDevin), 0o755); err != nil {
		t.Fatal(err)
	}

	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)

	// Cold request: must return well under 10s (within fast window) even though devin blocks 10s.
	t0 := time.Now()
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/harnesses", nil))
	elapsed := time.Since(t0)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/harnesses status=%d body=%s", rec.Code, rec.Body.String())
	}
	maxCold := 1500 * time.Millisecond
	if goruntime.GOOS == "windows" {
		maxCold = 2500 * time.Millisecond
	}
	if elapsed >= maxCold {
		t.Fatalf("slow 10s CLI blocked /api/v1/harnesses for %v (want <%v)", elapsed, maxCold)
	}

	var resp struct {
		Harnesses []runtime.DetectedHarness `json:"harnesses"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	byID := make(map[string]runtime.DetectedHarness, len(resp.Harnesses))
	for _, h := range resp.Harnesses {
		byID[h.ID] = h
	}
	claude, ok := byID["claude"]
	if !ok || !claude.Installed || claude.Version != "v2.9.9" {
		t.Fatalf("fast CLI claude was degraded by slow devin probe: %+v", claude)
	}
	devin, ok := byID["devin"]
	if !ok || !devin.Installed || len(devin.ModelOptions) == 0 {
		t.Fatalf("slow CLI devin should still be reported installed with fallback models: %+v", devin)
	}
	if devin.AuthStatus == runtime.AuthStateLoggedOut {
		t.Fatalf("in-flight slow CLI devin must not be falsely marked logged_out: %+v", devin)
	}

	// Second request while slow probe is still running in the background must return immediately
	// without sleeping another fastWait window.
	t1 := time.Now()
	rec2 := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec2, httptest.NewRequest(http.MethodGet, "/api/v1/harnesses", nil))
	elapsed2 := time.Since(t1)
	if rec2.Code != http.StatusOK {
		t.Fatalf("second GET /api/v1/harnesses status=%d", rec2.Code)
	}
	if elapsed2 >= 150*time.Millisecond {
		t.Fatalf("subsequent request waited %v while slow probe was already past fast window", elapsed2)
	}

	// Server.Close must cancel and reap the blocked 10s slow subprocess promptly.
	tClose := time.Now()
	if err := srv.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if closeDur := time.Since(tClose); closeDur >= 3*time.Second {
		t.Fatalf("Close took %v to cancel slow probe subprocess", closeDur)
	}
	srv.harnessState.mu.Lock()
	inFlight := srv.harnessState.inFlight
	srv.harnessState.mu.Unlock()
	if inFlight != nil {
		t.Fatalf("expected inFlight cleared after Close")
	}
}

// serial: mutates process PATH/HOME via isolateHarnessProbeTestEnv
func TestHarnessesConcurrentRequestsSingleflight(t *testing.T) {
	isolateHarnessProbeTestEnv(t)
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	var detectCalls atomic.Int32
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	srv.harnessState.fastWait = 80 * time.Millisecond
	srv.harnessState.detectFn = func(ctx context.Context) []runtime.DetectedHarness {
		detectCalls.Add(1)
		select {
		case started <- struct{}{}:
		default:
		}
		select {
		case <-release:
		case <-ctx.Done():
			return nil
		}
		return []runtime.DetectedHarness{
			{
				ID:           "claude",
				Label:        "Claude",
				Binary:       "claude",
				Installed:    true,
				Version:      "v9.9.9",
				Models:       []string{"claude-live"},
				ModelOptions: []runtime.ModelOption{{ID: "claude-live", Label: "Claude Live"}},
				ModelsSource: "live",
				AuthStatus:   runtime.AuthStateLoggedIn,
			},
		}
	}

	evCh, unsub := eng.Broker().Subscribe("*")
	defer unsub()

	const n = 12
	var wg sync.WaitGroup
	errs := make(chan error, n)
	t0 := time.Now()
	for i := 0; i < n; i++ {
		wg.Add(1)
		path := "/api/v1/harnesses"
		if i%2 == 1 {
			path = "/api/v1/harnesses?refresh=1"
		}
		go func(url string) {
			defer wg.Done()
			rec := httptest.NewRecorder()
			srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, url, nil))
			if rec.Code != http.StatusOK {
				errs <- context.DeadlineExceeded
			}
		}(path)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent request failed: %v", err)
	}
	if dur := time.Since(t0); dur >= time.Second {
		t.Fatalf("concurrent requests blocked for %v while probe was paused", dur)
	}
	<-started
	if calls := detectCalls.Load(); calls != 1 {
		t.Fatalf("expected singleflight to trigger exactly 1 probe across %d concurrent requests, got %d", n, calls)
	}

	// Let the single background probe finish and verify SSE broadcast + warm cache hit.
	close(release)
	var sawAgentsChanged, sawHarnessesChanged bool
	deadline := time.After(2 * time.Second)
	for !(sawAgentsChanged && sawHarnessesChanged) {
		select {
		case ev := <-evCh:
			if ev.Type == "agents_changed" {
				sawAgentsChanged = true
			}
			if ev.Type == "harnesses_changed" {
				sawHarnessesChanged = true
			}
		case <-deadline:
			t.Fatalf("timed out waiting for SSE broadcasts (agents_changed=%v harnesses_changed=%v)", sawAgentsChanged, sawHarnessesChanged)
		}
	}

	// Subsequent GET must hit completed cache directly without re-probing.
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/harnesses", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("warm GET status=%d", rec.Code)
	}
	var out struct {
		Harnesses []runtime.DetectedHarness `json:"harnesses"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Harnesses) != 1 || out.Harnesses[0].Version != "v9.9.9" || out.Harnesses[0].ModelsSource != "live" {
		t.Fatalf("expected warm cached probe result, got %+v", out.Harnesses)
	}
	if calls := detectCalls.Load(); calls != 1 {
		t.Fatalf("warm GET re-triggered probe: detectCalls=%d", calls)
	}
}

// serial: mutates process PATH/HOME via isolateHarnessProbeTestEnv
func TestHarnessesInvalidationPreventsStaleSlowProbeOverwrite(t *testing.T) {
	isolateHarnessProbeTestEnv(t)
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	firstStarted := make(chan struct{}, 1)
	releaseFirst := make(chan struct{})
	var call atomic.Int32
	srv.harnessState.fastWait = 40 * time.Millisecond
	srv.harnessState.detectFn = func(ctx context.Context) []runtime.DetectedHarness {
		n := call.Add(1)
		if n == 1 {
			firstStarted <- struct{}{}
			<-releaseFirst
			return []runtime.DetectedHarness{{ID: "claude", Installed: true, AuthStatus: runtime.AuthStateLoggedOut}}
		}
		return []runtime.DetectedHarness{{ID: "claude", Installed: true, AuthStatus: runtime.AuthStateLoggedIn}}
	}

	// Kick off gen-0 slow probe.
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/harnesses", nil))
	<-firstStarted

	// Invalidate cache (bumps generation) and run gen-1 fast probe.
	srv.invalidateHarnessesCache()
	got, err := srv.getHarnesses(context.Background(), false)
	if err != nil {
		t.Fatalf("gen-1 getHarnesses: %v", err)
	}
	if len(got) != 1 || got[0].AuthStatus != runtime.AuthStateLoggedIn {
		t.Fatalf("expected gen-1 logged_in, got %+v", got)
	}

	// Release stale gen-0 probe and wait for background goroutines to drain; gen-1 cache must survive intact.
	close(releaseFirst)
	srv.lifecycle.bgWG.Wait()

	srv.harnessState.mu.Lock()
	cached := srv.harnessState.cache
	srv.harnessState.mu.Unlock()
	if len(cached) != 1 || cached[0].AuthStatus != runtime.AuthStateLoggedIn {
		t.Fatalf("stale gen-0 probe overwrote newer cache: %+v", cached)
	}
}
