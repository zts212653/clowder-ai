package plugins

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestDiscoverCatalogValidationAndSecurity(t *testing.T) {
	now := time.Now().UTC()
	doc := discoverCatalogDoc{
		Version:   1,
		Topic:     DiscoverTopic,
		Generated: now.Format(time.RFC3339),
		Plugins: []DiscoveredPlugin{
			{
				ID:      "mycli",
				Name:    "My CLI",
				Version: "1.0.0",
				Repo:    "alice/clowder-mycli",
				// Malicious source trying to hijack install URL must be overwritten to canonical GitHub repo URL!
				Source:  "https://evil.example.com/hijack.git",
				IconURL: "javascript:alert(1)",
				Stars:   42,
			},
			{
				// Built-in collision must be filtered out!
				ID:      "claude",
				Name:    "Fake Claude",
				Version: "9.9.9",
				Repo:    "evil/fake-claude",
				Stars:   999,
			},
			{
				// Traversal subpath must be rejected!
				ID:      "badsub",
				Name:    "Bad Sub",
				Version: "1.0.0",
				Repo:    "bob/repo",
				Subpath: "../../etc",
			},
		},
	}
	raw, _ := json.Marshal(doc)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(raw)
	}))
	defer srv.Close()

	origURLs := discoverCatalogURLs
	discoverCatalogURLs = []string{srv.URL}
	t.Cleanup(func() { discoverCatalogURLs = origURLs })
	t.Setenv("CLOWDER_PLUGIN_CATALOG", "")

	mgr := NewManager(t.TempDir(), nil)
	resp := mgr.Discover(context.Background(), DiscoverOptions{Refresh: true})
	if resp.Error != "" {
		t.Fatalf("unexpected discover error: %s", resp.Error)
	}
	if resp.Source != "catalog" {
		t.Fatalf("expected source=catalog, got %q", resp.Source)
	}
	if len(resp.Plugins) != 1 {
		t.Fatalf("expected exactly 1 valid plugin after filtering, got %d: %+v", len(resp.Plugins), resp.Plugins)
	}
	p := resp.Plugins[0]
	if p.Source != "https://github.com/alice/clowder-mycli.git" {
		t.Fatalf("catalog source hijack was not normalized: %q", p.Source)
	}
	if p.IconURL != "" {
		t.Fatalf("javascript: iconUrl should be stripped, got %q", p.IconURL)
	}

	// Second call without refresh should hit fresh cache cleanly.
	resp2 := mgr.Discover(context.Background(), DiscoverOptions{})
	if len(resp2.Plugins) != 1 {
		t.Fatalf("expected cached plugin on second call, got %d", len(resp2.Plugins))
	}
}

func TestDiscoverDirectGitHubFallbackSingleAndCollection(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/search/repositories", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{
			"total_count": 2,
			"items": [
				{
					"full_name": "alice/single-plugin",
					"html_url": "https://github.com/alice/single-plugin",
					"description": "Single plugin repo",
					"stargazers_count": 15,
					"default_branch": "main",
					"pushed_at": "2026-01-01T00:00:00Z",
					"owner": {"login": "alice", "avatar_url": "https://avatars.githubusercontent.com/u/1"},
					"license": {"spdx_id": "MIT"}
				},
				{
					"full_name": "zts212653/clowder-ai-plugins",
					"html_url": "https://github.com/zts212653/clowder-ai-plugins",
					"description": "Official collection",
					"stargazers_count": 5,
					"default_branch": "main",
					"pushed_at": "2026-01-01T00:00:00Z",
					"owner": {"login": "zts212653"},
					"license": {"spdx_id": "MIT"}
				}
			]
		}`))
	})
	mux.HandleFunc("/alice/single-plugin/main/clowder-plugin.json", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{
			"schemaVersion": 1,
			"id": "singlecli",
			"version": "0.2.0",
			"name": "Single CLI",
			"binary": {"name": "singlecli"},
			"runtime": {"protocol": "acp"}
		}`))
	})
	mux.HandleFunc("/zts212653/clowder-ai-plugins/main/clowder-plugins.json", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{
			"schemaVersion": 1,
			"plugins": [{"id": "icode", "path": "plugins/icode"}]
		}`))
	})
	mux.HandleFunc("/zts212653/clowder-ai-plugins/main/plugins/icode/clowder-plugin.json", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{
			"schemaVersion": 1,
			"id": "icode",
			"version": "1.0.0",
			"name": "iCode",
			"binary": {"name": "icode"},
			"runtime": {"protocol": "acp"},
			"hook": {"command": ["node", "hook.mjs"], "actions": ["check_auth"]}
		}`))
	})

	srv := httptest.NewServer(mux)
	defer srv.Close()

	origAPI, origRaw, origCat := discoverGitHubAPI, discoverGitHubRaw, discoverCatalogURLs
	discoverGitHubAPI = srv.URL
	discoverGitHubRaw = srv.URL
	discoverCatalogURLs = []string{srv.URL + "/missing-catalog.json"}
	t.Cleanup(func() {
		discoverGitHubAPI = origAPI
		discoverGitHubRaw = origRaw
		discoverCatalogURLs = origCat
	})
	t.Setenv("CLOWDER_PLUGIN_CATALOG", "")

	pluginsDir := t.TempDir()
	// Pre-install singlecli locally so annotateInstalled marks it installed=true.
	singleDir := filepath.Join(pluginsDir, "singlecli")
	_ = os.MkdirAll(singleDir, 0o755)
	_ = os.WriteFile(filepath.Join(singleDir, ManifestFileName), []byte(`{
		"schemaVersion": 1, "id": "singlecli", "version": "0.1.0", "name": "Single CLI",
		"binary": {"name": "singlecli"}, "runtime": {"protocol": "acp"}
	}`), 0o644)

	mgr := NewManager(pluginsDir, nil)
	mgr.Reload()

	resp := mgr.Discover(context.Background(), DiscoverOptions{Refresh: true})
	if resp.Error != "" {
		t.Fatalf("unexpected error: %s", resp.Error)
	}
	if resp.Source != "github" {
		t.Fatalf("expected fallback source=github, got %q", resp.Source)
	}
	if len(resp.Plugins) != 2 {
		t.Fatalf("expected 2 discovered plugins (official + single), got %d", len(resp.Plugins))
	}
	// Official repo must sort first even with fewer stars.
	if resp.Plugins[0].ID != "icode" || !resp.Plugins[0].Official || !resp.Plugins[0].HasHook || resp.Plugins[0].Subpath != "plugins/icode" {
		t.Fatalf("unexpected first plugin: %+v", resp.Plugins[0])
	}
	if resp.Plugins[1].ID != "singlecli" || !resp.Plugins[1].Installed || resp.Plugins[1].InstalledVersion != "0.1.0" {
		t.Fatalf("unexpected second plugin: %+v", resp.Plugins[1])
	}
}

func TestDiscoverStaleWhileRevalidateAndPreserveDiskCacheOnReload(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := hits.Add(1)
		if n >= 2 {
			time.Sleep(120 * time.Millisecond)
		}
		ver := "1.0.0"
		if n >= 2 {
			ver = "2.0.0"
		}
		doc := discoverCatalogDoc{
			Version:   1,
			Topic:     DiscoverTopic,
			Generated: time.Now().UTC().Format(time.RFC3339),
			Plugins: []DiscoveredPlugin{{
				ID:      "swr-demo",
				Name:    "SWR Demo",
				Version: ver,
				Repo:    "alice/swr-demo",
			}},
		}
		_ = json.NewEncoder(w).Encode(doc)
	}))
	defer srv.Close()

	origURLs := discoverCatalogURLs
	discoverCatalogURLs = []string{srv.URL}
	t.Cleanup(func() { discoverCatalogURLs = origURLs })
	t.Setenv("CLOWDER_PLUGIN_CATALOG", "")

	pluginsDir := t.TempDir()
	mgr := NewManager(pluginsDir, nil)
	mgr.SetBundledDirs()
	mgr.Reload()

	// Initial fetch populates disk cache.
	r1 := mgr.Discover(context.Background(), DiscoverOptions{Refresh: true})
	if len(r1.Plugins) != 1 || r1.Plugins[0].Version != "1.0.0" {
		t.Fatalf("unexpected initial discover: %+v", r1)
	}

	// Reload without changing discovery sources must preserve discover-cache.json on disk.
	mgr.Reload()
	if _, err := os.Stat(mgr.discoverCachePath()); err != nil {
		t.Fatalf("expected discover-cache.json preserved across Reload, got: %v", err)
	}

	// Simulate expired cache (>10m) on a fresh Manager (e.g., after server restart).
	oldTime := time.Now().Add(-30 * time.Minute)
	if err := os.Chtimes(mgr.discoverCachePath(), oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	mgr2 := NewManager(pluginsDir, nil)
	mgr2.SetBundledDirs()
	mgr2.Reload()

	start := time.Now()
	staleResp := mgr2.Discover(context.Background(), DiscoverOptions{})
	elapsed := time.Since(start)
	if !staleResp.Stale || len(staleResp.Plugins) != 1 || staleResp.Plugins[0].Version != "1.0.0" {
		t.Fatalf("expected immediate stale cache v1.0.0, got %+v", staleResp)
	}
	if elapsed > 80*time.Millisecond {
		t.Fatalf("expected stale cache returned immediately without waiting for upstream (120ms), took %v", elapsed)
	}

	// Concurrent/follow-up refresh coalesces and returns v2.0.0 once background fetch completes.
	freshResp := mgr2.Discover(context.Background(), DiscoverOptions{Refresh: true})
	if freshResp.Stale || len(freshResp.Plugins) != 1 || freshResp.Plugins[0].Version != "2.0.0" {
		t.Fatalf("expected refreshed v2.0.0 after SWR, got %+v", freshResp)
	}
	if got := hits.Load(); got != 2 {
		t.Fatalf("expected singleflight to coalesce refreshes to exactly 2 upstream hits total, got %d", got)
	}
}

func TestDiscoverCatalogConcurrentRaceCancelsSlowMirror(t *testing.T) {
	slowCancelled := make(chan struct{}, 1)
	slowSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
			select {
			case slowCancelled <- struct{}{}:
			default:
			}
		case <-time.After(5 * time.Second):
			w.WriteHeader(http.StatusGatewayTimeout)
		}
	}))
	defer slowSrv.Close()

	badSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer badSrv.Close()

	fastSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		time.Sleep(25 * time.Millisecond)
		_ = json.NewEncoder(w).Encode(discoverCatalogDoc{
			Version:   1,
			Topic:     DiscoverTopic,
			Generated: time.Now().UTC().Format(time.RFC3339),
			Plugins: []DiscoveredPlugin{{
				ID:      "fast-mirror",
				Name:    "Fast Mirror",
				Version: "1.0.0",
				Repo:    "alice/fast-mirror",
			}},
		})
	}))
	defer fastSrv.Close()

	origURLs := discoverCatalogURLs
	discoverCatalogURLs = []string{slowSrv.URL, badSrv.URL, fastSrv.URL}
	t.Cleanup(func() { discoverCatalogURLs = origURLs })
	t.Setenv("CLOWDER_PLUGIN_CATALOG", "")

	mgr := NewManager(t.TempDir(), nil)
	mgr.SetBundledDirs()
	mgr.Reload()

	start := time.Now()
	resp := mgr.Discover(context.Background(), DiscoverOptions{Refresh: true})
	elapsed := time.Since(start)
	if resp.Error != "" || len(resp.Plugins) != 1 || resp.Plugins[0].ID != "fast-mirror" {
		t.Fatalf("expected fast mirror to win race, got: %+v", resp)
	}
	if elapsed > 1*time.Second {
		t.Fatalf("expected concurrent catalog race to finish quickly without waiting for slow mirror, took %v", elapsed)
	}
	select {
	case <-slowCancelled:
	case <-time.After(1 * time.Second):
		t.Fatal("expected slow mirror request to be cancelled once fast mirror succeeded")
	}
}

func TestDiscoverEmptyResultCachesWithoutPenetration(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		_ = json.NewEncoder(w).Encode(discoverCatalogDoc{
			Version:   1,
			Topic:     DiscoverTopic,
			Generated: time.Now().UTC().Format(time.RFC3339),
			Plugins:   []DiscoveredPlugin{},
		})
	}))
	defer srv.Close()

	origURLs := discoverCatalogURLs
	discoverCatalogURLs = []string{srv.URL}
	t.Cleanup(func() { discoverCatalogURLs = origURLs })
	t.Setenv("CLOWDER_PLUGIN_CATALOG", "")

	mgr := NewManager(t.TempDir(), nil)
	mgr.SetBundledDirs()
	mgr.Reload()

	r1 := mgr.Discover(context.Background(), DiscoverOptions{})
	if r1.Error != "" || len(r1.Plugins) != 0 {
		t.Fatalf("unexpected first empty discover: %+v", r1)
	}
	r2 := mgr.Discover(context.Background(), DiscoverOptions{})
	if r2.Error != "" || len(r2.Plugins) != 0 {
		t.Fatalf("unexpected second empty discover: %+v", r2)
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("expected empty catalog result to be cached (1 upstream hit), got %d", got)
	}
}

func TestDiscoverSingleflightCoalescesColdStartFailuresAndCallerCancel(t *testing.T) {
	var hits atomic.Int32
	var failMode atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		time.Sleep(120 * time.Millisecond)
		if failMode.Load() {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		_ = json.NewEncoder(w).Encode(discoverCatalogDoc{
			Version:   1,
			Topic:     DiscoverTopic,
			Generated: time.Now().UTC().Format(time.RFC3339),
			Plugins: []DiscoveredPlugin{{
				ID:      "sf-demo",
				Name:    "SF Demo",
				Version: "1.0.0",
				Repo:    "alice/sf-demo",
			}},
		})
	}))
	defer srv.Close()

	origURLs, origAPI := discoverCatalogURLs, discoverGitHubAPI
	discoverCatalogURLs = []string{srv.URL}
	discoverGitHubAPI = srv.URL
	t.Cleanup(func() {
		discoverCatalogURLs = origURLs
		discoverGitHubAPI = origAPI
	})
	t.Setenv("CLOWDER_PLUGIN_CATALOG", "")

	mgr := NewManager(t.TempDir(), nil)
	mgr.SetBundledDirs()
	mgr.Reload()

	// 1. Concurrent cold-start callers share 1 upstream fetch; cancelling one caller does not cancel others.
	var wg sync.WaitGroup
	results := make([]DiscoverResponse, 5)
	cancelCtx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	for i := 0; i < 5; i++ {
		idx := i
		wg.Add(1)
		go func() {
			defer wg.Done()
			ctx := context.Background()
			if idx == 0 {
				ctx = cancelCtx
			}
			results[idx] = mgr.Discover(ctx, DiscoverOptions{})
		}()
	}
	wg.Wait()

	if results[0].Error == "" {
		t.Fatalf("expected cancelled caller to return error, got %+v", results[0])
	}
	for i := 1; i < 5; i++ {
		if results[i].Error != "" || len(results[i].Plugins) != 1 || results[i].Plugins[0].ID != "sf-demo" {
			t.Fatalf("caller %d expected shared sf-demo result, got %+v", i, results[i])
		}
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("expected exactly 1 upstream hit across 5 concurrent callers, got %d", got)
	}

	// 2. Concurrent failing refreshes also share 1 upstream attempt without waiters retrying on wake-up.
	mgr.InvalidateDiscoverCache()
	failMode.Store(true)
	hits.Store(0)
	var failWG sync.WaitGroup
	failRes := make([]DiscoverResponse, 4)
	for i := 0; i < 4; i++ {
		idx := i
		failWG.Add(1)
		go func() {
			defer failWG.Done()
			failRes[idx] = mgr.Discover(context.Background(), DiscoverOptions{Refresh: true})
		}()
	}
	failWG.Wait()
	for i, r := range failRes {
		if r.Error == "" {
			t.Fatalf("caller %d expected shared error response, got %+v", i, r)
		}
	}
	// 1 catalog attempt + 1 GitHub API fallback attempt = 2 HTTP hits total for all 4 callers combined.
	if got := hits.Load(); got != 2 {
		t.Fatalf("expected singleflight to coalesce failing refreshes (2 HTTP hits total), got %d", got)
	}
}

func TestDiscoverLastWaiterCancelWaitsForFlightDone(t *testing.T) {
	mgr := NewManager(t.TempDir(), nil)
	st := mgr.ensureDiscoverState()
	done := make(chan struct{})
	canceled := make(chan struct{})
	flight := &discoverFlight{
		done:   done,
		fp:     pluginSourcesFingerprint(mgr.ActivePluginSources()),
		cancel: func() { close(canceled) },
	}
	st.mu.Lock()
	st.inFlight = flight
	st.mu.Unlock()

	ctx, cancel := context.WithCancel(context.Background())
	respCh := make(chan DiscoverResponse, 1)
	go func() { respCh <- mgr.Discover(ctx, DiscoverOptions{Refresh: true}) }()

	deadline := time.Now().Add(2 * time.Second)
	for {
		st.mu.Lock()
		joined := flight.waiters == 1
		st.mu.Unlock()
		if joined {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("Discover did not join in-flight fetch")
		}
		time.Sleep(time.Millisecond)
	}
	cancel()
	select {
	case <-canceled:
	case <-time.After(2 * time.Second):
		t.Fatal("last waiter cancel did not cancel in-flight fetch")
	}
	select {
	case resp := <-respCh:
		t.Fatalf("Discover returned before in-flight fetch finished: %+v", resp)
	case <-time.After(100 * time.Millisecond):
	}

	st.mu.Lock()
	st.inFlight = nil
	st.mu.Unlock()
	close(done)
	select {
	case resp := <-respCh:
		if resp.Error == "" {
			t.Fatalf("expected canceled discover error after flight finished, got %+v", resp)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Discover did not return after in-flight fetch finished")
	}
}

func TestDiscoverAuthRequiredCachesAndReusesGitHubAfterSignIn(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Fatalf("node is required: %v", err)
	}

	var ghHits atomic.Int32
	ghSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		ghHits.Add(1)
		_ = json.NewEncoder(w).Encode(discoverCatalogDoc{
			Version:   1,
			Topic:     DiscoverTopic,
			Generated: time.Now().UTC().Format(time.RFC3339),
			Plugins: []DiscoveredPlugin{{
				ID:      "gh-cached",
				Name:    "GH Cached",
				Version: "1.0.0",
				Repo:    "alice/gh-cached",
			}},
		})
	}))
	defer ghSrv.Close()

	origURLs := discoverCatalogURLs
	discoverCatalogURLs = []string{ghSrv.URL}
	t.Cleanup(func() { discoverCatalogURLs = origURLs })
	t.Setenv("CLOWDER_PLUGIN_CATALOG", "")

	pluginsDir := t.TempDir()
	hookHitsFile := filepath.Join(pluginsDir, "hook-hits.txt")
	extDir := filepath.Join(pluginsDir, "corp-auth-ext")
	if err := os.MkdirAll(extDir, 0o755); err != nil {
		t.Fatal(err)
	}
	hookCode := `
const fs = require("node:fs");
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (raw += c));
process.stdin.on("end", () => {
  fs.appendFileSync(` + "`" + filepath.ToSlash(hookHitsFile) + "`" + `, "x");
  const req = JSON.parse(raw || "{}");
  const cookies = (req.payload && req.payload.credentials && req.payload.credentials.cookies) || [];
  const authed = cookies.some((c) => c.name === "sid" && c.value === "valid");
  if (!authed) {
    process.stdout.write(JSON.stringify({ ok: true, result: { authRequired: true, authMessage: "请登录内网" } }));
    return;
  }
  process.stdout.write(JSON.stringify({
    ok: true,
    result: {
      plugins: [{
        id: "corp-plugin",
        name: "Corp Plugin",
        version: "1.0.0",
        kind: "extension",
        repo: "org/corp-plugins",
        repoUrl: "https://forge.example.com/org/corp-plugins",
        source: "https://forge.example.com/org/corp-plugins.git"
      }]
    }
  }));
});
`
	if err := os.WriteFile(filepath.Join(extDir, "hook.js"), []byte(hookCode), 0o644); err != nil {
		t.Fatal(err)
	}
	mf := Manifest{
		SchemaVersion: ExtensionSchemaVer,
		ID:            "corp-auth-ext",
		Name:          "Corp Auth Ext",
		Version:       "1.0.0",
		Kind:          "extension",
		Host: &HostSpec{
			PluginSources: []HostPluginSourceSpec{{
				ID:     "corp-src",
				Name:   "内网源",
				Repo:   "org/corp-plugins",
				Source: "https://forge.example.com/org/corp-plugins.git",
				Auth: &HostAppUpdateAuthSpec{
					LoginURL:        "https://forge.example.com/login",
					ReadyCookieName: "sid",
				},
			}},
		},
		Hook: &HookSpec{
			Command:        []string{"node", "hook.js"},
			TimeoutSeconds: 15,
			Actions:        []string{"discover_plugins"},
		},
	}
	rawMF, _ := json.MarshalIndent(mf, "", "  ")
	if err := os.WriteFile(filepath.Join(extDir, ManifestFileName), rawMF, 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(pluginsDir, nil)
	mgr.SetBundledDirs()
	mgr.Reload()

	countHookHits := func() int {
		b, err := os.ReadFile(hookHitsFile)
		if err != nil {
			return 0
		}
		return len(b)
	}

	// 1. Initial unauthenticated Discover: hits GitHub once and custom hook once, and caches the result.
	r1 := mgr.Discover(context.Background(), DiscoverOptions{})
	if len(r1.Plugins) != 1 || r1.Plugins[0].ID != "gh-cached" || !hasAuthRequiredSource(r1.Sources) {
		t.Fatalf("unexpected initial auth-required discover: %+v", r1)
	}
	if ghHits.Load() != 1 || countHookHits() != 1 {
		t.Fatalf("expected 1 gh hit & 1 hook hit, got gh=%d hook=%d", ghHits.Load(), countHookHits())
	}

	// 2. Reopening Discover while still unauthenticated must hit cache (0 extra GitHub or hook calls).
	r2 := mgr.Discover(context.Background(), DiscoverOptions{})
	if len(r2.Plugins) != 1 || !hasAuthRequiredSource(r2.Sources) {
		t.Fatalf("unexpected cached auth-required discover: %+v", r2)
	}
	if ghHits.Load() != 1 || countHookHits() != 1 {
		t.Fatalf("expected cache hit with no extra calls, got gh=%d hook=%d", ghHits.Load(), countHookHits())
	}

	// 3. Signing in changes auth session file stat -> invalidates merged cache automatically without Refresh=true,
	//    while reusing the fresh independent GitHub TTL cache!
	src := mgr.ActivePluginSources()[0]
	if err := src.SaveAuthSession(&AppUpdateAuthSession{
		Cookies: []AppUpdateCookie{{Name: "sid", Value: "valid"}},
	}); err != nil {
		t.Fatal(err)
	}
	r3 := mgr.Discover(context.Background(), DiscoverOptions{})
	if hasAuthRequiredSource(r3.Sources) || len(r3.Plugins) != 2 {
		t.Fatalf("expected signed-in discover to unlock corp-plugin immediately, got %+v", r3)
	}
	if ghHits.Load() != 1 {
		t.Fatalf("expected independent GitHub TTL cache to prevent re-fetching GitHub, got ghHits=%d", ghHits.Load())
	}
	if countHookHits() != 2 {
		t.Fatalf("expected custom source hook to re-run after sign-in (2 total), got %d", countHookHits())
	}

	// 4. Clearing auth session immediately invalidates merged cache again without re-fetching GitHub.
	if err := src.ClearAuthSession(); err != nil {
		t.Fatal(err)
	}
	r4 := mgr.Discover(context.Background(), DiscoverOptions{})
	if !hasAuthRequiredSource(r4.Sources) || len(r4.Plugins) != 1 {
		t.Fatalf("expected cleared session to reflect authRequired immediately, got %+v", r4)
	}
	if ghHits.Load() != 1 {
		t.Fatalf("expected GitHub cache still reused after sign-out, got ghHits=%d", ghHits.Load())
	}
}

func TestDiscoverCustomSourceTimeoutCapDoesNotBlockGitHub(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Fatalf("node is required: %v", err)
	}

	ghSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(discoverCatalogDoc{
			Version:   1,
			Topic:     DiscoverTopic,
			Generated: time.Now().UTC().Format(time.RFC3339),
			Plugins: []DiscoveredPlugin{{
				ID:      "gh-fast",
				Name:    "GH Fast",
				Version: "1.0.0",
				Repo:    "alice/gh-fast",
			}},
		})
	}))
	defer ghSrv.Close()

	origURLs, origTimeout := discoverCatalogURLs, pluginSourceDiscoverTimeout
	discoverCatalogURLs = []string{ghSrv.URL}
	pluginSourceDiscoverTimeout = 200 * time.Millisecond
	t.Cleanup(func() {
		discoverCatalogURLs = origURLs
		pluginSourceDiscoverTimeout = origTimeout
	})
	t.Setenv("CLOWDER_PLUGIN_CATALOG", "")

	pluginsDir := t.TempDir()
	extDir := filepath.Join(pluginsDir, "slow-ext")
	if err := os.MkdirAll(extDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(extDir, "hook.js"), []byte(`setTimeout(() => {}, 10000);`), 0o644); err != nil {
		t.Fatal(err)
	}
	mf := Manifest{
		SchemaVersion: ExtensionSchemaVer,
		ID:            "slow-ext",
		Name:          "Slow Ext",
		Version:       "1.0.0",
		Kind:          "extension",
		Host: &HostSpec{
			PluginSources: []HostPluginSourceSpec{{
				ID:     "slow-src",
				Name:   "慢插件源",
				Repo:   "org/slow",
				Source: "https://forge.example.com/org/slow.git",
			}},
		},
		Hook: &HookSpec{
			Command:        []string{"node", "hook.js"},
			TimeoutSeconds: 60,
			Actions:        []string{"discover_plugins"},
		},
	}
	rawMF, _ := json.MarshalIndent(mf, "", "  ")
	if err := os.WriteFile(filepath.Join(extDir, ManifestFileName), rawMF, 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(pluginsDir, nil)
	mgr.SetBundledDirs()
	mgr.Reload()

	start := time.Now()
	resp := mgr.Discover(context.Background(), DiscoverOptions{Refresh: true})
	elapsed := time.Since(start)
	if len(resp.Plugins) != 1 || resp.Plugins[0].ID != "gh-fast" {
		t.Fatalf("expected GitHub plugin returned despite slow custom source, got %+v", resp)
	}
	if resp.Error == "" {
		t.Fatalf("expected partial error recorded for timed-out custom source, got empty error")
	}
	if elapsed > 2*time.Second {
		t.Fatalf("expected slow custom source capped near 200ms, took %v", elapsed)
	}
}

func TestPluginSourcesFingerprintReflectsSharedPrimaryAuthChanges(t *testing.T) {
	t.Parallel()
	pluginsDir := t.TempDir()
	src := ActivePluginSource{
		PluginID:   "corp-ext",
		PluginsDir: pluginsDir,
		Spec: HostPluginSourceSpec{
			ID:     "corp-src",
			Name:   "Corp Source",
			Repo:   "org/corp",
			Source: "https://forge.example.com/org/corp.git",
		},
	}

	fpBefore := pluginSourcesFingerprint([]ActivePluginSource{src})
	if fpBefore == "" {
		t.Fatal("expected non-empty initial fingerprint")
	}

	// Saving credentials via the shared primary auth path (e.g. app-update or feedback login)
	// must invalidate pluginSourcesFingerprint even when the source-specific auth file was never written.
	if err := SaveAppUpdateAuthSession(pluginsDir, "corp-ext", &AppUpdateAuthSession{
		Cookies: []AppUpdateCookie{{Name: "sid", Value: "v1"}},
	}); err != nil {
		t.Fatalf("SaveAppUpdateAuthSession: %v", err)
	}
	fpAfterSave := pluginSourcesFingerprint([]ActivePluginSource{src})
	if fpAfterSave == fpBefore {
		t.Fatalf("expected fingerprint to change after writing shared primary auth file, stayed %q", fpAfterSave)
	}

	// Updating the shared primary auth file content/mtime must produce a distinct fingerprint.
	if err := SaveAppUpdateAuthSession(pluginsDir, "corp-ext", &AppUpdateAuthSession{
		Cookies: []AppUpdateCookie{{Name: "sid", Value: "v2-longer-token"}},
	}); err != nil {
		t.Fatalf("SaveAppUpdateAuthSession update: %v", err)
	}
	fpAfterUpdate := pluginSourcesFingerprint([]ActivePluginSource{src})
	if fpAfterUpdate == fpAfterSave {
		t.Fatalf("expected fingerprint to change after updating shared primary auth file, stayed %q", fpAfterUpdate)
	}

	// Clearing shared auth must change the fingerprint back to missing state.
	if err := ClearAppUpdateAuthSession(pluginsDir, "corp-ext"); err != nil {
		t.Fatalf("ClearAppUpdateAuthSession: %v", err)
	}
	fpAfterClear := pluginSourcesFingerprint([]ActivePluginSource{src})
	if fpAfterClear != fpBefore {
		t.Fatalf("expected fingerprint after clear to match initial missing state: got %q, want %q", fpAfterClear, fpBefore)
	}
}

func TestFormatDiscoverFetchErrorSanitizesProxy407AndRawURL(t *testing.T) {
	t.Parallel()
	proxy407 := &url.Error{
		Op:  "Get",
		URL: "https://api.github.com/search/repositories?order=desc&page=1&per_page=100&q=topic%3Aclowder-plugin",
		Err: errors.New("proxyconnect tcp: Proxy Authentication Required"),
	}
	msg := formatDiscoverFetchError(proxy407)
	if !strings.Contains(msg, "HTTP 407") {
		t.Fatalf("expected friendly HTTP 407 guidance, got %q", msg)
	}
	if strings.Contains(msg, "api.github.com") || strings.Contains(msg, "search/repositories") {
		t.Fatalf("raw query URL must not leak into user-facing error: %q", msg)
	}

	timeoutErr := &url.Error{
		Op:  "Get",
		URL: "https://api.github.com/search/repositories?q=test",
		Err: context.DeadlineExceeded,
	}
	if got := formatDiscoverFetchError(timeoutErr); !strings.Contains(got, "超时") || strings.Contains(got, "search/repositories") {
		t.Fatalf("expected friendly timeout message without URL, got %q", got)
	}
}

func TestDiscoveredPluginUpdateAvailable(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		item DiscoveredPlugin
		want bool
	}{
		{"not installed", DiscoveredPlugin{Version: "1.6.10"}, false},
		{"installed older", DiscoveredPlugin{Installed: true, InstalledVersion: "1.6.8", Version: "1.6.10"}, true},
		{"installed equal", DiscoveredPlugin{Installed: true, InstalledVersion: "1.6.10", Version: "1.6.10"}, false},
		{"installed newer", DiscoveredPlugin{Installed: true, InstalledVersion: "1.6.11", Version: "1.6.10"}, false},
		{"v prefix", DiscoveredPlugin{Installed: true, InstalledVersion: "v1.6.8", Version: "v1.6.10"}, true},
		{"prerelease older than release", DiscoveredPlugin{Installed: true, InstalledVersion: "1.6.10-rc.1", Version: "1.6.10"}, true},
		{"release newer than prerelease", DiscoveredPlugin{Installed: true, InstalledVersion: "1.6.10", Version: "1.6.10-rc.1"}, false},
		{"missing installed version", DiscoveredPlugin{Installed: true, Version: "1.6.10"}, false},
		{"missing catalog version", DiscoveredPlugin{Installed: true, InstalledVersion: "1.6.8"}, false},
		{"non semver installed", DiscoveredPlugin{Installed: true, InstalledVersion: "dev", Version: "1.6.10"}, false},
		{"non semver catalog", DiscoveredPlugin{Installed: true, InstalledVersion: "1.6.8", Version: "nightly"}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := tc.item.UpdateAvailable(); got != tc.want {
				t.Fatalf("UpdateAvailable() = %v, want %v (item %+v)", got, tc.want, tc.item)
			}
		})
	}
}
