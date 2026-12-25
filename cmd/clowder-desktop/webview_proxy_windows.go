//go:build windows

package main

import (
	"strings"

	"golang.org/x/sys/windows/registry"
)

const winInternetSettingsRegistryPath = `Software\Microsoft\Windows\CurrentVersion\Internet Settings`

// desktopProxyBrowserArgs forwards Windows manual proxy settings to WebView2
// with loopback bypass rules restored. PAC / auto-config already bypass
// loopback implicitly, so those setups keep Chromium's default handling.
func desktopProxyBrowserArgs() []string {
	key, err := registry.OpenKey(registry.CURRENT_USER, winInternetSettingsRegistryPath, registry.QUERY_VALUE)
	if err != nil {
		return nil
	}
	defer key.Close()

	if pacURL, _, err := key.GetStringValue("AutoConfigURL"); err == nil && strings.TrimSpace(pacURL) != "" {
		return nil
	}
	enabled, _, err := key.GetIntegerValue("ProxyEnable")
	if err != nil || enabled == 0 {
		return nil
	}
	proxyServer, _, err := key.GetStringValue("ProxyServer")
	if err != nil {
		return nil
	}
	proxyOverride, _, _ := key.GetStringValue("ProxyOverride")
	return buildWebViewProxyArgs(proxyServer, proxyOverride)
}
