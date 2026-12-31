package updater

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestIsNewerVersion(t *testing.T) {
	t.Parallel()
	cases := []struct {
		cur, lat string
		want     bool
	}{
		{"v2.0.0", "v2.0.1", true},
		{"2.0.0", "v2.1.0", true},
		{"v2.1.0", "v2.0.9", false},
		{"v2.1.0", "2.1.0", false},
		{"v2.0.0-beta.1", "v2.0.0", true},
		{"v2.1.0-beta.2", "v2.1.0-beta.10", true},
		{"v2.1.0-beta.10", "v2.1.0-beta.2", false},
		{"v2.1.0-beta.1", "v2.1.0-beta.1.1", true},
		{"v2.1.0-beta.2", "v2.1.0-rc.1", true},
		{"v2.1.0-beta.3", "v2.1.0", true},
		{"v2.1.0", "v2.1.0-beta.3", false},
		{"v2.0.17", "v2.1.0-beta.1", true},
		{"v2.0.0-16-gf8ab4bd31", "v2.0.0", false},
		{"v2.0.0-16-gf8ab4bd31-dirty", "v2.0.0", false},
		{"v2.0.0-dirty", "v2.0.0", false},
		{"v2.0.0-16-gf8ab4bd31", "v2.0.1", true},
		{"v2.0.0-rc.1-2-gabcdef", "v2.0.0", true},
		{"v2.0.0", "v2.0.0-beta.1", false},
		{"dev", "v2.0.0", true},
		{"136194f11", "v2.0.0", true},
		{"v2.0.0", "", false},
	}
	for _, tc := range cases {
		if got := IsNewerVersion(tc.cur, tc.lat); got != tc.want {
			t.Errorf("IsNewerVersion(%q, %q) = %v, want %v", tc.cur, tc.lat, got, tc.want)
		}
	}
}

func TestDesktopAssetNameAndBundleDetection(t *testing.T) {
	t.Parallel()
	if got := DesktopAssetName("v2.1.0", "darwin", "arm64"); got != "Clowder-AI_v2.1.0_darwin_arm64.dmg" {
		t.Fatalf("unexpected darwin asset: %q", got)
	}
	if got := DesktopAssetName("v2.1.0", "windows", "amd64"); got != "Clowder-AI_v2.1.0_windows_amd64.zip" {
		t.Fatalf("unexpected windows asset: %q", got)
	}
	if got := DesktopAssetName("v2.1.0", "linux", "amd64"); got != "Clowder-AI_v2.1.0_linux_amd64.tar.gz" {
		t.Fatalf("unexpected linux asset: %q", got)
	}

	macInst, ok := desktopInstallFromExecutable("/Applications/Clowder AI.app/Contents/MacOS/clowder-desktop", "darwin")
	if !ok || macInst.Kind != DesktopKindMacApp || macInst.Path != "/Applications/Clowder AI.app" {
		t.Fatalf("unexpected mac install detection: ok=%v inst=%+v", ok, macInst)
	}
	winInst, ok := desktopInstallFromExecutable(`C:\Users\me\AppData\Local\Programs\ClowderAI\clowder-desktop.exe`, "windows")
	if !ok || winInst.Kind != DesktopKindWinDir {
		t.Fatalf("unexpected win install detection: ok=%v inst=%+v", ok, winInst)
	}
	linuxInst, ok := desktopInstallFromExecutable("/usr/local/bin/clowder-desktop", "linux")
	if !ok || linuxInst.Kind != DesktopKindLinuxBin || linuxInst.CLIBinPath != "/usr/local/bin/clowder" {
		t.Fatalf("unexpected linux install detection: ok=%v inst=%+v", ok, linuxInst)
	}
}

func TestUpdateDesktopFromGitHubReleaseZipAndChecksum(t *testing.T) {
	t.Parallel()
	tmp := t.TempDir()
	desktopPath := filepath.Join(tmp, "clowder-desktop.exe")
	cliPath := filepath.Join(tmp, "clowder.exe")
	_ = os.WriteFile(desktopPath, []byte("old-desktop"), 0o755)
	_ = os.WriteFile(cliPath, []byte("old-cli"), 0o755)

	var zipBuf bytes.Buffer
	zw := zip.NewWriter(&zipBuf)
	f1, _ := zw.Create("clowder-desktop.exe")
	_, _ = f1.Write([]byte("new-desktop-v2.2.0"))
	f2, _ := zw.Create("clowder.exe")
	_, _ = f2.Write([]byte("new-cli-v2.2.0"))
	_ = zw.Close()

	zipBytes := zipBuf.Bytes()
	sumArr := sha256.Sum256(zipBytes)
	goodSum := hex.EncodeToString(sumArr[:])
	assetName := "Clowder-AI_v2.2.0_windows_amd64.zip"

	badChecksum := false
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/test/clowder/releases/latest":
			_ = json.NewEncoder(w).Encode(Release{
				TagName: "v2.2.0",
				HTMLURL: srv.URL + "/releases/v2.2.0",
				Assets: []Asset{
					{Name: assetName, BrowserDownloadURL: srv.URL + "/dl/" + assetName},
					{Name: assetName + ".sha256", BrowserDownloadURL: srv.URL + "/dl/" + assetName + ".sha256"},
				},
			})
		case "/dl/" + assetName:
			_, _ = w.Write(zipBytes)
		case "/dl/" + assetName + ".sha256":
			sum := goodSum
			if badChecksum {
				sum = "0000000000000000000000000000000000000000000000000000000000000000"
			}
			_, _ = fmt.Fprintf(w, "%s  %s\n", sum, assetName)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	inst := &DesktopInstall{
		Kind:       DesktopKindWinDir,
		Path:       desktopPath,
		CLIBinPath: cliPath,
	}

	// Bad checksum must fail closed and leave original files intact.
	badChecksum = true
	if _, err := UpdateDesktopFromGitHubRelease(DesktopReleaseOptions{
		Install:        inst,
		CurrentVersion: "v2.0.0",
		Repo:           "test/clowder",
		APIBase:        srv.URL,
		GOOS:           "windows",
		GOARCH:         "amd64",
	}); err == nil {
		t.Fatalf("expected checksum mismatch error")
	}
	if b, _ := os.ReadFile(desktopPath); string(b) != "old-desktop" {
		t.Fatalf("bad checksum modified desktop binary")
	}

	// Good checksum replaces both desktop and companion CLI binaries.
	badChecksum = false
	tag, err := UpdateDesktopFromGitHubRelease(DesktopReleaseOptions{
		Install:        inst,
		CurrentVersion: "v2.0.0",
		Repo:           "test/clowder",
		APIBase:        srv.URL,
		GOOS:           "windows",
		GOARCH:         "amd64",
	})
	if err != nil {
		t.Fatalf("UpdateDesktopFromGitHubRelease failed: %v", err)
	}
	if tag != "v2.2.0" {
		t.Fatalf("expected tag v2.2.0, got %q", tag)
	}
	if b, _ := os.ReadFile(desktopPath); string(b) != "new-desktop-v2.2.0" {
		t.Fatalf("unexpected desktop binary contents: %q", string(b))
	}
	if b, _ := os.ReadFile(cliPath); string(b) != "new-cli-v2.2.0" {
		t.Fatalf("unexpected cli binary contents: %q", string(b))
	}
}

func TestUpdateDesktopFromTarGzAndMacBundleSwap(t *testing.T) {
	t.Parallel()
	// 1. Linux tar.gz extraction
	tmp := t.TempDir()
	var tarBuf bytes.Buffer
	gz := gzip.NewWriter(&tarBuf)
	tw := tar.NewWriter(gz)
	writeTarEntry := func(name, content string) {
		_ = tw.WriteHeader(&tar.Header{Name: name, Mode: 0o755, Size: int64(len(content))})
		_, _ = tw.Write([]byte(content))
	}
	writeTarEntry("clowder-desktop", "linux-desktop-new")
	writeTarEntry("clowder", "linux-cli-new")
	_ = tw.Close()
	_ = gz.Close()

	tarPath := filepath.Join(tmp, "pkg.tar.gz")
	_ = os.WriteFile(tarPath, tarBuf.Bytes(), 0o644)

	linuxInst := &DesktopInstall{
		Kind:       DesktopKindLinuxBin,
		Path:       filepath.Join(tmp, "clowder-desktop"),
		CLIBinPath: filepath.Join(tmp, "clowder"),
	}
	if err := installDesktopFromTarGz(tarPath, linuxInst); err != nil {
		t.Fatalf("installDesktopFromTarGz failed: %v", err)
	}
	if b, _ := os.ReadFile(linuxInst.Path); string(b) != "linux-desktop-new" {
		t.Fatalf("unexpected linux desktop bytes: %q", string(b))
	}
	if b, _ := os.ReadFile(linuxInst.CLIBinPath); string(b) != "linux-cli-new" {
		t.Fatalf("unexpected linux cli bytes: %q", string(b))
	}

	// 2. macOS .app bundle atomic swap
	targetApp := filepath.Join(tmp, "Clowder AI.app")
	_ = os.MkdirAll(filepath.Join(targetApp, "Contents", "MacOS"), 0o755)
	_ = os.WriteFile(filepath.Join(targetApp, "Contents", "MacOS", "clowder-desktop"), []byte("old-app"), 0o755)

	newApp := filepath.Join(tmp, "staged", "Clowder AI.app")
	_ = os.MkdirAll(filepath.Join(newApp, "Contents", "MacOS"), 0o755)
	_ = os.WriteFile(filepath.Join(newApp, "Contents", "MacOS", "clowder-desktop"), []byte("new-app"), 0o755)

	if err := ReplaceMacAppBundleAtomic(targetApp, newApp); err != nil {
		t.Fatalf("ReplaceMacAppBundleAtomic failed: %v", err)
	}
	if b, _ := os.ReadFile(filepath.Join(targetApp, "Contents", "MacOS", "clowder-desktop")); string(b) != "new-app" {
		t.Fatalf("unexpected swapped mac app contents: %q", string(b))
	}
}

func withMockDesktopOps(t *testing.T) {
	t.Helper()
	origRunning := desktopRunningFn
	origGraceful := desktopGracefulQuitFn
	origTerm := desktopTermFn
	origKill := desktopKillFn
	origLaunch := desktopLaunchFn
	origPoll := desktopPollInterval
	origGracefulWait := desktopGracefulWait
	origTermWait := desktopTermWait
	origKillWait := desktopKillWait
	origStartWait := desktopStartWait
	t.Cleanup(func() {
		desktopRunningFn = origRunning
		desktopGracefulQuitFn = origGraceful
		desktopTermFn = origTerm
		desktopKillFn = origKill
		desktopLaunchFn = origLaunch
		desktopPollInterval = origPoll
		desktopGracefulWait = origGracefulWait
		desktopTermWait = origTermWait
		desktopKillWait = origKillWait
		desktopStartWait = origStartWait
	})
	desktopPollInterval = 2 * time.Millisecond
	desktopGracefulWait = 10 * time.Millisecond
	desktopTermWait = 10 * time.Millisecond
	desktopKillWait = 10 * time.Millisecond
	desktopStartWait = 12 * time.Millisecond
}

func TestStopRunningDesktopEscalatesAndWaitsForExit(t *testing.T) {
	withMockDesktopOps(t)

	// Case 1: not running -> must not invoke any quit/kill hooks.
	var gracefulCalls, termCalls, killCalls int
	desktopRunningFn = func() bool { return false }
	desktopGracefulQuitFn = func() { gracefulCalls++ }
	desktopTermFn = func() { termCalls++ }
	desktopKillFn = func() { killCalls++ }
	StopRunningDesktop()
	if gracefulCalls != 0 || termCalls != 0 || killCalls != 0 {
		t.Fatalf("expected no stop calls when not running, got graceful=%d term=%d kill=%d", gracefulCalls, termCalls, killCalls)
	}

	// Case 2: ignores graceful quit, exits a few polls after SIGTERM -> must wait for exit and skip SIGKILL.
	running := true
	pollsAfterTerm := 0
	desktopRunningFn = func() bool {
		if termCalls > 0 {
			pollsAfterTerm++
			if pollsAfterTerm >= 3 {
				running = false
			}
		}
		return running
	}
	StopRunningDesktop()
	if gracefulCalls != 1 || termCalls != 1 || killCalls != 0 {
		t.Fatalf("expected graceful=1 term=1 kill=0, got graceful=%d term=%d kill=%d", gracefulCalls, termCalls, killCalls)
	}
	if running {
		t.Fatalf("StopRunningDesktop returned while process was still running")
	}

	// Case 3: ignores both graceful quit and SIGTERM -> must escalate to SIGKILL.
	gracefulCalls, termCalls, killCalls = 0, 0, 0
	running = true
	desktopRunningFn = func() bool {
		if killCalls > 0 {
			running = false
		}
		return running
	}
	StopRunningDesktop()
	if gracefulCalls != 1 || termCalls != 1 || killCalls != 1 {
		t.Fatalf("expected graceful=1 term=1 kill=1, got graceful=%d term=%d kill=%d", gracefulCalls, termCalls, killCalls)
	}
}

func TestRestartDesktopAppRetriesAndVerifiesRunning(t *testing.T) {
	withMockDesktopOps(t)

	if err := RestartDesktopApp(nil); err == nil {
		t.Fatalf("expected error for nil install")
	}

	// Case 1: old process exits after TERM; first launch is swallowed, second launch succeeds.
	running := true
	launchCount := 0
	desktopRunningFn = func() bool { return running }
	desktopGracefulQuitFn = func() {}
	desktopTermFn = func() { running = false }
	desktopKillFn = func() {}
	desktopLaunchFn = func(_ *DesktopInstall, _ ...string) error {
		if running {
			t.Fatalf("launch invoked before old desktop process exited")
		}
		launchCount++
		if launchCount == 2 {
			running = true
		}
		return nil
	}

	inst := &DesktopInstall{Kind: DesktopKindMacApp, Path: "/Applications/Clowder AI.app"}
	if err := RestartDesktopApp(inst); err != nil {
		t.Fatalf("RestartDesktopApp failed unexpectedly: %v", err)
	}
	if launchCount != 2 {
		t.Fatalf("expected 2 launch attempts (1 retry), got %d", launchCount)
	}

	// Case 2: app fails to stay running across both attempts -> must surface an error.
	running = false
	launchCount = 0
	desktopLaunchFn = func(_ *DesktopInstall, _ ...string) error {
		launchCount++
		return nil
	}
	if err := RestartDesktopApp(inst); err == nil {
		t.Fatalf("expected error when desktop fails to come up")
	}
	if launchCount != 2 {
		t.Fatalf("expected 2 launch attempts before failing, got %d", launchCount)
	}
}

func TestCollectIntermediateReleases(t *testing.T) {
	t.Parallel()
	history := []Release{
		{TagName: "v0.16.0", Body: "latest"},
		{TagName: "v0.15.0", Body: "middle"},
		{TagName: "v0.14.0", Body: "current"},
		{TagName: "v0.13.0", Body: "older"},
	}
	got := CollectIntermediateReleases("v0.14.0", "v0.16.0", &history[0], history)
	if len(got) != 2 || got[0].TagName != "v0.16.0" || got[1].TagName != "v0.15.0" {
		t.Fatalf("expected v0.16.0 and v0.15.0, got %+v", got)
	}

	// Non-semver current version falls back to latest release only.
	gotDev := CollectIntermediateReleases("dev", "v0.16.0", &history[0], history)
	if len(gotDev) != 1 || gotDev[0].TagName != "v0.16.0" {
		t.Fatalf("expected only v0.16.0 for dev build, got %+v", gotDev)
	}
}

func TestFetchReleaseFallsBackToWebOnRateLimit(t *testing.T) {
	origWebBase := githubWebBase
	origGHTokenFn := ghTokenFn
	t.Cleanup(func() {
		githubWebBase = origWebBase
		ghTokenFn = origGHTokenFn
	})
	ghTokenFn = func() string { return "" }

	assetName := "Clowder-AI_v2.0.4_windows_amd64.zip"
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/test/clowder/releases/latest":
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"message":"API rate limit exceeded"}`))
		case "/test/clowder/releases/latest":
			w.Header().Set("Location", srv.URL+"/test/clowder/releases/tag/v2.0.4")
			w.WriteHeader(http.StatusFound)
		case "/test/clowder/releases/expanded_assets/v2.0.4":
			_, _ = fmt.Fprintf(w, `<ul>
				<li><a href="/test/clowder/releases/download/v2.0.4/%s">zip</a></li>
				<li><a href="/test/clowder/releases/download/v2.0.4/%s.sha256">sha</a></li>
				<li><a href="/test/clowder/releases/download/v2.0.4/checksums.txt">cs</a></li>
			</ul>`, assetName, assetName)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	githubWebBase = srv.URL
	rel, err := FetchRelease(srv.URL, "test/clowder", "", "v2.0.3")
	if err != nil {
		t.Fatalf("FetchRelease rate-limit fallback failed: %v", err)
	}
	if rel.TagName != "v2.0.4" {
		t.Fatalf("expected tag v2.0.4, got %q", rel.TagName)
	}
	if a := rel.FindAsset(assetName); a == nil || a.BrowserDownloadURL != srv.URL+"/test/clowder/releases/download/v2.0.4/"+assetName {
		t.Fatalf("unexpected desktop asset: %+v", a)
	}
	if a := rel.FindAsset(assetName + ".sha256"); a == nil {
		t.Fatalf("missing sidecar sha256 asset in %+v", rel.Assets)
	}
	if a := rel.FindAsset("checksums.txt"); a == nil {
		t.Fatalf("missing checksums.txt asset in %+v", rel.Assets)
	}
}

func TestWindowsRelaunchScriptWaitsForPIDAndEscapesPath(t *testing.T) {
	t.Parallel()
	script := WindowsRelaunchScriptWithArgs(12345, 2, `C:\Users\O'Brien\Clowder AI\clowder-desktop.exe`, "", nil)
	if !bytes.Contains([]byte(script), []byte("Get-Process -Id 12345")) {
		t.Fatalf("script missing PID wait: %s", script)
	}
	if !bytes.Contains([]byte(script), []byte("-lt 120")) {
		t.Fatalf("script should wait up to 30s (120*250ms) for graceful shutdown: %s", script)
	}
	if !bytes.Contains([]byte(script), []byte("Start-Sleep -Seconds 2")) {
		t.Fatalf("script missing delay: %s", script)
	}
	if !bytes.Contains([]byte(script), []byte("Start-Sleep -Milliseconds 300")) {
		t.Fatalf("script missing post-exit mutex/socket settle delay: %s", script)
	}
	if !bytes.Contains([]byte(script), []byte(`-FilePath 'C:\Users\O''Brien\Clowder AI\clowder-desktop.exe'`)) {
		t.Fatalf("script did not escape single quote in path: %s", script)
	}
	if !bytes.Contains([]byte(script), []byte(`-WorkingDirectory 'C:\Users\O''Brien\Clowder AI'`)) {
		t.Fatalf("script missing escaped working directory: %s", script)
	}
	if bytes.Contains([]byte(script), []byte("timeout")) {
		t.Fatalf("script must not rely on cmd timeout: %s", script)
	}
}

func TestResolveUIReleaseNotesPrefersChangelogJSON(t *testing.T) {
	origRaw := githubRawBase
	origWeb := githubWebBase
	t.Cleanup(func() {
		githubRawBase = origRaw
		githubWebBase = origWeb
	})

	apiHits := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/test/clowder/v2.0.13/changelog.json":
			_, _ = w.Write([]byte(`[
				{
					"version": "2.0.14",
					"date": "2026-12-18",
					"items": [{"category": "feature", "text": "未来未发布条目"}]
				},
				{
					"version": "2.0.13",
					"date": "2026-12-17",
					"items": [
						{"category": "fix", "text": "修复问题 A"},
						{"category": "feature", "text": "新增功能 B"},
						{"category": "improvement", "text": "改进体验 C"}
					]
				},
				{
					"version": "2.0.12",
					"date": "2026-12-16",
					"items": [
						{"category": "feature", "text": "无穷模式目标"}
					]
				},
				{
					"version": "2.0.11",
					"date": "2026-12-15",
					"items": [
						{"category": "fix", "text": "已安装旧版本"}
					]
				}
			]`))
		case "/repos/test/clowder/releases":
			apiHits++
			http.Error(w, "should not query GitHub releases list when changelog.json succeeds", http.StatusInternalServerError)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	githubRawBase = srv.URL
	githubWebBase = "https://github.com"

	latest := &Release{
		TagName:     "v2.0.13",
		Name:        "Clowder AI v2.0.13",
		HTMLURL:     "https://github.com/test/clowder/releases/tag/v2.0.13",
		Body:        "### 桌面客户端下载\n\n| 平台 | 安装包 |\n| --- | --- |\n\n### 新功能\n- old fallback",
		PublishedAt: "2026-12-17T02:00:00Z",
	}

	// 1. Intermediate history between v2.0.11 and v2.0.13 -> [v2.0.13, v2.0.12], no download table.
	body, notes := ResolveUIReleaseNotes(srv.URL, "test/clowder", "v2.0.11", latest, true)
	if apiHits != 0 {
		t.Fatalf("expected zero GitHub API history calls when changelog.json succeeds, got %d", apiHits)
	}
	if len(notes) != 2 || notes[0].Tag != "v2.0.13" || notes[1].Tag != "v2.0.12" {
		t.Fatalf("expected [v2.0.13, v2.0.12], got %+v", notes)
	}
	if strings.Contains(body, "桌面客户端下载") || strings.Contains(notes[0].Body, "桌面客户端下载") {
		t.Fatalf("UI release body should not contain download table: %q", body)
	}
	wantTop := "### 新功能\n\n- 新增功能 B\n\n### 改进\n\n- 改进体验 C\n\n### 修复\n\n- 修复问题 A"
	if body != wantTop || notes[0].Body != wantTop {
		t.Fatalf("unexpected formatted markdown:\ngot:  %q\nwant: %q", body, wantTop)
	}
	if notes[1].HTMLURL != "https://github.com/test/clowder/releases/tag/v2.0.12" || notes[1].PublishedAt != "2026-12-16" {
		t.Fatalf("unexpected intermediate release metadata: %+v", notes[1])
	}
	if len(notes[0].Items) != 3 || notes[0].Items[0].Category != "fix" || notes[0].Items[1].Category != "feature" {
		t.Fatalf("expected structured items on release note, got %+v", notes[0].Items)
	}
	if len(notes[1].Items) != 1 || notes[1].Items[0].Text != "无穷模式目标" {
		t.Fatalf("expected structured items on intermediate release note, got %+v", notes[1].Items)
	}

	// 2. Up-to-date modal (includeHistory=false) -> only v2.0.13 from changelog.json.
	bodyUpToDate, notesUpToDate := ResolveUIReleaseNotes(srv.URL, "test/clowder", "v2.0.13", latest, false)
	if len(notesUpToDate) != 1 || notesUpToDate[0].Tag != "v2.0.13" || bodyUpToDate != wantTop {
		t.Fatalf("unexpected up-to-date notes: body=%q notes=%+v", bodyUpToDate, notesUpToDate)
	}

	// 3. Dev build (non-semver) -> only target release.
	_, notesDev := ResolveUIReleaseNotes(srv.URL, "test/clowder", "dev", latest, true)
	if len(notesDev) != 1 || notesDev[0].Tag != "v2.0.13" {
		t.Fatalf("expected single target note for dev build, got %+v", notesDev)
	}
}

func TestResolveUIReleaseNotesFallsBackWhenChangelogMissing(t *testing.T) {
	origRaw := githubRawBase
	t.Cleanup(func() { githubRawBase = origRaw })

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/test/clowder/v2.0.1/changelog.json":
			http.NotFound(w, r)
		case "/repos/test/clowder/releases":
			_ = json.NewEncoder(w).Encode([]Release{
				{TagName: "v2.0.1", Name: "Clowder AI v2.0.1", Body: "## 本版亮点\n- 旧版本正文"},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	githubRawBase = srv.URL
	latest := &Release{
		TagName: "v2.0.1",
		Name:    "Clowder AI v2.0.1",
		Body:    "## 本版亮点\n- 旧版本正文",
	}

	body, notes := ResolveUIReleaseNotes(srv.URL, "test/clowder", "v2.0.0", latest, true)
	if body != latest.Body || len(notes) != 1 || notes[0].Body != latest.Body {
		t.Fatalf("expected fallback to GitHub Release body, got body=%q notes=%+v", body, notes)
	}
}

func TestIsPrereleaseVersionAndNormalizeReleaseChannel(t *testing.T) {
	t.Parallel()
	if !IsPrereleaseVersion("v2.1.0-beta.1") || !IsPrereleaseVersion("2.1.0-rc.2") {
		t.Fatal("expected beta/rc tags to be detected as prerelease")
	}
	if IsPrereleaseVersion("v2.1.0") || IsPrereleaseVersion("v2.1.0-16-gf8ab4bd31") || IsPrereleaseVersion("v2.1.0-dirty") || IsPrereleaseVersion("dev") {
		t.Fatal("stable/dev/git-describe tags must not be treated as prerelease")
	}
	if !IsPrereleaseVersion("v2.1.0-beta.1-3-gabcdef-dirty") {
		t.Fatal("git-describe build ahead of a beta tag should still report prerelease")
	}

	if ch, ok := NormalizeReleaseChannel(""); !ok || ch != ChannelStable {
		t.Fatalf("empty channel -> %q, %v", ch, ok)
	}
	if ch, ok := NormalizeReleaseChannel(" BETA "); !ok || ch != ChannelBeta {
		t.Fatalf("beta channel -> %q, %v", ch, ok)
	}
	if ch, ok := NormalizeReleaseChannel("canary"); ok || ch != ChannelStable {
		t.Fatalf("invalid channel -> %q, %v", ch, ok)
	}
}

func TestFetchReleaseForChannelStableAndBeta(t *testing.T) {
	t.Parallel()
	var releases []Release
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/test/clowder/releases/latest":
			_ = json.NewEncoder(w).Encode(Release{
				TagName: "v2.0.17",
				Name:    "Clowder AI v2.0.17",
				HTMLURL: "https://github.com/test/clowder/releases/tag/v2.0.17",
			})
		case "/repos/test/clowder/releases":
			_ = json.NewEncoder(w).Encode(releases)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	// 1. Beta channel picks highest semver prerelease (v2.1.0-beta.10 > beta.2 > v2.0.17) and skips drafts.
	releases = []Release{
		{TagName: "v2.2.0-beta.1", Draft: true, Prerelease: true},
		{TagName: "v2.1.0-beta.2", Prerelease: true},
		{TagName: "v2.1.0-beta.10", Prerelease: true},
		{TagName: "v2.0.17", Prerelease: false},
	}
	stableRel, err := FetchReleaseForChannel(srv.URL, "test/clowder", "", "v2.0.16", ChannelStable)
	if err != nil || stableRel.TagName != "v2.0.17" || stableRel.Prerelease {
		t.Fatalf("stable channel got (%+v, %v)", stableRel, err)
	}
	betaRel, err := FetchReleaseForChannel(srv.URL, "test/clowder", "", "v2.0.17", ChannelBeta)
	if err != nil || betaRel.TagName != "v2.1.0-beta.10" || !betaRel.Prerelease {
		t.Fatalf("beta channel got (%+v, %v)", betaRel, err)
	}

	// 2. When a newer stable release (v2.1.0) ships after v2.1.0-beta.10, beta channel upgrades to v2.1.0.
	releases = append(releases, Release{TagName: "v2.1.0", Prerelease: false})
	betaToStable, err := FetchReleaseForChannel(srv.URL, "test/clowder", "", "v2.1.0-beta.10", ChannelBeta)
	if err != nil || betaToStable.TagName != "v2.1.0" || betaToStable.Prerelease {
		t.Fatalf("expected beta channel to converge onto v2.1.0, got (%+v, %v)", betaToStable, err)
	}
}

func TestFetchReleaseForBetaChannelFallsBackToWebOnRateLimit(t *testing.T) {
	origWeb := githubWebBase
	t.Cleanup(func() { githubWebBase = origWeb })

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/test/clowder/releases":
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"message":"API rate limit exceeded"}`))
		case "/test/clowder/releases":
			_, _ = w.Write([]byte(`
				<a href="/test/clowder/releases/tag/v2.0.17">v2.0.17</a>
				<a href="/test/clowder/releases/tag/v2.1.0-beta.2">v2.1.0-beta.2</a>
				<a href="/test/clowder/releases/tag/v2.1.0-beta.10">v2.1.0-beta.10</a>
			`))
		case "/test/clowder/releases/expanded_assets/v2.1.0-beta.10":
			_, _ = w.Write([]byte(`
				<a href="/test/clowder/releases/download/v2.1.0-beta.10/checksums.txt">checksums.txt</a>
				<a href="/test/clowder/releases/download/v2.1.0-beta.10/clowder_v2.1.0-beta.10_darwin_arm64.tar.gz">cli</a>
			`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	githubWebBase = srv.URL
	rel, err := FetchReleaseForChannel(srv.URL, "test/clowder", "", "v2.0.17", ChannelBeta)
	if err != nil {
		t.Fatalf("beta web fallback failed: %v", err)
	}
	if rel.TagName != "v2.1.0-beta.10" || !rel.Prerelease || rel.FindAsset("checksums.txt") == nil {
		t.Fatalf("unexpected beta web fallback release: %+v", rel)
	}
}

func TestReleaseNotesFromChangelogForChannelFiltersPrereleases(t *testing.T) {
	t.Parallel()
	entries := []ChangelogEntry{
		{Version: "2.1.0", Date: "2026-12-20", Items: []ChangelogItem{{Category: "feature", Text: "正式版大更新"}}},
		{Version: "2.1.0-beta.2", Date: "2026-12-19", Items: []ChangelogItem{{Category: "fix", Text: "Beta 2 修复"}}},
		{Version: "2.1.0-beta.1", Date: "2026-12-18", Items: []ChangelogItem{{Category: "feature", Text: "Beta 1 尝鲜"}}},
		{Version: "2.0.17", Date: "2026-12-17", Items: []ChangelogItem{{Category: "fix", Text: "旧稳定版"}}},
	}

	// Stable channel upgrading v2.0.17 -> v2.1.0 should skip intermediate beta entries.
	stableNotes := ReleaseNotesFromChangelogForChannel("test/clowder", "v2.0.17", "v2.1.0", &Release{TagName: "v2.1.0"}, entries, ChannelStable, true)
	if len(stableNotes) != 1 || stableNotes[0].Tag != "v2.1.0" || stableNotes[0].Prerelease {
		t.Fatalf("stable channel should exclude intermediate betas, got %+v", stableNotes)
	}

	// Beta channel upgrading v2.0.17 -> v2.1.0-beta.2 should include beta.2 and beta.1 with Prerelease=true.
	betaNotes := ReleaseNotesFromChangelogForChannel("test/clowder", "v2.0.17", "v2.1.0-beta.2", &Release{TagName: "v2.1.0-beta.2", Prerelease: true}, entries, ChannelBeta, true)
	if len(betaNotes) != 2 || betaNotes[0].Tag != "v2.1.0-beta.2" || !betaNotes[0].Prerelease || betaNotes[1].Tag != "v2.1.0-beta.1" || !betaNotes[1].Prerelease {
		t.Fatalf("beta channel should include beta history, got %+v", betaNotes)
	}
}

func TestEmbeddedChangelogAndSelectChangelog(t *testing.T) {
	t.Parallel()
	embedded := EmbeddedChangelog()
	if len(embedded) == 0 {
		t.Fatal("expected bundled changelog.json to contain releases")
	}
	if len(embedded[0].Items) == 0 {
		t.Fatalf("expected latest embedded release %q to have structured items", embedded[0].Version)
	}

	sample := []ChangelogEntry{
		{Version: "2.1.0", Date: "2026-12-20", Items: []ChangelogItem{{Category: "feature", Text: "正式版"}}},
		{Version: "2.1.0-beta.1", Date: "2026-12-19", Items: []ChangelogItem{{Category: "fix", Text: "Beta 修复"}}},
		{Version: "2.0.27", Date: "2026-12-19", Items: []ChangelogItem{{Category: "feature", Text: "v27 新功能"}}},
		{Version: "2.0.26", Date: "2026-12-18", Items: []ChangelogItem{{Category: "improvement", Text: "v26 改进"}}},
		{Version: "2.0.25", Date: "2026-12-17", Items: []ChangelogItem{{Category: "fix", Text: "v25 修复"}}},
	}

	// Range query on stable channel skips intermediate beta.
	stableRange := SelectChangelog(ChangelogQuery{
		Entries:        sample,
		CurrentVersion: "v2.0.25",
		From:           "2.0.25",
		To:             "2.1.0",
		Channel:        ChannelStable,
	})
	if stableRange.TotalReleases != 3 || stableRange.DisplayedReleases != 3 {
		t.Fatalf("expected 3 stable releases (2.1.0, 2.0.27, 2.0.26), got %+v", stableRange)
	}
	if stableRange.RangeEnd != "2.1.0" || stableRange.RangeStart != "2.0.26" {
		t.Fatalf("unexpected range bounds: %+v", stableRange)
	}

	// Beta channel keeps prerelease in range and respects limit.
	betaRange := SelectChangelog(ChangelogQuery{
		Entries:        sample,
		CurrentVersion: "v2.0.25",
		From:           "2.0.25",
		To:             "2.1.0",
		Channel:        ChannelBeta,
		Limit:          2,
	})
	if betaRange.TotalReleases != 4 || betaRange.DisplayedReleases != 2 {
		t.Fatalf("expected total=4 displayed=2, got %+v", betaRange)
	}
	if betaRange.Releases[0].Version != "2.1.0" || betaRange.Releases[1].Version != "2.1.0-beta.1" {
		t.Fatalf("unexpected beta sliced releases: %+v", betaRange.Releases)
	}

	// Dev build without explicit `to` returns all stable entries without empty truncation.
	devHist := SelectChangelog(ChangelogQuery{
		Entries:        sample,
		CurrentVersion: "dev",
		Channel:        ChannelStable,
	})
	if devHist.DisplayedReleases != 4 {
		t.Fatalf("dev history should return all 4 stable releases, got %+v", devHist)
	}

	// Merge prefers remote extra entry for the same version and prepends newer versions.
	merged := MergeChangelogEntries(sample[2:], []ChangelogEntry{
		{Version: "2.0.28", Date: "2026-12-21", Items: []ChangelogItem{{Category: "feature", Text: "远端新版"}}},
		{Version: "2.0.27", Date: "2026-12-19", Items: []ChangelogItem{{Category: "feature", Text: "远端覆盖 v27"}}},
	})
	if len(merged) != 4 || merged[0].Version != "2.0.28" || merged[1].Items[0].Text != "远端覆盖 v27" {
		t.Fatalf("unexpected merged changelog entries: %+v", merged)
	}
}

func TestFetchReleaseAndReleasesAcceptNumericAndStringIDs(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/repos/test/clowder/releases/latest":
			// Mirror real GitHub Releases API payload where release.id and asset.id are JSON integers.
			_, _ = w.Write([]byte(`{
				"id": 234567890123,
				"tag_name": "v2.0.46",
				"name": "v2.0.46",
				"html_url": "https://github.com/test/clowder/releases/tag/v2.0.46",
				"body": "notes",
				"assets": [
					{
						"id": 987654321098,
						"name": "clowder_v2.0.46_windows_amd64.zip",
						"browser_download_url": "https://github.com/test/clowder/releases/download/v2.0.46/clowder_v2.0.46_windows_amd64.zip"
					}
				]
			}`))
		case "/repos/test/clowder/releases":
			_, _ = w.Write([]byte(`[
				{
					"id": 234567890123,
					"tag_name": "v2.0.46",
					"assets": [{"id": 987654321098, "name": "a.zip", "browser_download_url": "https://example.com/a.zip"}]
				},
				{
					"id": "rel-plugin-string-id",
					"tag_name": "v2.0.45",
					"assets": [{"id": "asset-str-1", "name": "b.zip", "browser_download_url": "https://example.com/b.zip"}]
				},
				{
					"id": null,
					"tag_name": "v2.0.44",
					"assets": [{"id": null, "name": "c.zip", "browser_download_url": "https://example.com/c.zip"}]
				}
			]`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	rel, err := FetchRelease(srv.URL, "test/clowder", "", "v2.0.45")
	if err != nil {
		t.Fatalf("FetchRelease with numeric GitHub id failed: %v", err)
	}
	if rel.ID != "234567890123" || rel.TagName != "v2.0.46" {
		t.Fatalf("unexpected release: %+v", rel)
	}
	if len(rel.Assets) != 1 || rel.Assets[0].ID != "987654321098" {
		t.Fatalf("unexpected assets: %+v", rel.Assets)
	}

	rels, err := FetchReleases(srv.URL, "test/clowder", "v2.0.43", 10)
	if err != nil {
		t.Fatalf("FetchReleases failed: %v", err)
	}
	if len(rels) != 3 {
		t.Fatalf("expected 3 releases, got %d", len(rels))
	}
	if rels[0].ID != "234567890123" || rels[0].Assets[0].ID != "987654321098" {
		t.Fatalf("unexpected numeric id entry: %+v", rels[0])
	}
	if rels[1].ID != "rel-plugin-string-id" || rels[1].Assets[0].ID != "asset-str-1" {
		t.Fatalf("unexpected string id entry: %+v", rels[1])
	}
	if rels[2].ID != "" || rels[2].Assets[0].ID != "" {
		t.Fatalf("unexpected null id entry: %+v", rels[2])
	}
}
