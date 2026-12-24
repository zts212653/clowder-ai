//go:build windows

package term

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	procThreadAttributePseudoConsole = 0x00020016
	extendedStartupInfoPresent       = 0x00080000
	createUnicodeEnvironment         = 0x00000400
)

var (
	kernel32                = windows.NewLazySystemDLL("kernel32.dll")
	procCreatePseudoConsole = kernel32.NewProc("CreatePseudoConsole")
	procResizePseudoConsole = kernel32.NewProc("ResizePseudoConsole")
	procClosePseudoConsole  = kernel32.NewProc("ClosePseudoConsole")
	procInitAttrList        = kernel32.NewProc("InitializeProcThreadAttributeList")
	procUpdateAttrList      = kernel32.NewProc("UpdateProcThreadAttribute")
	procDeleteAttrList      = kernel32.NewProc("DeleteProcThreadAttributeList")
)

type startupInfoEx struct {
	StartupInfo   windows.StartupInfo
	AttributeList uintptr
}

type windowsPTY struct {
	hpc       windows.Handle
	proc      windows.Handle
	thread    windows.Handle
	inFile    *os.File
	outFile   *os.File
	hpcOnce   sync.Once
	closeOnce sync.Once
	waitOnce  sync.Once
	waitCode  int
	waitErr   error
}

func resolveShellWindows() (string, string) {
	for _, name := range []string{"pwsh.exe", "powershell.exe", "cmd.exe"} {
		if p, err := exec.LookPath(name); err == nil {
			if name == "pwsh.exe" || name == "powershell.exe" {
				return p, `"` + p + `" -NoLogo`
			}
			return p, `"` + p + `"`
		}
	}
	return "cmd.exe", "cmd.exe"
}

func packCoord(cols, rows int) uintptr {
	return uintptr(uint32(uint16(rows))<<16 | uint32(uint16(cols)))
}

func startPTY(cwd string, cols, rows int) (ptyProcess, string, error) {
	if err := procCreatePseudoConsole.Find(); err != nil {
		return nil, "", fmt.Errorf("Windows ConPTY is not available on this OS version: %w", err)
	}

	var inRead, inWrite, outRead, outWrite windows.Handle
	if err := windows.CreatePipe(&inRead, &inWrite, nil, 0); err != nil {
		return nil, "", fmt.Errorf("create stdin pipe: %w", err)
	}
	if err := windows.CreatePipe(&outRead, &outWrite, nil, 0); err != nil {
		_ = windows.CloseHandle(inRead)
		_ = windows.CloseHandle(inWrite)
		return nil, "", fmt.Errorf("create stdout pipe: %w", err)
	}

	var hpc windows.Handle
	r1, _, _ := procCreatePseudoConsole.Call(
		packCoord(cols, rows),
		uintptr(inRead),
		uintptr(outWrite),
		0,
		uintptr(unsafe.Pointer(&hpc)),
	)
	_ = windows.CloseHandle(inRead)
	_ = windows.CloseHandle(outWrite)
	if r1 != 0 {
		_ = windows.CloseHandle(inWrite)
		_ = windows.CloseHandle(outRead)
		return nil, "", fmt.Errorf("CreatePseudoConsole failed: HRESULT 0x%x", uint32(r1))
	}

	shellPath, cmdLine := resolveShellWindows()
	pi, err := spawnConPTYProcess(hpc, cmdLine, cwd)
	if err != nil {
		procClosePseudoConsole.Call(uintptr(hpc))
		_ = windows.CloseHandle(inWrite)
		_ = windows.CloseHandle(outRead)
		return nil, "", err
	}

	w := &windowsPTY{
		hpc:     hpc,
		proc:    pi.Process,
		thread:  pi.Thread,
		inFile:  os.NewFile(uintptr(inWrite), "conpty-in"),
		outFile: os.NewFile(uintptr(outRead), "conpty-out"),
	}
	// On Windows, conhost keeps the ConPTY output pipe open even after the child
	// shell exits until ClosePseudoConsole is called. Watching the child process
	// ensures Read returns EOF once the shell exits naturally (e.g. `exit 0`).
	go w.watchExit()
	return w, strings.TrimSuffix(filepath.Base(shellPath), ".exe"), nil
}

func spawnConPTYProcess(hpc windows.Handle, cmdLine, cwd string) (*windows.ProcessInformation, error) {
	var attrSize uintptr
	_, _, _ = procInitAttrList.Call(0, 1, 0, uintptr(unsafe.Pointer(&attrSize)))
	attrBuf := make([]byte, attrSize)
	attrPtr := uintptr(unsafe.Pointer(&attrBuf[0]))

	if ok, _, err := procInitAttrList.Call(attrPtr, 1, 0, uintptr(unsafe.Pointer(&attrSize))); ok == 0 {
		return nil, fmt.Errorf("InitializeProcThreadAttributeList: %w", err)
	}
	defer procDeleteAttrList.Call(attrPtr)

	if ok, _, err := procUpdateAttrList.Call(
		attrPtr,
		0,
		procThreadAttributePseudoConsole,
		uintptr(hpc),
		unsafe.Sizeof(hpc),
		0,
		0,
	); ok == 0 {
		return nil, fmt.Errorf("UpdateProcThreadAttribute: %w", err)
	}

	var siEx startupInfoEx
	siEx.StartupInfo.Cb = uint32(unsafe.Sizeof(siEx))
	// Setting STARTF_USESTDHANDLES with zeroed Std* handles prevents the child
	// shell from inheriting redirected parent stdout/stderr pipes (e.g. under
	// go test or daemon launch), forcing all stdio through the attached ConPTY.
	siEx.StartupInfo.Flags = windows.STARTF_USESTDHANDLES
	siEx.AttributeList = attrPtr

	cmdPtr, err := syscall.UTF16PtrFromString(cmdLine)
	if err != nil {
		return nil, err
	}
	var cwdPtr *uint16
	if cwd != "" {
		cwdPtr, err = syscall.UTF16PtrFromString(cwd)
		if err != nil {
			return nil, err
		}
	}

	var pi windows.ProcessInformation
	flags := uint32(extendedStartupInfoPresent | createUnicodeEnvironment)
	if err := windows.CreateProcess(
		nil,
		cmdPtr,
		nil,
		nil,
		false,
		flags,
		nil,
		cwdPtr,
		&siEx.StartupInfo,
		&pi,
	); err != nil {
		runtime.KeepAlive(attrBuf)
		return nil, fmt.Errorf("CreateProcess in ConPTY: %w", err)
	}
	runtime.KeepAlive(attrBuf)
	return &pi, nil
}

func (w *windowsPTY) Read(p []byte) (int, error)  { return w.outFile.Read(p) }
func (w *windowsPTY) Write(p []byte) (int, error) { return w.inFile.Write(p) }

func (w *windowsPTY) Resize(cols, rows int) error {
	r1, _, _ := procResizePseudoConsole.Call(uintptr(w.hpc), packCoord(cols, rows))
	if r1 != 0 {
		return fmt.Errorf("ResizePseudoConsole failed: HRESULT 0x%x", uint32(r1))
	}
	return nil
}

func (w *windowsPTY) Wait() (int, error) {
	w.waitOnce.Do(func() {
		_, err := windows.WaitForSingleObject(w.proc, windows.INFINITE)
		if err != nil {
			w.waitCode = -1
			w.waitErr = err
			return
		}
		var code uint32
		if err := windows.GetExitCodeProcess(w.proc, &code); err != nil {
			w.waitCode = -1
			w.waitErr = err
			return
		}
		w.waitCode = int(code)
	})
	return w.waitCode, w.waitErr
}

func (w *windowsPTY) closeHPC() {
	w.hpcOnce.Do(func() {
		procClosePseudoConsole.Call(uintptr(w.hpc))
	})
}

func (w *windowsPTY) watchExit() {
	_, _ = w.Wait()
	w.closeHPC()
}

func (w *windowsPTY) Close() error {
	w.closeOnce.Do(func() {
		w.closeHPC()
		_ = w.inFile.Close()
		done := make(chan struct{})
		go func() {
			_, _ = w.Wait()
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(1500 * time.Millisecond):
			_ = windows.TerminateProcess(w.proc, 1)
			<-done
		}
		_ = w.outFile.Close()
		_ = windows.CloseHandle(w.thread)
		_ = windows.CloseHandle(w.proc)
	})
	return nil
}
