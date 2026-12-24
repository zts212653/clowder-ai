//go:build windows

package server

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"runtime"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	coinitApartmentThreaded = 0x2
	coinitDisableOLE1DDE    = 0x4
	clsctxInprocServer      = 0x1

	hrSOK            = 0x00000000
	hrSFalse         = 0x00000001
	hrErrorCancelled = 0x800704C7 // HRESULT_FROM_WIN32(ERROR_CANCELLED)

	fosNoChangeDir     = 0x00000008
	fosPickFolders     = 0x00000020
	fosForceFileSystem = 0x00000040
	fosPathMustExist   = 0x00000800

	windowsFolderPickerFlags = fosPickFolders | fosForceFileSystem | fosPathMustExist | fosNoChangeDir

	sigdnFileSysPath = 0x80058000

	wsExTopMost    = 0x00000008
	wsExToolWindow = 0x00000080
	wsPopup        = 0x80000000
	wmClose        = 0x0010
	smCxScreen     = 0
	smCyScreen     = 1

	dpiAwarenessContextPerMonitorAwareV2 = ^uintptr(3)
)

var (
	clsidFileOpenDialog = windows.GUID{
		Data1: 0xDC1C5A9C,
		Data2: 0xE88A,
		Data3: 0x4DDE,
		Data4: [8]byte{0xA5, 0xA1, 0x60, 0xF8, 0x2A, 0x20, 0xAE, 0xF7},
	}
	iidFileOpenDialog = windows.GUID{
		Data1: 0xD57C7288,
		Data2: 0xD4AD,
		Data3: 0x4768,
		Data4: [8]byte{0xBE, 0x02, 0x9D, 0x96, 0x95, 0x32, 0xD9, 0x60},
	}

	modOle32  = windows.NewLazySystemDLL("ole32.dll")
	modUser32 = windows.NewLazySystemDLL("user32.dll")

	procCoInitializeEx           = modOle32.NewProc("CoInitializeEx")
	procCoUninitialize           = modOle32.NewProc("CoUninitialize")
	procCoCreateInstance         = modOle32.NewProc("CoCreateInstance")
	procCoTaskMemFree            = modOle32.NewProc("CoTaskMemFree")
	procCreateWindowExW          = modUser32.NewProc("CreateWindowExW")
	procDestroyWindow            = modUser32.NewProc("DestroyWindow")
	procGetSystemMetrics         = modUser32.NewProc("GetSystemMetrics")
	procEnumThreadWindows        = modUser32.NewProc("EnumThreadWindows")
	procIsWindowVisible          = modUser32.NewProc("IsWindowVisible")
	procPostMessageW             = modUser32.NewProc("PostMessageW")
	procSetThreadDpiAwarenessCtx = modUser32.NewProc("SetThreadDpiAwarenessContext")
	procSetForegroundWindow      = modUser32.NewProc("SetForegroundWindow")

	closeWindowCallbackOnce sync.Once
	closeWindowCallback     uintptr
)

type comIUnknownVtbl struct {
	QueryInterface uintptr
	AddRef         uintptr
	Release        uintptr
}

type comIFileDialogVtbl struct {
	comIUnknownVtbl
	Show                uintptr
	SetFileTypes        uintptr
	SetFileTypeIndex    uintptr
	GetFileTypeIndex    uintptr
	Advise              uintptr
	Unadvise            uintptr
	SetOptions          uintptr
	GetOptions          uintptr
	SetDefaultFolder    uintptr
	SetFolder           uintptr
	GetFolder           uintptr
	GetCurrentSelection uintptr
	SetFileName         uintptr
	GetFileName         uintptr
	SetTitle            uintptr
	SetOkButtonLabel    uintptr
	SetFileNameLabel    uintptr
	GetResult           uintptr
	AddPlace            uintptr
	SetDefaultExtension uintptr
	Close               uintptr
	SetClientGuid       uintptr
	ClearClientData     uintptr
	SetFilter           uintptr
}

type comIFileOpenDialog struct {
	vtbl *comIFileDialogVtbl
}

type comIShellItemVtbl struct {
	comIUnknownVtbl
	BindToHandler  uintptr
	GetParent      uintptr
	GetDisplayName uintptr
	GetAttributes  uintptr
	Compare        uintptr
}

type comIShellItem struct {
	vtbl *comIShellItemVtbl
}

func (d *comIFileOpenDialog) release() {
	if d == nil {
		return
	}
	syscall.SyscallN(d.vtbl.Release, uintptr(unsafe.Pointer(d)))
}

func (d *comIFileOpenDialog) getOptions() (uint32, error) {
	var opts uint32
	hr, _, _ := syscall.SyscallN(d.vtbl.GetOptions, uintptr(unsafe.Pointer(d)), uintptr(unsafe.Pointer(&opts)))
	return opts, hresultError("IFileOpenDialog.GetOptions", hr)
}

func (d *comIFileOpenDialog) setOptions(opts uint32) error {
	hr, _, _ := syscall.SyscallN(d.vtbl.SetOptions, uintptr(unsafe.Pointer(d)), uintptr(opts))
	return hresultError("IFileOpenDialog.SetOptions", hr)
}

func (d *comIFileOpenDialog) setTitle(title string) error {
	ptr, err := windows.UTF16PtrFromString(title)
	if err != nil {
		return err
	}
	hr, _, _ := syscall.SyscallN(d.vtbl.SetTitle, uintptr(unsafe.Pointer(d)), uintptr(unsafe.Pointer(ptr)))
	return hresultError("IFileOpenDialog.SetTitle", hr)
}

func (d *comIFileOpenDialog) show(owner windows.HWND) error {
	hr, _, _ := syscall.SyscallN(d.vtbl.Show, uintptr(unsafe.Pointer(d)), uintptr(owner))
	return hresultError("IFileOpenDialog.Show", hr)
}

func (d *comIFileOpenDialog) getResultPath() (string, error) {
	var item *comIShellItem
	hr, _, _ := syscall.SyscallN(d.vtbl.GetResult, uintptr(unsafe.Pointer(d)), uintptr(unsafe.Pointer(&item)))
	if err := hresultError("IFileOpenDialog.GetResult", hr); err != nil {
		return "", err
	}
	if item == nil {
		return "", errFolderPickerCanceled
	}
	defer syscall.SyscallN(item.vtbl.Release, uintptr(unsafe.Pointer(item)))

	var pszPath *uint16
	hr, _, _ = syscall.SyscallN(item.vtbl.GetDisplayName, uintptr(unsafe.Pointer(item)), sigdnFileSysPath, uintptr(unsafe.Pointer(&pszPath)))
	if err := hresultError("IShellItem.GetDisplayName", hr); err != nil {
		return "", err
	}
	if pszPath == nil {
		return "", errFolderPickerCanceled
	}
	defer procCoTaskMemFree.Call(uintptr(unsafe.Pointer(pszPath)))
	return windows.UTF16PtrToString(pszPath), nil
}

func hresultError(op string, hr uintptr) error {
	code := uint32(hr)
	if code == hrErrorCancelled {
		return errFolderPickerCanceled
	}
	if int32(code) < 0 {
		return fmt.Errorf("%s failed: HRESULT 0x%08X", op, code)
	}
	return nil
}

func newWindowsFolderDialog(title string) (*comIFileOpenDialog, error) {
	var dlg *comIFileOpenDialog
	hr, _, _ := procCoCreateInstance.Call(
		uintptr(unsafe.Pointer(&clsidFileOpenDialog)),
		0,
		clsctxInprocServer,
		uintptr(unsafe.Pointer(&iidFileOpenDialog)),
		uintptr(unsafe.Pointer(&dlg)),
	)
	if err := hresultError("CoCreateInstance(CLSID_FileOpenDialog)", hr); err != nil {
		return nil, err
	}
	opts, err := dlg.getOptions()
	if err != nil {
		dlg.release()
		return nil, err
	}
	if err := dlg.setOptions(opts | windowsFolderPickerFlags); err != nil {
		dlg.release()
		return nil, err
	}
	if title != "" {
		if err := dlg.setTitle(title); err != nil {
			dlg.release()
			return nil, err
		}
	}
	return dlg, nil
}

func createTopMostOwnerWindow() windows.HWND {
	className, err := windows.UTF16PtrFromString("STATIC")
	if err != nil {
		return 0
	}
	cx, _, _ := procGetSystemMetrics.Call(smCxScreen)
	cy, _, _ := procGetSystemMetrics.Call(smCyScreen)
	hwnd, _, _ := procCreateWindowExW.Call(
		wsExTopMost|wsExToolWindow,
		uintptr(unsafe.Pointer(className)),
		0,
		wsPopup,
		cx/2, cy/2, 0, 0,
		0, 0, 0, 0,
	)
	return windows.HWND(hwnd)
}

func closeThreadWindows(tid uint32) {
	closeWindowCallbackOnce.Do(func() {
		closeWindowCallback = syscall.NewCallback(func(hwnd, _ uintptr) uintptr {
			if vis, _, _ := procIsWindowVisible.Call(hwnd); vis != 0 {
				procPostMessageW.Call(hwnd, wmClose, 0, 0)
			}
			return 1
		})
	})
	procEnumThreadWindows.Call(uintptr(tid), closeWindowCallback, 0)
}

// pickLocalFolderWindows opens the modern Windows Explorer folder picker
// (Vista+ IFileOpenDialog with FOS_PICKFOLDERS) natively via COM on a
// dedicated STA thread, avoiding both the legacy SHBrowseForFolder tree dialog
// and any PowerShell subprocess startup overhead.
func pickLocalFolderWindows(ctx context.Context) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}

	type result struct {
		path string
		err  error
	}
	ch := make(chan result, 1)

	go func() {
		// Lock to a dedicated OS thread and intentionally do not unlock on exit
		// so Go terminates the thread cleanly without leaking COM/DPI TLS state.
		runtime.LockOSThread()

		if procSetThreadDpiAwarenessCtx.Find() == nil {
			procSetThreadDpiAwarenessCtx.Call(dpiAwarenessContextPerMonitorAwareV2)
		}

		hr, _, _ := procCoInitializeEx.Call(0, coinitApartmentThreaded|coinitDisableOLE1DDE)
		code := uint32(hr)
		if code == hrSOK || code == hrSFalse {
			defer procCoUninitialize.Call()
		} else if int32(code) < 0 {
			ch <- result{err: fmt.Errorf("CoInitializeEx failed: HRESULT 0x%08X", code)}
			return
		}

		dlg, err := newWindowsFolderDialog("选择本地文件夹")
		if err != nil {
			ch <- result{err: err}
			return
		}
		defer dlg.release()

		owner := createTopMostOwnerWindow()
		if owner != 0 {
			defer procDestroyWindow.Call(uintptr(owner))
			procSetForegroundWindow.Call(uintptr(owner))
		}

		done := make(chan struct{})
		if ctx.Done() != nil {
			tid := windows.GetCurrentThreadId()
			go func() {
				select {
				case <-done:
					return
				case <-ctx.Done():
				}
				ticker := time.NewTicker(50 * time.Millisecond)
				defer ticker.Stop()
				for {
					closeThreadWindows(tid)
					select {
					case <-done:
						return
					case <-ticker.C:
					}
				}
			}()
		}

		showErr := dlg.show(owner)
		close(done)

		if ctxErr := ctx.Err(); ctxErr != nil {
			ch <- result{err: ctxErr}
			return
		}
		if showErr != nil {
			if errors.Is(showErr, errFolderPickerCanceled) {
				ch <- result{err: errFolderPickerCanceled}
				return
			}
			ch <- result{err: fmt.Errorf("open Windows folder picker: %w", showErr)}
			return
		}

		picked, err := dlg.getResultPath()
		if err != nil {
			ch <- result{err: err}
			return
		}
		if picked == "" {
			ch <- result{err: errFolderPickerCanceled}
			return
		}
		ch <- result{path: filepath.Clean(picked)}
	}()

	res := <-ch
	return res.path, res.err
}
