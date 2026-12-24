//go:build darwin

package netproxy

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
)

const (
	macProxyTTL       = 30 * time.Second
	macPACFailTTL     = 5 * time.Second
	macPACFetchMaxLen = 1 << 20 // 1 MiB cap for PAC scripts
	macPACCacheLimit  = 64
	macPACTimeout     = 3 * time.Second
)

// macPACJXAScript evaluates a PAC script safely via Apple's sandboxed CFNetwork API.
// The PAC source is passed over stdin (never interpolated into JXA code) and the
// target URL is passed as argv[0].
const macPACJXAScript = `
ObjC.import("CFNetwork");
ObjC.import("Foundation");
function run(argv) {
	if (!argv || argv.length === 0) return "[]";
	var data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
	var script = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding);
	if (!script || script.isNil()) return "[]";
	var url = $.NSURL.URLWithString($(argv[0]));
	if (!url || url.isNil()) return "[]";
	var err = Ref();
	var res = $.CFNetworkCopyProxiesForAutoConfigurationScript(script, url, err);
	if (!res || (res.isNil && res.isNil())) return "[]";
	var arr = ObjC.castRefToObject(res);
	return JSON.stringify(ObjC.deepUnwrap(arr) || []);
}
`

type macPACScriptCacheEntry struct {
	script    string
	expiresAt time.Time
}

type macPACResultCacheEntry struct {
	proxy     *url.URL
	expiresAt time.Time
}

var (
	macProxyMu        sync.Mutex
	macProxyOutput    string
	macProxyFetchedAt time.Time

	macPACMu          sync.Mutex
	macPACScriptCache = make(map[string]macPACScriptCacheEntry)
	macPACResultCache = make(map[string]macPACResultCacheEntry)

	// Direct-only HTTP client for fetching PAC files so PAC retrieval never
	// recurses back into netproxy.ProxyFunc.
	macPACDirectClient = &http.Client{
		Timeout: macPACTimeout,
		Transport: &http.Transport{
			Proxy: nil,
		},
	}
)

func detectSystemProxy(target *url.URL) (*url.URL, error) {
	snapshot := readMacScutilProxy()
	return resolveMacSystemProxy(snapshot, target), nil
}

func readMacScutilProxy() string {
	macProxyMu.Lock()
	if time.Since(macProxyFetchedAt) <= macProxyTTL && macProxyOutput != "" {
		snap := macProxyOutput
		macProxyMu.Unlock()
		return snap
	}
	macProxyMu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), macPACTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, "scutil", "--proxy").Output()

	macProxyMu.Lock()
	defer macProxyMu.Unlock()
	if err == nil {
		macProxyOutput = string(out)
		macProxyFetchedAt = time.Now()
	}
	return macProxyOutput
}

func resolveMacSystemProxy(scutilOutput string, target *url.URL) *url.URL {
	if target == nil || strings.TrimSpace(scutilOutput) == "" {
		return nil
	}
	if manual := ParseMacScutilProxy(scutilOutput, target); manual != nil {
		return manual
	}
	pacURL, inlineScript, bypassed := ParseMacScutilPAC(scutilOutput, target)
	if bypassed || (pacURL == "" && inlineScript == "") {
		return nil
	}
	script := inlineScript
	if script == "" {
		script = loadMacPACScriptCached(pacURL)
	}
	if strings.TrimSpace(script) == "" {
		return nil
	}
	return evalMacPACScriptCached(script, target)
}

func loadMacPACScriptCached(pacURL string) string {
	now := time.Now()
	macPACMu.Lock()
	if entry, ok := macPACScriptCache[pacURL]; ok && now.Before(entry.expiresAt) {
		macPACMu.Unlock()
		return entry.script
	}
	macPACMu.Unlock()

	script, ok := fetchMacPACScript(pacURL)
	ttl := macProxyTTL
	if !ok {
		ttl = macPACFailTTL
	}

	macPACMu.Lock()
	if len(macPACScriptCache) >= macPACCacheLimit {
		clear(macPACScriptCache)
	}
	macPACScriptCache[pacURL] = macPACScriptCacheEntry{
		script:    script,
		expiresAt: time.Now().Add(ttl),
	}
	macPACMu.Unlock()
	return script
}

func fetchMacPACScript(rawURL string) (string, bool) {
	rawURL = strings.TrimSpace(rawURL)
	if rawURL == "" {
		return "", false
	}
	if strings.HasPrefix(rawURL, "/") {
		return readLocalPACFile(rawURL)
	}
	u, err := url.Parse(rawURL)
	if err != nil {
		return "", false
	}
	switch strings.ToLower(u.Scheme) {
	case "file":
		return readLocalPACFile(u.Path)
	case "http", "https":
		req, err := http.NewRequest(http.MethodGet, u.String(), nil)
		if err != nil {
			return "", false
		}
		resp, err := macPACDirectClient.Do(req)
		if err != nil {
			return "", false
		}
		defer resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return "", false
		}
		data, err := io.ReadAll(io.LimitReader(resp.Body, macPACFetchMaxLen))
		if err != nil {
			return "", false
		}
		return string(data), true
	default:
		return "", false
	}
}

func readLocalPACFile(path string) (string, bool) {
	f, err := os.Open(path)
	if err != nil {
		return "", false
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, macPACFetchMaxLen))
	if err != nil {
		return "", false
	}
	return string(data), true
}

func evalMacPACScriptCached(script string, target *url.URL) *url.URL {
	sum := sha256.Sum256([]byte(script))
	key := hex.EncodeToString(sum[:8]) + "\x00" + target.String()
	now := time.Now()

	macPACMu.Lock()
	if entry, ok := macPACResultCache[key]; ok && now.Before(entry.expiresAt) {
		proxy := cloneURL(entry.proxy)
		macPACMu.Unlock()
		return proxy
	}
	macPACMu.Unlock()

	proxy := evalMacPACScript(script, target.String())

	macPACMu.Lock()
	if len(macPACResultCache) >= macPACCacheLimit {
		clear(macPACResultCache)
	}
	macPACResultCache[key] = macPACResultCacheEntry{
		proxy:     cloneURL(proxy),
		expiresAt: time.Now().Add(macProxyTTL),
	}
	macPACMu.Unlock()
	return proxy
}

func evalMacPACScript(script, targetURL string) *url.URL {
	ctx, cancel := context.WithTimeout(context.Background(), macPACTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "osascript", "-l", "JavaScript", "-e", macPACJXAScript, "--", targetURL)
	cmd.Stdin = strings.NewReader(script)
	out, err := cmd.Output()
	if err != nil {
		return nil
	}
	return parseCFNetworkProxiesJSON(out)
}

func cloneURL(u *url.URL) *url.URL {
	if u == nil {
		return nil
	}
	cp := *u
	return &cp
}
