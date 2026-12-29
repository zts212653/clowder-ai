//go:build windows

package elevate

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"golang.org/x/sys/windows"
)

const (
	seeMaskNoCloseProcess = 0x00000040
	seeMaskNoAsync        = 0x00000100

	coinitApartmentThreaded = 0x2
	coinitDisableOLE1DDE    = 0x4

	fileFlagOpenReparsePoint = 0x00200000
	maxBootstrapBytes        = 16 * 1024

	errCancelled syscall.Errno = 1223

	uacPromptTimeout = 3 * time.Minute
)

var (
	modShell32         = windows.NewLazySystemDLL("shell32.dll")
	procShellExecuteEx = modShell32.NewProc("ShellExecuteExW")

	modOle32           = windows.NewLazySystemDLL("ole32.dll")
	procCoInitializeEx = modOle32.NewProc("CoInitializeEx")
	procCoUninitialize = modOle32.NewProc("CoUninitialize")

	procStartMu sync.Mutex
)

type shellExecuteInfo struct {
	size, mask                        uint32
	hwnd                              windows.Handle
	verb, file, parameters, directory *uint16
	show                              int32
	instance, idList, class, classKey uintptr
	hotKey                            uint32
	icon                              uintptr
	process                           windows.Handle
}

type helperBootstrap struct {
	Pipe           string `json:"pipe"`
	Token          string `json:"token"`
	ServerPID      uint32 `json:"serverPid"`
	ServerCreated  uint64 `json:"serverCreated"`
	SingleShot     bool   `json:"singleShot"`
	MaxLifetimeSec int64  `json:"maxLifetimeSec"`
}

type windowsLauncher struct {
	exePathFn func() (string, error)
}

// NewWindowsLauncherForExecutable returns a Windows launcher pointing at an
// explicit clowder.exe binary path (used by native Windows integration tests).
func NewWindowsLauncherForExecutable(exePath string) Launcher {
	return &windowsLauncher{exePathFn: func() (string, error) { return exePath, nil }}
}

// IsElevated reports whether the current Windows process holds an elevated token.
func IsElevated() bool {
	ok, _ := isCurrentProcessElevated()
	return ok
}

func defaultLauncher() Launcher {
	return &windowsLauncher{exePathFn: resolveSelfExecutable}
}

func (l *windowsLauncher) Supported() bool { return true }

func resolveSelfExecutable() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", fmt.Errorf("resolve executable: %w", err)
	}
	if resolved, err := procutil.EvalPath(exe); err == nil && resolved != "" {
		return resolved, nil
	}
	return filepath.Clean(exe), nil
}

func isCurrentProcessElevated() (bool, error) {
	return windows.GetCurrentProcessToken().IsElevated(), nil
}

func currentProcessCreation() (uint32, uint64) {
	pid := uint32(os.Getpid())
	h, err := windows.OpenProcess(windows.SYNCHRONIZE|windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return pid, 0
	}
	defer windows.CloseHandle(h)
	return pid, procutil.ProcessCreation(h)
}

func launchElevatedProcess(ctx context.Context, exePath, bootstrapPath string) (windows.Handle, uint32, error) {
	alreadyElevated, _ := isCurrentProcessElevated()
	if alreadyElevated {
		cmd := exec.Command(exePath, "__elevated-helper", "--bootstrap", bootstrapPath)
		procutil.HideWindow(cmd)
		if err := cmd.Start(); err != nil {
			return 0, 0, fmt.Errorf("spawn helper: %w", err)
		}
		pid := uint32(cmd.Process.Pid)
		h, err := windows.OpenProcess(windows.SYNCHRONIZE|windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.PROCESS_TERMINATE, false, pid)
		_ = cmd.Process.Release()
		if err != nil {
			return 0, 0, fmt.Errorf("open helper handle: %w", err)
		}
		return h, pid, nil
	}

	type shellRes struct {
		handle windows.Handle
		pid    uint32
		err    error
	}
	ch := make(chan shellRes, 1)
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		hr, _, _ := procCoInitializeEx.Call(0, coinitApartmentThreaded|coinitDisableOLE1DDE)
		if hr == 0 || hr == 1 {
			defer procCoUninitialize.Call()
		}

		verbPtr, err := windows.UTF16PtrFromString("runas")
		if err != nil {
			ch <- shellRes{err: err}
			return
		}
		filePtr, err := windows.UTF16PtrFromString(exePath)
		if err != nil {
			ch <- shellRes{err: err}
			return
		}
		params := "__elevated-helper --bootstrap " + windows.EscapeArg(bootstrapPath)
		paramPtr, err := windows.UTF16PtrFromString(params)
		if err != nil {
			ch <- shellRes{err: err}
			return
		}
		info := shellExecuteInfo{
			mask:       seeMaskNoCloseProcess | seeMaskNoAsync,
			verb:       verbPtr,
			file:       filePtr,
			parameters: paramPtr,
			show:       windows.SW_HIDE,
		}
		info.size = uint32(unsafe.Sizeof(info))
		ok, _, callErr := procShellExecuteEx.Call(uintptr(unsafe.Pointer(&info)))
		if ok == 0 {
			if errors.Is(callErr, errCancelled) {
				ch <- shellRes{err: ErrUACDenied}
				return
			}
			ch <- shellRes{err: fmt.Errorf("ShellExecuteExW(runas): %w", callErr)}
			return
		}
		if info.process == 0 {
			ch <- shellRes{err: errors.New("ShellExecuteExW succeeded without returning helper process handle")}
			return
		}
		pid, pidErr := windows.GetProcessId(info.process)
		if pidErr != nil {
			_ = windows.CloseHandle(info.process)
			ch <- shellRes{err: fmt.Errorf("GetProcessId: %w", pidErr)}
			return
		}
		ch <- shellRes{handle: info.process, pid: pid}
	}()

	uacCtx, cancelUAC := context.WithTimeout(ctx, uacPromptTimeout)
	defer cancelUAC()
	select {
	case res := <-ch:
		return res.handle, res.pid, res.err
	case <-uacCtx.Done():
		go func() {
			if res := <-ch; res.handle != 0 {
				_ = windows.CloseHandle(res.handle)
			}
		}()
		if errors.Is(ctx.Err(), context.Canceled) {
			return 0, 0, ErrCanceled
		}
		return 0, 0, ErrUACDenied
	}
}

func (l *windowsLauncher) Launch(ctx context.Context, opts LaunchOptions) (*LaunchedHelper, error) {
	exePath, err := l.exePathFn()
	if err != nil {
		return nil, err
	}
	var pipeRnd, tokRnd [32]byte
	if _, err := rand.Read(pipeRnd[:]); err != nil {
		return nil, err
	}
	if _, err := rand.Read(tokRnd[:]); err != nil {
		return nil, err
	}
	pipeName := `\\.\pipe\clowder-elev-` + hex.EncodeToString(pipeRnd[:16])
	authToken := hex.EncodeToString(tokRnd[:])

	pipeHandle, err := createProtectedPipe(pipeName)
	if err != nil {
		return nil, err
	}

	serverPID, serverCreated := currentProcessCreation()
	if serverPID == 0 || serverCreated == 0 {
		_ = windows.CloseHandle(pipeHandle)
		return nil, errors.New("无法核验当前服务进程创建时间戳")
	}
	maxLife := opts.MaxLifetime
	if maxLife <= 0 || maxLife > MaxSessionTTL+MaxCommandTimeout {
		maxLife = MaxSessionTTL + MaxCommandTimeout
	}
	bootRaw, err := json.Marshal(helperBootstrap{
		Pipe:           pipeName,
		Token:          authToken,
		ServerPID:      serverPID,
		ServerCreated:  serverCreated,
		SingleShot:     opts.SingleShot,
		MaxLifetimeSec: int64(maxLife.Seconds()),
	})
	if err != nil {
		_ = windows.CloseHandle(pipeHandle)
		return nil, err
	}
	bootPath, err := writeProtectedBootstrapFile(bootRaw)
	if err != nil {
		_ = windows.CloseHandle(pipeHandle)
		return nil, err
	}
	// Medium-IL creator exclusively owns bootstrap file cleanup; High-IL helper never deletes by path.
	defer func() { _ = procutil.Remove(bootPath) }()

	helperProc, helperPID, err := launchElevatedProcess(ctx, exePath, bootPath)
	if err != nil {
		_ = windows.CloseHandle(pipeHandle)
		return nil, err
	}
	helperCreated := procutil.ProcessCreation(helperProc)
	if helperCreated == 0 {
		_ = windows.CloseHandle(pipeHandle)
		_ = windows.CloseHandle(helperProc)
		return nil, errors.New("无法核验提权辅助进程创建时间戳")
	}

	if err := waitNamedPipeConnect(ctx, pipeHandle, helperProc); err != nil {
		_ = windows.CloseHandle(pipeHandle)
		_ = windows.CloseHandle(helperProc)
		return nil, err
	}

	clientPID, err := getPipeClientPID(pipeHandle)
	if err != nil || clientPID != helperPID || procutil.ProcessCreation(helperProc) != helperCreated {
		_ = windows.CloseHandle(pipeHandle)
		_ = windows.CloseHandle(helperProc)
		return nil, fmt.Errorf("拒绝不可信管道连接（expected pid=%d, got=%d, err=%v）", helperPID, clientPID, err)
	}

	conn, err := newPipeConn(pipeHandle)
	if err != nil {
		_ = windows.CloseHandle(pipeHandle)
		_ = windows.CloseHandle(helperProc)
		return nil, err
	}
	return &LaunchedHelper{
		Conn:          conn,
		ExpectedToken: authToken,
		Cleanup: func() {
			_ = windows.CloseHandle(helperProc)
		},
	}, nil
}

// readBootstrapHandleOnly opens bootstrapPath with FILE_FLAG_OPEN_REPARSE_POINT,
// verifies regular file & size on that exact open handle (eliminating TOCTOU),
// and reads the JSON without ever deleting the file from High-IL.
func readBootstrapHandleOnly(bootstrapPath string) (helperBootstrap, error) {
	bootstrapPath = strings.TrimSpace(bootstrapPath)
	if bootstrapPath == "" {
		return helperBootstrap{}, errors.New("missing --bootstrap path")
	}
	base := filepath.Base(bootstrapPath)
	if !strings.HasPrefix(base, "clowder-elev-") || !strings.HasSuffix(base, ".json") {
		return helperBootstrap{}, errors.New("invalid bootstrap filename")
	}
	namePtr, err := windows.UTF16PtrFromString(bootstrapPath)
	if err != nil {
		return helperBootstrap{}, err
	}
	h, err := windows.CreateFile(
		namePtr,
		windows.GENERIC_READ,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		fileFlagOpenReparsePoint,
		0,
	)
	if err != nil {
		return helperBootstrap{}, fmt.Errorf("open bootstrap: %w", err)
	}
	f := os.NewFile(uintptr(h), bootstrapPath)
	defer f.Close()

	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &info); err != nil {
		return helperBootstrap{}, fmt.Errorf("stat bootstrap handle: %w", err)
	}
	if info.FileAttributes&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_DIRECTORY) != 0 {
		return helperBootstrap{}, errors.New("bootstrap path must be a regular non-reparse file")
	}
	if info.FileSizeHigh != 0 || info.FileSizeLow == 0 || info.FileSizeLow > maxBootstrapBytes {
		return helperBootstrap{}, errors.New("invalid bootstrap file size")
	}

	raw, err := io.ReadAll(io.LimitReader(f, maxBootstrapBytes+1))
	if err != nil {
		return helperBootstrap{}, fmt.Errorf("read bootstrap: %w", err)
	}
	if len(raw) == 0 || len(raw) > maxBootstrapBytes {
		return helperBootstrap{}, errors.New("invalid bootstrap file size")
	}
	var boot helperBootstrap
	if err := json.Unmarshal(raw, &boot); err != nil {
		return helperBootstrap{}, fmt.Errorf("parse bootstrap: %w", err)
	}
	if !strings.HasPrefix(boot.Pipe, `\\.\pipe\clowder-elev-`) || boot.Token == "" || boot.ServerPID == 0 || boot.ServerCreated == 0 {
		return helperBootstrap{}, errors.New("invalid bootstrap payload")
	}
	return boot, nil
}

// RunHelper executes the elevated helper entry point (`clowder __elevated-helper --bootstrap <path>`).
func RunHelper(ctx context.Context, bootstrapPath string) error {
	_, _, _ = procFreeConsole.Call()

	boot, err := readBootstrapHandleOnly(bootstrapPath)
	if err != nil {
		return err
	}

	elevated, err := isCurrentProcessElevated()
	if err != nil || !elevated {
		return errors.New("elevated helper requires an elevated administrator token")
	}

	pipeHandle, err := dialProtectedPipe(boot.Pipe)
	if err != nil {
		return err
	}

	serverPID, err := getPipeServerPID(pipeHandle)
	if err != nil || serverPID != boot.ServerPID {
		_ = windows.CloseHandle(pipeHandle)
		return fmt.Errorf("pipe server PID mismatch (expected=%d, got=%d, err=%v)", boot.ServerPID, serverPID, err)
	}
	srvHandle, oErr := windows.OpenProcess(windows.SYNCHRONIZE|windows.PROCESS_QUERY_LIMITED_INFORMATION, false, serverPID)
	if oErr != nil {
		_ = windows.CloseHandle(pipeHandle)
		return fmt.Errorf("verify server process: %w", oErr)
	}
	actualCreated := procutil.ProcessCreation(srvHandle)
	_ = windows.CloseHandle(srvHandle)
	if actualCreated == 0 || actualCreated != boot.ServerCreated {
		_ = windows.CloseHandle(pipeHandle)
		return errors.New("pipe server process identity mismatch")
	}

	conn, err := newPipeConn(pipeHandle)
	if err != nil {
		_ = windows.CloseHandle(pipeHandle)
		return err
	}
	defer conn.Close()

	maxLife := time.Duration(boot.MaxLifetimeSec) * time.Second
	if maxLife <= 0 || maxLife > MaxSessionTTL+MaxCommandTimeout {
		maxLife = MaxSessionTTL + MaxCommandTimeout
	}
	return ServeConn(ctx, conn, boot.Token, os.Getpid(), elevated, boot.SingleShot, maxLife, runElevatedCommand)
}

func resolveCommandExecutable(command, cwd string) (string, error) {
	if filepath.IsAbs(command) {
		return command, nil
	}
	if strings.ContainsAny(command, `/\`) && cwd != "" {
		cand := filepath.Join(cwd, command)
		if lp, err := exec.LookPath(cand); err == nil {
			return lp, nil
		}
	}
	return exec.LookPath(command)
}

func composeWindowsCmdLine(argv []string) string {
	parts := make([]string, len(argv))
	for i, a := range argv {
		parts[i] = windows.EscapeArg(a)
	}
	return strings.Join(parts, " ")
}

func createKillOnCloseJob() (windows.Handle, error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return 0, fmt.Errorf("CreateJobObject: %w", err)
	}
	var info windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(
		job,
		windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)),
		uint32(unsafe.Sizeof(info)),
	); err != nil {
		_ = windows.CloseHandle(job)
		return 0, fmt.Errorf("SetInformationJobObject: %w", err)
	}
	return job, nil
}

// runElevatedCommand starts the target child process CREATE_SUSPENDED, binds it to a
// fresh KILL_ON_JOB_CLOSE Job Object BEFORE resuming the main thread (eliminating any
// child-process escape window and failing closed if Job assignment fails), and captures
// bounded stdout/stderr.
func runElevatedCommand(ctx context.Context, req ExecRequest) (ExecResult, error) {
	start := time.Now()
	exePath, err := resolveCommandExecutable(req.Command, req.Cwd)
	if err != nil {
		return ExecResult{ExitCode: -1, DurationMs: time.Since(start).Milliseconds()}, fmt.Errorf("查找命令失败: %w", err)
	}
	job, err := createKillOnCloseJob()
	if err != nil {
		return ExecResult{ExitCode: -1, DurationMs: time.Since(start).Milliseconds()}, err
	}
	defer func() {
		if job != 0 {
			_ = windows.CloseHandle(job)
		}
	}()

	outR, outW, err := os.Pipe()
	if err != nil {
		return ExecResult{ExitCode: -1, DurationMs: time.Since(start).Milliseconds()}, err
	}
	errR, errW, err := os.Pipe()
	if err != nil {
		_ = outR.Close()
		_ = outW.Close()
		return ExecResult{ExitCode: -1, DurationMs: time.Since(start).Milliseconds()}, err
	}
	defer outR.Close()
	defer errR.Close()

	nulPtr, _ := windows.UTF16PtrFromString("NUL")
	saInherit := windows.SecurityAttributes{InheritHandle: 1}
	saInherit.Length = uint32(unsafe.Sizeof(saInherit))
	nulIn, err := windows.CreateFile(nulPtr, windows.GENERIC_READ, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, &saInherit, windows.OPEN_EXISTING, windows.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		_ = outW.Close()
		_ = errW.Close()
		return ExecResult{ExitCode: -1, DurationMs: time.Since(start).Milliseconds()}, fmt.Errorf("open NUL stdin: %w", err)
	}

	appPtr, err := windows.UTF16PtrFromString(exePath)
	if err != nil {
		_ = windows.CloseHandle(nulIn)
		_ = outW.Close()
		_ = errW.Close()
		return ExecResult{ExitCode: -1, DurationMs: time.Since(start).Milliseconds()}, err
	}
	cmdLinePtr, err := windows.UTF16PtrFromString(composeWindowsCmdLine(append([]string{req.Command}, req.Args...)))
	if err != nil {
		_ = windows.CloseHandle(nulIn)
		_ = outW.Close()
		_ = errW.Close()
		return ExecResult{ExitCode: -1, DurationMs: time.Since(start).Milliseconds()}, err
	}
	var dirPtr *uint16
	if req.Cwd != "" {
		if dirPtr, err = windows.UTF16PtrFromString(req.Cwd); err != nil {
			_ = windows.CloseHandle(nulIn)
			_ = outW.Close()
			_ = errW.Close()
			return ExecResult{ExitCode: -1, DurationMs: time.Since(start).Milliseconds()}, err
		}
	}

	procStartMu.Lock()
	_ = windows.SetHandleInformation(windows.Handle(outR.Fd()), windows.HANDLE_FLAG_INHERIT, 0)
	_ = windows.SetHandleInformation(windows.Handle(errR.Fd()), windows.HANDLE_FLAG_INHERIT, 0)
	_ = windows.SetHandleInformation(windows.Handle(outW.Fd()), windows.HANDLE_FLAG_INHERIT, windows.HANDLE_FLAG_INHERIT)
	_ = windows.SetHandleInformation(windows.Handle(errW.Fd()), windows.HANDLE_FLAG_INHERIT, windows.HANDLE_FLAG_INHERIT)

	var si windows.StartupInfo
	si.Cb = uint32(unsafe.Sizeof(si))
	si.Flags = windows.STARTF_USESTDHANDLES | windows.STARTF_USESHOWWINDOW
	si.ShowWindow = windows.SW_HIDE
	si.StdInput = nulIn
	si.StdOutput = windows.Handle(outW.Fd())
	si.StdErr = windows.Handle(errW.Fd())

	var pi windows.ProcessInformation
	createErr := windows.CreateProcess(
		appPtr,
		cmdLinePtr,
		nil,
		nil,
		true,
		procutil.CreateNoWindow|windows.CREATE_SUSPENDED,
		nil,
		dirPtr,
		&si,
		&pi,
	)
	_ = windows.CloseHandle(nulIn)
	_ = outW.Close()
	_ = errW.Close()
	procStartMu.Unlock()

	if createErr != nil {
		return ExecResult{ExitCode: -1, DurationMs: time.Since(start).Milliseconds()}, fmt.Errorf("启动命令失败: %w", createErr)
	}

	if err := windows.AssignProcessToJobObject(job, pi.Process); err != nil {
		_ = windows.TerminateProcess(pi.Process, 1)
		_ = windows.CloseHandle(pi.Thread)
		_ = windows.CloseHandle(pi.Process)
		return ExecResult{ExitCode: -1, DurationMs: time.Since(start).Milliseconds()}, fmt.Errorf("绑定 Windows Job Object 失败: %w", err)
	}
	if ctx.Err() != nil {
		_ = windows.CloseHandle(job)
		job = 0
		_ = windows.TerminateProcess(pi.Process, 1)
		_ = windows.CloseHandle(pi.Thread)
		_ = windows.CloseHandle(pi.Process)
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return ExecResult{ExitCode: -1, DurationMs: time.Since(start).Milliseconds()}, fmt.Errorf("管理员命令执行超时（上限 %s）", req.Timeout)
		}
		return ExecResult{ExitCode: -1, DurationMs: time.Since(start).Milliseconds()}, ErrCanceled
	}
	if _, err := windows.ResumeThread(pi.Thread); err != nil {
		_ = windows.TerminateProcess(pi.Process, 1)
		_ = windows.CloseHandle(pi.Thread)
		_ = windows.CloseHandle(pi.Process)
		return ExecResult{ExitCode: -1, DurationMs: time.Since(start).Milliseconds()}, fmt.Errorf("恢复提权子进程失败: %w", err)
	}
	_ = windows.CloseHandle(pi.Thread)
	defer windows.CloseHandle(pi.Process)

	stdoutBuf := NewLimitedBuffer(req.MaxOutputBytes)
	stderrBuf := NewLimitedBuffer(req.MaxOutputBytes)
	var copyWG sync.WaitGroup
	copyWG.Add(2)
	go func() { defer copyWG.Done(); _, _ = io.Copy(stdoutBuf, outR) }()
	go func() { defer copyWG.Done(); _, _ = io.Copy(stderrBuf, errR) }()

	waitCh := make(chan error, 1)
	go func() {
		_, wErr := windows.WaitForSingleObject(pi.Process, windows.INFINITE)
		waitCh <- wErr
	}()

	select {
	case <-waitCh:
		// Close Job Object to clean up any detached grandchildren after root exits.
		_ = windows.CloseHandle(job)
		job = 0
	case <-ctx.Done():
		_ = windows.CloseHandle(job)
		job = 0
		_ = windows.TerminateProcess(pi.Process, 1)
		<-waitCh
	}
	copyWG.Wait()

	stdout, outTrunc := stdoutBuf.StringAndTruncated()
	stderr, errTrunc := stderrBuf.StringAndTruncated()
	res := ExecResult{
		ExitCode:        0,
		Stdout:          stdout,
		Stderr:          stderr,
		StdoutTruncated: outTrunc,
		StderrTruncated: errTrunc,
		DurationMs:      time.Since(start).Milliseconds(),
	}

	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		res.ExitCode = -1
		return res, fmt.Errorf("管理员命令执行超时（上限 %s）", req.Timeout)
	}
	if errors.Is(ctx.Err(), context.Canceled) {
		res.ExitCode = -1
		return res, ErrCanceled
	}
	var exitCode uint32
	if err := windows.GetExitCodeProcess(pi.Process, &exitCode); err != nil {
		res.ExitCode = -1
		return res, err
	}
	res.ExitCode = int(exitCode)
	return res, nil
}
