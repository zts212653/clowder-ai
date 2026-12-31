package plugins

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestPluginSourceAuthManifestAndSessionPersistence(t *testing.T) {
	t.Parallel()
	mf := Manifest{
		SchemaVersion: ExtensionSchemaVer,
		ID:            "corp-ext",
		Name:          "Corp Ext",
		Version:       "1.0.0",
		Kind:          "extension",
		Host: &HostSpec{
			PluginSources: []HostPluginSourceSpec{
				{
					ID:      "corp-forge",
					Name:    "内网插件源",
					Repo:    "org/plugins",
					RepoURL: "https://forge.example.com/org/plugins",
					Source:  "ssh://git@forge.example.com:2222/org/plugins.git",
					Auth: &HostAppUpdateAuthSpec{
						LoginURL:        "https://forge.example.com/org/plugins",
						CookieURL:       "https://forge.example.com/",
						ReadyCookieName: "sso_sid",
						Label:           "登录内网插件源",
					},
				},
			},
		},
	}
	if err := mf.Validate(); err != nil {
		t.Fatalf("expected valid plugin source auth spec, got: %v", err)
	}

	bad := mf
	bad.Host = &HostSpec{
		PluginSources: []HostPluginSourceSpec{
			{
				ID:   "corp-forge",
				Name: "内网插件源",
				Auth: &HostAppUpdateAuthSpec{LoginURL: "javascript:alert(1)"},
			},
		},
	}
	if err := bad.Validate(); err == nil {
		t.Fatal("expected error for invalid plugin source auth loginUrl")
	}

	src := ActivePluginSource{
		PluginID:   "corp-ext",
		PluginsDir: t.TempDir(),
		Spec:       mf.Host.PluginSources[0],
	}
	if !src.MatchesSourceURL("ssh://git@forge.example.com:2222/org/plugins.git") {
		t.Fatal("expected SSH source URL match")
	}
	if !src.MatchesSourceURL("https://forge.example.com/org/plugins") {
		t.Fatal("expected HTTPS repo URL match")
	}
	if src.MatchesSourceURL("https://github.com/other/repo.git") {
		t.Fatal("expected unrelated repo URL not to match")
	}

	sess := &AppUpdateAuthSession{
		Cookies: []AppUpdateCookie{{Name: "sso_sid", Value: "secret-cookie", Domain: ".example.com"}},
	}
	if err := src.SaveAuthSession(sess); err != nil {
		t.Fatalf("SaveAuthSession: %v", err)
	}
	got, err := src.LoadAuthSession()
	if err != nil || got == nil || len(got.Cookies) != 1 || got.Cookies[0].Value != "secret-cookie" {
		t.Fatalf("LoadAuthSession got %+v err=%v", got, err)
	}
	if err := src.ClearAuthSession(); err != nil {
		t.Fatalf("ClearAuthSession: %v", err)
	}
	after, err := src.LoadAuthSession()
	if err != nil || after != nil {
		t.Fatalf("expected cleared session, got %+v err=%v", after, err)
	}
}

func writeTestTarGz(t *testing.T, outPath string, files map[string]string) {
	t.Helper()
	f, err := os.Create(outPath)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	gw := gzip.NewWriter(f)
	defer gw.Close()
	tw := tar.NewWriter(gw)
	defer tw.Close()
	for name, body := range files {
		hdr := &tar.Header{
			Name: name,
			Mode: 0o644,
			Size: int64(len(body)),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
}

func TestPluginSourceDiscoverInstallAndUpdateWithBrowserAuth(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Fatalf("node is required: %v", err)
	}

	// Keep GitHub catalog local & fast so Discover never touches the internet.
	ghSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(discoverCatalogDoc{
			Version:   1,
			Topic:     DiscoverTopic,
			Generated: time.Now().UTC().Format(time.RFC3339),
			Plugins: []DiscoveredPlugin{
				{
					ID:     "gh-dummy",
					Name:   "GH Dummy",
					Kind:   "extension",
					Repo:   OfficialPluginsRepo,
					Source: "https://github.com/meow-club/clowder-ai-air-plugin.git",
				},
			},
		})
	}))
	defer ghSrv.Close()
	origCat := discoverCatalogURLs
	discoverCatalogURLs = []string{ghSrv.URL}
	t.Cleanup(func() { discoverCatalogURLs = origCat })

	fixtureDir := t.TempDir()
	v1Archive := filepath.Join(fixtureDir, "repo-v1.tar.gz")
	writeTestTarGz(t, v1Archive, map[string]string{
		"repo-main/plugins/demo-tool/clowder-plugin.json": `{
  "schemaVersion": 2,
  "id": "demo-tool",
  "name": "Demo Tool",
  "version": "1.0.0",
  "kind": "extension",
  "description": "v1"
}`,
	})
	v2Archive := filepath.Join(fixtureDir, "repo-v2.tar.gz")
	writeTestTarGz(t, v2Archive, map[string]string{
		"repo-main/plugins/demo-tool/clowder-plugin.json": `{
  "schemaVersion": 2,
  "id": "demo-tool",
  "name": "Demo Tool",
  "version": "1.1.0",
  "kind": "extension",
  "description": "v2"
}`,
	})
	verMarker := filepath.Join(fixtureDir, "version.txt")
	if err := os.WriteFile(verMarker, []byte("v1"), 0o644); err != nil {
		t.Fatal(err)
	}

	pluginsDir := t.TempDir()
	extDir := filepath.Join(pluginsDir, "corp-ext")
	if err := os.MkdirAll(extDir, 0o755); err != nil {
		t.Fatal(err)
	}
	hookCode := `
const fs = require("node:fs");
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (raw += c));
process.stdin.on("end", () => {
  const req = JSON.parse(raw || "{}");
  const p = req.payload || {};
  const cookies = (p.credentials && p.credentials.cookies) || [];
  const authed = cookies.some((c) => c.name === "sso_sid" && c.value === "ok");
  if (!authed) {
    process.stdout.write(JSON.stringify({ ok: true, result: { authRequired: true, authMessage: "请登录内网访问插件源" } }));
    return;
  }
  const curVer = fs.readFileSync(` + "`" + filepath.ToSlash(verMarker) + "`" + `, "utf8").trim();
  const commit = curVer === "v2" ? "2222222222222222222222222222222222222222" : "1111111111111111111111111111111111111111";
  if (req.action === "discover_plugins") {
    process.stdout.write(JSON.stringify({
      ok: true,
      result: {
        plugins: [{
          id: "demo-tool",
          name: "Demo Tool",
          version: curVer === "v2" ? "1.1.0" : "1.0.0",
          kind: "extension",
          repo: "org/plugins",
          repoUrl: "https://forge.example.com/org/plugins",
          source: "ssh://git@forge.example.com:2222/org/plugins.git",
          subpath: "plugins/demo-tool"
        }]
      }
    }));
    return;
  }
  if (req.action === "resolve_plugin_ref") {
    process.stdout.write(JSON.stringify({ ok: true, result: { commit } }));
    return;
  }
  if (req.action === "fetch_plugin_source") {
    const srcArc = curVer === "v2" ? ` + "`" + filepath.ToSlash(v2Archive) + "`" + ` : ` + "`" + filepath.ToSlash(v1Archive) + "`" + `;
    fs.copyFileSync(srcArc, p.archivePath);
    process.stdout.write(JSON.stringify({
      ok: true,
      result: { archivePath: p.archivePath, archiveFormat: "tar.gz", commit }
    }));
    return;
  }
  process.stdout.write(JSON.stringify({ ok: false, error: "unsupported: " + req.action }));
});
`
	if err := os.WriteFile(filepath.Join(extDir, "hook.js"), []byte(hookCode), 0o644); err != nil {
		t.Fatal(err)
	}
	mf := Manifest{
		SchemaVersion: ExtensionSchemaVer,
		ID:            "corp-ext",
		Name:          "Corp Ext",
		Version:       "1.0.0",
		Kind:          "extension",
		Host: &HostSpec{
			PluginSources: []HostPluginSourceSpec{
				{
					ID:       "corp-forge",
					Name:     "内网插件源",
					Badge:    "内网",
					Repo:     "org/plugins",
					RepoURL:  "https://forge.example.com/org/plugins",
					Source:   "ssh://git@forge.example.com:2222/org/plugins.git",
					Official: true,
					Auth: &HostAppUpdateAuthSpec{
						LoginURL:        "https://forge.example.com/org/plugins",
						ReadyCookieName: "sso_sid",
						Label:           "登录内网插件源",
					},
				},
			},
		},
		Hook: &HookSpec{
			Command:        []string{"node", "hook.js"},
			TimeoutSeconds: 15,
			Actions:        []string{"discover_plugins", "fetch_plugin_source", "resolve_plugin_ref"},
		},
	}
	rawMF, _ := json.MarshalIndent(mf, "", "  ")
	if err := os.WriteFile(filepath.Join(extDir, ManifestFileName), rawMF, 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(pluginsDir, nil)
	mgr.Reload()

	// 1. Discover without credentials -> authRequired reported on source status, no fatal top-level error.
	resp1 := mgr.Discover(context.Background(), DiscoverOptions{Refresh: true})
	var corpStatus *DiscoverSourceStatus
	for i := range resp1.Sources {
		if resp1.Sources[i].ID == "corp-forge" {
			corpStatus = &resp1.Sources[i]
		}
	}
	if corpStatus == nil || !corpStatus.AuthRequired || !corpStatus.CanBrowserAuth || corpStatus.AuthLabel != "登录内网插件源" || corpStatus.AuthPluginID != "corp-ext" {
		t.Fatalf("unexpected unauthenticated source status: %+v", corpStatus)
	}
	if resp1.Error != "" {
		t.Fatalf("expected no generic error when source reports authRequired, got %q", resp1.Error)
	}

	// 2. Install without credentials -> ErrPluginSourceAuthRequired.
	_, err := mgr.Install(context.Background(), InstallRequest{
		Source:  "ssh://git@forge.example.com:2222/org/plugins.git",
		Subpath: "plugins/demo-tool",
		Only:    []string{"demo-tool"},
	})
	var authErr *ErrPluginSourceAuthRequired
	if !errors.As(err, &authErr) || authErr.SourceID != "corp-forge" || !authErr.CanBrowserAuth {
		t.Fatalf("expected ErrPluginSourceAuthRequired, got: %v", err)
	}

	// 3. Save browser auth session -> Discover & Install succeed cleanly without git.
	sources := mgr.ActivePluginSources()
	if len(sources) != 1 {
		t.Fatalf("expected 1 active plugin source, got %d", len(sources))
	}
	if err := sources[0].SaveAuthSession(&AppUpdateAuthSession{
		Cookies: []AppUpdateCookie{{Name: "sso_sid", Value: "ok"}},
	}); err != nil {
		t.Fatal(err)
	}

	resp2 := mgr.Discover(context.Background(), DiscoverOptions{Refresh: true})
	foundDemo := false
	for _, p := range resp2.Plugins {
		if p.ID == "demo-tool" && p.SourceID == "corp-forge" {
			foundDemo = true
		}
	}
	if !foundDemo {
		t.Fatalf("expected demo-tool discovered after auth, got %+v", resp2.Plugins)
	}

	res, err := mgr.Install(context.Background(), InstallRequest{
		Source:  "ssh://git@forge.example.com:2222/org/plugins.git",
		Subpath: "plugins/demo-tool",
		Only:    []string{"demo-tool"},
	})
	if err != nil {
		t.Fatalf("Install after auth failed: %v", err)
	}
	if len(res.Installed) != 1 || res.Installed[0].ID != "demo-tool" || res.Installed[0].Version != "1.0.0" {
		t.Fatalf("unexpected installed plugin: %+v", res.Installed)
	}

	// 4. Advance remote fixture to v2 -> CheckUpdates & Update both succeed without git!
	if err := os.WriteFile(verMarker, []byte("v2"), 0o644); err != nil {
		t.Fatal(err)
	}
	checks := mgr.CheckUpdates(context.Background(), "demo-tool")
	if len(checks) != 1 || !checks[0].UpdateAvailable || checks[0].LatestVersion != "1.1.0" || checks[0].Error != "" {
		t.Fatalf("unexpected update check result: %+v", checks)
	}
	info, updRes, err := mgr.Update(context.Background(), "demo-tool")
	if err != nil {
		t.Fatalf("Update after auth failed: %v", err)
	}
	if updRes.Status != "updated" || info.Version != "1.1.0" || !strings.HasPrefix(info.Commit, "2222222") {
		t.Fatalf("unexpected update result: info=%+v res=%+v", info, updRes)
	}

	// 5. Stale credentials -> CheckUpdates clears expired session and surfaces structured auth metadata;
	// UpdateAll preserves both ErrPluginSourceAuthRequired and flattened auth fields.
	if err := sources[0].SaveAuthSession(&AppUpdateAuthSession{
		Cookies: []AppUpdateCookie{{Name: "sso_sid", Value: "expired-cookie"}},
	}); err != nil {
		t.Fatal(err)
	}
	authChecks := mgr.CheckUpdates(context.Background(), "demo-tool")
	if len(authChecks) != 1 || !authChecks[0].AuthRequired || authChecks[0].AuthSourceID != "corp-forge" ||
		authChecks[0].AuthPluginID != "corp-ext" || !authChecks[0].CanBrowserAuth || authChecks[0].Error == "" {
		t.Fatalf("expected structured auth hint on CheckUpdates item, got %+v", authChecks)
	}
	if left, _ := sources[0].LoadAuthSession(); left != nil {
		t.Fatalf("expected stale plugin source session cleared after AuthRequired, got %+v", left)
	}

	updated, _, results := mgr.UpdateAll(context.Background(), "demo-tool")
	if len(updated) != 0 || len(results) != 1 || results[0].Status != "failed" {
		t.Fatalf("expected UpdateAll auth failure, got updated=%+v results=%+v", updated, results)
	}
	var batchAuthErr *ErrPluginSourceAuthRequired
	if !errors.As(results[0].Err, &batchAuthErr) || batchAuthErr.SourceID != "corp-forge" || !batchAuthErr.CanBrowserAuth {
		t.Fatalf("expected ErrPluginSourceAuthRequired on UpdateAll result, got: %v", results[0].Err)
	}
	if !results[0].AuthRequired || results[0].AuthSourceID != "corp-forge" || results[0].AuthPluginID != "corp-ext" || !results[0].CanBrowserAuth {
		t.Fatalf("expected structured auth hint on UpdateAll result, got: %+v", results[0])
	}
}
