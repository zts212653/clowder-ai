package main

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func buildTestTarGz(t *testing.T, binBytes []byte) ([]byte, string) {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	hdr := &tar.Header{
		Name: "clowder",
		Mode: 0o755,
		Size: int64(len(binBytes)),
	}
	if err := tw.WriteHeader(hdr); err != nil {
		t.Fatal(err)
	}
	if _, err := tw.Write(binBytes); err != nil {
		t.Fatal(err)
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	data := buf.Bytes()
	sum := sha256.Sum256(data)
	return data, hex.EncodeToString(sum[:])
}

func TestUpdateFromGitHubReleaseCheckVerifyAndAtomicReplace(t *testing.T) {
	t.Parallel()
	tmp := t.TempDir()
	binName := "clowder"
	if runtime.GOOS == "windows" {
		binName = "clowder.exe"
	}
	targetBin := filepath.Join(tmp, binName)
	oldScript := "#!/bin/sh\necho 'clowder v1.0.0'\n"
	newScript := "#!/bin/sh\necho 'clowder v2.1.0'\n"
	if err := os.WriteFile(targetBin, []byte(oldScript), 0o755); err != nil {
		t.Fatal(err)
	}

	var (
		archiveBytes []byte
		goodSum      string
		assetName    string
		smokeTest    func(string) error
	)
	if runtime.GOOS == "windows" {
		archiveBytes, goodSum = buildTestZip(t, binName, []byte(newScript))
		assetName = fmt.Sprintf("clowder_v2.1.0_%s_%s.zip", runtime.GOOS, runtime.GOARCH)
		smokeTest = func(binPath string) error {
			got, err := os.ReadFile(binPath)
			if err != nil {
				return err
			}
			if string(got) != newScript {
				return fmt.Errorf("unexpected extracted content: %q", string(got))
			}
			return nil
		}
	} else {
		archiveBytes, goodSum = buildTestTarGz(t, []byte(newScript))
		assetName = fmt.Sprintf("clowder_v2.1.0_%s_%s.tar.gz", runtime.GOOS, runtime.GOARCH)
	}

	serveBadChecksum := false
	var apiServer *httptest.Server
	apiServer = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/test/clowder/releases/latest":
			_ = json.NewEncoder(w).Encode(githubRelease{
				TagName: "v2.1.0",
				HTMLURL: apiServer.URL + "/releases/v2.1.0",
				Assets: []githubAsset{
					{Name: assetName, BrowserDownloadURL: apiServer.URL + "/download/" + assetName},
					{Name: "checksums.txt", BrowserDownloadURL: apiServer.URL + "/download/checksums.txt"},
				},
			})
		case "/download/" + assetName:
			_, _ = w.Write(archiveBytes)
		case "/download/checksums.txt":
			sum := goodSum
			if serveBadChecksum {
				sum = strings.Repeat("0", 64)
			}
			_, _ = fmt.Fprintf(w, "%s  %s\n", sum, assetName)
		default:
			http.NotFound(w, r)
		}
	}))
	defer apiServer.Close()

	// 1. --check should report new version without modifying binary.
	var checkOut bytes.Buffer
	err := executeUpdate(updateOptions{
		Check:     true,
		Repo:      "test/clowder",
		APIBase:   apiServer.URL,
		TargetBin: targetBin,
		NoRestart: true,
		GOOS:      runtime.GOOS,
		GOARCH:    runtime.GOARCH,
		SmokeTest: smokeTest,
	}, &checkOut)
	if err != nil {
		t.Fatalf("check update failed: %v", err)
	}
	if !strings.Contains(checkOut.String(), "v2.1.0") {
		t.Fatalf("expected v2.1.0 in check output, got %q", checkOut.String())
	}
	gotBefore, _ := os.ReadFile(targetBin)
	if string(gotBefore) != oldScript {
		t.Fatalf("--check modified binary unexpectedly")
	}

	// 2. Bad checksum must fail closed and preserve original binary.
	serveBadChecksum = true
	var badOut bytes.Buffer
	err = executeUpdate(updateOptions{
		Repo:      "test/clowder",
		APIBase:   apiServer.URL,
		TargetBin: targetBin,
		NoRestart: true,
		GOOS:      runtime.GOOS,
		GOARCH:    runtime.GOARCH,
		SmokeTest: smokeTest,
	}, &badOut)
	if err == nil || !strings.Contains(err.Error(), "SHA-256") {
		t.Fatalf("expected SHA-256 mismatch error, got %v", err)
	}
	gotAfterBad, _ := os.ReadFile(targetBin)
	if string(gotAfterBad) != oldScript {
		t.Fatalf("failed checksum update corrupted target binary")
	}

	// 3. Good checksum atomically replaces targetBin and smoke-tests it.
	serveBadChecksum = false
	var okOut bytes.Buffer
	err = executeUpdate(updateOptions{
		Repo:      "test/clowder",
		APIBase:   apiServer.URL,
		TargetBin: targetBin,
		NoRestart: true,
		GOOS:      runtime.GOOS,
		GOARCH:    runtime.GOARCH,
		SmokeTest: smokeTest,
	}, &okOut)
	if err != nil {
		t.Fatalf("valid update failed: %v (out=%s)", err, okOut.String())
	}
	gotAfterOK, _ := os.ReadFile(targetBin)
	if string(gotAfterOK) != newScript {
		t.Fatalf("expected updated binary contents, got %q", string(gotAfterOK))
	}
}

func TestServiceConfigRoundTripAndLogTail(t *testing.T) {
	t.Parallel()
	plist := renderLaunchdPlist("/Users/me/.local/bin/clowder", "127.0.0.1:3030", "/Users/me/.clowder-l/clowder.db", "/Users/me/.clowder-l/server.log", "/opt/homebrew/bin:/usr/bin")
	var parsedDarwin installedOSService
	parseServiceConfig("launchd", plist, &parsedDarwin)
	if parsedDarwin.ExePath != "/Users/me/.local/bin/clowder" ||
		parsedDarwin.Addr != "127.0.0.1:3030" ||
		parsedDarwin.DataPath != "/Users/me/.clowder-l/clowder.db" {
		t.Fatalf("unexpected parsed launchd config: %+v", parsedDarwin)
	}

	unit := renderSystemdUnit("/home/me/.local/bin/clowder", "127.0.0.1:3031", "/home/me/.clowder-l/clowder.db", "/usr/local/bin:/usr/bin")
	var parsedLinux installedOSService
	parseServiceConfig("systemd", unit, &parsedLinux)
	if parsedLinux.ExePath != "/home/me/.local/bin/clowder" ||
		parsedLinux.Addr != "127.0.0.1:3031" ||
		parsedLinux.DataPath != "/home/me/.clowder-l/clowder.db" {
		t.Fatalf("unexpected parsed systemd config: %+v", parsedLinux)
	}

	var tailBuf bytes.Buffer
	if err := printLastLinesFiltered(strings.NewReader("l1\nl2\nl3\nl4\nl5\n"), 2, logLineFilter{}, &tailBuf); err != nil {
		t.Fatal(err)
	}
	if tailBuf.String() != "l4\nl5\n" {
		t.Fatalf("expected last 2 lines, got %q", tailBuf.String())
	}
}

func buildTestZip(t *testing.T, name string, binBytes []byte) ([]byte, string) {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	fw, err := zw.Create(name)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fw.Write(binBytes); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	data := buf.Bytes()
	sum := sha256.Sum256(data)
	return data, hex.EncodeToString(sum[:])
}

func TestReleaseAssetNameAndZipExtraction(t *testing.T) {
	t.Parallel()
	if got := releaseAssetName("v2.1.0", "windows", "amd64"); got != "clowder_v2.1.0_windows_amd64.zip" {
		t.Fatalf("unexpected windows asset name: %q", got)
	}
	if got := releaseAssetName("v2.1.0", "darwin", "arm64"); got != "clowder_v2.1.0_darwin_arm64.tar.gz" {
		t.Fatalf("unexpected darwin asset name: %q", got)
	}
	if got := releaseAssetName("v2.1.0", "linux", "amd64"); got != "clowder_v2.1.0_linux_amd64.tar.gz" {
		t.Fatalf("unexpected linux asset name: %q", got)
	}
	if binaryFilename("windows") != "clowder.exe" || binaryFilename("linux") != "clowder" {
		t.Fatalf("unexpected binaryFilename results")
	}

	tmp := t.TempDir()
	want := []byte("MZ-fake-windows-binary")
	zipBytes, _ := buildTestZip(t, "clowder.exe", want)
	zipPath := filepath.Join(tmp, "clowder_v2.1.0_windows_amd64.zip")
	if err := os.WriteFile(zipPath, zipBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	dst := filepath.Join(tmp, "out.exe")
	if err := extractBinaryFromArchive(zipPath, dst, binaryFilename("windows")); err != nil {
		t.Fatalf("extractBinaryFromArchive zip failed: %v", err)
	}
	got, err := os.ReadFile(dst)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("extracted bytes mismatch: got %q want %q", got, want)
	}

	// Missing binary inside zip must return an error.
	emptyZip, _ := buildTestZip(t, "README.txt", []byte("hello"))
	badZipPath := filepath.Join(tmp, "empty.zip")
	if err := os.WriteFile(badZipPath, emptyZip, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := extractBinaryFromArchive(badZipPath, filepath.Join(tmp, "missing.exe"), "clowder.exe"); err == nil {
		t.Fatalf("expected error for zip without clowder.exe")
	}
}

func TestDaemonStartStatusRestartStopEndToEnd(t *testing.T) {
	t.Parallel()
	tmp := t.TempDir()
	binPath := filepath.Join(tmp, binaryFilename(runtime.GOOS))
	buildCmd := exec.Command("go", "build", "-trimpath", "-ldflags", "-X main.version=v2.9.9-test", "-o", binPath, ".")
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("build test clowder binary: %v (%s)", err, string(out))
	}

	// Pick an unused loopback port.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()

	dbPath := filepath.Join(tmp, "data", "clowder.db")

	// 1. version
	verOut, err := exec.Command(binPath, "version").CombinedOutput()
	if err != nil || !strings.Contains(string(verOut), "v2.9.9-test") {
		t.Fatalf("version failed: err=%v out=%s", err, string(verOut))
	}

	// 2. start
	startOut, err := exec.Command(binPath, "start", "--addr", addr, "--data", dbPath).CombinedOutput()
	if err != nil {
		t.Fatalf("start failed: err=%v out=%s", err, string(startOut))
	}
	defer func() {
		_ = exec.Command(binPath, "stop", "--data", dbPath, "--force").Run()
	}()

	// 3. status shows running + version
	statusOut, err := exec.Command(binPath, "status", "--data", dbPath).CombinedOutput()
	if err != nil {
		t.Fatalf("status failed: err=%v out=%s", err, string(statusOut))
	}
	if !strings.Contains(string(statusOut), "运行中") || !strings.Contains(string(statusOut), "v2.9.9-test") {
		t.Fatalf("unexpected status output: %s", string(statusOut))
	}

	// 4. logs returns server startup log
	logsOut, err := exec.Command(binPath, "logs", "--data", dbPath, "-n", "20").CombinedOutput()
	if err != nil || !strings.Contains(string(logsOut), "listening on") {
		t.Fatalf("unexpected logs output: err=%v out=%s", err, string(logsOut))
	}

	// 5. restart preserves addr and swaps PID
	stBefore, err := readServerState(dbPath)
	if err != nil {
		t.Fatalf("readServerState before restart: %v", err)
	}
	restartOut, err := exec.Command(binPath, "restart", "--data", dbPath).CombinedOutput()
	if err != nil {
		t.Fatalf("restart failed: err=%v out=%s", err, string(restartOut))
	}
	stAfter, err := readServerState(dbPath)
	if err != nil {
		t.Fatalf("readServerState after restart: %v", err)
	}
	if stAfter.PID == stBefore.PID || stAfter.Addr != addr {
		t.Fatalf("expected new PID on same addr %s, before=%+v after=%+v", addr, stBefore, stAfter)
	}

	// 6. stop cleanly terminates daemon
	stopOut, err := exec.Command(binPath, "stop", "--data", dbPath).CombinedOutput()
	if err != nil {
		t.Fatalf("stop failed: err=%v out=%s", err, string(stopOut))
	}
	statusStopped, err := exec.Command(binPath, "status", "--data", dbPath).CombinedOutput()
	if err != nil || !strings.Contains(string(statusStopped), "未运行") {
		t.Fatalf("expected stopped status, err=%v out=%s", err, string(statusStopped))
	}
}

func TestUpdateSkipsBaseTagOfSourceBuild(t *testing.T) {
	old := version
	defer func() { version = old }()
	version = "v2.0.0-16-gf8ab4bd31"
	gh := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(githubRelease{TagName: "v2.0.0"})
	}))
	defer gh.Close()
	for _, target := range []string{"", "v2.0.0"} {
		var out bytes.Buffer
		_, _, err := updateFromGitHubRelease(updateOptions{APIBase: gh.URL, Check: true, Version: target}, "", nil, &out)
		if err != nil || strings.Contains(out.String(), "发现新版本") != (target != "") {
			t.Fatalf("target %q: %s %v", target, out.String(), err)
		}
	}
}
