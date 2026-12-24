package plugins

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

func buildTestTarGz(t *testing.T, topDir string, files map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gw)
	for name, content := range files {
		full := topDir + "/" + strings.TrimPrefix(name, "/")
		data := []byte(content)
		if err := tw.WriteHeader(&tar.Header{
			Name:     full,
			Mode:     0o644,
			Size:     int64(len(data)),
			Typeflag: tar.TypeReg,
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func pktLine(payload string) string {
	return fmt.Sprintf("%04x%s", len(payload)+4, payload)
}

func TestParseGitHubHTTPSRepo(t *testing.T) {
	t.Parallel()
	cases := []struct {
		url       string
		wantOwner string
		wantRepo  string
		wantOK    bool
	}{
		{"https://github.com/meow-club/clowder-ai-air-plugin.git", "meow-club", "clowder-ai-air-plugin", true},
		{"https://github.com/meow-club/clowder-ai-air-plugin/", "meow-club", "clowder-ai-air-plugin", true},
		{"https://GITHUB.COM/Alice/Demo", "Alice", "Demo", true},
		{"https://token@github.com/meow-club/private.git", "", "", false},
		{"git@github.com:meow-club/repo.git", "", "", false},
		{"https://gitlab.com/meow-club/repo.git", "", "", false},
		{"https://github.com/meow-club/repo/tree/main", "", "", false},
		{"https://github.com/meow-club/..", "", "", false},
	}
	for _, tc := range cases {
		owner, repo, ok := parseGitHubHTTPSRepo(tc.url)
		if ok != tc.wantOK || owner != tc.wantOwner || repo != tc.wantRepo {
			t.Errorf("parseGitHubHTTPSRepo(%q) = (%q,%q,%v), want (%q,%q,%v)",
				tc.url, owner, repo, ok, tc.wantOwner, tc.wantRepo, tc.wantOK)
		}
	}
}

func TestParseGitPktLineRefs(t *testing.T) {
	t.Parallel()
	shaHead := "c38136049352872d7cd99759baa003bee4465aa5"
	shaTagObj := "1111111111111111111111111111111111111111"
	shaTagCommit := "2222222222222222222222222222222222222222"

	wire := pktLine("# service=git-upload-pack\n") + "0000" +
		pktLine(shaHead+" HEAD\x00multi_ack symref=HEAD:refs/heads/main\n") +
		pktLine(shaHead+" refs/heads/main\n") +
		pktLine(shaTagObj+" refs/tags/v1.0.0\n") +
		pktLine(shaTagCommit+" refs/tags/v1.0.0^{}\n") +
		"0000"

	refs := parseGitPktLineRefs([]byte(wire))
	if refs["HEAD"] != shaHead {
		t.Fatalf("HEAD = %q, want %q", refs["HEAD"], shaHead)
	}
	if refs["refs/heads/main"] != shaHead {
		t.Fatalf("refs/heads/main = %q, want %q", refs["refs/heads/main"], shaHead)
	}
	if refs["refs/tags/v1.0.0^{}"] != shaTagCommit {
		t.Fatalf("peeled tag = %q, want %q", refs["refs/tags/v1.0.0^{}"], shaTagCommit)
	}

	// Malformed/truncated input must not panic.
	if got := parseGitPktLineRefs([]byte("zzzztruncated")); len(got) != 0 {
		t.Fatalf("expected empty refs for malformed pkt-line, got %v", got)
	}
}

func TestGitHubHTTPInstallCheckAndUpdateWithoutGitBinary(t *testing.T) {
	// Ensure `git` cannot be found on PATH — proves zero git binary dependency.
	t.Setenv("PATH", t.TempDir())

	shaV1 := "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	shaV2 := "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

	var (
		mu         sync.Mutex
		currentSHA = shaV1
		currentVer = "1.0.0"
	)

	makeArchive := func(ver string) []byte {
		mf := Manifest{
			SchemaVersion: ExtensionSchemaVer,
			ID:            "genoffice",
			Version:       ver,
			Name:          "GenOffice",
			Kind:          "extension",
		}
		mfBytes, _ := json.Marshal(mf)
		col := CollectionManifest{
			SchemaVersion: 1,
			Name:          "Official",
			Plugins:       []CollectionPluginItem{{ID: "genoffice", Path: "plugins/genoffice"}},
		}
		colBytes, _ := json.Marshal(col)
		return buildTestTarGz(t, "clowder-ai-air-plugin-"+ver, map[string]string{
			CollectionFileName:                      string(colBytes),
			"plugins/genoffice/" + ManifestFileName: string(mfBytes),
		})
	}

	downloads := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		if strings.Contains(r.URL.Path, "/tar.gz/") {
			downloads++
		}
		sha := currentSHA
		ver := currentVer
		mu.Unlock()

		switch {
		case r.URL.Path == "/meow-club/clowder-ai-air-plugin.git/info/refs" && r.URL.Query().Get("service") == "git-upload-pack":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(
				pktLine("# service=git-upload-pack\n") + "0000" +
					pktLine(sha+" HEAD\x00symref=HEAD:refs/heads/main\n") +
					pktLine(sha+" refs/heads/main\n") + "0000",
			))
		case r.URL.Path == "/meow-club/clowder-ai-air-plugin/tar.gz/"+sha:
			w.Header().Set("Content-Type", "application/x-gzip")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(makeArchive(ver))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	origCodeload := githubCodeloadBase
	origHTTPS := githubHTTPSBase
	githubCodeloadBase = srv.URL
	githubHTTPSBase = srv.URL
	t.Cleanup(func() {
		githubCodeloadBase = origCodeload
		githubHTTPSBase = origHTTPS
	})

	pluginsDir := t.TempDir()
	runners := runtime.NewDefaultRegistry()
	resetPluginRegistries(t, runners)
	mgr := NewManager(pluginsDir, runners)

	source := srv.URL + "/meow-club/clowder-ai-air-plugin.git"
	res, err := mgr.Install(context.Background(), InstallRequest{
		Source:  source,
		Subpath: "plugins/genoffice",
		Only:    []string{"genoffice"},
	})
	if err != nil {
		t.Fatalf("Install via HTTP tarball without git failed: %v", err)
	}
	if len(res.Installed) != 1 || res.Installed[0].ID != "genoffice" || res.Installed[0].Version != "1.0.0" {
		t.Fatalf("unexpected installed result: %+v", res.Installed)
	}

	// Immediately checking updates should report up-to-date (no git needed).
	checks := mgr.CheckUpdates(context.Background(), "")
	if len(checks) != 1 || checks[0].UpdateAvailable || checks[0].Error != "" {
		t.Fatalf("expected clean up-to-date check, got %+v", checks)
	}

	mu.Lock()
	currentSHA = "dddddddddddddddddddddddddddddddddddddddd"
	mu.Unlock()
	for i := 0; i < 2; i++ {
		checks = mgr.CheckUpdates(context.Background(), "genoffice")
		if len(checks) != 1 || checks[0].Error != "" || checks[0].UpdateAvailable {
			t.Fatalf("unchanged: %+v", checks)
		}
	}
	mu.Lock()
	gotDownloads := downloads
	mu.Unlock()
	if gotDownloads != 2 {
		t.Fatalf("expected install and one changed HEAD snapshot, got %d downloads", gotDownloads)
	}

	// Simulate upstream commit bump and verify CheckUpdates + Update without git.
	mu.Lock()
	currentSHA = shaV2
	currentVer = "1.1.0"
	mu.Unlock()

	checks = mgr.CheckUpdates(context.Background(), "")
	if len(checks) != 1 || !checks[0].UpdateAvailable || checks[0].LatestCommit != shaV2[:7] {
		t.Fatalf("expected UpdateAvailable=true with latest=%s, got %+v", shaV2[:7], checks)
	}

	updated, _, err := mgr.Update(context.Background(), "genoffice")
	if err != nil {
		t.Fatalf("Update via HTTP tarball without git failed: %v", err)
	}
	if updated.Version != "1.1.0" {
		t.Fatalf("expected version 1.1.0 after update, got %q", updated.Version)
	}
}

func TestGitHubHTTPInstallUsesUserProxy(t *testing.T) {
	// Ensure git is not used at all.
	t.Setenv("PATH", t.TempDir())

	sha := "cccccccccccccccccccccccccccccccccccccccc"
	mf := Manifest{
		SchemaVersion: ExtensionSchemaVer,
		ID:            "quickphrase",
		Version:       "1.0.0",
		Name:          "QuickPhrase",
		Kind:          "extension",
	}
	mfBytes, _ := json.Marshal(mf)
	archive := buildTestTarGz(t, "repo-"+sha, map[string]string{
		ManifestFileName: string(mfBytes),
	})

	var (
		mu          sync.Mutex
		proxiedHost []string
	)
	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		proxiedHost = append(proxiedHost, r.Host+r.URL.Path)
		mu.Unlock()
		switch {
		case strings.HasSuffix(r.URL.Path, "/info/refs"):
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(pktLine(sha+" HEAD\x00\n") + "0000"))
		case strings.Contains(r.URL.Path, "/tar.gz/"):
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(archive)
		default:
			http.NotFound(w, r)
		}
	}))
	defer proxySrv.Close()

	// Route plain HTTP non-loopback requests through our mock HTTP proxy to prove
	// netproxy.NewHTTPClient honors user proxy settings during install.
	t.Setenv("HTTP_PROXY", proxySrv.URL)
	t.Setenv("HTTPS_PROXY", proxySrv.URL)
	t.Setenv("NO_PROXY", "")

	origCodeload := githubCodeloadBase
	origHTTPS := githubHTTPSBase
	githubCodeloadBase = "http://codeload.github.com"
	githubHTTPSBase = "http://github.com"
	t.Cleanup(func() {
		githubCodeloadBase = origCodeload
		githubHTTPSBase = origHTTPS
	})

	pluginsDir := t.TempDir()
	runners := runtime.NewDefaultRegistry()
	resetPluginRegistries(t, runners)
	mgr := NewManager(pluginsDir, runners)

	res, err := mgr.Install(context.Background(), InstallRequest{
		Source: "http://github.com/meow-club/quickphrase.git",
	})
	if err != nil {
		t.Fatalf("Install via HTTP proxy failed: %v", err)
	}
	if len(res.Installed) != 1 || res.Installed[0].ID != "quickphrase" {
		t.Fatalf("unexpected installed: %+v", res.Installed)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(proxiedHost) < 2 {
		t.Fatalf("expected both info/refs and tarball requests via proxy, got %v", proxiedHost)
	}
}
