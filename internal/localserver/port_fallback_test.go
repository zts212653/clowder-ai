package localserver

import (
	"fmt"
	"net"
	goruntime "runtime"
	"strconv"
	"syscall"
	"testing"
)

func forbiddenTestPort(port int) bool {
	return port == 3003 || port == 3004 || port == 3030 || port == 6399
}

func occupyRandomLoopbackPort(t *testing.T) (net.Listener, string, int) {
	t.Helper()
	for {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		_, portText, _ := net.SplitHostPort(ln.Addr().String())
		port, _ := strconv.Atoi(portText)
		if port < 65535 && !forbiddenTestPort(port) && !forbiddenTestPort(port+1) {
			return ln, ln.Addr().String(), port
		}
		_ = ln.Close()
	}
}

func TestListenLocalPortFallbackKeepsActualAddress(t *testing.T) {
	t.Parallel()
	if goruntime.GOOS != "windows" {
		t.Skip("Windows loopback port fallback")
	}
	occupied, addr, port := occupyRandomLoopbackPort(t)
	defer occupied.Close()
	ln, actual, err := listenLocal(addr)
	if err != nil {
		t.Fatalf("listenLocal on occupied %s: %v", addr, err)
	}
	defer ln.Close()
	_, actualPortText, _ := net.SplitHostPort(actual)
	actualPort, _ := strconv.Atoi(actualPortText)
	if actual != ln.Addr().String() || actualPort <= port || actualPort > port+maxLoopbackPortFallbacks || forbiddenTestPort(actualPort) {
		t.Fatalf("actual = %q (port %d), want fallback after %d", actual, actualPort, port)
	}
}

func TestListenLocalPortZeroAndErrorPolicy(t *testing.T) {
	t.Parallel()
	ln, addr, err := listenLocal("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	if _, portText, _ := net.SplitHostPort(addr); portText == "" || portText == "0" {
		t.Fatalf("port 0 not resolved: %q", addr)
	}
	for err, want := range map[error]bool{
		syscall.EADDRINUSE: true,
		fmt.Errorf("wrapped: %w", syscall.EADDRINUSE): true,
		syscall.ECONNREFUSED:                          false,
	} {
		if got := isAddrInUse(err); got != want {
			t.Fatalf("isAddrInUse(%v) = %v, want %v", err, got, want)
		}
	}
	if !isLoopbackHost("127.0.0.1") || isLoopbackHost("0.0.0.0") || isLoopbackHost("192.0.2.1") {
		t.Fatal("unexpected loopback host classification")
	}
}
