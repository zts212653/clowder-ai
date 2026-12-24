//go:build windows

package i18n

import (
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const (
	winUserProfileRegistryPath = `Control Panel\International\User Profile`
	muiLanguageName            = 0x8
	localeNameMaxLength        = 85
)

var (
	kernel32DLL                     = windows.NewLazySystemDLL("kernel32.dll")
	procGetUserPreferredUILanguages = kernel32DLL.NewProc("GetUserPreferredUILanguages")
	procGetUserDefaultLocaleName    = kernel32DLL.NewProc("GetUserDefaultLocaleName")
)

func detectOSLocale() string {
	// 1. User's Windows Preferred Languages list (Settings -> Language & region),
	// matching macOS AppleLanguages semantics even when the base OS MUI pack is English.
	if tag := readWindowsUserProfileLanguage(); tag != "" {
		return tag
	}
	// 2. Win32 MUI UI language fallback.
	if tag := getWindowsPreferredUILanguage(); tag != "" {
		return tag
	}
	// 3. Win32 regional locale name fallback (e.g. zh-CN / en-US).
	return getWindowsDefaultLocaleName()
}

func readWindowsUserProfileLanguage() string {
	k, err := registry.OpenKey(registry.CURRENT_USER, winUserProfileRegistryPath, registry.QUERY_VALUE)
	if err != nil {
		return ""
	}
	defer k.Close()
	langs, _, err := k.GetStringsValue("Languages")
	if err != nil {
		return ""
	}
	for _, raw := range langs {
		if s := strings.TrimSpace(raw); s != "" {
			return s
		}
	}
	return ""
}

func getWindowsPreferredUILanguage() string {
	var numLangs, bufLen uint32
	r, _, _ := procGetUserPreferredUILanguages.Call(
		muiLanguageName,
		uintptr(unsafe.Pointer(&numLangs)),
		0,
		uintptr(unsafe.Pointer(&bufLen)),
	)
	if r == 0 || bufLen == 0 {
		return ""
	}
	buf := make([]uint16, bufLen)
	r, _, _ = procGetUserPreferredUILanguages.Call(
		muiLanguageName,
		uintptr(unsafe.Pointer(&numLangs)),
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(unsafe.Pointer(&bufLen)),
	)
	if r == 0 {
		return ""
	}
	return strings.TrimSpace(windows.UTF16ToString(buf))
}

func getWindowsDefaultLocaleName() string {
	var buf [localeNameMaxLength]uint16
	r, _, _ := procGetUserDefaultLocaleName.Call(
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(len(buf)),
	)
	if r == 0 {
		return ""
	}
	return strings.TrimSpace(windows.UTF16ToString(buf[:]))
}
