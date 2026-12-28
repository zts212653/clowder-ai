package plugins

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/netproxy"
)

func TestHostExtensionManifestValidation(t *testing.T) {
	t.Parallel()
	valid := Manifest{
		SchemaVersion: ExtensionSchemaVer,
		ID:            "intranet-ext",
		Name:          "Intranet Host",
		Version:       "1.0.0",
		Kind:          "extension",
		Hook: &HookSpec{
			Command: []string{"node", "hook.mjs"},
			Actions: []string{"feedback_status", "feedback_submit", "discover_plugins"},
		},
		Host: &HostSpec{
			Feedback: &HostFeedbackSpec{
				Provider:    "GitForge",
				Repo:        "org/app",
				RepoURL:     "https://code.example.com/org/app",
				IssuesURL:   "https://code.example.com/org/app/issues",
				NewIssueURL: "https://code.example.com/org/app/issues/new",
				CLIName:     "forge-cli",
			},
			PluginSources: []HostPluginSourceSpec{
				{
					ID:       "forge-internal",
					Name:     "GitForge 内网",
					Badge:    "内网",
					Repo:     "org/plugins",
					RepoURL:  "https://code.example.com/org/plugins",
					Source:   "ssh://git@code.example.com:2222/org/plugins.git",
					Official: true,
				},
			},
		},
	}
	if err := valid.Validate(); err != nil {
		t.Fatalf("expected valid host extension manifest, got: %v", err)
	}
	if valid.Hook == nil {
		t.Fatal("expected Hook preserved when Host is configured")
	}
	if valid.Host.PluginSources[0].Priority != 100 {
		t.Fatalf("expected default source priority 100, got %d", valid.Host.PluginSources[0].Priority)
	}

	// Reserved source ID "github" must be rejected.
	badSource := valid
	badSource.Host = &HostSpec{
		PluginSources: []HostPluginSourceSpec{{ID: "github", Name: "Fake GH"}},
	}
	if err := badSource.Validate(); err == nil {
		t.Fatal("expected error for reserved source id github")
	}

	// Non-HTTP feedback URL must be rejected.
	badFeedback := valid
	badFeedback.Host = &HostSpec{
		Feedback: &HostFeedbackSpec{Provider: "GitForge", RepoURL: "javascript:alert(1)"},
	}
	if err := badFeedback.Validate(); err == nil {
		t.Fatal("expected error for invalid feedback repoUrl")
	}

	// Invalid feedback browser auth URL must be rejected.
	badFeedbackAuth := valid
	badFeedbackAuth.Host = &HostSpec{
		Feedback: &HostFeedbackSpec{
			Provider: "GitForge",
			Auth:     &HostAppUpdateAuthSpec{LoginURL: "javascript:alert(1)"},
		},
	}
	if err := badFeedbackAuth.Validate(); err == nil {
		t.Fatal("expected error for invalid feedback auth loginUrl")
	}
}

func TestBundledPluginsLoadToggleOverrideAndProtectRemove(t *testing.T) {
	bundledDir := t.TempDir()
	userDir := t.TempDir()

	writeExt := func(root, id, ver string) {
		pdir := filepath.Join(root, id)
		if err := os.MkdirAll(pdir, 0o755); err != nil {
			t.Fatal(err)
		}
		mf := Manifest{
			SchemaVersion: ExtensionSchemaVer,
			ID:            id,
			Name:          "Bundled Host",
			Version:       ver,
			Kind:          "extension",
			Host: &HostSpec{
				Feedback: &HostFeedbackSpec{
					Provider:  "GitForge",
					Repo:      "org/app",
					RepoURL:   "https://code.example.com/org/app",
					IssuesURL: "https://code.example.com/org/app/issues",
				},
			},
		}
		b, _ := json.Marshal(mf)
		if err := os.WriteFile(filepath.Join(pdir, ManifestFileName), b, 0o644); err != nil {
			t.Fatal(err)
		}
	}

	writeExt(bundledDir, "corp-host", "1.0.0")

	mgr := NewManager(userDir, nil)
	mgr.SetBundledDirs(bundledDir)
	list := mgr.Reload()
	if len(list) != 1 || list[0].ID != "corp-host" || !list[0].Bundled || list[0].SourceType != "bundled" {
		t.Fatalf("unexpected bundled plugin list: %+v", list)
	}
	if prov, ok := mgr.ActiveFeedbackProvider(); !ok || prov.Spec.Provider != "GitForge" {
		t.Fatalf("expected active feedback provider from bundled plugin, got ok=%v prov=%+v", ok, prov)
	}
	if err := mgr.Remove("corp-host"); err == nil {
		t.Fatal("expected Remove on bundled-only plugin to fail")
	}

	// Disabling bundled plugin persists in registry.json and clears ActiveFeedbackProvider.
	if _, err := mgr.SetEnabled("corp-host", false); err != nil {
		t.Fatalf("SetEnabled(false) failed: %v", err)
	}
	if _, ok := mgr.ActiveFeedbackProvider(); ok {
		t.Fatal("expected disabled bundled plugin to deactivate feedback provider")
	}
	if _, err := mgr.SetEnabled("corp-host", true); err != nil {
		t.Fatalf("SetEnabled(true) failed: %v", err)
	}

	// User-installed plugin with same ID overrides bundled version; removing it falls back to bundled.
	writeExt(userDir, "corp-host", "2.0.0")
	list = mgr.Reload()
	if len(list) != 1 || list[0].Version != "2.0.0" || list[0].Bundled {
		t.Fatalf("expected user plugin to override bundled plugin, got %+v", list)
	}
	if err := mgr.Remove("corp-host"); err != nil {
		t.Fatalf("expected removing user override to succeed: %v", err)
	}
	list = mgr.List()
	if len(list) != 1 || list[0].Version != "1.0.0" || !list[0].Bundled {
		t.Fatalf("expected fallback to bundled plugin after removing user override, got %+v", list)
	}
}

func TestNewerBundledPluginWinsOverStaleUserCopy(t *testing.T) {
	bundledDir := t.TempDir()
	userDir := t.TempDir()
	localUpgradeSrc := t.TempDir()

	writeExt := func(root, id, ver, provider string) {
		pdir := filepath.Join(root, id)
		if err := os.MkdirAll(pdir, 0o755); err != nil {
			t.Fatal(err)
		}
		mf := Manifest{
			SchemaVersion: ExtensionSchemaVer,
			ID:            id,
			Name:          "Corp Host",
			Version:       ver,
			Kind:          "extension",
			Host: &HostSpec{
				Feedback: &HostFeedbackSpec{
					Provider:  provider,
					Repo:      "org/app",
					RepoURL:   "https://code.example.com/org/app",
					IssuesURL: "https://code.example.com/org/app/issues",
				},
			},
		}
		b, _ := json.Marshal(mf)
		if err := os.WriteFile(filepath.Join(pdir, ManifestFileName), b, 0o644); err != nil {
			t.Fatal(err)
		}
	}

	// Simulate an older user-installed plugin (v1.6.5) with git provenance and settings,
	// while the app ships a newer bundled plugin (v1.6.7).
	writeExt(bundledDir, "corp-host", "1.6.7", "BundledProvider")
	writeExt(userDir, "corp-host", "1.6.5", "StaleUserProvider")
	regRaw := `{
  "version": 1,
  "plugins": {
    "corp-host": {
      "id": "corp-host",
      "enabled": true,
      "sourceType": "git",
      "source": "https://git.example.com/org/plugins.git",
      "subpath": "corp-host",
      "commit": "1111111222222233333334444444555555566666",
      "installedVersion": "1.6.5"
    }
  }
}`
	if err := os.WriteFile(filepath.Join(userDir, RegistryFileName), []byte(regRaw), 0o644); err != nil {
		t.Fatal(err)
	}
	settingsPath := filepath.Join(userDir, ".settings", "corp-host.json")
	if err := os.MkdirAll(filepath.Dir(settingsPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(settingsPath, []byte(`{"values":{"token":"keep-me"}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(userDir, nil)
	mgr.SetBundledDirs(bundledDir)
	list := mgr.Reload()
	if len(list) != 1 {
		t.Fatalf("expected 1 plugin, got %+v", list)
	}
	got := list[0]
	if !got.Bundled || got.Version != "1.6.7" || got.SourceType != "bundled" || got.Source != "" || got.Commit != "" {
		t.Fatalf("expected newer bundled plugin with clean bundled provenance, got %+v", got)
	}
	if prov, ok := mgr.ActiveFeedbackProvider(); !ok || prov.Spec.Provider != "BundledProvider" {
		t.Fatalf("expected active provider from newer bundled plugin, got ok=%v prov=%+v", ok, prov)
	}

	// CheckUpdates must not treat the shadowed stale user copy as an updatable git plugin.
	checks := mgr.CheckUpdates(context.Background(), "corp-host")
	if len(checks) != 1 || checks[0].Checkable {
		t.Fatalf("expected bundled plugin to be non-checkable against stale user provenance, got %+v", checks)
	}

	// Remove must refuse while bundled is active and must not wipe persisted settings.
	if err := mgr.Remove("corp-host"); err == nil {
		t.Fatal("expected Remove to fail when bundled version is active over stale user copy")
	}
	if _, err := os.Stat(settingsPath); err != nil {
		t.Fatalf("expected settings file to survive rejected Remove: %v", err)
	}

	// Disabling persists even when bundled wins over stale user copy.
	if info, err := mgr.SetEnabled("corp-host", false); err != nil || info.Enabled || !info.Bundled {
		t.Fatalf("expected SetEnabled(false) on active bundled plugin to persist, got info=%+v err=%v", info, err)
	}
	if info, err := mgr.SetEnabled("corp-host", true); err != nil || !info.Enabled || !info.Bundled {
		t.Fatalf("expected SetEnabled(true) on active bundled plugin to restore, got info=%+v err=%v", info, err)
	}

	// Prerelease precedence: stable 1.6.7 > 1.6.7-beta.1, and beta.10 > beta.2.
	writeExt(userDir, "corp-host", "1.6.7-beta.1", "StalePre")
	list = mgr.Reload()
	if len(list) != 1 || !list[0].Bundled || list[0].Version != "1.6.7" {
		t.Fatalf("expected stable bundled 1.6.7 to beat prerelease user 1.6.7-beta.1, got %+v", list)
	}
	writeExt(bundledDir, "corp-host", "1.6.7-beta.10", "BundledBeta10")
	writeExt(userDir, "corp-host", "1.6.7-beta.2", "UserBeta2")
	list = mgr.Reload()
	if len(list) != 1 || !list[0].Bundled || list[0].Version != "1.6.7-beta.10" {
		t.Fatalf("expected bundled 1.6.7-beta.10 to beat user 1.6.7-beta.2, got %+v", list)
	}

	// Restore bundled to 1.6.7: equal version, non-semver local dev version, and newer user version still win.
	writeExt(bundledDir, "corp-host", "1.6.7", "BundledProvider")
	writeExt(userDir, "corp-host", "1.6.7", "SameVersionUser")
	list = mgr.Reload()
	if len(list) != 1 || list[0].Bundled || list[0].Version != "1.6.7" {
		t.Fatalf("expected equal user version to override bundled plugin, got %+v", list)
	}

	writeExt(userDir, "corp-host", "dev", "DevUser")
	list = mgr.Reload()
	if len(list) != 1 || list[0].Bundled || list[0].Version != "dev" {
		t.Fatalf("expected non-semver local dev user override to stay active, got %+v", list)
	}

	// Installing a newer version (1.6.8) via Install switches cleanly back to user-managed copy.
	writeExt(userDir, "corp-host", "1.6.5", "StaleUserProvider")
	mgr.Reload()
	writeExt(localUpgradeSrc, "corp-host", "1.6.8", "UpgradedUserProvider")
	res, err := mgr.Install(context.Background(), InstallRequest{Source: filepath.Join(localUpgradeSrc, "corp-host")})
	if err != nil {
		t.Fatalf("Install upgrade failed: %v", err)
	}
	if len(res.Installed) != 1 || res.Installed[0].Bundled || res.Installed[0].Version != "1.6.8" {
		t.Fatalf("expected installed 1.6.8 to become active over bundled 1.6.7, got %+v", res.Installed)
	}
	if prov, ok := mgr.ActiveFeedbackProvider(); !ok || prov.Spec.Provider != "UpgradedUserProvider" {
		t.Fatalf("expected active provider from installed 1.6.8, got ok=%v prov=%+v", ok, prov)
	}
}

func TestMultipleBundledDirsPreferHigherSemverThenEarlierDir(t *testing.T) {
	dirA := t.TempDir()
	dirB := t.TempDir()
	userDir := t.TempDir()

	writeExt := func(root, id, ver, desc string) {
		pdir := filepath.Join(root, id)
		if err := os.MkdirAll(pdir, 0o755); err != nil {
			t.Fatal(err)
		}
		mf := Manifest{
			SchemaVersion: ExtensionSchemaVer,
			ID:            id,
			Name:          "Multi Bundled",
			Version:       ver,
			Description:   desc,
			Kind:          "extension",
		}
		b, _ := json.Marshal(mf)
		if err := os.WriteFile(filepath.Join(pdir, ManifestFileName), b, 0o644); err != nil {
			t.Fatal(err)
		}
	}

	// Earlier bundled dir (e.g. CLOWDER_BUNDLED_PLUGINS_DIR) wins on equal version.
	writeExt(dirA, "corp-host", "1.2.0", "from-A")
	writeExt(dirB, "corp-host", "1.2.0", "from-B")
	mgr := NewManager(userDir, nil)
	mgr.SetBundledDirs(dirA, dirB)
	list := mgr.Reload()
	if len(list) != 1 || list[0].Description != "from-A" {
		t.Fatalf("expected earlier bundled dir to win on equal version, got %+v", list)
	}

	// Strictly newer version in later bundled dir still wins.
	writeExt(dirB, "corp-host", "1.3.0", "from-B-newer")
	list = mgr.Reload()
	if len(list) != 1 || list[0].Version != "1.3.0" || list[0].Description != "from-B-newer" {
		t.Fatalf("expected newer bundled dir version to win, got %+v", list)
	}
}

func TestHostPluginFeedbackAndMergedDiscover(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Fatalf("node is required for plugin hook test: %v", err)
	}

	// Mock GitHub catalog with two plugins: one shared ID ("icode") and one GitHub-only ("gh-only").
	ghCatalog := discoverCatalogDoc{
		Version:   1,
		Topic:     DiscoverTopic,
		Generated: time.Now().UTC().Format(time.RFC3339),
		Plugins: []DiscoveredPlugin{
			{
				ID:          "icode",
				Name:        "iCode (GitHub)",
				Version:     "1.0.0",
				Kind:        "cli-harness",
				Repo:        OfficialPluginsRepo,
				Stars:       5,
				Description: "GitHub version",
			},
			{
				ID:          "gh-only",
				Name:        "GH Only",
				Version:     "1.2.0",
				Kind:        "cli-harness",
				Repo:        "alice/gh-only",
				Stars:       12,
				Description: "Community plugin",
			},
		},
	}
	ghSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(ghCatalog)
	}))
	defer ghSrv.Close()

	origURLs := discoverCatalogURLs
	origAPI := discoverGitHubAPI
	discoverCatalogURLs = []string{ghSrv.URL + "/discover.json"}
	discoverGitHubAPI = ghSrv.URL
	t.Cleanup(func() {
		discoverCatalogURLs = origURLs
		discoverGitHubAPI = origAPI
	})

	pluginsDir := t.TempDir()
	pdir := filepath.Join(pluginsDir, "corp-intranet")
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	hookScript := `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", c => buf += c);
process.stdin.on("end", () => {
  const req = JSON.parse(buf || "{}");
  if (req.action === "feedback_status") {
    console.log(JSON.stringify({ ok: true, result: { installed: true, loggedIn: true } }));
    return;
  }
  if (req.action === "feedback_submit") {
    const bad = req.payload && req.payload.title === "BAD_HOST";
    const url = bad
      ? "https://evil.example.net/issues/9"
      : "https://git.example.com/org/app/issues/42";
    console.log(JSON.stringify({ ok: true, result: { number: 42, url } }));
    return;
  }
  if (req.action === "discover_plugins") {
    console.log(JSON.stringify({
      ok: true,
      result: {
        plugins: [
          {
            id: "icode",
            name: "iCode 内网版",
            version: "2.0.0",
            kind: "cli-harness",
            subpath: "plugins/icode",
            description: "GitForge override"
          },
          {
            id: "internal-only",
            name: "Internal CLI",
            version: "1.1.0",
            kind: "cli-harness",
            subpath: "plugins/internal-only"
          }
        ]
      }
    }));
    return;
  }
  console.log(JSON.stringify({ ok: false, error: "unsupported action" }));
});
`
	if err := os.WriteFile(filepath.Join(pdir, "hook.mjs"), []byte(hookScript), 0o644); err != nil {
		t.Fatal(err)
	}
	mf := Manifest{
		SchemaVersion: ExtensionSchemaVer,
		ID:            "corp-intranet",
		Name:          "Corp Intranet",
		Version:       "1.0.0",
		Kind:          "extension",
		Hook: &HookSpec{
			Command: []string{"node", "hook.mjs"},
			Actions: []string{"feedback_status", "feedback_submit", "discover_plugins"},
		},
		Host: &HostSpec{
			Feedback: &HostFeedbackSpec{
				Provider:    "GitForge",
				Repo:        "org/app",
				RepoURL:     "https://git.example.com/org/app",
				IssuesURL:   "https://git.example.com/org/app/issues",
				NewIssueURL: "https://git.example.com/org/app/issues/new",
				CLIName:     "forge-cli",
			},
			PluginSources: []HostPluginSourceSpec{
				{
					ID:       "forge-enterprise",
					Name:     "GitForge 内网",
					Badge:    "内网",
					Repo:     "org/plugins",
					RepoURL:  "https://git.example.com/org/plugins",
					Source:   "ssh://git@git.example.com:2222/org/plugins.git",
					Official: true,
					Priority: 100,
				},
			},
		},
	}
	b, _ := json.MarshalIndent(mf, "", "  ")
	if err := os.WriteFile(filepath.Join(pdir, ManifestFileName), b, 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(pluginsDir, nil)
	mgr.SetBundledDirs()
	mgr.Reload()

	// 1. Verify feedback provider hooks + URL host validation.
	prov, ok := mgr.ActiveFeedbackProvider()
	if !ok {
		t.Fatal("expected active feedback provider")
	}
	inst, logged, err := prov.ProbeStatus(context.Background())
	if err != nil || !inst || !logged {
		t.Fatalf("ProbeStatus = (%v, %v, %v), want (true, true, nil)", inst, logged, err)
	}
	res, err := prov.Submit(context.Background(), FeedbackCreateRequest{Type: "bug", Title: "crash", Body: "details"})
	if err != nil || res.Number != 42 || !strings.HasSuffix(res.URL, "/issues/42") {
		t.Fatalf("Submit = (%+v, %v)", res, err)
	}
	if _, err := prov.Submit(context.Background(), FeedbackCreateRequest{Type: "bug", Title: "BAD_HOST", Body: "x"}); err == nil {
		t.Fatal("expected host mismatch URL to be rejected")
	}

	// 2. Verify merged discovery: GitForge overrides "icode", preserves "gh-only", adds "internal-only".
	resp := mgr.Discover(context.Background(), DiscoverOptions{Refresh: true})
	if resp.Source != "merged" || resp.Error != "" {
		t.Fatalf("unexpected discover response meta: source=%q err=%q", resp.Source, resp.Error)
	}
	if len(resp.Sources) != 2 {
		t.Fatalf("expected 2 discover sources, got %+v", resp.Sources)
	}
	byID := map[string]DiscoveredPlugin{}
	for _, p := range resp.Plugins {
		byID[p.ID] = p
	}
	if len(byID) != 3 {
		t.Fatalf("expected 3 merged plugins, got %d: %+v", len(byID), resp.Plugins)
	}
	if byID["icode"].Version != "2.0.0" || byID["icode"].SourceID != "forge-enterprise" || byID["icode"].SourceBadge != "内网" {
		t.Fatalf("expected GitForge source to override icode, got %+v", byID["icode"])
	}
	if byID["icode"].Source != "ssh://git@git.example.com:2222/org/plugins.git" {
		t.Fatalf("unexpected icode install source: %q", byID["icode"].Source)
	}
	if byID["gh-only"].SourceID != "github" {
		t.Fatalf("expected GitHub plugin preserved, got %+v", byID["gh-only"])
	}
	if byID["internal-only"].SourceID != "forge-enterprise" {
		t.Fatalf("expected internal-only plugin from GitForge, got %+v", byID["internal-only"])
	}

	// 3. Partial failure resilience: when GitHub is unreachable, GitForge plugins still return.
	discoverCatalogURLs = []string{"http://127.0.0.1:1/dead"}
	discoverGitHubAPI = "http://127.0.0.1:1"
	partial := mgr.Discover(context.Background(), DiscoverOptions{Refresh: true})
	if len(partial.Plugins) != 2 {
		t.Fatalf("expected 2 GitForge plugins despite GitHub failure, got %d: %+v", len(partial.Plugins), partial.Plugins)
	}
	if partial.Error == "" {
		t.Fatal("expected non-blocking warning in Error when GitHub source failed")
	}
}

func TestExternalDiscoveredIconSanitizationAndInstalledFallback(t *testing.T) {
	pngData := "data:image/png;base64," + base64.StdEncoding.EncodeToString([]byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a})
	svgData := "data:image/svg+xml;base64," + base64.StdEncoding.EncodeToString([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24"/></svg>`))
	badSVG := "data:image/svg+xml;base64," + base64.StdEncoding.EncodeToString([]byte(`<svg><script>alert(1)</script></svg>`))
	badHTML := "data:text/html;base64," + base64.StdEncoding.EncodeToString([]byte(`<h1>hi</h1>`))
	oversized := "data:image/png;base64," + strings.Repeat("A", maxDiscoveredIconDataURLBytes+16)

	spec := HostPluginSourceSpec{
		ID:      "forge-enterprise",
		Name:    "GitForge",
		Repo:    "org/plugins",
		RepoURL: "https://git.example.com/org/plugins",
		Source:  "ssh://git@git.example.com:2222/org/plugins.git",
	}

	cases := []struct {
		name string
		in   string
		want string
	}{
		{"https", "https://git.example.com/icon.png", "https://git.example.com/icon.png"},
		{"png-data", pngData, pngData},
		{"svg-data", svgData, svgData},
		{"svg-script", badSVG, ""},
		{"html-data", badHTML, ""},
		{"js-scheme", "javascript:alert(1)", ""},
		{"oversized", oversized, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := sanitizeCustomDiscoveredEntry(DiscoveredPlugin{
				ID:      "demo-ext",
				Name:    "Demo",
				IconURL: tc.in,
			}, spec, nil)
			if !ok {
				t.Fatalf("expected plugin to be accepted")
			}
			if got.IconURL != tc.want {
				t.Fatalf("IconURL = %q, want %q", got.IconURL, tc.want)
			}
		})
	}

	// Already-installed plugin with local icon fills in empty remote IconURL via annotateInstalled.
	pluginsDir := t.TempDir()
	pdir := filepath.Join(pluginsDir, "demo-local")
	if err := os.MkdirAll(filepath.Join(pdir, "assets"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pdir, "assets", "icon.svg"), []byte(`<svg/>`), 0o644); err != nil {
		t.Fatal(err)
	}
	mfBytes, _ := json.Marshal(Manifest{
		SchemaVersion: ExtensionSchemaVer,
		ID:            "demo-local",
		Name:          "Demo Local",
		Version:       "1.0.0",
		Kind:          "extension",
		Icon:          "assets/icon.svg",
	})
	if err := os.WriteFile(filepath.Join(pdir, ManifestFileName), mfBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	mgr := NewManager(pluginsDir, nil)
	mgr.SetBundledDirs()
	mgr.Reload()

	annotated := mgr.annotateInstalled([]DiscoveredPlugin{
		{ID: "demo-local", Name: "Demo Local", Version: "1.0.0"},
		{ID: "demo-local", Name: "Demo Local", Version: "1.0.0", IconURL: pngData},
	})
	if annotated[0].IconURL != "/api/v1/plugins/demo-local/assets/icon.svg" {
		t.Fatalf("expected local icon fallback, got %q", annotated[0].IconURL)
	}
	if annotated[1].IconURL != pngData {
		t.Fatalf("expected explicit remote data URL preserved, got %q", annotated[1].IconURL)
	}
}

func TestHostExtensionSystemCAModeValidationAndToggle(t *testing.T) {
	bad := Manifest{
		SchemaVersion: ExtensionSchemaVer,
		ID:            "bad-ca",
		Name:          "Bad CA",
		Version:       "1.0.0",
		Kind:          "extension",
		Host:          &HostSpec{SystemCA: "invalid"},
	}
	if err := bad.Validate(); err == nil {
		t.Fatalf("expected invalid host.systemCA to fail validation")
	}

	pluginsDir := t.TempDir()
	pdir := filepath.Join(pluginsDir, "corp-ca")
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	mfBytes, _ := json.Marshal(Manifest{
		SchemaVersion: ExtensionSchemaVer,
		ID:            "corp-ca",
		Name:          "Corp CA",
		Version:       "1.0.0",
		Kind:          "extension",
		Host:          &HostSpec{SystemCA: "all"},
	})
	if err := os.WriteFile(filepath.Join(pdir, ManifestFileName), mfBytes, 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(pluginsDir, nil)
	mgr.SetBundledDirs()
	var synced []netproxy.SystemCAMode
	mgr.SetSystemCASyncer(func(mode netproxy.SystemCAMode) {
		synced = append(synced, mode)
	})
	mgr.Reload()
	if mgr.EffectiveSystemCAMode() != netproxy.SystemCAModeAll {
		t.Fatalf("expected effective systemCA mode all, got %q", mgr.EffectiveSystemCAMode())
	}
	if len(synced) == 0 || synced[len(synced)-1] != netproxy.SystemCAModeAll {
		t.Fatalf("expected syncer called with all, got %+v", synced)
	}

	// Disabling the plugin downgrades back to safe mode.
	if _, err := mgr.SetEnabled("corp-ca", false); err != nil {
		t.Fatalf("SetEnabled(false): %v", err)
	}
	if mgr.EffectiveSystemCAMode() != netproxy.SystemCAModeSafe {
		t.Fatalf("expected effective systemCA mode safe after disable, got %q", mgr.EffectiveSystemCAMode())
	}
	if synced[len(synced)-1] != netproxy.SystemCAModeSafe {
		t.Fatalf("expected syncer downgraded to safe, got %+v", synced)
	}
}

func TestHostExtensionRelayPolicyAggregationAndToggle(t *testing.T) {
	pluginsDir := t.TempDir()
	writePlugin := func(id string, relaySpec *HostRelaySpec) {
		pdir := filepath.Join(pluginsDir, id)
		if err := os.MkdirAll(pdir, 0o755); err != nil {
			t.Fatal(err)
		}
		mfBytes, _ := json.Marshal(Manifest{
			SchemaVersion: ExtensionSchemaVer,
			ID:            id,
			Name:          id,
			Version:       "1.0.0",
			Kind:          "extension",
			Host:          &HostSpec{Relay: relaySpec},
		})
		if err := os.WriteFile(filepath.Join(pdir, ManifestFileName), mfBytes, 0o644); err != nil {
			t.Fatal(err)
		}
	}

	writePlugin("corp-remote", &HostRelaySpec{DisableRemoteDevices: true})
	writePlugin("corp-public-relay", &HostRelaySpec{
		DisablePublicRelay:      true,
		DefaultRelayURL:         "HTTPS://Relay.Intranet.Example:8443/",
		PreferDirectFriendTopic: true,
	})
	writePlugin("corp-secondary-relay", &HostRelaySpec{
		DefaultRelayURL: "http://10.0.0.9:8787",
	})

	mgr := NewManager(pluginsDir, nil)
	mgr.SetBundledDirs()
	list := mgr.Reload()
	if len(list) != 3 {
		t.Fatalf("expected 3 plugins, got %d", len(list))
	}
	for _, info := range list {
		if info.Error != "" {
			t.Fatalf("unexpected plugin load error for %s: %s", info.ID, info.Error)
		}
		foundCap := false
		for _, cap := range info.Capabilities {
			if cap == "中继与远程策略" {
				foundCap = true
			}
		}
		if !foundCap {
			t.Fatalf("expected capability 中继与远程策略 for %s, got %+v", info.ID, info.Capabilities)
		}
	}

	policy := mgr.EffectiveHostRelayPolicy()
	if !policy.DisableRemoteDevices || !policy.DisablePublicRelay || !policy.PreferDirectFriendTopic || policy.DefaultRelayURL != "https://relay.intranet.example:8443" {
		t.Fatalf("expected aggregated relay policy with normalized defaultRelayUrl, got %+v", policy)
	}

	if _, err := mgr.SetEnabled("corp-remote", false); err != nil {
		t.Fatalf("disable corp-remote: %v", err)
	}
	policy = mgr.EffectiveHostRelayPolicy()
	if policy.DisableRemoteDevices || !policy.DisablePublicRelay || !policy.PreferDirectFriendTopic || policy.DefaultRelayURL != "https://relay.intranet.example:8443" {
		t.Fatalf("expected only DisablePublicRelay + PreferDirectFriendTopic + defaultRelayUrl after disabling corp-remote, got %+v", policy)
	}

	if _, err := mgr.SetEnabled("corp-public-relay", false); err != nil {
		t.Fatalf("disable corp-public-relay: %v", err)
	}
	policy = mgr.EffectiveHostRelayPolicy()
	if policy.DisableRemoteDevices || policy.DisablePublicRelay || policy.PreferDirectFriendTopic || policy.DefaultRelayURL != "http://10.0.0.9:8787" {
		t.Fatalf("expected fallback to secondary plugin defaultRelayUrl, got %+v", policy)
	}

	if _, err := mgr.SetEnabled("corp-secondary-relay", false); err != nil {
		t.Fatalf("disable corp-secondary-relay: %v", err)
	}
	policy = mgr.EffectiveHostRelayPolicy()
	if policy.DisableRemoteDevices || policy.DisablePublicRelay || policy.PreferDirectFriendTopic || policy.DefaultRelayURL != "" {
		t.Fatalf("expected empty policy after disabling all plugins, got %+v", policy)
	}

	// Table-driven validation for invalid host.relay.defaultRelayUrl values.
	for _, bad := range []string{
		"ws://relay.internal:8080",
		"https://user:pass@relay.internal",
		"https://relay.internal/relay/rooms",
		"https://relay.internal?token=abc",
		"https://relay.internal#frag",
		"http://relay.internal:",
		"not-a-url",
	} {
		m := Manifest{
			SchemaVersion: ExtensionSchemaVer,
			ID:            "bad-relay",
			Name:          "Bad Relay",
			Version:       "1.0.0",
			Kind:          "extension",
			Host:          &HostSpec{Relay: &HostRelaySpec{DefaultRelayURL: bad}},
		}
		if err := m.Validate(); err == nil {
			t.Fatalf("expected invalid defaultRelayUrl %q to fail validation", bad)
		}
	}
}
