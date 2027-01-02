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
	t.Parallel()
	if runtime.GOOS != "windows" {
		t.Skip("Windows loopback port fallback")
	}
	bin := buildVersionedTestBinary(t, t.TempDir(), "v2.9.9-port-test")
	occupied, oldAddr, port := occupyCLILoopbackPort(t)
	old := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"status":"ok","version":"old-listener"}`))
	}))
	old.Listener = occupied
	old.Start()
	defer old.Close()
	isolatedEnv := isolatedCLITestEnv(t)
	runCLI := func(args ...string) ([]byte, error) {
		cmd := exec.Command(bin, args...)
		cmd.Env = isolatedEnv
		return cmd.CombinedOutput()
	}
	dbPath := filepath.Join(t.TempDir(), "data", "clowder.db")
	out, err := runCLI("start", "--addr", oldAddr, "--data", dbPath)
	if err != nil {
		t.Fatalf("start failed: %v out=%s", err, out)
	}
	defer func() { _, _ = runCLI("stop", "--data", dbPath) }()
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
	statusOut, err := runCLI("status", "--data", dbPath)
	if err != nil || !strings.Contains(string(statusOut), wantURL) {
		t.Fatalf("status must report actual %s: %v %s", wantURL, err, statusOut)
	}
	if h, ok := queryServerHealth(wantURL); !ok || h.Status != "ok" || h.Version != "v2.9.9-port-test" {
		t.Fatalf("unexpected health from child: %+v ok=%v", h, ok)
	}
}
