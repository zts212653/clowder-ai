package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"github.com/meow-club/clowder-ai-air/internal/updater"
)

func newUpdateTestServer(t *testing.T) *Server {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	t.Cleanup(func() { _ = srv.Close() })
	return srv
}

func TestServerUpdateEndpointsCheckAndApply(t *testing.T) {
	assetName := updater.ReleaseAssetName("v0.15.0", goruntime.GOOS, goruntime.GOARCH)
	ghStub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/test/clowder/releases/latest":
			_ = json.NewEncoder(w).Encode(updater.Release{
				TagName:     "v0.15.0",
				Name:        "Clowder AI v0.15.0",
				HTMLURL:     "https://github.com/test/clowder/releases/tag/v0.15.0",
				Body:        "### 新功能\n- 底部弹出发现新版本提示与更新内容预览",
				PublishedAt: "2026-12-15T06:00:00Z",
				Assets: []updater.Asset{
					{Name: assetName, BrowserDownloadURL: "http://example.invalid/" + assetName},
					{Name: "checksums.txt", BrowserDownloadURL: "http://example.invalid/checksums.txt"},
				},
			})
		case "/repos/test/clowder/releases":
			_ = json.NewEncoder(w).Encode([]updater.Release{
				{
					TagName:     "v0.15.0",
					Name:        "Clowder AI v0.15.0",
					Body:        "- 自动更新 UI",
					PublishedAt: "2026-12-15T06:00:00Z",
				},
				{
					TagName:     "v0.14.2",
					Name:        "Clowder AI v0.14.2",
					Body:        "- 修复热交接排空问题",
					PublishedAt: "2026-12-14T12:00:00Z",
				},
				{
					TagName: "v0.14.1",
					Name:    "Clowder AI v0.14.1",
					Body:    "- 旧版本",
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer ghStub.Close()

	t.Setenv("CLOWDER_UPDATE_REPO", "test/clowder")
	t.Setenv("CLOWDER_UPDATE_API_BASE", ghStub.URL)

	s := newUpdateTestServer(t)
	s.SetVersion("v0.14.1")
	mgr := s.ensureUpdateMgr()
	fakeExe := filepath.Join(t.TempDir(), "clowder")
	if err := os.WriteFile(fakeExe, []byte("old"), 0o755); err != nil {
		t.Fatal(err)
	}
	mgr.exePathFn = func() (string, error) { return fakeExe, nil }
	mgr.detectDesktopFn = func() (*updater.DesktopInstall, bool) { return nil, false }

	applyCalled := make(chan updater.CLIReleaseOptions, 1)
	mgr.applyCLIFn = func(opts updater.CLIReleaseOptions) (string, bool, error) {
		applyCalled <- opts
		return "v0.15.0", false, nil
	}

	handoverCalled := make(chan HandoverRequest, 1)
	s.SetHandoverHandler(func(_ context.Context, req HandoverRequest) (HandoverResult, error) {
		handoverCalled <- req
		return HandoverResult{Status: "ok", NewVersion: "v0.15.0"}, nil
	})

	// 1. Initial status
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/update/status", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/update/status code=%d body=%s", rec.Code, rec.Body.String())
	}
	var st updater.UpdateStatus
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatal(err)
	}
	if st.CurrentVersion != "v0.14.1" || st.RuntimeKind != "server" || st.Available {
		t.Fatalf("unexpected initial status: %+v", st)
	}

	// 2. Check for update -> collects v0.15.0 and v0.14.2 (excludes v0.14.1)
	rec = httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/update/check", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /api/v1/update/check code=%d body=%s", rec.Code, rec.Body.String())
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatal(err)
	}
	if !st.Available || !st.CanSelfUpdate || st.LatestVersion != "v0.15.0" || st.State != updater.UpdateStateAvailable {
		t.Fatalf("unexpected checked status: %+v", st)
	}
	if len(st.Releases) != 2 || st.Releases[0].Tag != "v0.15.0" || st.Releases[1].Tag != "v0.14.2" {
		t.Fatalf("expected 2 intermediate releases (v0.15.0, v0.14.2), got %+v", st.Releases)
	}

	// 3. Apply update -> invokes applyCLIFn and handoverFn
	rec = httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/update/apply", nil))
	if rec.Code != http.StatusAccepted {
		t.Fatalf("POST /api/v1/update/apply code=%d body=%s", rec.Code, rec.Body.String())
	}

	select {
	case opts := <-applyCalled:
		if opts.TargetBin != fakeExe || opts.TargetVersion != "v0.15.0" {
			t.Fatalf("unexpected apply opts: %+v", opts)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for applyCLIFn")
	}

	select {
	case ho := <-handoverCalled:
		if ho.ExePath != fakeExe {
			t.Fatalf("unexpected handover exe: %+v", ho)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for handoverFn")
	}
}

func TestServerUpdateRejectsDevSelfUpdate(t *testing.T) {
	assetName := updater.ReleaseAssetName("v0.15.0", goruntime.GOOS, goruntime.GOARCH)
	ghStub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/test/clowder/releases/latest":
			_ = json.NewEncoder(w).Encode(updater.Release{
				TagName: "v0.15.0",
				HTMLURL: "https://github.com/test/clowder/releases/tag/v0.15.0",
				Assets: []updater.Asset{
					{Name: assetName, BrowserDownloadURL: "http://example.invalid/" + assetName},
					{Name: "checksums.txt", BrowserDownloadURL: "http://example.invalid/checksums.txt"},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer ghStub.Close()

	t.Setenv("CLOWDER_UPDATE_REPO", "test/clowder")
	t.Setenv("CLOWDER_UPDATE_API_BASE", ghStub.URL)

	s := newUpdateTestServer(t)
	s.SetVersion("dev")

	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/update/check", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("check status code=%d", rec.Code)
	}
	var st updater.UpdateStatus
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatal(err)
	}
	if !st.Available || st.CanSelfUpdate || st.UnsupportedReason == "" {
		t.Fatalf("expected available=true canSelfUpdate=false for dev build, got %+v", st)
	}

	rec = httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/update/apply", nil))
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 for dev self-update apply, got %d", rec.Code)
	}
}

func TestUpdateAutoCheck(t *testing.T) {
	var calls atomic.Int32
	gh := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		_, _ = w.Write([]byte(`{"tag_name":"v2.0.0"}`))
	}))
	defer gh.Close()
	t.Setenv("CLOWDER_UPDATE_API_BASE", gh.URL)
	s := newUpdateTestServer(t)
	s.SetVersion("v2.0.0")
	request := func(method, path, body string, code int) string {
		t.Helper()
		rec := httptest.NewRecorder()
		s.Handler().ServeHTTP(rec, httptest.NewRequest(method, "/api/v1/update/"+path, strings.NewReader(body)))
		if rec.Code != code {
			t.Fatalf("%s %s: %d %s", method, path, rec.Code, rec.Body.String())
		}
		return strings.TrimSpace(rec.Body.String())
	}
	if got := request("GET", "auto-check", "", 200); got != `{"enabled":true}` {
		t.Fatal(got)
	}
	request("PUT", "auto-check", `{"enabled":false}`, 200)
	for _, invalid := range []string{`{}`, `{"enabled":null}`, `{"enabled":"true"}`} {
		request("PUT", "auto-check", invalid, 400)
	}
	if got := request("GET", "auto-check", "", 200); got != `{"enabled":false}` {
		t.Fatal(got)
	}
	request("POST", "check?automatic=1", "", 200)
	if calls.Load() != 0 {
		t.Fatal("disabled background check contacted GitHub")
	}
	request("POST", "check", "", 200)
	if calls.Load() != 1 {
		t.Fatal("manual check blocked")
	}
	request("PUT", "auto-check", `{"enabled":true}`, 200)
	request("POST", "check?automatic=1", "", 200)
	if calls.Load() != 2 {
		t.Fatal("background check did not resume")
	}
}

func TestUpdateChannelEndpointsAndSwitching(t *testing.T) {
	assetBeta := updater.ReleaseAssetName("v2.1.0-beta.2", goruntime.GOOS, goruntime.GOARCH)
	gh := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/test/clowder/releases/latest":
			_ = json.NewEncoder(w).Encode(updater.Release{
				TagName: "v2.0.17",
				Name:    "Clowder AI v2.0.17",
				HTMLURL: "https://github.com/test/clowder/releases/tag/v2.0.17",
			})
		case "/repos/test/clowder/releases":
			_ = json.NewEncoder(w).Encode([]updater.Release{
				{
					TagName:    "v2.1.0-beta.2",
					Name:       "Clowder AI v2.1.0-beta.2",
					HTMLURL:    "https://github.com/test/clowder/releases/tag/v2.1.0-beta.2",
					Body:       "### 新功能\n- Beta 协作功能",
					Prerelease: true,
					Assets: []updater.Asset{
						{Name: assetBeta, BrowserDownloadURL: "http://example.invalid/" + assetBeta},
						{Name: "checksums.txt", BrowserDownloadURL: "http://example.invalid/checksums.txt"},
					},
				},
				{
					TagName:    "v2.0.17",
					Name:       "Clowder AI v2.0.17",
					Prerelease: false,
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer gh.Close()

	t.Setenv("CLOWDER_UPDATE_REPO", "test/clowder")
	t.Setenv("CLOWDER_UPDATE_API_BASE", gh.URL)

	s := newUpdateTestServer(t)
	s.SetVersion("v2.0.17")

	request := func(method, path, body string, code int) string {
		t.Helper()
		rec := httptest.NewRecorder()
		s.Handler().ServeHTTP(rec, httptest.NewRequest(method, "/api/v1/update/"+path, strings.NewReader(body)))
		if rec.Code != code {
			t.Fatalf("%s %s: %d %s", method, path, rec.Code, rec.Body.String())
		}
		return strings.TrimSpace(rec.Body.String())
	}

	// Default channel is stable.
	if got := request("GET", "channel", "", 200); got != `{"channel":"stable"}` {
		t.Fatalf("default channel=%s", got)
	}
	for _, invalid := range []string{`{}`, `{"channel":""}`, `{"channel":"nightly"}`, `{"channel":123}`} {
		request("PUT", "channel", invalid, 400)
	}

	// On stable, v2.0.17 is up to date (ignores v2.1.0-beta.2).
	var st updater.UpdateStatus
	if err := json.Unmarshal([]byte(request("POST", "check", "", 200)), &st); err != nil {
		t.Fatal(err)
	}
	if st.Available || st.Channel != updater.ChannelStable || st.LatestVersion != "v2.0.17" {
		t.Fatalf("unexpected stable check status: %+v", st)
	}

	// Switch to beta -> discovers v2.1.0-beta.2.
	if got := request("PUT", "channel", `{"channel":"beta"}`, 200); got != `{"channel":"beta"}` {
		t.Fatalf("set beta=%s", got)
	}
	if err := json.Unmarshal([]byte(request("POST", "check", "", 200)), &st); err != nil {
		t.Fatal(err)
	}
	if !st.Available || !st.LatestPrerelease || st.Channel != updater.ChannelBeta || st.LatestVersion != "v2.1.0-beta.2" {
		t.Fatalf("unexpected beta check status: %+v", st)
	}

	// Switch back to stable -> clears stale beta availability; if already running v2.1.0-beta.2,
	// checking stable stays up-to-date (no forced downgrade to v2.0.17).
	request("PUT", "channel", `{"channel":"stable"}`, 200)
	if err := json.Unmarshal([]byte(request("GET", "status", "", 200)), &st); err != nil {
		t.Fatal(err)
	}
	if st.Available || st.Channel != updater.ChannelStable {
		t.Fatalf("switching channel should reset stale availability: %+v", st)
	}
	s.SetVersion("v2.1.0-beta.2")
	if err := json.Unmarshal([]byte(request("POST", "check", "", 200)), &st); err != nil {
		t.Fatal(err)
	}
	if st.Available || st.State != updater.UpdateStateUpToDate {
		t.Fatalf("expected natural convergence (no downgrade from v2.1.0-beta.2 to v2.0.17), got %+v", st)
	}

	// BuildDate propagates through update status and strips placeholder "unknown".
	s.SetBuildDate("unknown")
	if err := json.Unmarshal([]byte(request("GET", "status", "", 200)), &st); err != nil {
		t.Fatal(err)
	}
	if st.BuildDate != "" {
		t.Fatalf("expected placeholder buildDate to be omitted, got %q", st.BuildDate)
	}
	s.SetBuildDate("2026-12-01T00:00:00Z")
	if err := json.Unmarshal([]byte(request("GET", "status", "", 200)), &st); err != nil {
		t.Fatal(err)
	}
	if st.BuildDate != "2026-12-01T00:00:00Z" {
		t.Fatalf("expected buildDate propagated, got %q", st.BuildDate)
	}
}

func TestUpdateChangelogEndpoint(t *testing.T) {
	t.Parallel()
	s := newUpdateTestServer(t)
	s.SetVersion("v2.0.26")

	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/update/changelog?limit=3", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/update/changelog code=%d body=%s", rec.Code, rec.Body.String())
	}
	if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("expected Cache-Control: no-store, got %q", cc)
	}
	var res updater.ChangelogResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
		t.Fatal(err)
	}
	if res.CurrentVersion != "2.0.26" || res.ToVersion != "2.0.26" {
		t.Fatalf("unexpected versions: %+v", res)
	}
	if res.DisplayedReleases != 3 || res.TotalReleases < 3 {
		t.Fatalf("expected 3 displayed releases, got %+v", res)
	}
	if res.Releases[0].Version != "2.0.26" || len(res.Releases[0].Items) == 0 {
		t.Fatalf("expected first release to be 2.0.26 with structured items, got %+v", res.Releases[0])
	}

	// Range filter returns strictly newer versions up to `to`.
	recRange := httptest.NewRecorder()
	s.Handler().ServeHTTP(recRange, httptest.NewRequest(http.MethodGet, "/api/v1/update/changelog?from=2.0.24&to=2.0.26", nil))
	if recRange.Code != http.StatusOK {
		t.Fatalf("range query code=%d body=%s", recRange.Code, recRange.Body.String())
	}
	var rangeRes updater.ChangelogResponse
	if err := json.Unmarshal(recRange.Body.Bytes(), &rangeRes); err != nil {
		t.Fatal(err)
	}
	if rangeRes.DisplayedReleases != 2 || rangeRes.RangeEnd != "2.0.26" || rangeRes.RangeStart != "2.0.25" {
		t.Fatalf("expected [2.0.26, 2.0.25], got %+v", rangeRes)
	}
}

func TestServerSelfUpdateDownloadAuthRequiredTransitionsToAuthState(t *testing.T) {
	t.Parallel()
	s := newUpdateTestServer(t)
	pluginsDir := filepath.Join(t.TempDir(), "plugins")
	pluginDir := filepath.Join(pluginsDir, "custom-upd")
	if err := os.MkdirAll(pluginDir, 0o755); err != nil {
		t.Fatal(err)
	}
	manifest := `{
  "schemaVersion": 2,
  "id": "custom-upd",
  "version": "1.0.0",
  "name": "Custom Updater",
  "kind": "extension",
  "host": {
    "appUpdate": {
      "provider": "CustomForge",
      "sourceName": "自定义源",
      "releaseUrl": "https://forge.example.com/download",
      "auth": {
        "loginUrl": "https://forge.example.com/login",
        "label": "登录自定义源"
      }
    }
  },
  "hook": {
    "command": ["node", "hook.js"],
    "actions": ["app_update_check", "app_update_download"]
  }
}`
	if err := os.WriteFile(filepath.Join(pluginDir, "clowder-plugin.json"), []byte(manifest), 0o644); err != nil {
		t.Fatal(err)
	}
	pm := plugins.NewManager(pluginsDir, nil)
	pm.Reload()
	s.SetPluginsManager(pm)

	mgr := s.ensureUpdateMgr()
	mgr.mu.Lock()
	mgr.busy = true
	mgr.status.Available = true
	mgr.status.LatestVersion = "v2.5.0"
	mgr.status.CanSelfUpdate = true
	mgr.status.State = updater.UpdateStateDownloading
	mgr.applyCLIFn = func(_ updater.CLIReleaseOptions) (string, bool, error) {
		return "", false, fmt.Errorf("download archive: %w", &plugins.ErrAppUpdateAuthRequired{
			Message: "登录状态已过期，请重新登录后继续更新",
		})
	}
	mgr.mu.Unlock()

	s.runServerSelfUpdate(mgr, filepath.Join(t.TempDir(), "clowder"), "v2.4.0", "v2.5.0")

	snap := mgr.snapshot()
	if snap.State != updater.UpdateStateAuthRequired || !snap.AuthRequired || !snap.Available {
		t.Fatalf("expected auth_required preserving available=true, got %+v", snap)
	}
	if snap.Error != "" || snap.AuthHint != "登录状态已过期，请重新登录后继续更新" {
		t.Fatalf("unexpected error/hint: err=%q hint=%q", snap.Error, snap.AuthHint)
	}
	if snap.AuthLabel != "登录自定义源" {
		t.Fatalf("unexpected authLabel: %q", snap.AuthLabel)
	}
}
