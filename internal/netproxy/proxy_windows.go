//go:build windows

package netproxy

import (
	"net/url"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const (
	winHTTPAutoProxyAutoDetect      = 0x00000001
	winHTTPAutoProxyConfigURL       = 0x00000002
	winHTTPAutoDetectTypeDHCP       = 0x00000001
	winHTTPAutoDetectTypeDNSA       = 0x00000002
	winHTTPAccessTypeNoProxy        = 1
	winHTTPAccessTypeNamedProxy     = 3
	winInternetSettingsRegistryPath = `Software\Microsoft\Windows\CurrentVersion\Internet Settings`
)

var (
	kernel32DLL                           = windows.NewLazySystemDLL("kernel32.dll")
	procGlobalFree                        = kernel32DLL.NewProc("GlobalFree")
	winhttpDLL                            = windows.NewLazySystemDLL("winhttp.dll")
	procWinHttpGetIEProxyConfigForCurUser = winhttpDLL.NewProc("WinHttpGetIEProxyConfigForCurrentUser")
	procWinHttpOpen                       = winhttpDLL.NewProc("WinHttpOpen")
	procWinHttpCloseHandle                = winhttpDLL.NewProc("WinHttpCloseHandle")
	procWinHttpGetProxyForUrl             = winhttpDLL.NewProc("WinHttpGetProxyForUrl")
)

type winHTTPCurrentUserIEProxyConfig struct {
	AutoDetect    int32
	AutoConfigURL *uint16
	Proxy         *uint16
	ProxyBypass   *uint16
}

type winHTTPAutoProxyOptions struct {
	Flags                 uint32
	AutoDetectFlags       uint32
	AutoConfigURL         *uint16
	Reserved1             uintptr
	Reserved2             uint32
	AutoLogonIfChallenged int32
}

type winHTTPProxyInfo struct {
	AccessType  uint32
	Proxy       *uint16
	ProxyBypass *uint16
}

func freeWinGlobalPtr(ptr *uint16) {
	if ptr != nil {
		_, _, _ = procGlobalFree.Call(uintptr(unsafe.Pointer(ptr)))
	}
}

func detectSystemProxy(target *url.URL) (*url.URL, error) {
	var ieCfg winHTTPCurrentUserIEProxyConfig
	r, _, _ := procWinHttpGetIEProxyConfigForCurUser.Call(uintptr(unsafe.Pointer(&ieCfg)))
	if r != 0 {
		defer freeWinGlobalPtr(ieCfg.AutoConfigURL)
		defer freeWinGlobalPtr(ieCfg.Proxy)
		defer freeWinGlobalPtr(ieCfg.ProxyBypass)

		// 1. Resolve PAC / WPAD auto-proxy when configured.
		if ieCfg.AutoConfigURL != nil || ieCfg.AutoDetect != 0 {
			if pacURL, err := resolveWinHTTPAutoProxy(target, ieCfg.AutoDetect != 0, ieCfg.AutoConfigURL); err == nil && pacURL != nil {
				return pacURL, nil
			}
		}

		// 2. Manual system proxy configured in Windows Settings / Internet Options.
		if ieCfg.Proxy != nil {
			proxyStr := windows.UTF16PtrToString(ieCfg.Proxy)
			bypassStr := ""
			if ieCfg.ProxyBypass != nil {
				bypassStr = windows.UTF16PtrToString(ieCfg.ProxyBypass)
			}
			return ParseWindowsProxyString(proxyStr, bypassStr, target)
		}
		return nil, nil
	}

	// Fallback: inspect HKCU Internet Settings registry if WinHTTP is unavailable.
	key, err := registry.OpenKey(registry.CURRENT_USER, winInternetSettingsRegistryPath, registry.QUERY_VALUE)
	if err != nil {
		return nil, nil
	}
	defer key.Close()

	enabled, _, err := key.GetIntegerValue("ProxyEnable")
	if err != nil || enabled == 0 {
		return nil, nil
	}
	proxyStr, _, err := key.GetStringValue("ProxyServer")
	if err != nil || proxyStr == "" {
		return nil, nil
	}
	bypassStr, _, _ := key.GetStringValue("ProxyOverride")
	return ParseWindowsProxyString(proxyStr, bypassStr, target)
}

func resolveWinHTTPAutoProxy(target *url.URL, autoDetect bool, autoConfigURL *uint16) (*url.URL, error) {
	ua, err := windows.UTF16PtrFromString("Clowder-AI/2.0")
	if err != nil {
		return nil, err
	}
	session, _, _ := procWinHttpOpen.Call(
		uintptr(unsafe.Pointer(ua)),
		winHTTPAccessTypeNoProxy,
		0, 0, 0,
	)
	if session == 0 {
		return nil, nil
	}
	defer procWinHttpCloseHandle.Call(session)

	targetPtr, err := windows.UTF16PtrFromString(target.String())
	if err != nil {
		return nil, err
	}
	var opts winHTTPAutoProxyOptions
	opts.AutoLogonIfChallenged = 1
	if autoConfigURL != nil {
		opts.Flags |= winHTTPAutoProxyConfigURL
		opts.AutoConfigURL = autoConfigURL
	}
	if autoDetect {
		opts.Flags |= winHTTPAutoProxyAutoDetect
		opts.AutoDetectFlags = winHTTPAutoDetectTypeDHCP | winHTTPAutoDetectTypeDNSA
	}

	var info winHTTPProxyInfo
	ok, _, _ := procWinHttpGetProxyForUrl.Call(
		session,
		uintptr(unsafe.Pointer(targetPtr)),
		uintptr(unsafe.Pointer(&opts)),
		uintptr(unsafe.Pointer(&info)),
	)
	if ok == 0 {
		return nil, nil
	}
	defer freeWinGlobalPtr(info.Proxy)
	defer freeWinGlobalPtr(info.ProxyBypass)

	if info.AccessType != winHTTPAccessTypeNamedProxy || info.Proxy == nil {
		return nil, nil
	}
	proxyStr := windows.UTF16PtrToString(info.Proxy)
	bypassStr := ""
	if info.ProxyBypass != nil {
		bypassStr = windows.UTF16PtrToString(info.ProxyBypass)
	}
	return ParseWindowsProxyString(proxyStr, bypassStr, target)
}
