package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
)

func newPluginTestServer(t *testing.T) (*Server, *plugins.Manager, string) {
	t.Helper()
	srv, _, _, dbPath := newTestServer(t)
	resetAllPluginRegistries(t, srv.runners)
	home := filepath.Dir(dbPath)
	pm := plugins.NewManager(filepath.Join(home, "plugins"), srv.runners)
	srv.SetPluginsManager(pm)
	return srv, pm, home
}

func runGitIn(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=test", "GIT_AUTHOR_EMAIL=test@example.com",
		"GIT_COMMITTER_NAME=test", "GIT_COMMITTER_EMAIL=test@example.com",
	)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, out)
	}
}

func TestPluginHTTPEndpointsAndAssetServing(t *testing.T) {
	// Both exercise the same process-wide plugin registry.
	t.Run("theme routes", testThemeRoutes)
	srv, _, _ := newPluginTestServer(t)
	h := srv.Handler()

	srcPlugin := filepath.Join(t.TempDir(), "samplecli")
	if err := os.MkdirAll(filepath.Join(srcPlugin, "assets"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(srcPlugin, "assets", "icon.png"), []byte("FAKEPNG"), 0o644); err != nil {
		t.Fatal(err)
	}
	mf := `{"schemaVersion":1,"id":"samplecli","version":"1.0.0","name":"Sample CLI","color":"#336699","icon":"assets/icon.png","binary":{"name":"samplecli"},"runtime":{"protocol":"acp"}}`
	if err := os.WriteFile(filepath.Join(srcPlugin, "clowder-plugin.json"), []byte(mf), 0o644); err != nil {
		t.Fatal(err)
	}

	// 1. Install + update/check-updates endpoints.
	if rec := doReq(t, h, http.MethodPost, "/api/v1/plugins/install", map[string]any{"source": srcPlugin}); rec.Code != http.StatusOK {
		t.Fatalf("install returned %d: %s", rec.Code, rec.Body.String())
	}
	for _, tc := range []struct{ path, body, contains string }{
		{"check-updates", "", `"checkable":true`},
		{"check-updates", `{"id":"other"}`, `"updates":[]`},
		{"samplecli/update", "", `"status":"unchanged"`},
		{"update-all", "", `"status":"unchanged"`},
		{"update-all", `{"ids":["other"]}`, `"status":"failed"`},
		{"update-all", `{"ids":[]}`, `"results":[]`},
	} {
		rec := doReq(t, h, http.MethodPost, "/api/v1/plugins/"+tc.path, tc.body)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), tc.contains) {
			t.Fatalf("%s: %d %s", tc.path, rec.Code, rec.Body.String())
		}
	}

	// 2. List plugins & serve image asset (non-image -> 404).
	var listResp struct {
		Plugins []plugins.PluginInfo `json:"plugins"`
	}
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/plugins", nil), http.StatusOK, &listResp)
	if len(listResp.Plugins) != 1 || listResp.Plugins[0].ID != "samplecli" {
		t.Fatalf("unexpected list response: %+v", listResp)
	}
	if rec := doReq(t, h, http.MethodGet, "/api/v1/plugins/samplecli/assets/icon.png", nil); rec.Code != http.StatusOK || rec.Body.String() != "FAKEPNG" {
		t.Fatalf("asset serving failed: code=%d body=%q", rec.Code, rec.Body.String())
	}
	if rec := doReq(t, h, http.MethodGet, "/api/v1/plugins/samplecli/assets/clowder-plugin.json", nil); rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for non-image asset, got %d", rec.Code)
	}

	// 3. Disable & remove.
	if rec := doReq(t, h, http.MethodPatch, "/api/v1/plugins/samplecli", map[string]any{"enabled": false}); rec.Code != http.StatusOK {
		t.Fatalf("disable failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(t, h, http.MethodDelete, "/api/v1/plugins/samplecli", nil); rec.Code != http.StatusOK {
		t.Fatalf("remove failed: %d %s", rec.Code, rec.Body.String())
	}
}

func TestPluginHTTPConcurrentInstallRevision(t *testing.T) {
	srv, _, _ := newPluginTestServer(t)
	h := srv.Handler()

	const count = 3
	sources := make([]string, count)
	for i := 0; i < count; i++ {
		id := fmt.Sprintf("httpcli%d", i+1)
		dir := filepath.Join(t.TempDir(), id)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		mf := fmt.Sprintf(`{"schemaVersion":1,"id":%q,"version":"1.0.0","name":"HTTP %d","binary":{"name":%q},"runtime":{"protocol":"acp"}}`, id, i+1, id)
		if err := os.WriteFile(filepath.Join(dir, "clowder-plugin.json"), []byte(mf), 0o644); err != nil {
			t.Fatal(err)
		}
		sources[i] = dir
	}

	type installResp struct {
		Plugins  []plugins.PluginInfo `json:"plugins"`
		Revision uint64               `json:"revision"`
	}
	resps := make([]installResp, count)
	var wg sync.WaitGroup
	errs := make(chan error, count)
	for i, src := range sources {
		wg.Add(1)
		go func(idx int, s string) {
			defer wg.Done()
			rec := doReq(t, h, http.MethodPost, "/api/v1/plugins/install", map[string]any{"source": s})
			if rec.Code != http.StatusOK {
				errs <- fmt.Errorf("install %d returned %d: %s", idx, rec.Code, rec.Body.String())
				return
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &resps[idx]); err != nil {
				errs <- err
			}
		}(i, src)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}

	var maxRev uint64
	var latestCount int
	for _, r := range resps {
		if r.Revision == 0 {
			t.Fatalf("expected non-zero revision in install response: %+v", r)
		}
		if r.Revision > maxRev {
			maxRev = r.Revision
			latestCount = len(r.Plugins)
		}
	}
	if latestCount != count {
		t.Fatalf("expected latest revision (%d) to contain %d plugins, got %d", maxRev, count, latestCount)
	}
}

func TestPluginHTTPInstallLocalGitFileURI(t *testing.T) {
	srv, _, _ := newPluginTestServer(t)
	h := srv.Handler()

	initGitPluginRepo := func(repoName, pluginID, pluginName string) string {
		repoDir := filepath.Join(t.TempDir(), repoName)
		pluginDir := filepath.Join(repoDir, pluginID)
		if err := os.MkdirAll(pluginDir, 0o755); err != nil {
			t.Fatal(err)
		}
		mf := fmt.Sprintf(`{"schemaVersion":1,"id":%q,"version":"1.0.0","name":%q,"binary":{"name":%q},"runtime":{"protocol":"acp"}}`, pluginID, pluginName, pluginID)
		if err := os.WriteFile(filepath.Join(pluginDir, "clowder-plugin.json"), []byte(mf), 0o644); err != nil {
			t.Fatal(err)
		}
		runGitIn(t, repoDir, "init")
		runGitIn(t, repoDir, "add", ".")
		runGitIn(t, repoDir, "commit", "-m", "initial")
		return repoDir
	}

	repoDir := initGitPluginRepo("plugin-file-url-repo", "probe-plugin", "Probe Plugin")
	slashPath := filepath.ToSlash(repoDir)
	trimmedPath := strings.TrimPrefix(slashPath, "/")
	twoSlashURI := "file://" + slashPath
	threeSlashURI := "file:///" + trimmedPath

	for _, tc := range []struct{ name, source, wantSource string }{
		{"two-slash file URI", twoSlashURI, twoSlashURI},
		{"three-slash file URI", threeSlashURI, threeSlashURI},
		{"localhost file URI", "file://localhost/" + trimmedPath, threeSlashURI},
		{"uppercase LOCALHOST file URI", "file://LOCALHOST/" + trimmedPath, threeSlashURI},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var resp struct {
				Installed []plugins.PluginInfo `json:"installed"`
			}
			mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/plugins/install", map[string]any{"source": tc.source, "subpath": "probe-plugin"}), http.StatusOK, &resp)
			if len(resp.Installed) != 1 || resp.Installed[0].ID != "probe-plugin" || resp.Installed[0].SourceType != "git" || resp.Installed[0].Source != tc.wantSource {
				t.Fatalf("unexpected install result for %q: %+v (want source=%q)", tc.source, resp.Installed, tc.wantSource)
			}
			checkRec := doReq(t, h, http.MethodPost, "/api/v1/plugins/check-updates", map[string]any{"id": "probe-plugin"})
			if checkRec.Code != http.StatusOK || !strings.Contains(checkRec.Body.String(), `"checkable":true`) || strings.Contains(checkRec.Body.String(), `"error":`) {
				t.Fatalf("check-updates after %q returned %d: %s", tc.source, checkRec.Code, checkRec.Body.String())
			}
		})
	}

	// Percent-encoded path with spaces under file://localhost/... works end-to-end.
	spacedRepoDir := initGitPluginRepo("plugin file repo", "spaced-plugin", "Spaced Plugin")
	encodedSpacedPath := strings.ReplaceAll(strings.TrimPrefix(filepath.ToSlash(spacedRepoDir), "/"), " ", "%20")
	t.Run("localhost percent-encoded spaced path", func(t *testing.T) {
		var resp struct {
			Installed []plugins.PluginInfo `json:"installed"`
		}
		mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/plugins/install", map[string]any{
			"source": "file://localhost/" + encodedSpacedPath, "subpath": "spaced-plugin",
		}), http.StatusOK, &resp)
		if len(resp.Installed) != 1 || resp.Installed[0].ID != "spaced-plugin" || resp.Installed[0].SourceType != "git" || resp.Installed[0].Source != "file:///"+encodedSpacedPath {
			t.Fatalf("unexpected spaced install result: %+v", resp.Installed)
		}
	})

	for _, bad := range []string{
		"file://server/share/repo", "file://192.0.2.1/share/repo", "file:////192.0.2.1/share/repo",
		`file://C://192.0.2.1/share/repo`, `file://C:\\192.0.2.1\share`,
		"file://user@localhost/C:/repo", "file://localhost:80/C:/repo", "file://localhost//server/share",
	} {
		if rec := doReq(t, h, http.MethodPost, "/api/v1/plugins/install", map[string]any{"source": bad}); rec.Code != http.StatusBadRequest {
			t.Fatalf("POST /api/v1/plugins/install (%q) returned %d, want 400: %s", bad, rec.Code, rec.Body.String())
		}
	}
}

func TestServerPluginInstallAndRemoveSyncsBundledSkillsAndHooks(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Fatalf("node is required for plugin lifecycle server test: %v", err)
	}
	srv, _, home := newPluginTestServer(t)
	claudeDir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(claudeDir, 0o755); err != nil {
		t.Fatal(err)
	}

	srcDir := filepath.Join(t.TempDir(), "hcloud-mock")
	if err := os.MkdirAll(filepath.Join(srcDir, "skills", "hcloud-mock"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(srcDir, "skills", "hcloud-mock", "SKILL.md"), []byte("---\nname: hcloud-mock\ndescription: Mock KooCLI\n---\n# Mock\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	markerFile := filepath.Join(home, "cli-installed.txt")
	hookJS := `
import fs from "node:fs";
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", c => buf += c);
process.stdin.on("end", () => {
  const req = JSON.parse(buf || "{}");
  const marker = ` + "`" + strings.ReplaceAll(markerFile, `\`, `\\`) + "`" + `;
  if (req.action === "install") { fs.writeFileSync(marker, "installed"); }
  if (req.action === "uninstall") { fs.rmSync(marker, { force: true }); }
  console.log(JSON.stringify({ ok: true }));
});
`
	if err := os.WriteFile(filepath.Join(srcDir, "hook.mjs"), []byte(hookJS), 0o644); err != nil {
		t.Fatal(err)
	}
	mf := `{
  "schemaVersion": 2, "id": "hcloud-mock", "name": "HCloud Mock", "version": "1.0.0", "kind": "extension",
  "skills": ["skills/hcloud-mock"],
  "mcpServers": [{ "name": "hcloud-mock-mcp", "transport": "stdio", "command": "hcloud-mock-mcp" }],
  "hook": { "command": ["node", "hook.mjs"], "timeoutSeconds": 15, "actions": ["install", "uninstall"] }
}`
	if err := os.WriteFile(filepath.Join(srcDir, plugins.ManifestFileName), []byte(mf), 0o644); err != nil {
		t.Fatal(err)
	}

	// Mirror real startup order: SetPluginsManager first (done in helper), SetLibraryManager second.
	srv.SetLibraryManager(library.NewManager(filepath.Join(home, "library"), library.Options{HomeDir: home, DisablePATH: true}))
	h := srv.Handler()

	// 1. Install -> install hook creates marker + skill & MCP synced to Claude.
	if rec := doReq(t, h, http.MethodPost, "/api/v1/plugins/install", plugins.InstallRequest{Source: srcDir}); rec.Code != http.StatusOK {
		t.Fatalf("install failed: %d %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(markerFile); err != nil {
		t.Fatalf("expected install hook marker file: %v", err)
	}
	claudeSkill := filepath.Join(claudeDir, "skills", "hcloud-mock")
	if _, err := os.Lstat(claudeSkill); err != nil {
		t.Fatalf("expected bundled skill synced to claude: %v", err)
	}
	if raw, err := os.ReadFile(filepath.Join(home, ".claude.json")); err != nil || !strings.Contains(string(raw), "hcloud-mock-mcp") {
		t.Fatalf("expected bundled MCP synced to ~/.claude.json: err=%v body=%s", err, raw)
	}

	// 2. Remove -> uninstall hook removes marker + skill & MCP withdrawn from Claude.
	if rec := doReq(t, h, http.MethodDelete, "/api/v1/plugins/hcloud-mock", nil); rec.Code != http.StatusOK {
		t.Fatalf("remove failed: %d %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(markerFile); !os.IsNotExist(err) {
		t.Fatalf("expected uninstall hook to remove marker file, err=%v", err)
	}
	if _, err := os.Lstat(claudeSkill); !os.IsNotExist(err) {
		t.Fatalf("expected bundled skill withdrawn from claude, err=%v", err)
	}
	if raw, err := os.ReadFile(filepath.Join(home, ".claude.json")); err != nil || strings.Contains(string(raw), "hcloud-mock-mcp") {
		t.Fatalf("expected bundled MCP withdrawn from ~/.claude.json: err=%v body=%s", err, raw)
	}
}

func TestServerPluginSettingsGetSaveAndTestEndpoints(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Fatalf("node is required for plugin settings server test: %v", err)
	}
	srv, _, _ := newPluginTestServer(t)
	h := srv.Handler()

	srcDir := filepath.Join(t.TempDir(), "relay-srv-mock")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		t.Fatal(err)
	}
	hookJS := `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", c => buf += c);
process.stdin.on("end", () => {
  const req = JSON.parse(buf || "{}");
  const s = (req.payload && req.payload.settings) || {};
  if (req.action === "test") {
    const ok = s.token === "valid-tok-8888";
    console.log(JSON.stringify({ ok: true, result: { ok, message: ok ? "中继连通正常" : "401 Token 无效" } }));
    return;
  }
  if (req.action === "view_request") {
    console.log(JSON.stringify({ ok: true, result: { saw: req.payload.data } }));
    return;
  }
  console.log(JSON.stringify({ ok: true }));
});
`
	if err := os.WriteFile(filepath.Join(srcDir, "hook.mjs"), []byte(hookJS), 0o644); err != nil {
		t.Fatal(err)
	}
	mf := `{
  "schemaVersion": 2, "id": "relay-srv-mock", "name": "Relay Server Mock", "version": "1.0.0", "kind": "extension",
  "settings": [
    { "key": "url", "label": "地址", "type": "text", "required": true },
    { "key": "token", "label": "令牌", "type": "secret", "required": true }
  ],
  "hook": { "command": ["node", "hook.mjs"], "timeoutSeconds": 15, "actions": ["configure", "test", "view_request"] }
}`
	if err := os.WriteFile(filepath.Join(srcDir, plugins.ManifestFileName), []byte(mf), 0o644); err != nil {
		t.Fatal(err)
	}

	if rec := doReq(t, h, http.MethodPost, "/api/v1/plugins/install", plugins.InstallRequest{Source: srcDir}); rec.Code != http.StatusOK {
		t.Fatalf("install failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(t, h, http.MethodGet, "/api/v1/plugins", nil); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"settingsConfigured":false`) {
		t.Fatalf("expected settingsConfigured=false in GET /api/v1/plugins, got %d %s", rec.Code, rec.Body.String())
	}

	// GET settings -> unconfigured.
	var snap plugins.SettingsSnapshot
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/plugins/relay-srv-mock/settings", nil), http.StatusOK, &snap)
	if snap.Configured || !snap.CanTest {
		t.Fatalf("unexpected initial GET settings snapshot: %+v", snap)
	}

	// POST test with invalid token -> ok=false.
	var testRes plugins.SettingsTestResult
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/plugins/relay-srv-mock/settings/test", plugins.SaveSettingsRequest{
		Values: map[string]any{"url": "https://example.com", "token": "wrong"},
	}), http.StatusOK, &testRes)
	if testRes.OK || !strings.Contains(testRes.Message, "401") {
		t.Fatalf("expected failed probe result, got %+v", testRes)
	}

	// PUT settings -> saves and redacts secret in HTTP body.
	saveRec := doReq(t, h, http.MethodPut, "/api/v1/plugins/relay-srv-mock/settings", plugins.SaveSettingsRequest{
		Values: map[string]any{"url": "https://example.com", "token": "valid-tok-8888"},
	})
	if strings.Contains(saveRec.Body.String(), "valid-tok-8888") {
		t.Fatalf("HTTP response leaked plaintext secret: %s", saveRec.Body.String())
	}
	var saveResp struct {
		Settings plugins.SettingsSnapshot `json:"settings"`
		Plugin   plugins.PluginInfo       `json:"plugin"`
	}
	mustJSON(t, saveRec, http.StatusOK, &saveResp)
	if !saveResp.Settings.Configured || saveResp.Plugin.SettingsConfigured == nil || !*saveResp.Plugin.SettingsConfigured || saveResp.Settings.Secrets["token"] != "••••8888" {
		t.Fatalf("unexpected save response: %+v", saveResp)
	}

	// POST test with empty token -> uses stored secret -> ok=true.
	testRes = plugins.SettingsTestResult{}
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/plugins/relay-srv-mock/settings/test", plugins.SaveSettingsRequest{
		Values: map[string]any{"url": "https://example.com", "token": ""},
	}), http.StatusOK, &testRes)
	if !testRes.OK || !strings.Contains(testRes.Message, "中继连通正常") {
		t.Fatalf("expected OK probe result using stored secret, got %+v", testRes)
	}

	// POST view-request -> relays page data on this machine only, within the body limit.
	local := func(r *http.Request) { r.RemoteAddr, r.Host = "127.0.0.1:54321", "127.0.0.1:3030" }
	for _, tc := range []struct {
		name, body string
		opt        func(*http.Request)
		want       int
		contains   string
	}{
		{"local page", `{"data":{"star":"文章"}}`, local, http.StatusOK, `{"result":{"saw":{"star":"文章"}}}`},
		{"other device", `{"data":1}`, func(r *http.Request) { r.RemoteAddr = "192.168.1.20:54321" }, http.StatusForbidden, ""},
		{"reverse proxy", `{"data":1}`, func(r *http.Request) { local(r); r.Header.Set("X-Forwarded-For", "10.0.0.8") }, http.StatusForbidden, ""},
		{"sandboxed frame", `{"data":1}`, func(r *http.Request) { local(r); r.Header.Set("Origin", "null") }, http.StatusForbidden, ""},
		{"oversized body", `{"data":"` + strings.Repeat("a", plugins.MaxViewRequestBytes) + `"}`, local, http.StatusRequestEntityTooLarge, ""},
		{"malformed body", `{"data":`, local, http.StatusBadRequest, ""},
	} {
		rec := doReq(t, h, http.MethodPost, "/api/v1/plugins/relay-srv-mock/view-request", tc.body, tc.opt)
		if rec.Code != tc.want || !strings.Contains(rec.Body.String(), tc.contains) {
			t.Errorf("%s: %d %s", tc.name, rec.Code, rec.Body.String())
		}
	}
}

func TestPluginDiscoveryWarmStopsOnClose(t *testing.T) {
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	catalog := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case started <- struct{}{}:
		default:
		}
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	defer func() {
		close(release)
		catalog.Close()
	}()
	t.Setenv("CLOWDER_PLUGIN_CATALOG", catalog.URL)
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:1")
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:1")

	srv, _, _, dbPath := newTestServer(t)
	pluginsDir := filepath.Join(filepath.Dir(dbPath), "plugins")
	srv.SetPluginsManager(plugins.NewManager(pluginsDir, srv.runners))

	srv.WarmPluginDiscovery()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("plugin discovery warm-up did not start fetch")
	}
	if err := srv.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	if _, err := os.Stat(filepath.Join(pluginsDir, "discover-cache.json")); !os.IsNotExist(err) {
		t.Fatalf("plugin discovery cache resurrected after Close: stat err=%v", err)
	}
}
