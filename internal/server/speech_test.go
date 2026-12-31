package server

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/plugins"
)

func TestSpeechHelperProcess(t *testing.T) {
	if os.Getenv("GO_WANT_SPEECH_HELPER") != "1" {
		return
	}
	_, _ = io.Copy(io.Discard, os.Stdin)
	os.Exit(0)
}

func TestSpeechManifestValidation(t *testing.T) {
	t.Parallel()
	noSvc := plugins.Manifest{
		SchemaVersion: plugins.ExtensionSchemaVer, ID: "voice-test", Name: "Voice", Kind: "extension",
		Speech: &plugins.SpeechSpec{},
	}
	if err := noSvc.Validate(); err == nil {
		t.Fatal("expected error when speech lacks service")
	}
	withSvc := noSvc
	withSvc.Service = &plugins.ServiceSpec{Command: []string{"echo", "ok"}}
	if err := withSvc.Validate(); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if withSvc.Speech.MaxAudioBytes != plugins.DefaultSpeechMaxAudioBytes || withSvc.Speech.MaxDurationSeconds != plugins.DefaultSpeechMaxDurationSeconds {
		t.Fatalf("expected defaults, got %+v", withSvc.Speech)
	}
}

func TestSpeechRoutesProxyAndLimits(t *testing.T) {
	var seenAuth, seenCT string
	var seenBody []byte
	daemon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenAuth = r.Header.Get("Authorization")
		seenCT = r.Header.Get("Content-Type")
		seenBody, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/status":
			_, _ = w.Write([]byte(`{"state":"ready","pluginId":"voice-input","providerLabel":"本地 · SenseVoice","maxAudioBytes":8388608,"maxDurationSeconds":120}`))
		case "/transcribe":
			_, _ = w.Write([]byte(`{"text":"你好世界","audioSeconds":1.2,"inferenceSeconds":0.2}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer daemon.Close()

	u, _ := url.Parse(daemon.URL)
	port, _ := strconv.Atoi(u.Port())

	s, pm, _ := newPluginTestServer(t)
	h := s.Handler()

	// 1. No speech plugin -> plugin_missing
	var st map[string]any
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/speech/status", nil), http.StatusOK, &st)
	if st["state"] != "plugin_missing" {
		t.Fatalf("want plugin_missing, got %v", st)
	}

	// 2. Install & enable fake speech plugin pointing to daemon loopback port
	srcDir := filepath.Join(t.TempDir(), "voice-input")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		t.Fatal(err)
	}
	cmdJSON, _ := json.Marshal([]string{os.Args[0], "-test.run=TestSpeechHelperProcess"})
	manifest := fmt.Sprintf(`{"schemaVersion":2,"id":"voice-input","version":"0.1.0","name":"Voice","kind":"extension","service":{"command":%s,"env":{"GO_WANT_SPEECH_HELPER":"1"}},"speech":{"maxAudioBytes":1024,"maxDurationSeconds":60}}`, string(cmdJSON))
	if err := os.WriteFile(filepath.Join(srcDir, "clowder-plugin.json"), []byte(manifest), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := pm.Install(context.Background(), plugins.InstallRequest{Source: srcDir}); err != nil {
		t.Fatal(err)
	}

	active, miss := pm.ActiveSpeechPlugin()
	if miss != "" {
		t.Fatalf("expected active speech plugin, got miss=%q", miss)
	}
	if err := os.MkdirAll(active.StateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	ep := fmt.Sprintf(`{"port":%d,"token":"secret-tok","pid":1}`, port)
	if err := os.WriteFile(filepath.Join(active.StateDir, "endpoint.json"), []byte(ep), 0o600); err != nil {
		t.Fatal(err)
	}

	// 3. Stale endpoint.json is rejected while service is not running
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/speech/status", nil), http.StatusOK, &st)
	if st["state"] != "error" || seenAuth != "" {
		t.Fatalf("expected stale endpoint rejection before service starts, got st=%v auth=%q", st, seenAuth)
	}

	// 4. Start managed helper service and wait until running
	pm.StartServices(plugins.ServiceRuntimeEnv{})
	t.Cleanup(pm.StopServices)
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if a, m := pm.ActiveSpeechPlugin(); m == "" && a.ServiceRunning {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}

	// 5. Status proxies with Bearer token once running
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/speech/status", nil), http.StatusOK, &st)
	if st["state"] != "ready" || seenAuth != "Bearer secret-tok" {
		t.Fatalf("status=%v auth=%q", st, seenAuth)
	}

	// 6. Transcribe enforces maxAudioBytes (1024)
	reqTooBig := httptest.NewRequest(http.MethodPost, "/api/v1/speech/transcribe", strings.NewReader(strings.Repeat("a", 1025)))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, reqTooBig)
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("want 413, got %d: %s", rec.Code, rec.Body.String())
	}

	// 7. Transcribe forwards raw audio/wav
	reqOK := httptest.NewRequest(http.MethodPost, "/api/v1/speech/transcribe", strings.NewReader("RIFFtest"))
	reqOK.Header.Set("Content-Type", "audio/wav")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, reqOK)
	if rec.Code != http.StatusOK || seenCT != "audio/wav" || string(seenBody) != "RIFFtest" {
		t.Fatalf("code=%d ct=%q body=%q resp=%s", rec.Code, seenCT, string(seenBody), rec.Body.String())
	}
}
