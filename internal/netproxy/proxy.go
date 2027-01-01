package netproxy

import (
	"encoding/json"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

const defaultProbeURL = "https://github.com"

var installOnce sync.Once

// InstallDefaultTransport configures http.DefaultTransport to automatically
// resolve system proxies (Windows WinHTTP/IE manual + PAC + Registry, macOS
// scutil --proxy) whenever standard proxy environment variables are unset,
// while always bypassing loopback targets (127.0.0.1, localhost, ::1).
// It also installs safe additive system CA environment defaults (NODE_EXTRA_CA_CERTS
// and UV_NATIVE_TLS) so spawned child processes trust OS-installed CAs out of the box.
func InstallDefaultTransport() {
	installOnce.Do(func() {
		if tr, ok := http.DefaultTransport.(*http.Transport); ok && tr != nil {
			tr.Proxy = ProxyFunc
		}
		InstallSystemCAEnv(SystemCAModeSafe)
	})
}

// NewTransport clones http.DefaultTransport and installs ProxyFunc.
func NewTransport() *http.Transport {
	var tr *http.Transport
	if base, ok := http.DefaultTransport.(*http.Transport); ok && base != nil {
		tr = base.Clone()
	} else {
		tr = &http.Transport{}
	}
	tr.Proxy = ProxyFunc
	return tr
}

// NewHTTPClient builds an *http.Client that honors:
//  1. Loopback bypass (127.0.0.1 / localhost / *.localhost / ::1 always direct)
//  2. Standard HTTPS_PROXY / HTTP_PROXY / ALL_PROXY / NO_PROXY env vars
//  3. OS system proxy settings (Windows WinHTTP/IE/PAC/Registry, macOS scutil)
func NewHTTPClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Timeout:   timeout,
		Transport: NewTransport(),
	}
}

// ProxyFunc resolves the outbound proxy URL for req following the priority chain:
// loopback direct -> environment variables -> OS system proxy.
func ProxyFunc(req *http.Request) (*url.URL, error) {
	return proxyFuncWithDetector(req, detectSystemProxy)
}

func proxyFuncWithDetector(req *http.Request, detect func(*url.URL) (*url.URL, error)) (*url.URL, error) {
	if req == nil || req.URL == nil || IsLoopbackTarget(req.URL) {
		return nil, nil
	}
	if envProxy, bypassed, err := proxyFromEnvDynamic(req.URL); err == nil {
		if bypassed {
			return nil, nil
		}
		if envProxy != nil {
			return envProxy, nil
		}
	}
	if detect == nil {
		return nil, nil
	}
	return detect(req.URL)
}

// proxyFromEnvDynamic reads HTTPS_PROXY / HTTP_PROXY / ALL_PROXY / NO_PROXY
// directly from the process environment (avoiding http.ProxyFromEnvironment's
// one-shot sync.Once cache). It returns bypassed=true when NO_PROXY explicitly
// excludes target so callers do not fall through to OS system proxy settings.
func proxyFromEnvDynamic(target *url.URL) (*url.URL, bool, error) {
	if target == nil || IsLoopbackTarget(target) {
		return nil, true, nil
	}
	noProxy := firstNonEmptyEnv("NO_PROXY", "no_proxy")
	if noProxy != "" {
		rules := strings.FieldsFunc(noProxy, func(r rune) bool {
			return r == ',' || r == ';' || r == ' ' || r == '\t'
		})
		if matchesBypassRule(target.Hostname(), rules) {
			return nil, true, nil
		}
	}
	scheme := strings.ToLower(target.Scheme)
	var raw string
	switch scheme {
	case "https":
		raw = firstNonEmptyEnv("HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy")
	default:
		raw = firstNonEmptyEnv("HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy")
	}
	if raw == "" {
		return nil, false, nil
	}
	u, err := normalizeProxyURL(raw, "http")
	return u, false, err
}

func firstNonEmptyEnv(keys ...string) string {
	for _, k := range keys {
		if v := strings.TrimSpace(os.Getenv(k)); v != "" {
			return v
		}
	}
	return ""
}

// DetectSystemProxy returns the active OS system proxy URL for target (or nil if direct).
func DetectSystemProxy(target *url.URL) (*url.URL, error) {
	if target == nil || IsLoopbackTarget(target) {
		return nil, nil
	}
	return detectSystemProxy(target)
}

// ApplyProxyEnv populates HTTPS_PROXY / HTTP_PROXY on a child process env slice
// from the detected OS system proxy when no proxy env vars are already set, and
// ensures loopback hosts are always listed in NO_PROXY.
func ApplyProxyEnv(env []string, probeURL string) []string {
	return applyProxyEnvWithDetector(env, probeURL, detectSystemProxy)
}

func applyProxyEnvWithDetector(env []string, probeURL string, detect func(*url.URL) (*url.URL, error)) []string {
	out := make([]string, len(env))
	copy(out, env)

	hasHTTPS := strings.TrimSpace(getEnvCaseInsensitive(out, "HTTPS_PROXY")) != ""
	hasHTTP := strings.TrimSpace(getEnvCaseInsensitive(out, "HTTP_PROXY")) != ""
	hasAll := strings.TrimSpace(getEnvCaseInsensitive(out, "ALL_PROXY")) != ""

	added := false
	if !hasHTTPS && !hasHTTP && !hasAll && detect != nil {
		rawProbe := strings.TrimSpace(probeURL)
		if rawProbe == "" {
			rawProbe = defaultProbeURL
		}
		if httpsProbe, err := url.Parse(rawProbe); err == nil && httpsProbe != nil {
			if p, err := detect(httpsProbe); err == nil && p != nil {
				out = setCanonicalEnv(out, "HTTPS_PROXY", p.String())
				added = true
			}
			httpProbe := *httpsProbe
			httpProbe.Scheme = "http"
			if p, err := detect(&httpProbe); err == nil && p != nil {
				out = setCanonicalEnv(out, "HTTP_PROXY", p.String())
				added = true
			}
		}
	}

	if added {
		existingNoProxy := strings.Join([]string{
			strings.TrimSpace(getEnvExact(out, "NO_PROXY")),
			strings.TrimSpace(getEnvExact(out, "no_proxy")),
		}, ",")
		out = setCanonicalEnv(out, "NO_PROXY", mergeNoProxyEntries(existingNoProxy, "localhost", "127.0.0.1", "::1"))
	}
	return out
}

// IsLoopbackTarget reports whether u points to localhost / 127.0.0.0/8 / ::1.
func IsLoopbackTarget(u *url.URL) bool {
	if u == nil {
		return false
	}
	host := strings.ToLower(strings.TrimSpace(u.Hostname()))
	if host == "" || host == "localhost" || strings.HasSuffix(host, ".localhost") || host == "::1" {
		return true
	}
	if ip := parseHostIP(host); ip != nil && ip.IsLoopback() {
		return true
	}
	return false
}

func parseHostIP(s string) net.IP {
	addr, err := netip.ParseAddr(s)
	if err != nil {
		return nil
	}
	return net.IP(addr.WithZone("").AsSlice())
}

func unwrapIPv6Brackets(s string) string {
	if len(s) > 2 && s[0] == '[' && s[len(s)-1] == ']' && strings.Contains(s, ":") {
		return s[1 : len(s)-1]
	}
	return s
}

func normalizeProxyURL(raw, defaultScheme string) (*url.URL, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, nil
	}
	if !strings.Contains(s, "://") {
		s = defaultScheme + "://" + s
	}
	u, err := url.Parse(s)
	if err != nil || u.Host == "" {
		return nil, err
	}
	return u, nil
}

func matchesBypassRule(host string, rules []string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	if h == "" {
		return true
	}
	h = unwrapIPv6Brackets(h)
	hostIP := parseHostIP(h)
	for _, raw := range rules {
		rule := strings.ToLower(strings.TrimSpace(raw))
		if rule == "" {
			continue
		}
		if rule == "<local>" {
			// Windows/macOS "<local>" matches simple hostnames without dots and loopback.
			if (hostIP == nil && !strings.Contains(h, ".")) || (hostIP != nil && hostIP.IsLoopback()) {
				return true
			}
			continue
		}
		// Strip optional scheme from bypass rule (e.g. "http://[fd00::1]:8080").
		if _, rest, ok := strings.Cut(rule, "://"); ok {
			rule = rest
		}
		if strings.Contains(rule, "/") {
			if hostIP != nil && matchesCIDR(hostIP, rule) {
				return true
			}
			continue
		}
		// Strip optional :port via net.SplitHostPort (handles host:port and [ipv6]:port
		// without mangling bare IPv6 literals), then unwrap bracketed IPv6 literals.
		if rhost, _, err := net.SplitHostPort(rule); err == nil {
			rule = rhost
		}
		rule = unwrapIPv6Brackets(rule)
		if rule == "" {
			continue
		}
		if ruleIP := parseHostIP(rule); ruleIP != nil {
			if hostIP != nil && hostIP.Equal(ruleIP) {
				return true
			}
			continue
		}
		if strings.Contains(rule, "*") {
			if wildcardMatch(rule, h) || (hostIP != nil && wildcardMatch(rule, hostIP.String())) {
				return true
			}
			continue
		}
		if hostIP != nil {
			continue
		}
		domain := strings.TrimPrefix(rule, ".")
		if domain == "" {
			continue
		}
		if h == domain || strings.HasSuffix(h, "."+domain) {
			return true
		}
	}
	return false
}

// matchesCIDR matches ip against standard CIDR ("10.0.0.0/8", "fe80::/10", "[fd00::]/8")
// as well as macOS scutil abbreviated IPv4 CIDR ("169.254/16", "10/8").
func matchesCIDR(ip net.IP, rule string) bool {
	addrPart, maskPart, ok := strings.Cut(rule, "/")
	if !ok {
		return false
	}
	addrPart = unwrapIPv6Brackets(addrPart)
	if _, ipNet, err := net.ParseCIDR(addrPart + "/" + maskPart); err == nil {
		return ipNet.Contains(ip)
	}
	if strings.Contains(addrPart, ":") {
		return false
	}
	octets := strings.Split(addrPart, ".")
	if len(octets) == 0 || len(octets) >= 4 {
		return false
	}
	for len(octets) < 4 {
		octets = append(octets, "0")
	}
	_, ipNet, err := net.ParseCIDR(strings.Join(octets, ".") + "/" + maskPart)
	return err == nil && ipNet.Contains(ip)
}

func wildcardMatch(pattern, s string) bool {
	parts := strings.Split(pattern, "*")
	if len(parts) == 1 {
		return pattern == s
	}
	if !strings.HasPrefix(s, parts[0]) {
		return false
	}
	rest := s[len(parts[0]):]
	for i := 1; i < len(parts)-1; i++ {
		idx := strings.Index(rest, parts[i])
		if idx < 0 {
			return false
		}
		rest = rest[idx+len(parts[i]):]
	}
	last := parts[len(parts)-1]
	return strings.HasSuffix(rest, last)
}

// ParseWindowsProxyString parses Windows ProxyServer & ProxyBypass strings
// (e.g. "127.0.0.1:7890", "http=127.0.0.1:7890;https=127.0.0.1:7891",
// "socks=127.0.0.1:10808", or WinHTTP PAC result "PROXY 127.0.0.1:7890; DIRECT").
func ParseWindowsProxyString(rawProxy, bypassList string, target *url.URL) (*url.URL, error) {
	rawProxy = strings.TrimSpace(rawProxy)
	if rawProxy == "" || target == nil {
		return nil, nil
	}
	if bypassList != "" {
		rules := strings.FieldsFunc(bypassList, func(r rune) bool {
			return r == ';' || r == ',' || r == ' ' || r == '\t'
		})
		if matchesBypassRule(target.Hostname(), rules) {
			return nil, nil
		}
	}

	// Handle PAC / WinHTTP style directives like "PROXY 127.0.0.1:7890; DIRECT".
	upper := strings.ToUpper(rawProxy)
	if strings.HasPrefix(upper, "DIRECT") || strings.HasPrefix(upper, "PROXY ") || strings.HasPrefix(upper, "HTTPS ") || strings.HasPrefix(upper, "SOCKS") {
		for _, part := range strings.Split(rawProxy, ";") {
			fields := strings.Fields(strings.TrimSpace(part))
			if len(fields) == 0 {
				continue
			}
			kind := strings.ToUpper(fields[0])
			if kind == "DIRECT" {
				return nil, nil
			}
			if len(fields) < 2 {
				continue
			}
			switch kind {
			case "PROXY", "HTTP":
				return normalizeProxyURL(fields[1], "http")
			case "HTTPS":
				return normalizeProxyURL(fields[1], "https")
			case "SOCKS", "SOCKS4", "SOCKS5":
				return normalizeProxyURL(fields[1], "socks5")
			}
		}
	}

	// Single global proxy without "scheme=" pairs (e.g. "127.0.0.1:7890" or "http://127.0.0.1:7890").
	if !strings.Contains(rawProxy, "=") {
		first := strings.TrimSpace(strings.Split(rawProxy, ";")[0])
		return normalizeProxyURL(first, "http")
	}

	// Per-scheme map: "http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:10808".
	byScheme := make(map[string]string)
	for _, entry := range strings.Split(rawProxy, ";") {
		k, v, ok := strings.Cut(strings.TrimSpace(entry), "=")
		if !ok {
			continue
		}
		k = strings.ToLower(strings.TrimSpace(k))
		v = strings.TrimSpace(v)
		if k != "" && v != "" {
			byScheme[k] = v
		}
	}

	want := strings.ToLower(target.Scheme)
	if want == "" {
		want = "https"
	}
	if v, ok := byScheme[want]; ok {
		return normalizeProxyURL(v, "http")
	}
	if v, ok := byScheme["http"]; ok {
		return normalizeProxyURL(v, "http")
	}
	if v, ok := byScheme["https"]; ok {
		return normalizeProxyURL(v, "http")
	}
	if v, ok := byScheme["socks"]; ok {
		return normalizeProxyURL(v, "socks5")
	}
	if v, ok := byScheme["socks5"]; ok {
		return normalizeProxyURL(v, "socks5")
	}
	return nil, nil
}

func parseMacScutilOutput(output string) (map[string]string, []string) {
	kv := make(map[string]string)
	var exceptions []string
	inExceptions := false
	for _, rawLine := range strings.Split(output, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		if strings.HasPrefix(line, "ExceptionsList") && strings.Contains(line, "{") {
			inExceptions = true
			continue
		}
		if inExceptions {
			if line == "}" {
				inExceptions = false
				continue
			}
			if _, val, ok := strings.Cut(line, ":"); ok {
				exceptions = append(exceptions, strings.TrimSpace(val))
			}
			continue
		}
		if k, v, ok := strings.Cut(line, ":"); ok {
			kv[strings.TrimSpace(k)] = strings.TrimSpace(v)
		}
	}
	return kv, exceptions
}

func buildProxyHostPort(scheme, host, port string) *url.URL {
	host = strings.TrimSpace(host)
	port = strings.TrimSpace(port)
	if host == "" {
		return nil
	}
	addr := host
	if port != "" && port != "0" {
		addr = net.JoinHostPort(host, port)
	}
	u, _ := normalizeProxyURL(addr, scheme)
	return u
}

// ParseMacScutilProxy parses manual proxy settings from `scutil --proxy` output for target.
func ParseMacScutilProxy(output string, target *url.URL) *url.URL {
	if target == nil || strings.TrimSpace(output) == "" {
		return nil
	}
	kv, exceptions := parseMacScutilOutput(output)
	if matchesBypassRule(target.Hostname(), exceptions) {
		return nil
	}

	scheme := strings.ToLower(target.Scheme)
	if scheme == "https" && kv["HTTPSEnable"] == "1" {
		if u := buildProxyHostPort("http", kv["HTTPSProxy"], kv["HTTPSPort"]); u != nil {
			return u
		}
	}
	if kv["HTTPEnable"] == "1" {
		if u := buildProxyHostPort("http", kv["HTTPProxy"], kv["HTTPPort"]); u != nil {
			return u
		}
	}
	if kv["SOCKSEnable"] == "1" {
		if u := buildProxyHostPort("socks5", kv["SOCKSProxy"], kv["SOCKSPort"]); u != nil {
			return u
		}
	}
	return nil
}

// ParseMacScutilPAC extracts PAC settings from `scutil --proxy` output for target.
// When target matches ExceptionsList, bypassed is true and PAC evaluation should be skipped.
func ParseMacScutilPAC(output string, target *url.URL) (pacURL, inlineScript string, bypassed bool) {
	if target == nil || strings.TrimSpace(output) == "" {
		return "", "", false
	}
	kv, exceptions := parseMacScutilOutput(output)
	if matchesBypassRule(target.Hostname(), exceptions) {
		return "", "", true
	}
	if kv["ProxyAutoConfigEnable"] != "1" {
		return "", "", false
	}
	return strings.TrimSpace(kv["ProxyAutoConfigURLString"]), strings.TrimSpace(kv["ProxyAutoConfigJavaScript"]), false
}

type cfProxyEntry struct {
	Type string `json:"kCFProxyTypeKey"`
	Host string `json:"kCFProxyHostNameKey"`
	Port int    `json:"kCFProxyPortNumberKey"`
}

// parseCFNetworkProxiesJSON converts the JSON-serialized CFArray returned by
// CFNetworkCopyProxiesForAutoConfigurationScript into the highest-priority proxy URL.
func parseCFNetworkProxiesJSON(raw []byte) *url.URL {
	var entries []cfProxyEntry
	if err := json.Unmarshal(raw, &entries); err != nil {
		return nil
	}
	for _, entry := range entries {
		switch entry.Type {
		case "kCFProxyTypeNone":
			return nil
		case "kCFProxyTypeHTTP", "kCFProxyTypeHTTPS":
			// Both CFProxyTypeHTTP and CFProxyTypeHTTPS denote an HTTP/CONNECT proxy endpoint.
			port := ""
			if entry.Port > 0 {
				port = strconv.Itoa(entry.Port)
			}
			if u := buildProxyHostPort("http", entry.Host, port); u != nil {
				return u
			}
		case "kCFProxyTypeSOCKS":
			port := ""
			if entry.Port > 0 {
				port = strconv.Itoa(entry.Port)
			}
			if u := buildProxyHostPort("socks5", entry.Host, port); u != nil {
				return u
			}
		}
	}
	return nil
}

func getEnvExact(env []string, key string) string {
	for _, kv := range env {
		if k, v, ok := strings.Cut(kv, "="); ok && k == key {
			return v
		}
	}
	return ""
}

func getEnvCaseInsensitive(env []string, key string) string {
	for _, kv := range env {
		if k, v, ok := strings.Cut(kv, "="); ok && strings.EqualFold(k, key) {
			return v
		}
	}
	return ""
}

func setCanonicalEnv(env []string, upperKey, value string) []string {
	lowerKey := strings.ToLower(upperKey)
	out := make([]string, 0, len(env)+1)
	replaced := false
	for _, kv := range env {
		k, _, ok := strings.Cut(kv, "=")
		if !ok {
			out = append(out, kv)
			continue
		}
		if k == lowerKey {
			continue
		}
		if k == upperKey {
			if !replaced {
				out = append(out, upperKey+"="+value)
				replaced = true
			}
			continue
		}
		out = append(out, kv)
	}
	if !replaced {
		out = append(out, upperKey+"="+value)
	}
	return out
}

func mergeNoProxyEntries(existing string, required ...string) string {
	var out []string
	seen := make(map[string]struct{})
	add := func(raw string) {
		item := strings.TrimSpace(raw)
		if item == "" {
			return
		}
		key := strings.ToLower(item)
		if _, ok := seen[key]; ok {
			return
		}
		seen[key] = struct{}{}
		out = append(out, item)
	}
	for _, part := range strings.Split(existing, ",") {
		add(part)
	}
	for _, req := range required {
		add(req)
	}
	return strings.Join(out, ",")
}
