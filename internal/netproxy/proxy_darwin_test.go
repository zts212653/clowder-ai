//go:build darwin

package netproxy

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
)

func resetMacPACCachesForTest() {
	macPACMu.Lock()
	clear(macPACScriptCache)
	clear(macPACResultCache)
	macPACMu.Unlock()
}

func TestResolveMacSystemProxyWithHTTPPAC(t *testing.T) {
	resetMacPACCachesForTest()
	t.Cleanup(resetMacPACCachesForTest)

	const pacScript = `
function FindProxyForURL(url, host) {
	if (shExpMatch(host, "*.github.com") || host === "github.com") {
		return "PROXY 127.0.0.1:7890; DIRECT";
	}
	if (dnsDomainIs(host, ".socks.example.org")) {
		return "SOCKS 127.0.0.1:1080; DIRECT";
	}
	return "DIRECT";
}
`
	var fetchCount atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fetchCount.Add(1)
		w.Header().Set("Content-Type", "application/x-ns-proxy-autoconfig")
		_, _ = w.Write([]byte(pacScript))
	}))
	defer srv.Close()

	scutil := fmt.Sprintf(`<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : *.corp.internal
  }
  HTTPEnable : 0
  HTTPSEnable : 0
  ProxyAutoConfigEnable : 1
  ProxyAutoConfigURLString : %s/proxy.pac
  SOCKSEnable : 0
}`, srv.URL)

	ghURL, _ := url.Parse("https://api.github.com/repos/meow-club/clowder-ai-air/releases/latest")
	got := resolveMacSystemProxy(scutil, ghURL)
	if got == nil || got.String() != "http://127.0.0.1:7890" {
		t.Fatalf("expected HTTP PAC proxy http://127.0.0.1:7890, got %v", got)
	}

	// Second lookup should reuse cached PAC script and cached evaluation result.
	got2 := resolveMacSystemProxy(scutil, ghURL)
	if got2 == nil || got2.String() != "http://127.0.0.1:7890" {
		t.Fatalf("cached lookup mismatch: got %v", got2)
	}
	if n := fetchCount.Load(); n != 1 {
		t.Fatalf("expected PAC script fetched once, got %d", n)
	}

	socksURL, _ := url.Parse("https://a.socks.example.org/data")
	if got := resolveMacSystemProxy(scutil, socksURL); got == nil || got.String() != "socks5://127.0.0.1:1080" {
		t.Fatalf("expected SOCKS PAC proxy socks5://127.0.0.1:1080, got %v", got)
	}

	directURL, _ := url.Parse("https://direct.example.org/")
	if got := resolveMacSystemProxy(scutil, directURL); got != nil {
		t.Fatalf("expected DIRECT PAC rule to return nil, got %v", got)
	}

	corpURL, _ := url.Parse("https://git.corp.internal/repo")
	if got := resolveMacSystemProxy(scutil, corpURL); got != nil {
		t.Fatalf("expected ExceptionsList host to return nil, got %v", got)
	}
}

func TestResolveMacSystemProxyWithFilePACAndManualPrecedence(t *testing.T) {
	resetMacPACCachesForTest()
	t.Cleanup(resetMacPACCachesForTest)

	pacPath := filepath.Join(t.TempDir(), "local.pac")
	pacBody := `function FindProxyForURL(url, host) { return "PROXY 127.0.0.1:7899"; }`
	if err := os.WriteFile(pacPath, []byte(pacBody), 0o600); err != nil {
		t.Fatalf("write pac file: %v", err)
	}

	pacOnlyScutil := fmt.Sprintf(`<dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 0
  ProxyAutoConfigEnable : 1
  ProxyAutoConfigURLString : file://%s
  SOCKSEnable : 0
}`, pacPath)

	ghURL, _ := url.Parse("https://api.github.com/releases")
	if got := resolveMacSystemProxy(pacOnlyScutil, ghURL); got == nil || got.String() != "http://127.0.0.1:7899" {
		t.Fatalf("file:// PAC expected http://127.0.0.1:7899, got %v", got)
	}

	// Manual proxy takes precedence over PAC when both are enabled.
	bothScutil := fmt.Sprintf(`<dictionary> {
  HTTPSEnable : 1
  HTTPSPort : 8888
  HTTPSProxy : 127.0.0.1
  ProxyAutoConfigEnable : 1
  ProxyAutoConfigURLString : file://%s
}`, pacPath)
	if got := resolveMacSystemProxy(bothScutil, ghURL); got == nil || got.String() != "http://127.0.0.1:8888" {
		t.Fatalf("manual proxy should beat PAC, got %v", got)
	}
}

func TestResolveMacSystemProxyWithBrokenPACDegradesGracefully(t *testing.T) {
	resetMacPACCachesForTest()
	t.Cleanup(resetMacPACCachesForTest)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`not valid javascript {{{`))
	}))
	defer srv.Close()

	scutil := fmt.Sprintf(`<dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 0
  ProxyAutoConfigEnable : 1
  ProxyAutoConfigURLString : %s/broken.pac
  SOCKSEnable : 0
}`, srv.URL)

	ghURL, _ := url.Parse("https://api.github.com/releases")
	if got := resolveMacSystemProxy(scutil, ghURL); got != nil {
		t.Fatalf("broken PAC should degrade to nil, got %v", got)
	}
}
