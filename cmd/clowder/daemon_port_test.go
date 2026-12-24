package main

import (
	"net"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
)

func forbiddenCLITestPort(port int) bool {
	return port == 3003 || port == 3004 || port == 3030 || port == 6399
}

func occupyCLILoopbackPort(t *testing.T) (net.Listener, string, int) {
	t.Helper()
	for {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		_, portText, _ := net.SplitHostPort(ln.Addr().String())
		port, _ := strconv.Atoi(portText)
		if port < 65535 && !forbiddenCLITestPort(port) && !forbiddenCLITestPort(port+1) {
			return ln, ln.Addr().String(), port
		}
		_ = ln.Close()
	}
}

func TestDaemonStartStatusUsesChildStateAddress(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows loopback port fallback")
	}
	bin := filepath.Join(t.TempDir(), binaryFilename(runtime.GOOS))
	if out, err := exec.Command("go", "build", "-trimpath", "-ldflags", "-X main.version=v2.9.9-port-test", "-o", bin, ".").CombinedOutput(); err != nil {
		t.Fatalf("build test clowder binary: %v (%s)", err, out)
	}
	occupied, oldAddr, port := occupyCLILoopbackPort(t)
	old := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"status":"ok","version":"old-listener"}`))
	}))
	old.Listener = occupied
	old.Start()
	defer old.Close()
	home := t.TempDir()
	for k, v := range map[string]string{
		"PATH": t.TempDir(), "HOME": home, "USERPROFILE": home,
		"APPDATA": filepath.Join(home, "Roaming"), "LOCALAPPDATA": filepath.Join(home, "Local"),
		"DSH_HOME": filepath.Join(home, ".dsh"), "GROK_HOME": filepath.Join(home, ".grok"),
		"DEEPSEEK_API_KEY": "", "XAI_API_KEY": "", "npm_config_cache": "",
	} {
		t.Setenv(k, v)
	}
	dbPath := filepath.Join(t.TempDir(), "data", "clowder.db")
	out, err := exec.Command(bin, "start", "--addr", oldAddr, "--data", dbPath).CombinedOutput()
	if err != nil {
		t.Fatalf("start failed: %v out=%s", err, out)
	}
	defer exec.Command(bin, "stop", "--data", dbPath, "--force").Run()
	st, err := readServerState(dbPath)
	_, actualPortText, _ := net.SplitHostPort(st.Addr)
	actualPort, _ := strconv.Atoi(actualPortText)
	if err != nil || st.Addr == "" || actualPort <= port || actualPort > port+20 || forbiddenCLITestPort(actualPort) || !isProcessAlive(st.PID) {
		t.Fatalf("state = %+v err=%v want fallback after port %d out=%s", st, err, port, out)
	}
	wantURL := normalizeLoopbackURL(st.Addr)
	if !strings.Contains(string(out), wantURL) || strings.Contains(string(out), normalizeLoopbackURL(oldAddr)) {
		t.Fatalf("start output must report actual %s only: %s", wantURL, out)
	}
	statusOut, err := exec.Command(bin, "status", "--data", dbPath).CombinedOutput()
	if err != nil || !strings.Contains(string(statusOut), wantURL) {
		t.Fatalf("status must report actual %s: %v %s", wantURL, err, statusOut)
	}
	if h, ok := queryServerHealth(wantURL); !ok || h.Status != "ok" || h.Version != "v2.9.9-port-test" {
		t.Fatalf("unexpected health from child: %+v ok=%v", h, ok)
	}
}
