//go:build windows && !purego

package main

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"unsafe"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/wailsapp/wails/v3/pkg/services/notifications"
	"golang.org/x/sys/windows"
)

func TestPermissionStateFromWindowsSetting(t *testing.T) {
	t.Parallel()
	cases := []struct {
		setting uint32
		want    string
	}{
		{0, permGranted}, // NotificationSetting_Enabled
		{1, permDenied},  // NotificationSetting_DisabledForApplication
		{2, permDenied},  // NotificationSetting_DisabledForUser
		{3, permDenied},  // NotificationSetting_DisabledByGroupPolicy
		{4, permDenied},  // NotificationSetting_DisabledByManifest
	}
	for _, tc := range cases {
		if got := permissionStateFromWindowsSetting(tc.setting); got != tc.want {
			t.Errorf("permissionStateFromWindowsSetting(%d) = %q, want %q", tc.setting, got, tc.want)
		}
	}
}

func TestWindowsDisabledSettingReportsDeniedAndFailsFast(t *testing.T) {
	t.Parallel()
	disabled := func() (uint32, error) { return 2, nil } // DisabledForUser

	ns := &notifications.NotificationService{}
	if got := queryNativePermissionStateWith(ns, disabled); got != permDenied {
		t.Fatalf("queryNativePermissionStateWith = %q, want %q", got, permDenied)
	}
	sent := false
	err := sendNativeNotificationWith(disabled, func() error {
		sent = true
		return nil
	})
	if err == nil || !strings.Contains(err.Error(), "disabled") {
		t.Fatalf("sendNativeNotificationWith err = %v, want disabled error", err)
	}
	if sent {
		t.Fatal("send callback must not run when Windows notifications are disabled")
	}
}

func TestQueryWindowsNotificationSettingLive(t *testing.T) {
	t.Parallel()
	// Verify WinRT ToastNotifier::get_Setting succeeds even when invoked from an STA-locked thread,
	// proving runOnWinNotifyMTA isolates WinRT calls from STA callers (avoiding RPC_E_CHANGED_MODE).
	done := make(chan error, 1)
	go func() {
		runtime.LockOSThread()
		hr, _, _ := procCoInitializeEx.Call(0, 0x2) // COINIT_APARTMENTTHREADED
		if hr == 0 || hr == 1 {
			defer procCoUninitialize.Call()
		}
		setting, err := queryWindowsNotificationSetting(winToastAppID)
		if err != nil {
			// Headless Windows CI runners (session 0 / unregistered AUMID) return
			// ERROR_NOT_FOUND (0x80070490) from ToastNotifier::get_Setting; that still
			// proves WinRT + MTA isolation reached the API without RPC_E_CHANGED_MODE.
			if strings.Contains(strings.ToLower(err.Error()), "0x80070490") {
				t.Logf("skipping setting range assertion on headless Windows runner: %v", err)
				done <- nil
				return
			}
			done <- err
			return
		}
		if setting > 4 {
			t.Errorf("unexpected NotificationSetting enum value: %d", setting)
		}
		done <- nil
	}()
	if err := <-done; err != nil {
		t.Fatalf("queryWindowsNotificationSetting from STA thread failed: %v", err)
	}
}

func TestEnsureWindowsShortcutAUMIDRoundTrip(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	lnkPath := filepath.Join(dir, "Clowder AI.lnk")
	exePath := filepath.Join(dir, "clowder-desktop.exe")
	if err := os.WriteFile(exePath, []byte("stub"), 0o600); err != nil {
		t.Fatalf("write stub exe: %v", err)
	}
	wantGUID, err := windows.GUIDFromString("{0238bd5d-02b8-4693-a968-ea0ed8ebe3d4}")
	if err != nil {
		t.Fatalf("parse guid: %v", err)
	}

	// 1. Create a new shortcut stamped with AppUserModel.ID and ToastActivatorCLSID.
	repaired, err := ensureWindowsShortcutAUMID(lnkPath, exePath, winToastAppID, &wantGUID)
	if err != nil {
		t.Fatalf("ensureWindowsShortcutAUMID(create) failed: %v", err)
	}
	if !repaired {
		t.Fatalf("expected initial shortcut creation to report repaired=true")
	}
	gotID, gotGUID, gotTarget, gotIcon := mustReadShortcutMeta(t, lnkPath)
	if gotID != winToastAppID {
		t.Fatalf("AppUserModel.ID = %q, want %q", gotID, winToastAppID)
	}
	if gotGUID == nil || *gotGUID != wantGUID {
		t.Fatalf("ToastActivatorCLSID = %v, want %v", gotGUID, wantGUID)
	}
	if !procutil.SamePath(gotTarget, exePath) || !procutil.SamePath(gotIcon, exePath) {
		t.Fatalf("shortcut target=%q icon=%q, want %q", gotTarget, gotIcon, exePath)
	}

	// 2. Second call with identical values must be an idempotent no-op (mtime unchanged).
	infoBefore, err := os.Stat(lnkPath)
	if err != nil {
		t.Fatalf("stat shortcut: %v", err)
	}
	repaired, err = ensureWindowsShortcutAUMID(lnkPath, exePath, winToastAppID, &wantGUID)
	if err != nil {
		t.Fatalf("ensureWindowsShortcutAUMID(idempotent) failed: %v", err)
	}
	if repaired {
		t.Fatalf("expected idempotent call to report repaired=false")
	}
	infoAfter, err := os.Stat(lnkPath)
	if err != nil {
		t.Fatalf("stat shortcut after: %v", err)
	}
	if !infoAfter.ModTime().Equal(infoBefore.ModTime()) {
		t.Fatalf("expected idempotent shortcut check not to rewrite %s", lnkPath)
	}

	// 3. Updating an existing shortcut with a new activator GUID stamps the new GUID.
	newGUID, err := windows.GUIDFromString("{11111111-2222-3333-4444-555555555555}")
	if err != nil {
		t.Fatalf("parse new guid: %v", err)
	}
	repaired, err = ensureWindowsShortcutAUMID(lnkPath, exePath, winToastAppID, &newGUID)
	if err != nil {
		t.Fatalf("ensureWindowsShortcutAUMID(update) failed: %v", err)
	}
	if repaired {
		t.Fatalf("expected GUID-only update to report repaired=false")
	}
	gotID2, gotGUID2, _, _ := mustReadShortcutMeta(t, lnkPath)
	if gotID2 != winToastAppID || gotGUID2 == nil || *gotGUID2 != newGUID {
		t.Fatalf("after update: id=%q guid=%v, want id=%q guid=%v", gotID2, gotGUID2, winToastAppID, newGUID)
	}

	// 4. Moving the executable to a new install path heals the stale shortcut target & icon.
	movedDir := filepath.Join(dir, "moved")
	if err := os.MkdirAll(movedDir, 0o755); err != nil {
		t.Fatalf("mkdir moved: %v", err)
	}
	movedExe := filepath.Join(movedDir, "clowder-desktop.exe")
	if err := os.WriteFile(movedExe, []byte("stub-v2"), 0o600); err != nil {
		t.Fatalf("write moved exe: %v", err)
	}
	_ = os.Remove(exePath)
	repaired, err = ensureWindowsShortcutAUMID(lnkPath, movedExe, winToastAppID, &newGUID)
	if err != nil {
		t.Fatalf("ensureWindowsShortcutAUMID(heal stale target) failed: %v", err)
	}
	if !repaired {
		t.Fatalf("expected stale target rewrite to report repaired=true")
	}
	_, _, gotTarget3, gotIcon3 := mustReadShortcutMeta(t, lnkPath)
	if !procutil.SamePath(gotTarget3, movedExe) || !procutil.SamePath(gotIcon3, movedExe) {
		t.Fatalf("after healing stale target: target=%q icon=%q, want %q", gotTarget3, gotIcon3, movedExe)
	}
}

func mustReadShortcutMeta(t *testing.T, lnkPath string) (string, *windows.GUID, string, string) {
	t.Helper()
	type res struct {
		id     string
		guid   *windows.GUID
		target string
		icon   string
		err    error
	}
	ch := make(chan res, 1)
	go func() {
		runtime.LockOSThread()
		hrInit, _, _ := procCoInitializeEx.Call(0, 0x2|0x4)
		if hrInit == 0 || hrInit == 1 {
			defer procCoUninitialize.Call()
		}
		var link *wvObject
		hr, _, _ := procCoCreateInstance.Call(
			uintptr(unsafe.Pointer(&clsidShellLink)), 0, winClsCtxInprocServer,
			uintptr(unsafe.Pointer(&iidIShellLinkW)), uintptr(unsafe.Pointer(&link)),
		)
		if int32(hr) < 0 || link == nil {
			ch <- res{err: hresult(hr)}
			return
		}
		defer link.release()
		pf, err := link.query(iidIPersistFile)
		if err != nil {
			ch <- res{err: err}
			return
		}
		defer pf.release()
		lnkPtr, err := windows.UTF16PtrFromString(lnkPath)
		if err != nil {
			ch <- res{err: err}
			return
		}
		if err := pf.call(5, uintptr(unsafe.Pointer(lnkPtr)), 0); err != nil {
			ch <- res{err: err}
			return
		}
		runtime.KeepAlive(lnkPtr)
		target := readShortcutPath(link)
		icon, _ := readShortcutIconLocation(link)
		ps, err := link.query(iidIPropertyStore)
		if err != nil {
			ch <- res{err: err}
			return
		}
		defer ps.release()
		id, g := readShortcutAUMID(ps)
		ch <- res{id: id, guid: g, target: target, icon: icon}
	}()
	r := <-ch
	if r.err != nil {
		t.Fatalf("read shortcut %s: %v", lnkPath, r.err)
	}
	return r.id, r.guid, r.target, r.icon
}
