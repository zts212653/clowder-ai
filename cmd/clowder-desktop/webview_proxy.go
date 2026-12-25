package main

import "strings"

// Loopback targets always stay direct so the desktop shell can reach its own
// local backend even when the system proxy bypass list subtracts loopback.
var webViewLoopbackBypassRules = []string{"localhost", "127.0.0.1", "[::1]"}

// buildWebViewProxyArgs turns Windows manual proxy settings into Chromium flags
// for the main WebView2 window. WebView2 honours ProxyOverride verbatim, so a
// "<-loopback>" entry there sends requests for 127.0.0.1 through the proxy and
// replaces the local UI with the proxy's error page. Chromium only applies
// --proxy-bypass-list together with an explicit --proxy-server, so the manual
// proxy is forwarded alongside a bypass list with loopback rules restored.
func buildWebViewProxyArgs(proxyServer, proxyOverride string) []string {
	proxyServer = strings.TrimSpace(proxyServer)
	if proxyServer == "" {
		return nil
	}
	return []string{
		"--proxy-server=" + proxyServer,
		"--proxy-bypass-list=" + mergeWebViewBypassRules(proxyOverride),
	}
}

func mergeWebViewBypassRules(proxyOverride string) string {
	var rules []string
	seen := make(map[string]struct{})
	add := func(raw string) {
		rule := strings.TrimSpace(raw)
		if rule == "" || strings.EqualFold(rule, "<-loopback>") {
			return
		}
		key := strings.ToLower(rule)
		if _, ok := seen[key]; ok {
			return
		}
		seen[key] = struct{}{}
		rules = append(rules, rule)
	}
	for _, rule := range webViewLoopbackBypassRules {
		add(rule)
	}
	for _, raw := range strings.FieldsFunc(proxyOverride, func(r rune) bool {
		return r == ';' || r == ',' || r == '\n' || r == '\r'
	}) {
		add(raw)
	}
	return strings.Join(rules, ";")
}
