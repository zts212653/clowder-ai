package plugins

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"
)

func TestValidateHostAppUpdateSpec(t *testing.T) {
	t.Parallel()
	good := &Manifest{
		SchemaVersion: ExtensionSchemaVer,
		ID:            "corp-update",
		Version:       "1.0.0",
		Name:          "Corp Update",
		Kind:          "extension",
		Host: &HostSpec{
			AppUpdate: &HostAppUpdateSpec{
				Provider:   "CustomForge",
				SourceName: "CustomForge Releases",
				ReleaseURL: "https://forge.example.com/app/download",
				Auth: &HostAppUpdateAuthSpec{
					LoginURL:        "https://forge.example.com/app/download",
					CookieURL:       "https://forge.example.com/",
					StorageKeys:     []string{"token", " token ", ""},
					ReadyStorageKey: "token",
					Label:           "登录检查更新",
				},
			},
		},
	}
	if err := good.Validate(); err != nil {
		t.Fatalf("expected valid host.appUpdate manifest, got %v", err)
	}
	if len(good.Host.AppUpdate.Auth.StorageKeys) != 1 || good.Host.AppUpdate.Auth.StorageKeys[0] != "token" {
		t.Fatalf("expected deduplicated storageKeys, got %#v", good.Host.AppUpdate.Auth.StorageKeys)
	}
	caps := hostCapabilities(good.Host)
	found := false
	for _, c := range caps {
		if c == "应用更新源" {
			found = true
		}
	}
	if !found {
		t.Fatalf("expected 应用更新源 capability, got %#v", caps)
	}

	badMissingProvider := &Manifest{
		SchemaVersion: ExtensionSchemaVer,
		ID:            "bad-update",
		Version:       "1.0.0",
		Name:          "Bad Update",
		Kind:          "extension",
		Host: &HostSpec{
			AppUpdate: &HostAppUpdateSpec{ReleaseURL: "https://forge.example.com"},
		},
	}
	if err := badMissingProvider.Validate(); err == nil {
		t.Fatal("expected error for missing host.appUpdate.provider")
	}

	badLoginURL := &Manifest{
		SchemaVersion: ExtensionSchemaVer,
		ID:            "bad-url",
		Version:       "1.0.0",
		Name:          "Bad URL",
		Kind:          "extension",
		Host: &HostSpec{
			AppUpdate: &HostAppUpdateSpec{
				Provider: "CustomForge",
				Auth: &HostAppUpdateAuthSpec{
					LoginURL: "javascript:alert(1)",
				},
			},
		},
	}
	if err := badLoginURL.Validate(); err == nil {
		t.Fatal("expected error for non-http loginUrl")
	}
}

func TestAppUpdateAuthSessionPersistence(t *testing.T) {
	t.Parallel()
	pluginsDir := filepath.Join(t.TempDir(), "plugins")
	want := &AppUpdateAuthSession{
		Cookies: []AppUpdateCookie{
			{Name: "sid", Value: "secret-cookie", Domain: "forge.example.com", Path: "/", HTTPOnly: true, Secure: true},
		},
		Storage: map[string]string{"token": "jwt-123"},
	}
	if err := SaveAppUpdateAuthSession(pluginsDir, "corp-ext", want); err != nil {
		t.Fatalf("SaveAppUpdateAuthSession: %v", err)
	}
	fp := AppUpdateAuthSessionPath(pluginsDir, "corp-ext")
	if goruntime.GOOS != "windows" {
		fi, err := os.Stat(fp)
		if err != nil {
			t.Fatalf("stat auth file: %v", err)
		}
		if fi.Mode().Perm() != 0o600 {
			t.Fatalf("expected 0600 permissions, got %o", fi.Mode().Perm())
		}
	}

	got, err := LoadAppUpdateAuthSession(pluginsDir, "corp-ext")
	if err != nil {
		t.Fatalf("LoadAppUpdateAuthSession: %v", err)
	}
	if got == nil || len(got.Cookies) != 1 || got.Cookies[0].Value != "secret-cookie" || got.Storage["token"] != "jwt-123" {
		t.Fatalf("unexpected loaded session: %+v", got)
	}
	if err := ClearAppUpdateAuthSession(pluginsDir, "corp-ext"); err != nil {
		t.Fatalf("ClearAppUpdateAuthSession: %v", err)
	}
	after, err := LoadAppUpdateAuthSession(pluginsDir, "corp-ext")
	if err != nil || after != nil {
		t.Fatalf("expected nil session after clear, got (%+v, %v)", after, err)
	}
}

func TestActiveAppUpdateProviderCheckAndDownload(t *testing.T) {
	t.Parallel()
	nodePath := findNodeForAppUpdateTest(t)
	pluginsDir := filepath.Join(t.TempDir(), "plugins")
	pluginDir := filepath.Join(pluginsDir, "forge-upd")
	if err := os.MkdirAll(pluginDir, 0o755); err != nil {
		t.Fatal(err)
	}

	hookScript := `
const fs = require("node:fs");
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", c => raw += c);
process.stdin.on("end", () => {
  const req = JSON.parse(raw || "{}");
  const p = req.payload || {};
  const creds = p.credentials || {};
  if (req.action === "app_update_check") {
    if (!creds.storage || !creds.storage.token) {
      process.stdout.write(JSON.stringify({ ok: true, result: { authRequired: true, authMessage: "请先登录" } }));
      return;
    }
    process.stdout.write(JSON.stringify({
      ok: true,
      result: {
        release: {
          id: "99",
          tag_name: "v2.9.0",
          name: "v2.9.0",
          body: "release notes",
          assets: [{ id: "101", name: "pkg.zip" }]
        },
        updatedCredentials: {
          cookies: creds.cookies || [],
          storage: { token: "refreshed-jwt" }
        }
      }
    }));
    return;
  }
  if (req.action === "app_update_download") {
    fs.writeFileSync(p.destPath, "hello-update-bytes");
    process.stdout.write(JSON.stringify({ ok: true, result: { filePath: p.destPath, sha256: "abc123" } }));
    return;
  }
  process.stdout.write(JSON.stringify({ ok: false, error: "unknown action" }));
});
`
	if err := os.WriteFile(filepath.Join(pluginDir, "hook.js"), []byte(hookScript), 0o644); err != nil {
		t.Fatal(err)
	}
	manifest := map[string]any{
		"schemaVersion": 2,
		"id":            "forge-upd",
		"version":       "1.0.0",
		"name":          "Forge Updater",
		"kind":          "extension",
		"host": map[string]any{
			"appUpdate": map[string]any{
				"provider":   "Forge",
				"sourceName": "Forge Releases",
				"releaseUrl": "https://forge.example.com/releases",
				"auth": map[string]any{
					"loginUrl":        "https://forge.example.com/releases",
					"storageKeys":     []string{"token"},
					"readyStorageKey": "token",
					"label":           "登录 Forge",
				},
			},
		},
		"hook": map[string]any{
			"command":        []string{nodePath, "hook.js"},
			"timeoutSeconds": 10,
			"actions":        []string{"app_update_check", "app_update_download"},
		},
	}
	mBytes, _ := json.MarshalIndent(manifest, "", "  ")
	if err := os.WriteFile(filepath.Join(pluginDir, ManifestFileName), mBytes, 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(pluginsDir, nil)
	mgr.Reload()
	prov, ok := mgr.ActiveAppUpdateProvider()
	if !ok {
		t.Fatal("expected ActiveAppUpdateProvider to be found")
	}

	// 1. Without credentials -> ErrAppUpdateAuthRequired
	_, err := prov.Check(context.Background(), AppUpdateCheckRequest{CurrentVersion: "v2.0.0", Channel: "stable"})
	var authErr *ErrAppUpdateAuthRequired
	if !errors.As(err, &authErr) || !strings.Contains(authErr.Error(), "请先登录") {
		t.Fatalf("expected ErrAppUpdateAuthRequired, got %v", err)
	}

	// 2. Save credentials -> check succeeds and persists refreshed token
	if err := prov.SaveAuthSession(&AppUpdateAuthSession{
		Cookies: []AppUpdateCookie{{Name: "w3", Value: "c1"}},
		Storage: map[string]string{"token": "initial-jwt"},
	}); err != nil {
		t.Fatal(err)
	}
	res, err := prov.Check(context.Background(), AppUpdateCheckRequest{CurrentVersion: "v2.0.0", Channel: "stable"})
	if err != nil {
		t.Fatalf("prov.Check with creds: %v", err)
	}
	if res.Release == nil || res.Release.TagName != "v2.9.0" || res.Release.HTMLURL != "https://forge.example.com/releases" {
		t.Fatalf("unexpected release result: %+v", res.Release)
	}
	reloaded, err := prov.LoadAuthSession()
	if err != nil || reloaded == nil || reloaded.Storage["token"] != "refreshed-jwt" {
		t.Fatalf("expected refreshed token persisted, got %+v (err=%v)", reloaded, err)
	}

	// 3. Download writes destination file and returns sha256
	dest := filepath.Join(t.TempDir(), "pkg.zip")
	dlRes, err := prov.Download(context.Background(), AppUpdateDownloadRequest{
		Release:  *res.Release,
		Asset:    res.Release.Assets[0],
		DestPath: dest,
	})
	if err != nil {
		t.Fatalf("prov.Download: %v", err)
	}
	if dlRes.SHA256 != "abc123" {
		t.Fatalf("expected sha256 abc123, got %q", dlRes.SHA256)
	}
	body, err := os.ReadFile(dest)
	if err != nil || string(body) != "hello-update-bytes" {
		t.Fatalf("unexpected downloaded bytes: %q (err=%v)", string(body), err)
	}
}

func TestPluginSharedBrowserAuthMergesAcrossCapabilitiesAndIsolatesPlugins(t *testing.T) {
	t.Parallel()
	pluginsDir := t.TempDir()

	upd := ActiveAppUpdateProvider{PluginID: "corp-ext", PluginsDir: pluginsDir}
	src := ActivePluginSource{PluginID: "corp-ext", PluginsDir: pluginsDir, Spec: HostPluginSourceSpec{ID: "corp-src"}}
	fb := ActiveFeedbackProvider{PluginID: "corp-ext", PluginsDir: pluginsDir}
	other := ActiveAppUpdateProvider{PluginID: "other-ext", PluginsDir: pluginsDir}

	// 1. Saving via appUpdate is immediately visible to pluginSource and feedback of the same plugin.
	if err := upd.SaveAuthSession(&AppUpdateAuthSession{
		Cookies: []AppUpdateCookie{
			{Name: "sso_login", Value: "v1", Domain: ".corp.example", Path: "/"},
			{Name: "upd_sid", Value: "u1", Domain: "releases.corp.example", Path: "/"},
		},
		Storage:    map[string]string{"token": "jwt-1"},
		CapturedAt: "2026-12-23T08:00:00Z",
	}); err != nil {
		t.Fatal(err)
	}

	gotSrc, err := src.LoadAuthSession()
	if err != nil || gotSrc == nil || len(gotSrc.Cookies) != 2 {
		t.Fatalf("expected pluginSource to see appUpdate SSO cookies, got %+v (err=%v)", gotSrc, err)
	}
	gotFb, err := fb.LoadAuthSession()
	if err != nil || gotFb == nil || gotFb.Storage["token"] != "jwt-1" {
		t.Fatalf("expected feedback to see shared session, got %+v (err=%v)", gotFb, err)
	}

	// 2. Saving fresher cookies via pluginSource updates shared SSO cookie while preserving appUpdate token/cookies.
	if err := src.SaveAuthSession(&AppUpdateAuthSession{
		Cookies: []AppUpdateCookie{
			{Name: "sso_login", Value: "v2", Domain: ".corp.example", Path: "/"},
			{Name: "git_sid", Value: "g1", Domain: "git.corp.example", Path: "/"},
		},
		CapturedAt: "2026-12-23T08:10:00Z",
	}); err != nil {
		t.Fatal(err)
	}
	merged, err := upd.LoadAuthSession()
	if err != nil || merged == nil {
		t.Fatalf("load merged session: %v", err)
	}
	if merged.Storage["token"] != "jwt-1" {
		t.Fatalf("expected appUpdate storage token preserved after pluginSource save, got %+v", merged.Storage)
	}
	byName := map[string]string{}
	for _, c := range merged.Cookies {
		byName[c.Name] = c.Value
	}
	if byName["sso_login"] != "v2" || byName["upd_sid"] != "u1" || byName["git_sid"] != "g1" {
		t.Fatalf("unexpected merged cookies: %+v", byName)
	}

	// 3. Different plugin remains strictly isolated.
	if err := other.SaveAuthSession(&AppUpdateAuthSession{
		Cookies: []AppUpdateCookie{{Name: "other_cookie", Value: "o1", Domain: "other.example"}},
	}); err != nil {
		t.Fatal(err)
	}

	// 4. Clearing via any capability clears all auth files for that plugin without touching other plugins.
	if err := fb.ClearAuthSession(); err != nil {
		t.Fatal(err)
	}
	if s, _ := upd.LoadAuthSession(); s != nil {
		t.Fatalf("expected appUpdate session cleared, got %+v", s)
	}
	if s, _ := src.LoadAuthSession(); s != nil {
		t.Fatalf("expected pluginSource session cleared, got %+v", s)
	}
	if s, _ := other.LoadAuthSession(); s == nil || len(s.Cookies) != 1 {
		t.Fatalf("expected other plugin session untouched, got %+v", s)
	}
}

func findNodeForAppUpdateTest(t *testing.T) string {
	t.Helper()
	candidates := []string{"node"}
	if goruntime.GOOS == "windows" {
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

func TestAppUpdateReleaseAcceptsNumericAndStringIDs(t *testing.T) {
	t.Parallel()
	var rel AppUpdateRelease
	raw := []byte(`{"id": 42001, "tag_name": "v2.0.46", "assets": [{"id": 99002, "name": "pkg.zip"}]}`)
	if err := json.Unmarshal(raw, &rel); err != nil {
		t.Fatalf("unmarshal numeric ids failed: %v", err)
	}
	if rel.ID != "42001" || len(rel.Assets) != 1 || rel.Assets[0].ID != "99002" {
		t.Fatalf("unexpected parsed release: %+v", rel)
	}

	var relStr AppUpdateRelease
	rawStr := []byte(`{"id": "rel-1", "tag_name": "v2.0.46", "assets": [{"id": "file-1", "name": "pkg.zip"}]}`)
	if err := json.Unmarshal(rawStr, &relStr); err != nil {
		t.Fatalf("unmarshal string ids failed: %v", err)
	}
	if relStr.ID != "rel-1" || len(relStr.Assets) != 1 || relStr.Assets[0].ID != "file-1" {
		t.Fatalf("unexpected parsed string release: %+v", relStr)
	}
}
