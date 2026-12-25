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

	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/updater"
)

func newUpdateTestServer(t *testing.T) *Server {
	t.Helper()
	srv, _, _, _ := newTestServer(t)
	return srv
}

func TestServerUpdateEndpointsCheckAndApply(t *testing.T) {
	assetName := updater.ReleaseAssetName("v0.15.0", goruntime.GOOS, goruntime.GOARCH)
	ghStub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/test/clowder/releases/latest":
			_ = json.NewEncoder(w).Encode(updater.Release{
				TagName: "v0.15.0", Name: "Clowder AI v0.15.0",
				HTMLURL: "https://github.com/test/clowder/releases/tag/v0.15.0",
				Body:    "### 新功能\n- 底部弹出发现新版本提示与更新内容预览", PublishedAt: "2026-12-15T06:00:00Z",
				Assets: []updater.Asset{
					{Name: assetName, BrowserDownloadURL: "http://example.invalid/" + assetName},
					{Name: "checksums.txt", BrowserDownloadURL: "http://example.invalid/checksums.txt"},
				},
			})
		case "/repos/test/clowder/releases":
			_ = json.NewEncoder(w).Encode([]updater.Release{
				{TagName: "v0.15.0", Name: "Clowder AI v0.15.0", Body: "- 自动更新 UI", PublishedAt: "2026-12-15T06:00:00Z"},
				{TagName: "v0.14.2", Name: "Clowder AI v0.14.2", Body: "- 修复热交接排空问题", PublishedAt: "2026-12-14T12:00:00Z"},
				{TagName: "v0.14.1", Name: "Clowder AI v0.14.1", Body: "- 旧版本"},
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
	h := s.Handler()

	// 1. Initial status
	var st updater.UpdateStatus
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/update/status", nil), http.StatusOK, &st)
	if st.CurrentVersion != "v0.14.1" || st.RuntimeKind != "server" || st.Available {
		t.Fatalf("unexpected initial status: %+v", st)
	}

	// 2. Check for update -> collects v0.15.0 and v0.14.2 (excludes v0.14.1)
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/update/check", nil), http.StatusOK, &st)
	if !st.Available || !st.CanSelfUpdate || st.LatestVersion != "v0.15.0" || st.State != updater.UpdateStateAvailable ||
		len(st.Releases) != 2 || st.Releases[0].Tag != "v0.15.0" || st.Releases[1].Tag != "v0.14.2" {
		t.Fatalf("unexpected checked status: %+v", st)
	}

	// 3. Apply update -> invokes applyCLIFn and handoverFn
	if rec := doReq(t, h, http.MethodPost, "/api/v1/update/apply", nil); rec.Code != http.StatusAccepted {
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
		if r.URL.Path != "/repos/test/clowder/releases/latest" {
			http.NotFound(w, r)
			return
		}
		_ = json.NewEncoder(w).Encode(updater.Release{
			TagName: "v0.15.0", HTMLURL: "https://github.com/test/clowder/releases/tag/v0.15.0",
			Assets: []updater.Asset{
				{Name: assetName, BrowserDownloadURL: "http://example.invalid/" + assetName},
				{Name: "checksums.txt", BrowserDownloadURL: "http://example.invalid/checksums.txt"},
			},
		})
	}))
	defer ghStub.Close()

	t.Setenv("CLOWDER_UPDATE_REPO", "test/clowder")
	t.Setenv("CLOWDER_UPDATE_API_BASE", ghStub.URL)

	s := newUpdateTestServer(t)
	s.SetVersion("dev")
	h := s.Handler()

	var st updater.UpdateStatus
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/update/check", nil), http.StatusOK, &st)
	if !st.Available || st.CanSelfUpdate || st.UnsupportedReason == "" {
		t.Fatalf("expected available=true canSelfUpdate=false for dev build, got %+v", st)
	}
	if rec := doReq(t, h, http.MethodPost, "/api/v1/update/apply", nil); rec.Code != http.StatusConflict {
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
	h := s.Handler()

	request := func(method, path, body string, code int) string {
		t.Helper()
		rec := doReq(t, h, method, "/api/v1/update/"+path, body)
		if rec.Code != code {
			t.Fatalf("%s %s: %d %s", method, path, rec.Code, rec.Body.String())
		}
		return strings.TrimSpace(rec.Body.String())
	}
	if got := request(http.MethodGet, "auto-check", "", 200); got != `{"enabled":true}` {
		t.Fatal(got)
	}
	request(http.MethodPut, "auto-check", `{"enabled":false}`, 200)
	for _, invalid := range []string{`{}`, `{"enabled":null}`, `{"enabled":"true"}`} {
		request(http.MethodPut, "auto-check", invalid, 400)
	}
	if got := request(http.MethodGet, "auto-check", "", 200); got != `{"enabled":false}` {
		t.Fatal(got)
	}
	request(http.MethodPost, "check?automatic=1", "", 200)
	if calls.Load() != 0 {
		t.Fatal("disabled background check contacted GitHub")
	}
	request(http.MethodPost, "check", "", 200)
	if calls.Load() != 1 {
		t.Fatal("manual check blocked")
	}
	request(http.MethodPut, "auto-check", `{"enabled":true}`, 200)
	request(http.MethodPost, "check?automatic=1", "", 200)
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
				TagName: "v2.0.17", Name: "Clowder AI v2.0.17",
				HTMLURL: "https://github.com/test/clowder/releases/tag/v2.0.17",
			})
		case "/repos/test/clowder/releases":
			_ = json.NewEncoder(w).Encode([]updater.Release{
				{
					TagName: "v2.1.0-beta.2", Name: "Clowder AI v2.1.0-beta.2",
					HTMLURL: "https://github.com/test/clowder/releases/tag/v2.1.0-beta.2",
					Body:    "### 新功能\n- Beta 协作功能", Prerelease: true,
					Assets: []updater.Asset{
						{Name: assetBeta, BrowserDownloadURL: "http://example.invalid/" + assetBeta},
						{Name: "checksums.txt", BrowserDownloadURL: "http://example.invalid/checksums.txt"},
					},
				},
				{TagName: "v2.0.17", Name: "Clowder AI v2.0.17"},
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
	h := s.Handler()

	// Default channel is stable; invalid channel inputs return 400.
	if rec := doReq(t, h, http.MethodGet, "/api/v1/update/channel", nil); rec.Code != http.StatusOK || strings.TrimSpace(rec.Body.String()) != `{"channel":"stable"}` {
		t.Fatalf("default channel=%d %s", rec.Code, rec.Body.String())
	}
	for _, invalid := range []string{`{}`, `{"channel":""}`, `{"channel":"nightly"}`, `{"channel":123}`} {
		if rec := doReq(t, h, http.MethodPut, "/api/v1/update/channel", invalid); rec.Code != http.StatusBadRequest {
			t.Fatalf("PUT channel %s: got %d want 400", invalid, rec.Code)
		}
	}

	// On stable, v2.0.17 is up to date (ignores beta).
	var st updater.UpdateStatus
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/update/check", nil), http.StatusOK, &st)
	if st.Available || st.Channel != updater.ChannelStable || st.LatestVersion != "v2.0.17" {
		t.Fatalf("unexpected stable check status: %+v", st)
	}

	// Switch to beta -> discovers v2.1.0-beta.2.
	if rec := doReq(t, h, http.MethodPut, "/api/v1/update/channel", `{"channel":"beta"}`); rec.Code != http.StatusOK || strings.TrimSpace(rec.Body.String()) != `{"channel":"beta"}` {
		t.Fatalf("set beta=%d %s", rec.Code, rec.Body.String())
	}
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/update/check", nil), http.StatusOK, &st)
	if !st.Available || !st.LatestPrerelease || st.Channel != updater.ChannelBeta || st.LatestVersion != "v2.1.0-beta.2" {
		t.Fatalf("unexpected beta check status: %+v", st)
	}

	// Switch back to stable -> clears stale beta availability & avoids forced downgrade from v2.1.0-beta.2.
	if rec := doReq(t, h, http.MethodPut, "/api/v1/update/channel", `{"channel":"stable"}`); rec.Code != http.StatusOK {
		t.Fatalf("set stable=%d", rec.Code)
	}
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/update/status", nil), http.StatusOK, &st)
	if st.Available || st.Channel != updater.ChannelStable {
		t.Fatalf("switching channel should reset stale availability: %+v", st)
	}
	s.SetVersion("v2.1.0-beta.2")
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/update/check", nil), http.StatusOK, &st)
	if st.Available || st.State != updater.UpdateStateUpToDate {
		t.Fatalf("expected natural convergence (no downgrade), got %+v", st)
	}

	// BuildDate propagates through update status and strips placeholder "unknown".
	s.SetBuildDate("unknown")
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/update/status", nil), http.StatusOK, &st)
	if st.BuildDate != "" {
		t.Fatalf("expected placeholder buildDate omitted, got %q", st.BuildDate)
	}
	s.SetBuildDate("2026-12-01T00:00:00Z")
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/update/status", nil), http.StatusOK, &st)
	if st.BuildDate != "2026-12-01T00:00:00Z" {
		t.Fatalf("expected buildDate propagated, got %q", st.BuildDate)
	}
}

func TestUpdateChangelogEndpoint(t *testing.T) {
	t.Parallel()
	s := newUpdateTestServer(t)
	s.SetVersion("v2.0.26")
	h := s.Handler()

	rec := doReq(t, h, http.MethodGet, "/api/v1/update/changelog?limit=3", nil)
	if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("expected Cache-Control: no-store, got %q", cc)
	}
	var res updater.ChangelogResponse
	mustJSON(t, rec, http.StatusOK, &res)
	if res.CurrentVersion != "2.0.26" || res.ToVersion != "2.0.26" ||
		res.DisplayedReleases != 3 || res.TotalReleases < 3 ||
		res.Releases[0].Version != "2.0.26" || len(res.Releases[0].Items) == 0 {
		t.Fatalf("unexpected changelog response: %+v", res)
	}

	var rangeRes updater.ChangelogResponse
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/update/changelog?from=2.0.24&to=2.0.26", nil), http.StatusOK, &rangeRes)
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
  "schemaVersion": 2, "id": "custom-upd", "version": "1.0.0", "name": "Custom Updater", "kind": "extension",
  "host": {
    "appUpdate": {
      "provider": "CustomForge", "sourceName": "自定义源", "releaseUrl": "https://forge.example.com/download",
      "auth": { "loginUrl": "https://forge.example.com/login", "label": "登录自定义源" }
    }
  },
  "hook": { "command": ["node", "hook.js"], "actions": ["app_update_check", "app_update_download"] }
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
	if snap.State != updater.UpdateStateAuthRequired || !snap.AuthRequired || !snap.Available ||
		snap.Error != "" || snap.AuthHint != "登录状态已过期，请重新登录后继续更新" || snap.AuthLabel != "登录自定义源" {
		t.Fatalf("unexpected auth_required snapshot: %+v", snap)
	}
}
