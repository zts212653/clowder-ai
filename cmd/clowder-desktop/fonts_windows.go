//go:build windows

package main

import (
	"fmt"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	dwriteFactoryTypeShared = 0
	dwriteFontWeightRegular = 400
	dwriteFontStretchNormal = 5
	dwriteFontStyleNormal   = 0
)

var (
	modDWrite                    = windows.NewLazySystemDLL("dwrite.dll")
	procDWriteCreateFactory      = modDWrite.NewProc("DWriteCreateFactory")
	modFontsKernel32             = windows.NewLazySystemDLL("kernel32.dll")
	procGetUserDefaultLocaleName = modFontsKernel32.NewProc("GetUserDefaultLocaleName")

	iidIDWriteFactory = iid("b859ee5a-d838-4b5b-a2e8-1adc7d93db48")
	iidIDWriteFont1   = iid("acd16696-8c14-4f5d-877e-fe3fc1d32737")
)

func supportsSystemFontsPlatform() bool { return true }

//go:uintptrescapes
func dwriteCallRaw(o *wvObject, slot int, args ...uintptr) uintptr {
	r, _, _ := syscall.SyscallN(o.table[slot], append([]uintptr{word(o)}, args...)...)
	return r
}

func getWindowsUserLocaleName() string {
	var buf [85]uint16 // LOCALE_NAME_MAX_LENGTH
	n, _, _ := procGetUserDefaultLocaleName.Call(uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if n == 0 {
		return ""
	}
	return windows.UTF16ToString(buf[:n])
}

func dwriteLocalizedStringAt(names *wvObject, index uint32) (string, bool) {
	var length uint32
	if err := names.call(7, uintptr(index), uintptr(unsafe.Pointer(&length))); err != nil || length == 0 {
		return "", false
	}
	buf := make([]uint16, length+1)
	if err := names.call(8, uintptr(index), uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf))); err != nil {
		return "", false
	}
	return strings.TrimSpace(windows.UTF16ToString(buf)), true
}

func dwriteFindLocalizedString(names *wvObject, locale string) (string, bool) {
	if locale == "" {
		return "", false
	}
	localePtr, err := windows.UTF16PtrFromString(locale)
	if err != nil {
		return "", false
	}
	var idx uint32
	var exists int32
	if err := names.call(4, uintptr(unsafe.Pointer(localePtr)), uintptr(unsafe.Pointer(&idx)), uintptr(unsafe.Pointer(&exists))); err != nil || exists == 0 {
		return "", false
	}
	return dwriteLocalizedStringAt(names, idx)
}

func dwriteExtractFamilyNames(family *wvObject, userLocale string) (canonical string, display string) {
	var names *wvObject
	if err := family.call(6, uintptr(unsafe.Pointer(&names))); err != nil || names == nil {
		return "", ""
	}
	defer names.release()

	count := uint32(dwriteCallRaw(names, 3))
	if count == 0 {
		return "", ""
	}
	if en, ok := dwriteFindLocalizedString(names, "en-us"); ok && en != "" {
		canonical = en
	} else if first, ok := dwriteLocalizedStringAt(names, 0); ok {
		canonical = first
	}
	if canonical == "" {
		return "", ""
	}

	candidates := []string{userLocale, "zh-cn", "zh-hans"}
	for _, loc := range candidates {
		if loc == "" || strings.EqualFold(loc, "en-us") {
			continue
		}
		if locName, ok := dwriteFindLocalizedString(names, loc); ok && locName != "" && !strings.EqualFold(locName, canonical) {
			display = locName
			break
		}
	}
	return canonical, display
}

func dwriteFamilyIsMonospace(family *wvObject) bool {
	var font *wvObject
	if err := family.call(
		7,
		dwriteFontWeightRegular,
		dwriteFontStretchNormal,
		dwriteFontStyleNormal,
		uintptr(unsafe.Pointer(&font)),
	); err != nil || font == nil {
		return false
	}
	defer font.release()

	font1, err := font.query(iidIDWriteFont1)
	if err != nil || font1 == nil {
		return false
	}
	defer font1.release()
	// IDWriteFont1::IsMonospacedFont is vtable slot 17 (IUnknown 0..2 + IDWriteFont 3..13 + IDWriteFont1 14..16).
	return dwriteCallRaw(font1, 17) != 0
}

func enumerateSystemFontsNative() ([]desktopFontFamily, bool, error) {
	if err := procDWriteCreateFactory.Find(); err != nil {
		return nil, false, fmt.Errorf("dwrite.dll unavailable: %w", err)
	}
	factoryIID := iidIDWriteFactory
	var factory *wvObject
	hr, _, _ := procDWriteCreateFactory.Call(
		dwriteFactoryTypeShared,
		uintptr(unsafe.Pointer(&factoryIID)),
		uintptr(unsafe.Pointer(&factory)),
	)
	if int32(hr) < 0 || factory == nil {
		return nil, true, fmt.Errorf("DWriteCreateFactory failed: HRESULT 0x%08x", uint32(hr))
	}
	defer factory.release()

	var collection *wvObject
	if err := factory.call(3, uintptr(unsafe.Pointer(&collection)), 1); err != nil || collection == nil {
		return nil, true, fmt.Errorf("GetSystemFontCollection failed: %w", err)
	}
	defer collection.release()

	userLocale := getWindowsUserLocaleName()
	count := uint32(dwriteCallRaw(collection, 3))
	fonts := make([]desktopFontFamily, 0, count)
	for i := uint32(0); i < count; i++ {
		var fam *wvObject
		if err := collection.call(4, uintptr(i), uintptr(unsafe.Pointer(&fam))); err != nil || fam == nil {
			continue
		}
		canonical, display := dwriteExtractFamilyNames(fam, userLocale)
		mono := false
		if canonical != "" {
			mono = dwriteFamilyIsMonospace(fam)
		}
		fam.release()
		if canonical == "" {
			continue
		}
		fonts = append(fonts, desktopFontFamily{
			Family:      canonical,
			DisplayName: display,
			Monospace:   mono,
		})
	}
	return fonts, true, nil
}
