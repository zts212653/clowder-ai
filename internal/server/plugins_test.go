package server

import (
	"bytes"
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

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/cliupdate"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"github.com/meow-club/clowder-ai-air/internal/usage"
)

func TestPluginHTTPEndpointsAndAssetServing(t *testing.T) {
	t.Cleanup(func() {
		runtime.RegisterPluginSpecs(nil)
		store.RegisterPluginCatCafePresets(nil)
		library.RegisterPluginTargets(nil)
		accounts.RegisterPluginDrivers(nil)
		accounts.RegisterPluginProviderSyncers(nil)
		usage.RegisterPluginQuotaSpecs(nil)
		cliupdate.RegisterPluginSpecs(nil)
	})

	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	pluginsDir := filepath.Join(t.TempDir(), "plugins")
	pm := plugins.NewManager(pluginsDir, reg)
	srv.SetPluginsManager(pm)

	// Prepare a local plugin directory to install via HTTP API.
	srcPlugin := filepath.Join(t.TempDir(), "samplecli")
	if err := os.MkdirAll(filepath.Join(srcPlugin, "assets"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(srcPlugin, "assets", "icon.png"), []byte("FAKEPNG"), 0o644); err != nil {
		t.Fatal(err)
	}
	mf := `{
		"schemaVersion": 1,
		"id": "samplecli",
		"version": "1.0.0",
		"name": "Sample CLI",
		"color": "#336699",
		"icon": "assets/icon.png",
		"binary": {"name": "samplecli"},
		"runtime": {"protocol": "acp"}
	}`
	if err := os.WriteFile(filepath.Join(srcPlugin, "clowder-plugin.json"), []byte(mf), 0o644); err != nil {
		t.Fatal(err)
	}

	h := srv.Handler()

	// 1. POST /api/v1/plugins/install
	body, _ := json.Marshal(map[string]any{"source": srcPlugin})
	req := httptest.NewRequest(http.MethodPost, "/api/v1/plugins/install", bytes.NewReader(body))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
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
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/plugins/"+tc.path, bytes.NewBufferString(tc.body)))
		if rec.Code != 200 || !bytes.Contains(rec.Body.Bytes(), []byte(tc.contains)) {
			t.Fatalf("%s: %d %s", tc.path, rec.Code, rec.Body.String())
		}
	}
	// 2. GET /api/v1/plugins
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/plugins", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("list returned %d: %s", rec.Code, rec.Body.String())
	}
	var listResp struct {
		Plugins []plugins.PluginInfo `json:"plugins"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &listResp); err != nil || len(listResp.Plugins) != 1 || listResp.Plugins[0].ID != "samplecli" {
		t.Fatalf("unexpected list response: %s", rec.Body.String())
	}

	// 3. GET /api/v1/plugins/samplecli/assets/icon.png -> 200
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/plugins/samplecli/assets/icon.png", nil))
	if rec.Code != http.StatusOK || rec.Body.String() != "FAKEPNG" {
		t.Fatalf("asset serving failed: code=%d body=%q", rec.Code, rec.Body.String())
	}

	// 4. Non-image file or traversal -> 404
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/plugins/samplecli/assets/clowder-plugin.json", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for non-image asset, got %d", rec.Code)
	}

	// 5. PATCH disable & DELETE remove
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/v1/plugins/samplecli", bytes.NewBufferString(`{"enabled":false}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("disable failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/plugins/samplecli", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("remove failed: %d %s", rec.Code, rec.Body.String())
	}
}

func TestPluginHTTPConcurrentInstallRevision(t *testing.T) {
	t.Cleanup(func() {
		runtime.RegisterPluginSpecs(nil)
		store.RegisterPluginCatCafePresets(nil)
		library.RegisterPluginTargets(nil)
		accounts.RegisterPluginDrivers(nil)
		accounts.RegisterPluginProviderSyncers(nil)
		usage.RegisterPluginQuotaSpecs(nil)
		cliupdate.RegisterPluginSpecs(nil)
	})

	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	pm := plugins.NewManager(filepath.Join(t.TempDir(), "plugins"), reg)
	srv.SetPluginsManager(pm)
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
			body, _ := json.Marshal(map[string]any{"source": s})
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/plugins/install", bytes.NewReader(body)))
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
	t.Cleanup(func() {
		runtime.RegisterPluginSpecs(nil)
		store.RegisterPluginCatCafePresets(nil)
		library.RegisterPluginTargets(nil)
		accounts.RegisterPluginDrivers(nil)
		accounts.RegisterPluginProviderSyncers(nil)
		usage.RegisterPluginQuotaSpecs(nil)
		cliupdate.RegisterPluginSpecs(nil)
	})

	repoDir := filepath.Join(t.TempDir(), "plugin-file-url-repo")
	pluginDir := filepath.Join(repoDir, "probe-plugin")
	if err := os.MkdirAll(pluginDir, 0o755); err != nil {
		t.Fatal(err)
	}
	mf := `{"schemaVersion":1,"id":"probe-plugin","version":"1.0.0","name":"Probe Plugin","binary":{"name":"probe-plugin"},"runtime":{"protocol":"acp"}}`
	if err := os.WriteFile(filepath.Join(pluginDir, "clowder-plugin.json"), []byte(mf), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = repoDir
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=test",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=test",
			"GIT_COMMITTER_EMAIL=test@example.com",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}
	runGit("init")
	runGit("add", ".")
	runGit("commit", "-m", "initial")

	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	pm := plugins.NewManager(filepath.Join(t.TempDir(), "plugins"), reg)
	srv.SetPluginsManager(pm)
	h := srv.Handler()

	slashPath := filepath.ToSlash(repoDir)
	trimmedPath := strings.TrimPrefix(slashPath, "/")
	twoSlashURI := "file://" + slashPath
	threeSlashURI := "file:///" + trimmedPath
	localhostURI := "file://localhost/" + trimmedPath
	upperLocalhostURI := "file://LOCALHOST/" + trimmedPath

	for _, tc := range []struct {
		name       string
		source     string
		wantSource string
	}{
		{name: "two-slash file URI", source: twoSlashURI, wantSource: twoSlashURI},
		{name: "three-slash file URI", source: threeSlashURI, wantSource: threeSlashURI},
		{name: "localhost file URI", source: localhostURI, wantSource: threeSlashURI},
		{name: "uppercase LOCALHOST file URI", source: upperLocalhostURI, wantSource: threeSlashURI},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body, _ := json.Marshal(map[string]any{"source": tc.source, "subpath": "probe-plugin"})
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/plugins/install", bytes.NewReader(body)))
			if rec.Code != http.StatusOK {
				t.Fatalf("POST /api/v1/plugins/install (%q) returned %d: %s", tc.source, rec.Code, rec.Body.String())
			}
			var resp struct {
				Installed []plugins.PluginInfo `json:"installed"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
				t.Fatalf("unmarshal response: %v (%s)", err, rec.Body.String())
			}
			if len(resp.Installed) != 1 || resp.Installed[0].ID != "probe-plugin" || resp.Installed[0].SourceType != "git" {
				t.Fatalf("unexpected install result for %q: %+v", tc.source, resp.Installed)
			}
			if resp.Installed[0].Source != tc.wantSource {
				t.Fatalf("installed source for %q = %q, want %q", tc.source, resp.Installed[0].Source, tc.wantSource)
			}
			checkRec := httptest.NewRecorder()
			h.ServeHTTP(checkRec, httptest.NewRequest(http.MethodPost, "/api/v1/plugins/check-updates", bytes.NewBufferString(`{"id":"probe-plugin"}`)))
			if checkRec.Code != http.StatusOK || !bytes.Contains(checkRec.Body.Bytes(), []byte(`"checkable":true`)) || bytes.Contains(checkRec.Body.Bytes(), []byte(`"error":`)) {
				t.Fatalf("check-updates after %q returned %d: %s", tc.source, checkRec.Code, checkRec.Body.String())
			}
		})
	}

	// Verify percent-encoded path with spaces under file://localhost/... works end-to-end.
	spacedRepoDir := filepath.Join(t.TempDir(), "plugin file repo")
	spacedPluginDir := filepath.Join(spacedRepoDir, "spaced-plugin")
	if err := os.MkdirAll(spacedPluginDir, 0o755); err != nil {
		t.Fatal(err)
	}
	spacedMF := `{"schemaVersion":1,"id":"spaced-plugin","version":"1.0.0","name":"Spaced Plugin","binary":{"name":"spaced-plugin"},"runtime":{"protocol":"acp"}}`
	if err := os.WriteFile(filepath.Join(spacedPluginDir, "clowder-plugin.json"), []byte(spacedMF), 0o644); err != nil {
		t.Fatal(err)
	}
	runGitIn := func(dir string, args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=test",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=test",
			"GIT_COMMITTER_EMAIL=test@example.com",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}
	runGitIn(spacedRepoDir, "init")
	runGitIn(spacedRepoDir, "add", ".")
	runGitIn(spacedRepoDir, "commit", "-m", "initial")

	encodedSpacedPath := strings.ReplaceAll(strings.TrimPrefix(filepath.ToSlash(spacedRepoDir), "/"), " ", "%20")
	spacedSource := "file://localhost/" + encodedSpacedPath
	wantSpacedSource := "file:///" + encodedSpacedPath
	t.Run("localhost percent-encoded spaced path", func(t *testing.T) {
		body, _ := json.Marshal(map[string]any{"source": spacedSource, "subpath": "spaced-plugin"})
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/plugins/install", bytes.NewReader(body)))
		if rec.Code != http.StatusOK {
			t.Fatalf("POST /api/v1/plugins/install (%q) returned %d: %s", spacedSource, rec.Code, rec.Body.String())
		}
		var resp struct {
			Installed []plugins.PluginInfo `json:"installed"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("unmarshal response: %v (%s)", err, rec.Body.String())
		}
		if len(resp.Installed) != 1 || resp.Installed[0].ID != "spaced-plugin" || resp.Installed[0].SourceType != "git" || resp.Installed[0].Source != wantSpacedSource {
			t.Fatalf("unexpected spaced install result: %+v (want source=%q)", resp.Installed, wantSpacedSource)
		}
	})

	for _, bad := range []string{
		"file://server/share/repo",
		"file://192.0.2.1/share/repo",
		"file:////192.0.2.1/share/repo",
		`file://C://192.0.2.1/share/repo`,
		`file://C:\\192.0.2.1\share`,
		"file://user@localhost/C:/repo",
		"file://localhost:80/C:/repo",
		"file://localhost//server/share",
	} {
		body, _ := json.Marshal(map[string]any{"source": bad})
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/plugins/install", bytes.NewReader(body)))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("POST /api/v1/plugins/install (%q) returned %d, want 400: %s", bad, rec.Code, rec.Body.String())
		}
	}
}

func TestServerPluginInstallAndRemoveSyncsBundledSkillsAndHooks(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Fatalf("node is required for plugin lifecycle server test: %v", err)
	}

	home := t.TempDir()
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
  if (req.action === "install") {
    fs.writeFileSync(marker, "installed");
    console.log(JSON.stringify({ ok: true }));
    return;
  }
  if (req.action === "uninstall") {
    fs.rmSync(marker, { force: true });
    console.log(JSON.stringify({ ok: true }));
    return;
  }
  console.log(JSON.stringify({ ok: true }));
});
`
	if err := os.WriteFile(filepath.Join(srcDir, "hook.mjs"), []byte(hookJS), 0o644); err != nil {
		t.Fatal(err)
	}
	mf := `{
  "schemaVersion": 2,
  "id": "hcloud-mock",
  "name": "HCloud Mock",
  "version": "1.0.0",
  "kind": "extension",
  "skills": ["skills/hcloud-mock"],
  "mcpServers": [
    {
      "name": "hcloud-mock-mcp",
      "transport": "stdio",
      "command": "hcloud-mock-mcp"
    }
  ],
  "hook": {
    "command": ["node", "hook.mjs"],
    "timeoutSeconds": 15,
    "actions": ["install", "uninstall"]
  }
}`
	if err := os.WriteFile(filepath.Join(srcDir, plugins.ManifestFileName), []byte(mf), 0o644); err != nil {
		t.Fatal(err)
	}

	st, err := store.Open(filepath.Join(home, "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	pm := plugins.NewManager(filepath.Join(home, "plugins"), reg)
	lib := library.NewManager(filepath.Join(home, "library"), library.Options{HomeDir: home, DisablePATH: true})
	// Mirror real startup order: SetPluginsManager first, SetLibraryManager second.
	srv.SetPluginsManager(pm)
	srv.SetLibraryManager(lib)

	// 1. HTTP install plugin -> install hook creates marker + skill synced to ~/.claude/skills/hcloud-mock.
	body, _ := json.Marshal(plugins.InstallRequest{Source: srcDir})
	rec := httptest.NewRecorder()
	srv.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/plugins/install", bytes.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("install failed: %d %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(markerFile); err != nil {
		t.Fatalf("expected install hook marker file: %v", err)
	}
	claudeSkill := filepath.Join(claudeDir, "skills", "hcloud-mock")
	if _, err := os.Lstat(claudeSkill); err != nil {
		t.Fatalf("expected bundled skill synced to claude: %v", err)
	}
	claudeCfgRaw, err := os.ReadFile(filepath.Join(home, ".claude.json"))
	if err != nil || !strings.Contains(string(claudeCfgRaw), "hcloud-mock-mcp") {
		t.Fatalf("expected bundled MCP synced to ~/.claude.json: err=%v body=%s", err, string(claudeCfgRaw))
	}

	// 2. HTTP remove plugin -> uninstall hook removes marker + skill & MCP withdrawn from Claude.
	recDel := httptest.NewRecorder()
	srv.mux.ServeHTTP(recDel, httptest.NewRequest(http.MethodDelete, "/api/v1/plugins/hcloud-mock", nil))
	if recDel.Code != http.StatusOK {
		t.Fatalf("remove failed: %d %s", recDel.Code, recDel.Body.String())
	}
	if _, err := os.Stat(markerFile); !os.IsNotExist(err) {
		t.Fatalf("expected uninstall hook to remove marker file, err=%v", err)
	}
	if _, err := os.Lstat(claudeSkill); !os.IsNotExist(err) {
		t.Fatalf("expected bundled skill withdrawn from claude, err=%v", err)
	}
	claudeCfgAfter, err := os.ReadFile(filepath.Join(home, ".claude.json"))
	if err != nil || strings.Contains(string(claudeCfgAfter), "hcloud-mock-mcp") {
		t.Fatalf("expected bundled MCP withdrawn from ~/.claude.json: err=%v body=%s", err, string(claudeCfgAfter))
	}
}

func TestServerPluginSettingsGetSaveAndTestEndpoints(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Fatalf("node is required for plugin settings server test: %v", err)
	}

	home := t.TempDir()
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
  console.log(JSON.stringify({ ok: true }));
});
`
	if err := os.WriteFile(filepath.Join(srcDir, "hook.mjs"), []byte(hookJS), 0o644); err != nil {
		t.Fatal(err)
	}
	mf := `{
  "schemaVersion": 2,
  "id": "relay-srv-mock",
  "name": "Relay Server Mock",
  "version": "1.0.0",
  "kind": "extension",
  "settings": [
    { "key": "url", "label": "地址", "type": "text", "required": true },
    { "key": "token", "label": "令牌", "type": "secret", "required": true }
  ],
  "hook": {
    "command": ["node", "hook.mjs"],
    "timeoutSeconds": 15,
    "actions": ["configure", "test"]
  }
}`
	if err := os.WriteFile(filepath.Join(srcDir, plugins.ManifestFileName), []byte(mf), 0o644); err != nil {
		t.Fatal(err)
	}

	st, err := store.Open(filepath.Join(home, "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	pm := plugins.NewManager(filepath.Join(home, "plugins"), reg)
	srv.SetPluginsManager(pm)

	installBody, _ := json.Marshal(plugins.InstallRequest{Source: srcDir})
	rec := httptest.NewRecorder()
	srv.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/plugins/install", bytes.NewReader(installBody)))
	if rec.Code != http.StatusOK {
		t.Fatalf("install failed: %d %s", rec.Code, rec.Body.String())
	}

	// GET /api/v1/plugins must explicitly serialize settingsConfigured=false for unconfigured plugin.
	recList := httptest.NewRecorder()
	srv.mux.ServeHTTP(recList, httptest.NewRequest(http.MethodGet, "/api/v1/plugins", nil))
	if recList.Code != http.StatusOK || !strings.Contains(recList.Body.String(), `"settingsConfigured":false`) {
		t.Fatalf("expected settingsConfigured=false in GET /api/v1/plugins, got %d %s", recList.Code, recList.Body.String())
	}

	// GET settings -> unconfigured
	recGet := httptest.NewRecorder()
	srv.mux.ServeHTTP(recGet, httptest.NewRequest(http.MethodGet, "/api/v1/plugins/relay-srv-mock/settings", nil))
	if recGet.Code != http.StatusOK {
		t.Fatalf("GET settings failed: %d %s", recGet.Code, recGet.Body.String())
	}
	var snap plugins.SettingsSnapshot
	if err := json.Unmarshal(recGet.Body.Bytes(), &snap); err != nil {
		t.Fatal(err)
	}
	if snap.Configured || !snap.CanTest {
		t.Fatalf("unexpected initial GET settings snapshot: %+v", snap)
	}

	// POST test with invalid token -> ok=false
	testFailBody, _ := json.Marshal(plugins.SaveSettingsRequest{
		Values: map[string]any{"url": "https://example.com", "token": "wrong"},
	})
	recTestFail := httptest.NewRecorder()
	srv.mux.ServeHTTP(recTestFail, httptest.NewRequest(http.MethodPost, "/api/v1/plugins/relay-srv-mock/settings/test", bytes.NewReader(testFailBody)))
	if recTestFail.Code != http.StatusOK {
		t.Fatalf("POST test failed: %d %s", recTestFail.Code, recTestFail.Body.String())
	}
	var testFailRes plugins.SettingsTestResult
	if err := json.Unmarshal(recTestFail.Body.Bytes(), &testFailRes); err != nil {
		t.Fatal(err)
	}
	if testFailRes.OK || !strings.Contains(testFailRes.Message, "401") {
		t.Fatalf("expected failed probe result, got %+v", testFailRes)
	}

	// PUT settings -> saves and redacts secret in HTTP body
	saveBody, _ := json.Marshal(plugins.SaveSettingsRequest{
		Values: map[string]any{"url": "https://example.com", "token": "valid-tok-8888"},
	})
	recSave := httptest.NewRecorder()
	srv.mux.ServeHTTP(recSave, httptest.NewRequest(http.MethodPut, "/api/v1/plugins/relay-srv-mock/settings", bytes.NewReader(saveBody)))
	if recSave.Code != http.StatusOK {
		t.Fatalf("PUT settings failed: %d %s", recSave.Code, recSave.Body.String())
	}
	if strings.Contains(recSave.Body.String(), "valid-tok-8888") {
		t.Fatalf("HTTP response leaked plaintext secret: %s", recSave.Body.String())
	}
	var saveResp struct {
		Settings plugins.SettingsSnapshot `json:"settings"`
		Plugin   plugins.PluginInfo       `json:"plugin"`
	}
	if err := json.Unmarshal(recSave.Body.Bytes(), &saveResp); err != nil {
		t.Fatal(err)
	}
	if !saveResp.Settings.Configured || saveResp.Plugin.SettingsConfigured == nil || !*saveResp.Plugin.SettingsConfigured || saveResp.Settings.Secrets["token"] != "••••8888" {
		t.Fatalf("unexpected save response: %+v", saveResp)
	}

	// POST test with empty token -> uses stored secret -> ok=true
	testOKBody, _ := json.Marshal(plugins.SaveSettingsRequest{
		Values: map[string]any{"url": "https://example.com", "token": ""},
	})
	recTestOK := httptest.NewRecorder()
	srv.mux.ServeHTTP(recTestOK, httptest.NewRequest(http.MethodPost, "/api/v1/plugins/relay-srv-mock/settings/test", bytes.NewReader(testOKBody)))
	if recTestOK.Code != http.StatusOK {
		t.Fatalf("POST test OK failed: %d %s", recTestOK.Code, recTestOK.Body.String())
	}
	var testOKRes plugins.SettingsTestResult
	if err := json.Unmarshal(recTestOK.Body.Bytes(), &testOKRes); err != nil {
		t.Fatal(err)
	}
	if !testOKRes.OK || !strings.Contains(testOKRes.Message, "中继连通正常") {
		t.Fatalf("expected OK probe result using stored secret, got %+v", testOKRes)
	}
}
