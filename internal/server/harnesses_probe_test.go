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

func newIsolatedHarnessServer(t *testing.T) (*Server, *engine.Engine, string, string) {
	t.Helper()
	tmp := t.TempDir()
	homeDir, binDir := filepath.Join(tmp, "home"), filepath.Join(tmp, "bin")
	for _, d := range []string{homeDir, binDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for k, v := range map[string]string{
		"PATH": binDir, "HOME": homeDir, "USERPROFILE": homeDir,
		"XDG_DATA_HOME": filepath.Join(homeDir, ".local", "share"), "XDG_CONFIG_HOME": filepath.Join(homeDir, ".config"),
		"APPDATA": filepath.Join(homeDir, "AppData", "Roaming"), "LOCALAPPDATA": filepath.Join(homeDir, "AppData", "Local"),
	} {
		t.Setenv(k, v)
	}
	for _, k := range strings.Fields("CODEX_HOME CLAUDE_CONFIG_DIR GROK_HOME KIMI_SHARE_DIR GEMINI_CLI_HOME DSH_HOME DSH_DESKTOP_ROOT GROK_BIN_DIR KIMI_INSTALL_DIR NVM_DIR NVM_HOME NVM_SYMLINK FNM_DIR PNPM_HOME VOLTA_HOME NPM_CONFIG_PREFIX PI_CODING_AGENT_DIR ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN OPENAI_API_KEY CODEX_API_KEY GEMINI_API_KEY GOOGLE_API_KEY OPENROUTER_API_KEY DEEPSEEK_API_KEY KIMI_API_KEY MOONSHOT_API_KEY XAI_API_KEY") {
		t.Setenv(k, "")
	}
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	return New(st, eng, reg), eng, homeDir, binDir
}

func fetchHarnessesHTTP(t *testing.T, srv *Server, url string) ([]runtime.DetectedHarness, time.Duration) {
	t.Helper()
	t0 := time.Now()
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, url, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET %s status=%d body=%s", url, rec.Code, rec.Body.String())
	}
	var resp struct {
		Harnesses []runtime.DetectedHarness `json:"harnesses"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode %s: %v", url, err)
	}
	return resp.Harnesses, time.Since(t0)
}

// serial: mutates process PATH/HOME via newIsolatedHarnessServer
func TestHarnessesSlowProbeDoesNotBlockHTTP(t *testing.T) {
	srv, _, homeDir, binDir := newIsolatedHarnessServer(t)

	// Seed a devin credential file so checkDevinAuth also hits the 10s slow binary.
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

	ext, slowScript := "", "#!/bin/sh\nexec \"/bin/sleep\" 10\n"
	if goruntime.GOOS != "windows" {
		if p, err := exec.LookPath("sleep"); err == nil && p != "" {
			slowScript = "#!/bin/sh\nexec \"" + p + "\" 10\n"
		}
	} else {
		ext, slowScript = ".cmd", "@echo off\r\n%SystemRoot%\\System32\\ping.exe -n 11 127.0.0.1 >nul\r\n"
	}
	if err := os.WriteFile(filepath.Join(binDir, "devin"+ext), []byte(slowScript), 0o755); err != nil {
		t.Fatal(err)
	}

	maxDur := 300 * time.Millisecond
	if goruntime.GOOS == "windows" {
		maxDur = 800 * time.Millisecond
	}
	for _, url := range []string{"/api/v1/harnesses", "/api/v1/harnesses?refresh=1"} {
		list, elapsed := fetchHarnessesHTTP(t, srv, url)
		if elapsed >= maxDur {
			t.Fatalf("GET %s blocked for %v while 10s slow CLI was probing (want <%v)", url, elapsed, maxDur)
		}
		var devin runtime.DetectedHarness
		for _, h := range list {
			if h.ID == "devin" {
				devin = h
			}
		}
		if !devin.Installed || len(devin.ModelOptions) == 0 || devin.AuthStatus == runtime.AuthStateLoggedOut {
			t.Fatalf("GET %s returned degraded devin skeleton: %+v", url, devin)
		}
	}

	tClose := time.Now()
	if err := srv.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if closeDur := time.Since(tClose); closeDur >= 3*time.Second {
		t.Fatalf("Close took %v to reap slow probe", closeDur)
	}
}

// serial: mutates process PATH/HOME via newIsolatedHarnessServer
func TestHarnessesConcurrentSingleflightAndAgentsChanged(t *testing.T) {
	srv, eng, _, _ := newIsolatedHarnessServer(t)
	defer srv.Close()

	var detectCalls atomic.Int32
	started, release := make(chan struct{}, 1), make(chan struct{})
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
		return []runtime.DetectedHarness{{ID: "claude", Installed: true, Version: "v9.9.9", Models: []string{"claude-live"}, ModelOptions: []runtime.ModelOption{{ID: "claude-live"}}, ModelsSource: "live", AuthStatus: runtime.AuthStateLoggedIn}}
	}

	evCh, unsub := eng.Broker().Subscribe("*")
	defer unsub()

	const n = 12
	var wg sync.WaitGroup
	t0 := time.Now()
	for i := 0; i < n; i++ {
		wg.Add(1)
		url := "/api/v1/harnesses"
		if i%2 == 1 {
			url = "/api/v1/harnesses?refresh=1"
		}
		go func(u string) {
			defer wg.Done()
			rec := httptest.NewRecorder()
			srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, u, nil))
			if rec.Code != http.StatusOK {
				t.Errorf("GET %s status=%d", u, rec.Code)
			}
		}(url)
	}
	wg.Wait()
	if dur := time.Since(t0); dur >= 3*time.Second {
		t.Fatalf("%d concurrent requests blocked for %v", n, dur)
	}
	<-started
	if got := detectCalls.Load(); got != 1 {
		t.Fatalf("singleflight triggered %d probes across %d requests, want 1", got, n)
	}

	close(release)
	select {
	case ev := <-evCh:
		if ev.Type != "agents_changed" {
			t.Fatalf("expected agents_changed broadcast, got %q", ev.Type)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for agents_changed broadcast")
	}

	warm, _ := fetchHarnessesHTTP(t, srv, "/api/v1/harnesses")
	if len(warm) != 1 || warm[0].Version != "v9.9.9" || warm[0].ModelsSource != "live" || detectCalls.Load() != 1 {
		t.Fatalf("warm cache mismatch (calls=%d): %+v", detectCalls.Load(), warm)
	}
}

// serial: mutates process PATH/HOME via newIsolatedHarnessServer
func TestHarnessesAllBuiltinSpecsAuthAndModelsComplete(t *testing.T) {
	srv, _, _, _ := newIsolatedHarnessServer(t)
	defer srv.Close()

	specs := runtime.BuiltinSpecs()
	if len(specs) < 10 {
		t.Fatalf("expected >=10 builtin specs, got %d", len(specs))
	}
	srv.harnessState.detectFn = func(context.Context) []runtime.DetectedHarness {
		out := make([]runtime.DetectedHarness, len(specs))
		for i, sp := range specs {
			modelID := sp.ID + "-live-model"
			out[i] = runtime.DetectedHarness{
				ID: sp.ID, Label: sp.Label, Binary: sp.Binary, Installed: true, Version: "v1.0.0",
				Models: []string{modelID}, ModelOptions: []runtime.ModelOption{{ID: modelID, Label: modelID}},
				ModelsSource: "live", AuthStatus: runtime.AuthStateLoggedIn,
			}
		}
		return out
	}

	// Cold request returns complete skeleton for all builtin specs; after background probe, cache has all live auth+models.
	cold, _ := fetchHarnessesHTTP(t, srv, "/api/v1/harnesses")
	if len(cold) < len(specs) {
		t.Fatalf("cold skeleton count=%d, want >=%d", len(cold), len(specs))
	}
	srv.lifecycle.bgWG.Wait()

	warm, _ := fetchHarnessesHTTP(t, srv, "/api/v1/harnesses")
	byID := make(map[string]runtime.DetectedHarness, len(warm))
	for _, h := range warm {
		byID[h.ID] = h
	}
	for _, sp := range specs {
		h, ok := byID[sp.ID]
		if !ok || !h.Installed || h.AuthStatus != runtime.AuthStateLoggedIn || h.ModelsSource != "live" || len(h.ModelOptions) == 0 {
			t.Fatalf("builtin CLI %q incomplete after probe: %+v", sp.ID, h)
		}
	}
}
