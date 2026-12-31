package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/updater"
)

func TestNormalizeAuthBrowserRequestAndHelpers(t *testing.T) {
	t.Parallel()
	req, origin, host, err := normalizeAuthBrowserRequest(authBrowserRequest{
		LoginURL:        "https://forge.example.com/project/download",
		StorageKeys:     []string{"token", " token "},
		ReadyStorageKey: "token",
	})
	if err != nil {
		t.Fatalf("normalizeAuthBrowserRequest: %v", err)
	}
	if origin != "https://forge.example.com" || host != "forge.example.com" {
		t.Fatalf("unexpected origin=%q host=%q", origin, host)
	}
	if req.CookieURL != "https://forge.example.com/" {
		t.Fatalf("expected default cookieURL, got %q", req.CookieURL)
	}
	js := buildAuthProbeJS(origin, req.StorageKeys, req.ReadyStorageKey)
	if !strings.Contains(js, "https://forge.example.com") || !strings.Contains(js, `"token"`) || !strings.Contains(js, `readyState === "complete"`) {
		t.Fatalf("unexpected probe js: %s", js)
	}
	if !cookieMatchesHost(".example.com", "forge.example.com") || !cookieMatchesHost("forge.example.com", "forge.example.com") {
		t.Fatal("expected cookieMatchesHost to match domain and parent domain")
	}
	if cookieMatchesHost("evil-example.com", "forge.example.com") {
		t.Fatal("expected cookieMatchesHost to reject unrelated domain")
	}
	if !hasRequiredAuthCookie([]plugins.AppUpdateCookie{{Name: "sid", Value: "v"}}, "SID") {
		t.Fatal("expected case-insensitive cookie name match")
	}
	if hasRequiredAuthCookie([]plugins.AppUpdateCookie{{Name: "other", Value: "v"}}, "sid") {
		t.Fatal("expected missing required cookie to return false")
	}
}

func TestDesktopUpdaterPluginAuthRequiredAndInteractiveCapture(t *testing.T) {
	t.Parallel()
	nodePath := findNodeForDesktopTest(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/update/channel":
			_ = json.NewEncoder(w).Encode(map[string]string{"channel": "stable"})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	pluginsDir := filepath.Join(t.TempDir(), "plugins")
	pluginDir := filepath.Join(pluginsDir, "custom-upd")
	if err := os.MkdirAll(pluginDir, 0o755); err != nil {
		t.Fatal(err)
	}
	hookScript := `
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", c => raw += c);
process.stdin.on("end", () => {
  const req = JSON.parse(raw || "{}");
  const creds = (req.payload && req.payload.credentials) || {};
  if (!creds.storage || !creds.storage.token) {
    process.stdout.write(JSON.stringify({ ok: true, result: { authRequired: true, authMessage: "请登录内网" } }));
    return;
  }
  process.stdout.write(JSON.stringify({
    ok: true,
    result: {
      release: {
        id: "1",
        tag_name: "v2.99.0",
        name: "v2.99.0",
        body: "new notes",
        assets: []
      }
    }
  }));
});
`
	if err := os.WriteFile(filepath.Join(pluginDir, "hook.js"), []byte(hookScript), 0o644); err != nil {
		t.Fatal(err)
	}
	prov := plugins.ActiveAppUpdateProvider{
		PluginID:   "custom-upd",
		PluginDir:  pluginDir,
		PluginsDir: pluginsDir,
		Spec: plugins.HostAppUpdateSpec{
			Provider:   "CustomForge",
			SourceName: "内网发布源",
			ReleaseURL: "https://forge.example.com/download",
			Auth: &plugins.HostAppUpdateAuthSpec{
				LoginURL:        "https://forge.example.com/download",
				StorageKeys:     []string{"token"},
				ReadyStorageKey: "token",
				Label:           "登录内网检查更新",
			},
		},
		Hook: &plugins.HookSpec{
			Command:        []string{nodePath, "hook.js"},
			TimeoutSeconds: 10,
			Actions:        []string{"app_update_check", "app_update_download"},
		},
	}

	u := newDesktopUpdater(nil, nil, srv.URL, true, nil, nil, nil, "v2.0.0")
	u.appUpdateProviderFn = func() (plugins.ActiveAppUpdateProvider, bool) { return prov, true }
	captureCalls := 0
	u.captureAuthFn = func(_ context.Context, _ plugins.ActiveAppUpdateProvider) (*plugins.AppUpdateAuthSession, error) {
		captureCalls++
		return &plugins.AppUpdateAuthSession{
			Cookies: []plugins.AppUpdateCookie{{Name: "sso", Value: "cookie-1"}},
			Storage: map[string]string{"token": "jwt-ok"},
		}, nil
	}

	// 1. Silent check should NOT pop browser; it should report auth_required cleanly.
	stSilent := u.CheckSync(false)
	if stSilent.State != updater.UpdateStateAuthRequired || !stSilent.AuthRequired || stSilent.AuthLabel != "登录内网检查更新" {
		t.Fatalf("unexpected silent status: %+v", stSilent)
	}
	if captureCalls != 0 {
		t.Fatalf("silent check must not launch interactive login, got %d calls", captureCalls)
	}

	// 2. Interactive check pops browser once, saves creds, and immediately finds v2.99.0.
	stInteractive := u.CheckSync(true)
	if captureCalls != 1 {
		t.Fatalf("expected 1 interactive capture call, got %d", captureCalls)
	}
	if stInteractive.State != updater.UpdateStateAvailable || !stInteractive.Available || stInteractive.LatestVersion != "v2.99.0" {
		t.Fatalf("unexpected interactive status: %+v", stInteractive)
	}
	if stInteractive.SourceName != "内网发布源" || stInteractive.AuthRequired {
		t.Fatalf("unexpected source metadata: %+v", stInteractive)
	}

	// 3. If login completes but retry check still returns authRequired, clear invalid session and surface actionable error.
	if err := prov.ClearAuthSession(); err != nil {
		t.Fatal(err)
	}
	u.captureAuthFn = func(_ context.Context, _ plugins.ActiveAppUpdateProvider) (*plugins.AppUpdateAuthSession, error) {
		return &plugins.AppUpdateAuthSession{
			Cookies: []plugins.AppUpdateCookie{{Name: "sso", Value: "incomplete-cookie"}},
		}, nil
	}
	stStillAuth := u.CheckSync(true)
	if stStillAuth.State != updater.UpdateStateAuthRequired || !stStillAuth.AuthRequired {
		t.Fatalf("expected auth_required state on post-login rejection, got %+v", stStillAuth)
	}
	if !strings.Contains(stStillAuth.Error, "请登录内网") {
		t.Fatalf("expected actionable post-login auth error, got %q", stStillAuth.Error)
	}
	if sess, _ := prov.LoadAuthSession(); sess != nil {
		t.Fatalf("expected rejected auth session cleared, got %+v", sess)
	}

	// 4. User cancelling login browser should keep auth_required cleanly without an error banner.
	u.captureAuthFn = func(_ context.Context, _ plugins.ActiveAppUpdateProvider) (*plugins.AppUpdateAuthSession, error) {
		return nil, errAuthBrowserCancelled
	}
	stCancelled := u.CheckSync(true)
	if stCancelled.State != updater.UpdateStateAuthRequired || !stCancelled.AuthRequired || stCancelled.Error != "" {
		t.Fatalf("expected clean auth_required without error on cancel, got %+v", stCancelled)
	}
}

func TestDesktopUpdaterDownloadAuthRequiredTransitionsCleanlyAndClearsSession(t *testing.T) {
	t.Parallel()
	nodePath := findNodeForDesktopTest(t)
	pluginsDir := filepath.Join(t.TempDir(), "plugins")
	pluginDir := filepath.Join(pluginsDir, "custom-upd")
	if err := os.MkdirAll(pluginDir, 0o755); err != nil {
		t.Fatal(err)
	}
	hookScript := `
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", c => raw += c);
process.stdin.on("end", () => {
  const req = JSON.parse(raw || "{}");
  if (req.action === "app_update_download") {
    process.stdout.write(JSON.stringify({
      ok: true,
      result: { authRequired: true, authMessage: "登录状态已过期，请重新登录后继续更新" }
    }));
    return;
  }
  process.stdout.write(JSON.stringify({ ok: false, error: "unexpected action" }));
});
`
	if err := os.WriteFile(filepath.Join(pluginDir, "hook.js"), []byte(hookScript), 0o644); err != nil {
		t.Fatal(err)
	}
	prov := plugins.ActiveAppUpdateProvider{
		PluginID:   "custom-upd",
		PluginDir:  pluginDir,
		PluginsDir: pluginsDir,
		Spec: plugins.HostAppUpdateSpec{
			Provider:   "CustomForge",
			SourceName: "发布源",
			ReleaseURL: "https://forge.example.com/download",
			Auth: &plugins.HostAppUpdateAuthSpec{
				LoginURL: "https://forge.example.com/login",
				Label:    "登录更新源",
			},
		},
		Hook: &plugins.HookSpec{
			Command:        []string{nodePath, "hook.js"},
			TimeoutSeconds: 10,
			Actions:        []string{"app_update_check", "app_update_download"},
		},
	}

	assetName := updater.DesktopAssetName("v2.99.0", runtime.GOOS, runtime.GOARCH)
	rel := &updater.Release{
		ID:      "rel-1",
		TagName: "v2.99.0",
		Assets:  []updater.Asset{{ID: "pkg-1", Name: assetName}},
	}
	install := &updater.DesktopInstall{
		Kind: updater.DesktopKindWinDir,
		Path: filepath.Join(t.TempDir(), "clowder-desktop.exe"),
	}

	seedAuth := func(t *testing.T) {
		t.Helper()
		if err := prov.SaveAuthSession(&plugins.AppUpdateAuthSession{
			Cookies: []plugins.AppUpdateCookie{{Name: "sid", Value: "expired"}},
		}); err != nil {
			t.Fatal(err)
		}
	}

	// Case 1: User cancels login browser during download -> clean auth_required state, stale creds cleared.
	seedAuth(t)
	uCancel := newDesktopUpdater(nil, nil, "http://127.0.0.1:0", false, nil, nil, nil, "v2.0.0")
	uCancel.appUpdateProviderFn = func() (plugins.ActiveAppUpdateProvider, bool) { return prov, true }
	uCancel.captureAuthFn = func(_ context.Context, _ plugins.ActiveAppUpdateProvider) (*plugins.AppUpdateAuthSession, error) {
		return nil, errAuthBrowserCancelled
	}
	uCancel.updateStatus(func(st *updater.UpdateStatus) {
		st.State = updater.UpdateStateAvailable
		st.Available = true
		st.LatestVersion = "v2.99.0"
		st.CanSelfUpdate = true
	})
	uCancel.performUpdate(rel, install)
	stCancel := uCancel.Status()
	if stCancel.State != updater.UpdateStateAuthRequired || !stCancel.AuthRequired || !stCancel.Available {
		t.Fatalf("expected auth_required preserving available=true after cancel, got %+v", stCancel)
	}
	if stCancel.Error != "" || stCancel.AuthHint != "登录状态已过期，请重新登录后继续更新" {
		t.Fatalf("unexpected error/hint after cancel: err=%q hint=%q", stCancel.Error, stCancel.AuthHint)
	}
	if sess, _ := prov.LoadAuthSession(); sess != nil {
		t.Fatalf("expected stale auth session cleared after cancel, got %+v", sess)
	}

	// Case 2: Re-auth still returns authRequired on retry -> clean auth_required state (no error loop), stale creds cleared.
	seedAuth(t)
	uRetryFail := newDesktopUpdater(nil, nil, "http://127.0.0.1:0", false, nil, nil, nil, "v2.0.0")
	uRetryFail.appUpdateProviderFn = func() (plugins.ActiveAppUpdateProvider, bool) { return prov, true }
	captureCalls := 0
	uRetryFail.captureAuthFn = func(_ context.Context, _ plugins.ActiveAppUpdateProvider) (*plugins.AppUpdateAuthSession, error) {
		captureCalls++
		return &plugins.AppUpdateAuthSession{
			Cookies: []plugins.AppUpdateCookie{{Name: "sid", Value: "still-bad"}},
		}, nil
	}
	uRetryFail.updateStatus(func(st *updater.UpdateStatus) {
		st.State = updater.UpdateStateAvailable
		st.Available = true
		st.LatestVersion = "v2.99.0"
		st.CanSelfUpdate = true
	})
	uRetryFail.performUpdate(rel, install)
	stRetry := uRetryFail.Status()
	if captureCalls != 1 {
		t.Fatalf("expected 1 interactive capture attempt, got %d", captureCalls)
	}
	if stRetry.State != updater.UpdateStateAuthRequired || !stRetry.AuthRequired || !stRetry.Available || stRetry.Error != "" {
		t.Fatalf("expected auth_required preserving available=true after failed retry, got %+v", stRetry)
	}
	if stRetry.AuthHint != "登录状态已过期，请重新登录后继续更新" {
		t.Fatalf("unexpected authHint: %q", stRetry.AuthHint)
	}
	if sess, _ := prov.LoadAuthSession(); sess != nil {
		t.Fatalf("expected stale auth session cleared after failed retry, got %+v", sess)
	}
}

func findNodeForDesktopTest(t *testing.T) string {
	t.Helper()
	candidates := []string{"node"}
	if runtime.GOOS == "windows" {
		candidates = []string{"node.exe", "node"}
	}
	for _, dir := range filepath.SplitList(os.Getenv("PATH")) {
		for _, c := range candidates {
			full := filepath.Join(dir, c)
			if st, err := os.Stat(full); err == nil && !st.IsDir() {
				return full
			}
		}
	}
	t.Fatal("node not found in PATH")
	return ""
}
