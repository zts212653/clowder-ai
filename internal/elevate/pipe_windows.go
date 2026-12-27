//go:build windows

package elevate

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"golang.org/x/sys/windows"
)

const (
	pipeAccessDuplex          = 0x00000003
	fileFlagFirstPipeInstance = 0x00080000
	fileFlagOverlapped        = 0x40000000
	pipeTypeByte              = 0x00000000
	pipeReadmodeByte          = 0x00000000
	pipeWait                  = 0x00000000
	pipeRejectRemoteClients   = 0x00000008
	pipeBufferSize            = 64 * 1024

	securitySQOSPresent    = 0x00100000
	securityIdentification = 0x00010000

	errPipeConnected    syscall.Errno = 535
	errIOPending        syscall.Errno = 997
	errBrokenPipe       syscall.Errno = 109
	errNoData           syscall.Errno = 232
	errOperationAborted syscall.Errno = 995

	connectAfterLaunchTimeout = 30 * time.Second
)

var (
	modKernel32                     = windows.NewLazySystemDLL("kernel32.dll")
	procGetNamedPipeClientProcessId = modKernel32.NewProc("GetNamedPipeClientProcessId")
	procGetNamedPipeServerProcessId = modKernel32.NewProc("GetNamedPipeServerProcessId")
	procFreeConsole                 = modKernel32.NewProc("FreeConsole")
)

func protectedSDDL(perm string) (string, error) {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return "", err
	}
	sid := user.User.Sid.String()
	// Allow current user, BUILTIN\Administrators (for over-the-shoulder UAC admin
	// consent from standard accounts), and SYSTEM. Deny all other local users.
	return fmt.Sprintf("D:P(A;;%s;;;%s)(A;;%s;;;BA)(A;;%s;;;SY)", perm, sid, perm, perm), nil
}

func createProtectedPipe(pipeName string) (windows.Handle, error) {
	sddl, err := protectedSDDL("GA")
	if err != nil {
		return windows.InvalidHandle, fmt.Errorf("build pipe SDDL: %w", err)
	}
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return windows.InvalidHandle, fmt.Errorf("parse pipe SDDL: %w", err)
	}
	namePtr, err := windows.UTF16PtrFromString(pipeName)
	if err != nil {
		return windows.InvalidHandle, err
	}
	sa := windows.SecurityAttributes{SecurityDescriptor: sd}
	sa.Length = uint32(unsafe.Sizeof(sa))

	h, err := windows.CreateNamedPipe(
		namePtr,
		pipeAccessDuplex|fileFlagFirstPipeInstance|fileFlagOverlapped,
		pipeTypeByte|pipeReadmodeByte|pipeWait|pipeRejectRemoteClients,
		1,
		pipeBufferSize,
		pipeBufferSize,
		0,
		&sa,
	)
	if err != nil {
		return windows.InvalidHandle, fmt.Errorf("CreateNamedPipe: %w", err)
	}
	return h, nil
}

func writeProtectedBootstrapFile(data []byte) (string, error) {
	sddl, err := protectedSDDL("FA")
	if err != nil {
		return "", fmt.Errorf("build bootstrap SDDL: %w", err)
	}
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return "", fmt.Errorf("parse bootstrap SDDL: %w", err)
	}
	var rnd [16]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		return "", err
	}
	path := filepath.Join(os.TempDir(), "clowder-elev-"+hex.EncodeToString(rnd[:])+".json")
	namePtr, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return "", err
	}
	sa := windows.SecurityAttributes{SecurityDescriptor: sd}
	sa.Length = uint32(unsafe.Sizeof(sa))

	h, err := windows.CreateFile(namePtr, windows.GENERIC_WRITE, 0, &sa, windows.CREATE_NEW, windows.FILE_ATTRIBUTE_TEMPORARY, 0)
	if err != nil {
		return "", fmt.Errorf("create bootstrap file: %w", err)
	}
	f := os.NewFile(uintptr(h), path)
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = procutil.Remove(path)
		return "", err
	}
	if err := f.Close(); err != nil {
		_ = procutil.Remove(path)
		return "", err
	}
	return path, nil
}

func getPipeClientPID(h windows.Handle) (uint32, error) {
	var pid uint32
	ok, _, err := procGetNamedPipeClientProcessId.Call(uintptr(h), uintptr(unsafe.Pointer(&pid)))
	if ok == 0 {
		return 0, fmt.Errorf("GetNamedPipeClientProcessId: %w", err)
	}
	return pid, nil
}

func getPipeServerPID(h windows.Handle) (uint32, error) {
	var pid uint32
	ok, _, err := procGetNamedPipeServerProcessId.Call(uintptr(h), uintptr(unsafe.Pointer(&pid)))
	if ok == 0 {
		return 0, fmt.Errorf("GetNamedPipeServerProcessId: %w", err)
	}
	return pid, nil
}

func waitNamedPipeConnect(ctx context.Context, pipe windows.Handle, helperProc windows.Handle) error {
	ioEv, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(ioEv)

	var ov windows.Overlapped
	ov.HEvent = ioEv

	err = windows.ConnectNamedPipe(pipe, &ov)
	if err == nil || errors.Is(err, errPipeConnected) {
		return nil
	}
	if !errors.Is(err, errIOPending) {
		return fmt.Errorf("ConnectNamedPipe: %w", err)
	}

	cancelEv, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		_ = windows.CancelIoEx(pipe, &ov)
		var n uint32
		_ = windows.GetOverlappedResult(pipe, &ov, &n, true)
		return err
	}
	defer windows.CloseHandle(cancelEv)

	waitCtx, cancelWait := context.WithTimeout(ctx, connectAfterLaunchTimeout)
	defer cancelWait()
	doneWatch := make(chan struct{})
	go func() {
		select {
		case <-waitCtx.Done():
			_ = windows.SetEvent(cancelEv)
		case <-doneWatch:
		}
	}()
	defer close(doneWatch)

	handles := []windows.Handle{ioEv, cancelEv}
	if helperProc != 0 {
		handles = append(handles, helperProc)
	}
	idx, wErr := windows.WaitForMultipleObjects(handles, false, windows.INFINITE)
	if wErr == nil && idx == windows.WAIT_OBJECT_0 {
		var n uint32
		if err := windows.GetOverlappedResult(pipe, &ov, &n, false); err != nil {
			return fmt.Errorf("ConnectNamedPipe overlapped result: %w", err)
		}
		return nil
	}

	_ = windows.CancelIoEx(pipe, &ov)
	var n uint32
	_ = windows.GetOverlappedResult(pipe, &ov, &n, true)

	if wErr == nil && helperProc != 0 && idx == windows.WAIT_OBJECT_0+2 {
		return errors.New("管理员提权辅助进程在建立通信前已退出")
	}
	if waitCtx.Err() != nil {
		return fmt.Errorf("等待管理员提权辅助进程连接超时: %w", waitCtx.Err())
	}
	return fmt.Errorf("等待管理员提权辅助进程连接失败: %w", wErr)
}

func dialProtectedPipe(pipeName string) (windows.Handle, error) {
	namePtr, err := windows.UTF16PtrFromString(pipeName)
	if err != nil {
		return windows.InvalidHandle, err
	}
	// SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION ensures the Medium-IL pipe
	// server can NEVER impersonate this High-IL helper's security token.
	flags := uint32(fileFlagOverlapped | securitySQOSPresent | securityIdentification)
	deadline := time.Now().Add(10 * time.Second)
	for {
		h, err := windows.CreateFile(
			namePtr,
			windows.GENERIC_READ|windows.GENERIC_WRITE,
			0,
			nil,
			windows.OPEN_EXISTING,
			flags,
			0,
		)
		if err == nil {
			return h, nil
		}
		if time.Now().After(deadline) {
			return windows.InvalidHandle, fmt.Errorf("connect named pipe: %w", err)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// pipeConn wraps an overlapped Windows named pipe handle with deadlock-free
// concurrent Read/Write and immediate unblock on Close().
type pipeConn struct {
	mu         sync.Mutex
	h          windows.Handle
	closeEvent windows.Handle
	closed     bool
	ops        sync.WaitGroup
}

func newPipeConn(h windows.Handle) (*pipeConn, error) {
	ev, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return nil, err
	}
	return &pipeConn{h: h, closeEvent: ev}, nil
}

func (c *pipeConn) beginOp() (windows.Handle, windows.Handle, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed || c.h == windows.InvalidHandle {
		return windows.InvalidHandle, 0, false
	}
	c.ops.Add(1)
	return c.h, c.closeEvent, true
}

func (c *pipeConn) waitOverlapped(h, ioEv, closeEv windows.Handle, ov *windows.Overlapped) (int, error) {
	idx, wErr := windows.WaitForMultipleObjects([]windows.Handle{ioEv, closeEv}, false, windows.INFINITE)
	if wErr == nil && idx == windows.WAIT_OBJECT_0 {
		var n uint32
		if err := windows.GetOverlappedResult(h, ov, &n, false); err != nil {
			return int(n), mapPipeIOErr(err)
		}
		return int(n), nil
	}
	// Cancel this specific I/O and drain completion before returning so the kernel
	// never writes to our stack-allocated Overlapped after return.
	_ = windows.CancelIoEx(h, ov)
	var n uint32
	_ = windows.GetOverlappedResult(h, ov, &n, true)
	return 0, io.EOF
}

func mapPipeIOErr(err error) error {
	if errors.Is(err, errBrokenPipe) || errors.Is(err, errNoData) || errors.Is(err, errOperationAborted) {
		return io.EOF
	}
	return err
}

func (c *pipeConn) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	h, closeEv, ok := c.beginOp()
	if !ok {
		return 0, io.EOF
	}
	defer c.ops.Done()

	ioEv, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return 0, err
	}
	defer windows.CloseHandle(ioEv)

	var ov windows.Overlapped
	ov.HEvent = ioEv
	var n uint32
	err = windows.ReadFile(h, p, &n, &ov)
	if err == nil {
		return int(n), nil
	}
	if errors.Is(err, errIOPending) {
		return c.waitOverlapped(h, ioEv, closeEv, &ov)
	}
	return int(n), mapPipeIOErr(err)
}

func (c *pipeConn) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	h, closeEv, ok := c.beginOp()
	if !ok {
		return 0, io.ErrClosedPipe
	}
	defer c.ops.Done()

	ioEv, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return 0, err
	}
	defer windows.CloseHandle(ioEv)

	total := 0
	for total < len(p) {
		_ = windows.ResetEvent(ioEv)
		var ov windows.Overlapped
		ov.HEvent = ioEv
		var n uint32
		err = windows.WriteFile(h, p[total:], &n, &ov)
		if err == nil {
			total += int(n)
			continue
		}
		if errors.Is(err, errIOPending) {
			written, wErr := c.waitOverlapped(h, ioEv, closeEv, &ov)
			total += written
			if wErr != nil {
				if errors.Is(wErr, io.EOF) {
					return total, io.ErrClosedPipe
				}
				return total, wErr
			}
			continue
		}
		mapped := mapPipeIOErr(err)
		if errors.Is(mapped, io.EOF) {
			return total, io.ErrClosedPipe
		}
		return total, mapped
	}
	return total, nil
}

func (c *pipeConn) Close() error {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil
	}
	c.closed = true
	h := c.h
	ev := c.closeEvent
	c.mu.Unlock()

	_ = windows.SetEvent(ev)
	_ = windows.CancelIoEx(h, nil)
	c.ops.Wait()
	err := windows.CloseHandle(h)
	_ = windows.CloseHandle(ev)
	return err
}
