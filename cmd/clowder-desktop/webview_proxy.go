package main

import "strings"

// Loopback targets always stay direct so the desktop shell can reach its own
// local backend even when the system proxy bypass list subtracts loopback.
var webViewLoopbackBypassRules = []string{"localhost", "127.0.0.1", "[::1]"}

// buildWebViewProxyArgs turns Windows manual proxy settings into Chromium flags
// for the main WebView2 window only when ProxyOverride contains "<-loopback>".
// WebView2 normally bypasses loopback implicitly and tracks OS proxy changes
// dynamically; injecting --proxy-server unconditionally would freeze the proxy
// config at startup. Only when "<-loopback>" subtracts implicit loopback bypass
// do we forward the manual proxy with loopback rules restored.
func buildWebViewProxyArgs(proxyServer, proxyOverride string) []string {
	proxyServer = strings.TrimSpace(proxyServer)
	if proxyServer == "" {
		return nil
	}
	bypassList, hasSubtractLoopback := stripSubtractLoopback(proxyOverride)
	if !hasSubtractLoopback {
		return nil
	}
	return []string{
		"--proxy-server=" + proxyServer,
		"--proxy-bypass-list=" + bypassList,
	}
}

func stripSubtractLoopback(proxyOverride string) (string, bool) {
	var rules []string
	seen := make(map[string]struct{})
	add := func(rule string) {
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
	hasSubtractLoopback := false
	for _, raw := range strings.FieldsFunc(proxyOverride, func(r rune) bool {
		return r == ';' || r == ',' || r == ' ' || r == '\t' || r == '\n' || r == '\r'
	}) {
		if strings.EqualFold(raw, "<-loopback>") {
			hasSubtractLoopback = true
			continue
		}
		add(raw)
	}
	if !hasSubtractLoopback {
		return "", false
	}
	return strings.Join(rules, ";"), true
}
