//go:build windows && !purego

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"unsafe"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/updater"
	"github.com/wailsapp/wails/v3/pkg/services/notifications"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const (
	winToastAppID           = "Clowder AI"
	winNotifySettingEnabled = 0
	winVT_LPWSTR            = 31
	winVT_CLSID             = 72
	winSTGMReadWrite        = 0x00000002
	winClsCtxInprocServer   = 1
)

type winPropertyKey struct {
	fmtid windows.GUID
	pid   uint32
}

type winPropVariant struct {
	vt         uint16
	wReserved1 uint16
	wReserved2 uint16
	wReserved3 uint16
	val        unsafe.Pointer
	val2       uintptr
}

var (
	modNotifyCombase        = windows.NewLazySystemDLL("combase.dll")
	procRoInitialize        = modNotifyCombase.NewProc("RoInitialize")
	procRoUninitialize      = modNotifyCombase.NewProc("RoUninitialize")
	procRoGetActFactory     = modNotifyCombase.NewProc("RoGetActivationFactory")
	procWindowsCreateString = modNotifyCombase.NewProc("WindowsCreateString")
	procWindowsDeleteString = modNotifyCombase.NewProc("WindowsDeleteString")

	modNotifyOle32       = windows.NewLazySystemDLL("ole32.dll")
	procCoInitializeEx   = modNotifyOle32.NewProc("CoInitializeEx")
	procCoUninitialize   = modNotifyOle32.NewProc("CoUninitialize")
	procCoCreateInstance = modNotifyOle32.NewProc("CoCreateInstance")
	procPropVariantClear = modNotifyOle32.NewProc("PropVariantClear")

	modNotifyShell32    = windows.NewLazySystemDLL("shell32.dll")
	procSetProcessAUMID = modNotifyShell32.NewProc("SetCurrentProcessExplicitAppUserModelID")

	iidToastManagerStatics  = iid("50ac103f-d235-4598-bbef-98fe4d1a3ad4")
	clsidShellLink          = iid("00021401-0000-0000-c000-000000000046")
	iidIShellLinkW          = iid("000214f9-0000-0000-c000-000000000046")
	iidIPersistFile         = iid("0000010b-0000-0000-c000-000000000046")
	iidIPropertyStore       = iid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99")
	pkeyAppUserModelID      = winPropertyKey{fmtid: iid("9f4c2855-9f79-4b39-a8d0-e1d42de1d5f3"), pid: 5}
	pkeyToastActivatorCLSID = winPropertyKey{fmtid: iid("9f4c2855-9f79-4b39-a8d0-e1d42de1d5f3"), pid: 26}

	winNotifyMTAOnce sync.Once
	winNotifyMTAJobs chan func()
)

func runOnWinNotifyMTA(fn func() error) error {
	winNotifyMTAOnce.Do(func() {
		winNotifyMTAJobs = make(chan func())
		go func() {
			runtime.LockOSThread()
			for job := range winNotifyMTAJobs {
				job()
			}
		}()
	})
	done := make(chan error, 1)
	winNotifyMTAJobs <- func() { done <- fn() }
	return <-done
}

func newWinHString(s string) (uintptr, error) {
	u16, err := windows.UTF16FromString(s)
	if err != nil {
		return 0, err
	}
	var hs uintptr
	hr, _, _ := procWindowsCreateString.Call(uintptr(unsafe.Pointer(&u16[0])), uintptr(len(u16)-1), uintptr(unsafe.Pointer(&hs)))
	runtime.KeepAlive(u16)
	if int32(hr) < 0 {
		return 0, fmt.Errorf("WindowsCreateString HRESULT 0x%08x", uint32(hr))
	}
	return hs, nil
}

func queryWindowsNotificationSettingLocked(appID string) (uint32, error) {
	// Balance RoInitialize/RoUninitialize on this thread so wintoast's one-time
	// ole.RoInitialize(1) receives S_OK rather than S_FALSE (which go-ole treats as an error).
	if hr, _, _ := procRoInitialize.Call(1); hr == 0 || hr == 1 {
		defer procRoUninitialize.Call()
	}
	cls, err := newWinHString("Windows.UI.Notifications.ToastNotificationManager")
	if err != nil {
		return 0, err
	}
	defer procWindowsDeleteString.Call(cls)

	var factory *wvObject
	hr, _, _ := procRoGetActFactory.Call(cls, uintptr(unsafe.Pointer(&iidToastManagerStatics)), uintptr(unsafe.Pointer(&factory)))
	if int32(hr) < 0 || factory == nil {
		return 0, fmt.Errorf("RoGetActivationFactory HRESULT 0x%08x", uint32(hr))
	}
	defer factory.release()

	idHStr, err := newWinHString(appID)
	if err != nil {
		return 0, err
	}
	defer procWindowsDeleteString.Call(idHStr)

	var notifier *wvObject
	// IToastNotificationManagerStatics::CreateToastNotifierWithId is vtable slot 7.
	if err := factory.call(7, idHStr, uintptr(unsafe.Pointer(&notifier))); err != nil || notifier == nil {
		return 0, fmt.Errorf("CreateToastNotifierWithId: %w", err)
	}
	defer notifier.release()

	var setting uint32
	// IToastNotifier::get_Setting is vtable slot 8.
	if err := notifier.call(8, uintptr(unsafe.Pointer(&setting))); err != nil {
		return 0, fmt.Errorf("ToastNotifier.get_Setting: %w", err)
	}
	return setting, nil
}

func queryWindowsNotificationSetting(appID string) (uint32, error) {
	var setting uint32
	err := runOnWinNotifyMTA(func() error {
		var qerr error
		setting, qerr = queryWindowsNotificationSettingLocked(appID)
		return qerr
	})
	return setting, err
}

func permissionStateFromWindowsSetting(setting uint32) string {
	if setting == winNotifySettingEnabled {
		return permGranted
	}
	return permDenied
}

func queryNativePermissionState(ns *notifications.NotificationService) string {
	return queryNativePermissionStateWith(ns, func() (uint32, error) {
		return queryWindowsNotificationSetting(winToastAppID)
	})
}

func queryNativePermissionStateWith(ns *notifications.NotificationService, querySetting func() (uint32, error)) string {
	if ns == nil {
		return permUnsupported
	}
	if setting, err := querySetting(); err == nil {
		return permissionStateFromWindowsSetting(setting)
	}
	ok, err := ns.CheckNotificationAuthorization()
	if err != nil {
		return permUnsupported
	}
	if ok {
		return permGranted
	}
	return permDefault
}

func canOpenOSNotificationSettings() bool { return true }
func openOSNotificationSettings() error   { return opener.OpenNotificationSettings() }

func sendNativeNotification(ns *notifications.NotificationService, opts notifications.NotificationOptions) error {
	return sendNativeNotificationWith(
		func() (uint32, error) { return queryWindowsNotificationSettingLocked(winToastAppID) },
		func() error { return ns.SendNotification(opts) },
	)
}

func sendNativeNotificationWith(querySetting func() (uint32, error), send func() error) error {
	return runOnWinNotifyMTA(func() error {
		if setting, err := querySetting(); err == nil && setting != winNotifySettingEnabled {
			return fmt.Errorf("windows notifications disabled (setting=%d)", setting)
		}
		return send()
	})
}

func prepareNativeNotifications(_ *notifications.NotificationService) {
	if ptr, err := windows.UTF16PtrFromString(winToastAppID); err == nil {
		_, _, _ = procSetProcessAUMID.Call(uintptr(unsafe.Pointer(ptr)))
		runtime.KeepAlive(ptr)
	}
	var activator *windows.GUID
	if k, _, err := registry.CreateKey(registry.CURRENT_USER, `Software\Classes\AppUserModelId\`+winToastAppID, registry.QUERY_VALUE|registry.SET_VALUE); err == nil {
		_ = k.SetDWordValue("ShowInSettings", 1)
		if raw, _, err := k.GetStringValue("CustomActivator"); err == nil {
			if g, gerr := windows.GUIDFromString(strings.TrimSpace(raw)); gerr == nil {
				activator = &g
			}
		}
		if iconURI, _, err := k.GetStringValue("IconUri"); err == nil && strings.HasSuffix(strings.ToLower(strings.TrimSpace(iconURI)), ".png") {
			if _, statErr := os.Stat(iconURI); os.IsNotExist(statErr) && len(appIcon) > 0 {
				_ = os.WriteFile(iconURI, appIcon, 0o600)
			}
		}
		_ = k.Close()
	}
	if testing.Testing() {
		return
	}
	exe, err := os.Executable()
	if err != nil || !strings.EqualFold(filepath.Base(exe), "clowder-desktop.exe") {
		return
	}
	appData := strings.TrimSpace(os.Getenv("APPDATA"))
	if appData == "" {
		return
	}
	lnkPath := filepath.Join(appData, "Microsoft", "Windows", "Start Menu", "Programs", winToastAppID+".lnk")
	repaired, err := ensureWindowsShortcutAUMID(lnkPath, exe, winToastAppID, activator)
	if err != nil {
		applog.Warn("desktop", "notify.shortcut_aumid_failed", "path", lnkPath, "err", err)
	} else if repaired {
		updater.NotifyWindowsShellIconUpdated(lnkPath)
	}
}

func ensureWindowsShortcutAUMID(lnkPath, exePath, appID string, activator *windows.GUID) (bool, error) {
	type result struct {
		repaired bool
		err      error
	}
	done := make(chan result, 1)
	go func() {
		runtime.LockOSThread()
		if hr, _, _ := procCoInitializeEx.Call(0, 0x2|0x4); hr == 0 || hr == 1 {
			defer procCoUninitialize.Call()
		}
		repaired, err := stampWindowsShortcutAUMID(lnkPath, exePath, appID, activator)
		done <- result{repaired: repaired, err: err}
	}()
	r := <-done
	return r.repaired, r.err
}

func stampWindowsShortcutAUMID(lnkPath, exePath, appID string, activator *windows.GUID) (bool, error) {
	if err := os.MkdirAll(filepath.Dir(lnkPath), 0o755); err != nil {
		return false, err
	}
	var link *wvObject
	hr, _, _ := procCoCreateInstance.Call(word(&clsidShellLink), 0, winClsCtxInprocServer, word(&iidIShellLinkW), word(&link))
	if int32(hr) < 0 || link == nil {
		return false, fmt.Errorf("CoCreateInstance(ShellLink) HRESULT 0x%08x", uint32(hr))
	}
	defer link.release()

	pf, err := link.query(iidIPersistFile)
	if err != nil {
		return false, err
	}
	defer pf.release()

	lnkPtr, err := windows.UTF16PtrFromString(lnkPath)
	if err != nil {
		return false, err
	}
	loaded := false
	if _, statErr := os.Stat(lnkPath); statErr == nil && pf.call(5, uintptr(unsafe.Pointer(lnkPtr)), winSTGMReadWrite) == nil {
		loaded = true
	}
	targetDirty := !loaded
	if loaded {
		curPath := readShortcutPath(link)
		curIcon, curIconIdx := readShortcutIconLocation(link)
		if curPath == "" || !procutil.SamePath(curPath, exePath) {
			targetDirty = true
		} else if curIcon != "" && (!procutil.SamePath(curIcon, exePath) || curIconIdx != 0) {
			targetDirty = true
		}
	}
	if targetDirty {
		exePtr, err := windows.UTF16PtrFromString(exePath)
		if err != nil {
			return false, err
		}
		dirPtr, err := windows.UTF16PtrFromString(filepath.Dir(exePath))
		if err != nil {
			return false, err
		}
		if err := link.call(20, uintptr(unsafe.Pointer(exePtr))); err != nil { // IShellLinkW::SetPath
			return false, err
		}
		_ = link.call(9, uintptr(unsafe.Pointer(dirPtr)))     // IShellLinkW::SetWorkingDirectory
		_ = link.call(17, uintptr(unsafe.Pointer(exePtr)), 0) // IShellLinkW::SetIconLocation
		runtime.KeepAlive(exePtr)
		runtime.KeepAlive(dirPtr)
	}

	ps, err := link.query(iidIPropertyStore)
	if err != nil {
		return false, err
	}
	defer ps.release()
	if !targetDirty && loaded && shortcutMatchesAUMID(ps, appID, activator) {
		return false, nil
	}

	appIDPtr, err := windows.UTF16PtrFromString(appID)
	if err != nil {
		return false, err
	}
	pvID := winPropVariant{vt: winVT_LPWSTR, val: unsafe.Pointer(appIDPtr)}
	if err := ps.call(6, word(&pkeyAppUserModelID), word(&pvID)); err != nil {
		return false, err
	}
	runtime.KeepAlive(appIDPtr)
	if activator != nil {
		g := *activator
		pvGUID := winPropVariant{vt: winVT_CLSID, val: unsafe.Pointer(&g)}
		if err := ps.call(6, word(&pkeyToastActivatorCLSID), word(&pvGUID)); err != nil {
			return false, err
		}
		runtime.KeepAlive(&g)
	}
	if err := ps.call(7); err != nil { // IPropertyStore::Commit
		return false, err
	}
	if err := pf.call(6, uintptr(unsafe.Pointer(lnkPtr)), 1); err != nil { // IPersistFile::Save
		return false, err
	}
	runtime.KeepAlive(lnkPtr)
	return targetDirty, nil
}

func readShortcutPath(link *wvObject) string {
	buf := make([]uint16, 4096)
	// IShellLinkW::GetPath is vtable slot 3 (fFlags=0 returns Win32 path without resolving).
	if err := link.call(3, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)), 0, 0); err != nil {
		return ""
	}
	runtime.KeepAlive(buf)
	return strings.TrimSpace(windows.UTF16ToString(buf))
}

func readShortcutIconLocation(link *wvObject) (string, int32) {
	buf := make([]uint16, 4096)
	var idx int32
	// IShellLinkW::GetIconLocation is vtable slot 16.
	if err := link.call(16, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)), uintptr(unsafe.Pointer(&idx))); err != nil {
		return "", 0
	}
	runtime.KeepAlive(buf)
	return strings.TrimSpace(windows.UTF16ToString(buf)), idx
}

func shortcutMatchesAUMID(ps *wvObject, wantID string, wantActivator *windows.GUID) bool {
	gotID, gotGUID := readShortcutAUMID(ps)
	return gotID == wantID && (wantActivator == nil || (gotGUID != nil && *gotGUID == *wantActivator))
}

func readShortcutAUMID(ps *wvObject) (string, *windows.GUID) {
	var pvID, pvGUID winPropVariant
	var gotID string
	var gotGUID *windows.GUID
	if ps.call(5, word(&pkeyAppUserModelID), word(&pvID)) == nil {
		if pvID.vt == winVT_LPWSTR && pvID.val != nil {
			gotID = windows.UTF16PtrToString((*uint16)(pvID.val))
		}
		_, _, _ = procPropVariantClear.Call(word(&pvID))
	}
	if ps.call(5, word(&pkeyToastActivatorCLSID), word(&pvGUID)) == nil {
		if pvGUID.vt == winVT_CLSID && pvGUID.val != nil {
			g := *(*windows.GUID)(pvGUID.val)
			gotGUID = &g
		}
		_, _, _ = procPropVariantClear.Call(word(&pvGUID))
	}
	return gotID, gotGUID
}
