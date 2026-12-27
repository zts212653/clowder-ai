//go:build windows

package elevate

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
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

	errCancelled syscall.Errno = 1223

	uacPromptTimeout = 3 * time.Minute
)

var (
	modShell32         = windows.NewLazySystemDLL("shell32.dll")
	procShellExecuteEx = modShell32.NewProc("ShellExecuteExW")

	modOle32           = windows.NewLazySystemDLL("ole32.dll")
	procCoInitializeEx = modOle32.NewProc("CoInitializeEx")
	procCoUninitialize = modOle32.NewProc("CoUninitialize")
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
	defer func() { _ = procutil.Remove(bootPath) }()

	helperProc, helperPID, err := launchElevatedProcess(ctx, exePath, bootPath)
	if err != nil {
		_ = windows.CloseHandle(pipeHandle)
		return nil, err
	}

	if err := waitNamedPipeConnect(ctx, pipeHandle, helperProc); err != nil {
		_ = windows.CloseHandle(pipeHandle)
		_ = windows.CloseHandle(helperProc)
		return nil, err
	}

	clientPID, err := getPipeClientPID(pipeHandle)
	if err != nil || clientPID != helperPID {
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

// RunHelper executes the elevated helper entry point (`clowder __elevated-helper --bootstrap <path>`).
func RunHelper(ctx context.Context, bootstrapPath string) error {
	_, _, _ = procFreeConsole.Call()

	bootstrapPath = strings.TrimSpace(bootstrapPath)
	if bootstrapPath == "" {
		return errors.New("missing --bootstrap path")
	}
	base := filepath.Base(bootstrapPath)
	if !strings.HasPrefix(base, "clowder-elev-") || !strings.HasSuffix(base, ".json") {
		return errors.New("invalid bootstrap filename")
	}
	fi, lErr := os.Lstat(bootstrapPath)
	if lErr != nil {
		return fmt.Errorf("stat bootstrap: %w", lErr)
	}
	if !fi.Mode().IsRegular() || fi.Size() <= 0 || fi.Size() > 16*1024 {
		return errors.New("invalid bootstrap file")
	}
	raw, err := os.ReadFile(bootstrapPath)
	if err != nil {
		return fmt.Errorf("read bootstrap: %w", err)
	}
	var boot helperBootstrap
	if err := json.Unmarshal(raw, &boot); err != nil {
		return fmt.Errorf("parse bootstrap: %w", err)
	}
	if !strings.HasPrefix(boot.Pipe, `\\.\pipe\clowder-elev-`) || boot.Token == "" || boot.ServerPID == 0 {
		return errors.New("invalid bootstrap payload")
	}
	_ = procutil.Remove(bootstrapPath)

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
	if boot.ServerCreated != 0 {
		h, oErr := windows.OpenProcess(windows.SYNCHRONIZE|windows.PROCESS_QUERY_LIMITED_INFORMATION, false, serverPID)
		if oErr != nil {
			_ = windows.CloseHandle(pipeHandle)
			return fmt.Errorf("verify server process: %w", oErr)
		}
		actualCreated := procutil.ProcessCreation(h)
		_ = windows.CloseHandle(h)
		if actualCreated == 0 || actualCreated != boot.ServerCreated {
			_ = windows.CloseHandle(pipeHandle)
			return errors.New("pipe server process identity mismatch")
		}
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

func runElevatedCommand(ctx context.Context, req ExecRequest) (ExecResult, error) {
	start := time.Now()
	cmd := exec.CommandContext(ctx, req.Command, req.Args...)
	procutil.HideWindow(cmd)
	if req.Cwd != "" {
		cmd.Dir = req.Cwd
	}
	cmd.Stdin = strings.NewReader("")

	stdoutBuf := NewLimitedBuffer(req.MaxOutputBytes)
	stderrBuf := NewLimitedBuffer(req.MaxOutputBytes)
	cmd.Stdout = stdoutBuf
	cmd.Stderr = stderrBuf

	if err := cmd.Start(); err != nil {
		return ExecResult{
			ExitCode:   -1,
			DurationMs: time.Since(start).Milliseconds(),
		}, fmt.Errorf("启动命令失败: %w", err)
	}

	job := bindKillOnCloseJob(cmd)
	waitCh := make(chan error, 1)
	go func() {
		waitCh <- cmd.Wait()
	}()

	var waitErr error
	select {
	case waitErr = <-waitCh:
	case <-ctx.Done():
		if job != 0 {
			_ = windows.CloseHandle(job)
			job = 0
		}
		_ = procutil.KillProcessTree(cmd)
		waitErr = <-waitCh
	}
	if job != 0 {
		_ = windows.CloseHandle(job)
	}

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
	if waitErr != nil {
		var exitErr *exec.ExitError
		if errors.As(waitErr, &exitErr) {
			res.ExitCode = exitErr.ExitCode()
			return res, nil
		}
		res.ExitCode = -1
		return res, waitErr
	}
	return res, nil
}

func bindKillOnCloseJob(cmd *exec.Cmd) windows.Handle {
	if cmd == nil || cmd.Process == nil {
		return 0
	}
	var job windows.Handle
	_ = cmd.Process.WithHandle(func(handle uintptr) {
		j, err := windows.CreateJobObject(nil, nil)
		if err != nil {
			return
		}
		var info windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
		info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
		if _, err := windows.SetInformationJobObject(
			j,
			windows.JobObjectExtendedLimitInformation,
			uintptr(unsafe.Pointer(&info)),
			uint32(unsafe.Sizeof(info)),
		); err != nil {
			_ = windows.CloseHandle(j)
			return
		}
		if err := windows.AssignProcessToJobObject(j, windows.Handle(handle)); err != nil {
			_ = windows.CloseHandle(j)
			return
		}
		job = j
	})
	return job
}
