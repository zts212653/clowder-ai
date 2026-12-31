package netproxy

import (
	"net/http"
	"net/url"
	"strings"
	"testing"
)

func TestParseWindowsProxyString(t *testing.T) {
	t.Parallel()
	githubURL, _ := url.Parse("https://api.github.com/repos/meow-club/clowder-ai-air/releases/latest")
	corpURL, _ := url.Parse("http://notes.corp.internal:3000/")
	intranetURL, _ := url.Parse("http://intranet:3000/")

	// Simple host:port (Clash / Mihomo / v2rayN style)
	p, err := ParseWindowsProxyString("127.0.0.1:7890", "", githubURL)
	if err != nil || p == nil || p.String() != "http://127.0.0.1:7890" {
		t.Fatalf("simple proxy: got %v, err=%v", p, err)
	}

	// Per-scheme map
	p, err = ParseWindowsProxyString("http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:10808", "", githubURL)
	if err != nil || p == nil || p.String() != "http://127.0.0.1:7891" {
		t.Fatalf("per-scheme https proxy: got %v, err=%v", p, err)
	}

	// SOCKS fallback
	p, err = ParseWindowsProxyString("socks=127.0.0.1:10808", "", githubURL)
	if err != nil || p == nil || p.String() != "socks5://127.0.0.1:10808" {
		t.Fatalf("socks proxy: got %v, err=%v", p, err)
	}

	// PAC / WinHTTP style
	p, err = ParseWindowsProxyString("PROXY 127.0.0.1:7897; DIRECT", "", githubURL)
	if err != nil || p == nil || p.String() != "http://127.0.0.1:7897" {
		t.Fatalf("PAC proxy: got %v, err=%v", p, err)
	}
	p, err = ParseWindowsProxyString("DIRECT", "", githubURL)
	if err != nil || p != nil {
		t.Fatalf("DIRECT should return nil proxy, got %v, err=%v", p, err)
	}

	// Bypass rules: *.corp.internal, <local>, and IPv6 literals
	ipv6URL, _ := url.Parse("http://[fd00::1]:8080/")
	p, err = ParseWindowsProxyString("127.0.0.1:7890", "*.corp.internal;<local>", corpURL)
	if err != nil || p != nil {
		t.Fatalf("bypass wildcard should return nil, got %v, err=%v", p, err)
	}
	p, err = ParseWindowsProxyString("127.0.0.1:7890", "*.corp.internal;<local>", intranetURL)
	if err != nil || p != nil {
		t.Fatalf("bypass <local> should return nil, got %v, err=%v", p, err)
	}
	p, err = ParseWindowsProxyString("127.0.0.1:7890", "*.corp.internal;<local>", githubURL)
	if err != nil || p == nil || p.String() != "http://127.0.0.1:7890" {
		t.Fatalf("non-bypassed github should use proxy, got %v, err=%v", p, err)
	}
	p, err = ParseWindowsProxyString("127.0.0.1:7890", "<local>", ipv6URL)
	if err != nil || p == nil || p.String() != "http://127.0.0.1:7890" {
		t.Fatalf("non-loopback IPv6 should not match <local>, got %v, err=%v", p, err)
	}
	for _, bypass := range []string{"fd00::1", "[fd00::1]", "[fd00::1]:8080"} {
		if p, err := ParseWindowsProxyString("127.0.0.1:7890", bypass, ipv6URL); err != nil || p != nil {
			t.Fatalf("Windows bypass %q should bypass %s, got %v, err=%v", bypass, ipv6URL, p, err)
		}
	}
}

func TestParseMacScutilProxy(t *testing.T) {
	t.Parallel()
	sample := `<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
    2 : *.corp.internal
    3 : fd00::1
    4 : [fd00::2]
  }
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7891
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 7892
  SOCKSProxy : 127.0.0.1
}`
	gh, _ := url.Parse("https://api.github.com/releases")
	corp, _ := url.Parse("https://git.corp.internal/repo")
	linkLocal, _ := url.Parse("http://169.254.12.34/")
	ipv6Bare, _ := url.Parse("http://[fd00::1]:8080/")
	ipv6Bracketed, _ := url.Parse("http://[fd00::2]:8080/")

	if got := ParseMacScutilProxy(sample, gh); got == nil || got.String() != "http://127.0.0.1:7891" {
		t.Fatalf("expected https proxy 7891, got %v", got)
	}
	if got := ParseMacScutilProxy(sample, corp); got != nil {
		t.Fatalf("expected bypassed corp host to return nil, got %v", got)
	}
	if got := ParseMacScutilProxy(sample, linkLocal); got != nil {
		t.Fatalf("expected abbreviated CIDR 169.254/16 host to be bypassed, got %v", got)
	}
	if got := ParseMacScutilProxy(sample, ipv6Bare); got != nil {
		t.Fatalf("expected bare IPv6 ExceptionsList host to be bypassed, got %v", got)
	}
	if got := ParseMacScutilProxy(sample, ipv6Bracketed); got != nil {
		t.Fatalf("expected bracketed IPv6 ExceptionsList host to be bypassed, got %v", got)
	}
}

func TestParseMacScutilPAC(t *testing.T) {
	t.Parallel()
	sample := `<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
    2 : *.corp.internal
  }
  HTTPEnable : 0
  HTTPSEnable : 0
  ProxyAutoConfigEnable : 1
  ProxyAutoConfigURLString : http://127.0.0.1:7890/proxy.pac
  SOCKSEnable : 0
}`
	gh, _ := url.Parse("https://api.github.com/releases")
	corp, _ := url.Parse("https://git.corp.internal/repo")
	linkLocal, _ := url.Parse("http://169.254.1.2/")

	pacURL, inline, bypassed := ParseMacScutilPAC(sample, gh)
	if bypassed || inline != "" || pacURL != "http://127.0.0.1:7890/proxy.pac" {
		t.Fatalf("got pacURL=%q inline=%q bypassed=%v", pacURL, inline, bypassed)
	}
	if _, _, bypassed := ParseMacScutilPAC(sample, corp); !bypassed {
		t.Fatalf("expected corp host to be bypassed by ExceptionsList")
	}
	if _, _, bypassed := ParseMacScutilPAC(sample, linkLocal); !bypassed {
		t.Fatalf("expected link-local CIDR host to be bypassed by ExceptionsList")
	}

	disabled := strings.Replace(sample, "ProxyAutoConfigEnable : 1", "ProxyAutoConfigEnable : 0", 1)
	if pacURL, inline, bypassed := ParseMacScutilPAC(disabled, gh); bypassed || pacURL != "" || inline != "" {
		t.Fatalf("disabled PAC should return empty, got pacURL=%q inline=%q bypassed=%v", pacURL, inline, bypassed)
	}
}

func TestParseCFNetworkProxiesJSON(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		raw  string
		want string
	}{
		{
			name: "https proxy maps to http endpoint",
			raw:  `[{"kCFProxyTypeKey":"kCFProxyTypeHTTPS","kCFProxyHostNameKey":"127.0.0.1","kCFProxyPortNumberKey":7890},{"kCFProxyTypeKey":"kCFProxyTypeNone"}]`,
			want: "http://127.0.0.1:7890",
		},
		{
			name: "http proxy",
			raw:  `[{"kCFProxyTypeKey":"kCFProxyTypeHTTP","kCFProxyHostNameKey":"proxy.local","kCFProxyPortNumberKey":8080}]`,
			want: "http://proxy.local:8080",
		},
		{
			name: "socks proxy",
			raw:  `[{"kCFProxyTypeKey":"kCFProxyTypeSOCKS","kCFProxyHostNameKey":"127.0.0.1","kCFProxyPortNumberKey":1080}]`,
			want: "socks5://127.0.0.1:1080",
		},
		{
			name: "direct first stops fallback",
			raw:  `[{"kCFProxyTypeKey":"kCFProxyTypeNone"},{"kCFProxyTypeKey":"kCFProxyTypeHTTPS","kCFProxyHostNameKey":"127.0.0.1","kCFProxyPortNumberKey":7890}]`,
			want: "",
		},
		{
			name: "empty array",
			raw:  `[]`,
			want: "",
		},
		{
			name: "malformed json",
			raw:  `{not-json`,
			want: "",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := parseCFNetworkProxiesJSON([]byte(tc.raw))
			gotStr := ""
			if got != nil {
				gotStr = got.String()
			}
			if gotStr != tc.want {
				t.Fatalf("got %q, want %q", gotStr, tc.want)
			}
		})
	}
}

func TestProxyFuncPriorityAndLoopbackBypass(t *testing.T) {
	t.Setenv("HTTP_PROXY", "")
	t.Setenv("HTTPS_PROXY", "")
	t.Setenv("ALL_PROXY", "")
	t.Setenv("NO_PROXY", "")
	t.Setenv("http_proxy", "")
	t.Setenv("https_proxy", "")
	t.Setenv("all_proxy", "")
	t.Setenv("no_proxy", "")

	sysProxy, _ := url.Parse("http://127.0.0.1:7897")
	detectCalls := 0
	detector := func(_ *url.URL) (*url.URL, error) {
		detectCalls++
		return sysProxy, nil
	}

	// 1. Loopback always bypasses even when system proxy is detected.
	localReq, _ := http.NewRequest(http.MethodGet, "http://127.0.0.1:3030/api/v1/health", nil)
	if got, err := proxyFuncWithDetector(localReq, detector); err != nil || got != nil {
		t.Fatalf("loopback should bypass proxy, got %v (err=%v)", got, err)
	}

	// 2. Remote URL falls back to detected system proxy when env is unset.
	ghReq, _ := http.NewRequest(http.MethodGet, "https://api.github.com/repos/meow-club/clowder-ai-air/releases/latest", nil)
	if got, err := proxyFuncWithDetector(ghReq, detector); err != nil || got == nil || got.String() != "http://127.0.0.1:7897" {
		t.Fatalf("expected system proxy 7897, got %v (err=%v)", got, err)
	}

	// 3. Explicit NO_PROXY must bypass without falling through to OS system proxy.
	t.Setenv("NO_PROXY", ".github.com,10.0.0.0/8")
	detectCalls = 0
	if got, err := proxyFuncWithDetector(ghReq, detector); err != nil || got != nil {
		t.Fatalf("NO_PROXY=.github.com should bypass system proxy, got %v (err=%v)", got, err)
	}
	if detectCalls != 0 {
		t.Fatalf("expected NO_PROXY hit to skip OS detector, got %d calls", detectCalls)
	}
	rootGHReq, _ := http.NewRequest(http.MethodGet, "https://github.com/meow-club/clowder-ai-air", nil)
	if got, err := proxyFuncWithDetector(rootGHReq, detector); err != nil || got != nil {
		t.Fatalf("NO_PROXY=.github.com should match apex domain github.com, got %v (err=%v)", got, err)
	}
	lanReq, _ := http.NewRequest(http.MethodGet, "http://10.20.30.40:8080/health", nil)
	if got, err := proxyFuncWithDetector(lanReq, detector); err != nil || got != nil {
		t.Fatalf("NO_PROXY CIDR 10.0.0.0/8 should bypass system proxy, got %v (err=%v)", got, err)
	}
	// Non-matching host still falls back to system proxy.
	otherReq, _ := http.NewRequest(http.MethodGet, "https://notgithub.com/releases", nil)
	if got, err := proxyFuncWithDetector(otherReq, detector); err != nil || got == nil || got.String() != "http://127.0.0.1:7897" {
		t.Fatalf("non-matching host should still use system proxy, got %v (err=%v)", got, err)
	}

	// 4. Lowercase no_proxy=* bypasses everything without calling system detector.
	t.Setenv("NO_PROXY", "")
	t.Setenv("no_proxy", "*")
	detectCalls = 0
	if got, err := proxyFuncWithDetector(otherReq, detector); err != nil || got != nil {
		t.Fatalf("no_proxy=* should bypass all hosts, got %v (err=%v)", got, err)
	}
	if detectCalls != 0 {
		t.Fatalf("expected no_proxy=* to skip OS detector, got %d calls", detectCalls)
	}

	// 5. Explicit HTTPS_PROXY env beats system proxy when NO_PROXY does not match.
	t.Setenv("no_proxy", "")
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:9999")
	if got, err := proxyFuncWithDetector(ghReq, detector); err != nil || got == nil || got.String() != "http://127.0.0.1:9999" {
		t.Fatalf("expected env proxy 9999 to take precedence, got %v (err=%v)", got, err)
	}

	// 6. IPv6 literals in NO_PROXY (bare, bracketed, with port, non-canonical) bypass HTTP_PROXY & system proxy.
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:7890")
	ipv6Req, _ := http.NewRequest(http.MethodGet, "http://[fd00::1]:8080/health", nil)
	for _, noProxy := range []string{"fd00::1", "[fd00::1]", "[fd00::1]:8080", "FD00:0:0:0::0001"} {
		t.Setenv("NO_PROXY", noProxy)
		detectCalls = 0
		if got, err := proxyFuncWithDetector(ipv6Req, detector); err != nil || got != nil {
			t.Fatalf("NO_PROXY=%q should bypass %s, got %v (err=%v)", noProxy, ipv6Req.URL, got, err)
		}
		if detectCalls != 0 {
			t.Fatalf("NO_PROXY=%q hit should skip OS detector, got %d calls", noProxy, detectCalls)
		}
	}
	t.Setenv("NO_PROXY", "fd00::2")
	if got, err := proxyFuncWithDetector(ipv6Req, detector); err != nil || got == nil || got.String() != "http://127.0.0.1:7890" {
		t.Fatalf("non-matching IPv6 NO_PROXY should use HTTP_PROXY, got %v (err=%v)", got, err)
	}
}

func TestMatchesBypassRuleIPv6(t *testing.T) {
	t.Parallel()
	cases := []struct {
		host string
		rule string
		want bool
	}{
		{"fd00::1", "fd00::1", true},
		{"fd00::1", "[fd00::1]", true},
		{"fd00::1", "[fd00::1]:8080", true},
		{"fd00::1", "http://[fd00::1]:8080", true},
		{"fd00::1", "http://fd00::1", true},
		{"fd00::1", "FD00:0000::0001", true},
		{"fd00:0::1", "fd00::1", true},
		{"[fd00::1]", "fd00::1", true},
		{"fe80::1%en0", "fe80::1", true},
		{"fe80::1%en0", "fe80::/10", true},
		{"fd00::1", "fd00::/8", true},
		{"fd00::1", "[fd00::]/8", true},
		{"fd00:0::1", "fd00::*", true},
		{"fd00::1", "[fd00::*]", true},
		{"fd00::1", "*", true},
		{"fd00::1", "fd00::2", false},
		{"fd00::10", "fd00::1", false},
		{"fd00::1", "[fd00::1", false},
		{"fd00::1", "[]", false},
		{"fd00::1", "<local>", false},
		{"2001:db8::1", "<local>", false},
		{"::1", "<local>", true},
		{"127.0.0.1", "<local>", true},
		{"127.example.com", "<local>", false},
		{"10.0.0.1", "10.0.0.1:8080", true},
		{"foo.10.0.0.1", "10.0.0.1", false},
		{"api.github.com", ".github.com:443", true},
	}
	for _, tc := range cases {
		if got := matchesBypassRule(tc.host, []string{tc.rule}); got != tc.want {
			t.Errorf("matchesBypassRule(%q, [%q]) = %v, want %v", tc.host, tc.rule, got, tc.want)
		}
	}
}

func TestApplyProxyEnv(t *testing.T) {
	t.Parallel()
	sysProxy, _ := url.Parse("http://127.0.0.1:7897")
	detector := func(_ *url.URL) (*url.URL, error) {
		return sysProxy, nil
	}

	// Populates HTTPS_PROXY / HTTP_PROXY and loopback NO_PROXY when unset.
	out := applyProxyEnvWithDetector([]string{"PATH=/usr/bin"}, "https://github.com", detector)
	if got := getEnvExact(out, "HTTPS_PROXY"); got != "http://127.0.0.1:7897" {
		t.Fatalf("HTTPS_PROXY = %q, want http://127.0.0.1:7897", got)
	}
	if got := getEnvExact(out, "HTTP_PROXY"); got != "http://127.0.0.1:7897" {
		t.Fatalf("HTTP_PROXY = %q, want http://127.0.0.1:7897", got)
	}
	noProxy := getEnvExact(out, "NO_PROXY")
	for _, want := range []string{"localhost", "127.0.0.1", "::1"} {
		if !strings.Contains(noProxy, want) {
			t.Fatalf("NO_PROXY %q missing %q", noProxy, want)
		}
	}

	// Leaves existing explicit proxy env untouched.
	kept := applyProxyEnvWithDetector([]string{"HTTPS_PROXY=http://127.0.0.1:8888"}, "https://github.com", detector)
	if got := getEnvExact(kept, "HTTPS_PROXY"); got != "http://127.0.0.1:8888" {
		t.Fatalf("existing HTTPS_PROXY should be preserved, got %q", got)
	}
}
