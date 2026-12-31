package runtime

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sync"
	"time"
)

const (
	// rootExitDrainGrace gives stdout/stderr readers a short window to drain
	// already-buffered bytes after the root CLI process exits naturally.
	// If pipes still have not hit EOF, an orphaned grandchild holds inherited handles.
	rootExitDrainGrace     = 500 * time.Millisecond
	rootExitPipeCloseGrace = 500 * time.Millisecond
)

type managedProcess struct {
	cmd        *exec.Cmd
	guard      *processGuard
	stdin      io.WriteCloser
	stdout     io.ReadCloser
	stderrR    io.ReadCloser
	stderrTail *tailBuffer
	rootExited chan struct{}
	waitErr    error
	stderrDone chan struct{}
	doneProc   chan struct{}
	closeOnce  sync.Once
	cleanup    func()
}

func (p *managedProcess) closeReadPipes() {
	if p == nil {
		return
	}
	p.closeOnce.Do(func() {
		if p.stdout != nil {
			_ = p.stdout.Close()
		}
		if p.stderrR != nil {
			_ = p.stderrR.Close()
		}
	})
}

func (p *managedProcess) isRootExited() bool {
	if p == nil || p.rootExited == nil {
		return false
	}
	select {
	case <-p.rootExited:
		return true
	default:
		return false
	}
}

type stderrCallbackWriter func(chunk string)

func (fn stderrCallbackWriter) Write(p []byte) (int, error) {
	if len(p) > 0 && fn != nil {
		fn(string(p))
	}
	return len(p), nil
}

func startManagedProcess(
	ctx context.Context,
	binary string,
	args []string,
	cwd string,
	env []string,
	cleanup func(),
) (*managedProcess, error) {
	return startManagedProcessWithStderr(ctx, binary, args, cwd, env, cleanup, nil)
}

func openManagedPipes() (stdinR, stdinW, stdoutR, stdoutW, stderrR, stderrW *os.File, err error) {
	closeAll := func(files ...*os.File) {
		for _, f := range files {
			if f != nil {
				_ = f.Close()
			}
		}
	}
	if stdinR, stdinW, err = os.Pipe(); err != nil {
		return
	}
	if stdoutR, stdoutW, err = os.Pipe(); err != nil {
		closeAll(stdinR, stdinW)
		return
	}
	if stderrR, stderrW, err = os.Pipe(); err != nil {
		closeAll(stdinR, stdinW, stdoutR, stdoutW)
		return
	}
	return
}

func (p *managedProcess) watchLifecycle(ctx context.Context) {
	select {
	case <-ctx.Done():
		p.guard.Terminate(p.cmd, killGraceDelay, p.doneProc)
	case <-p.rootExited:
		// Root process is dead: close stdin so mid-turn Steer() cannot silently
		// write into a pipe held open only by an orphaned grandchild.
		if p.stdin != nil {
			_ = p.stdin.Close()
		}
		if waitOrTimeout(p.doneProc, ctx.Done(), rootExitDrainGrace, func() {
			p.guard.Terminate(p.cmd, killGraceDelay, p.doneProc)
		}) {
			return
		}
		p.guard.KillNow(p.cmd)
		if !waitOrTimeout(p.doneProc, nil, rootExitPipeCloseGrace, nil) {
			p.closeReadPipes()
		}
	case <-p.doneProc:
	}
}

func waitOrTimeout(done, cancel <-chan struct{}, d time.Duration, onCancel func()) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-done:
		return true
	case <-cancel:
		if onCancel != nil {
			onCancel()
		}
		return true
	case <-timer.C:
		return false
	}
}

func startManagedProcessWithStderr(
	ctx context.Context,
	binary string,
	args []string,
	cwd string,
	env []string,
	cleanup func(),
	onStderr func(chunk string),
) (*managedProcess, error) {
	if resolved, ok := ResolveCLIBinary(binary); ok {
		binary = resolved
	} else if _, err := exec.LookPath(binary); err != nil {
		if cleanup != nil {
			cleanup()
		}
		return nil, fmt.Errorf("CLI %q not found in PATH: %w", binary, err)
	}

	stdinR, stdinW, stdoutR, stdoutW, stderrR, stderrW, err := openManagedPipes()
	if err != nil {
		if cleanup != nil {
			cleanup()
		}
		return nil, err
	}

	// Pass *os.File pipes directly so cmd.Wait() waits solely on the root process
	// without closing parent read ends prematurely or blocking on stderr io.Copy
	// when an orphaned grandchild inherits stdio handles.
	// Retry transient Linux ETXTBSY when another goroutine forks while writing a script.
	var cmd *exec.Cmd
	var startErr error
	for attempt := range 5 {
		cmd = exec.Command(binary, args...) // catscoop:allow bounded retry for transient Linux ETXTBSY fork/exec race
		if cwd != "" {
			cmd.Dir = cwd
		}
		cmd.Env = WithAgyAutoUpdateDisabledIfAgy(binary, env)
		configureProcessGroup(cmd)
		cmd.Stdin, cmd.Stdout, cmd.Stderr = stdinR, stdoutW, stderrW
		startErr = cmd.Start()
		if !isTextFileBusy(startErr) || attempt == 4 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	_ = stdinR.Close()
	_ = stdoutW.Close()
	_ = stderrW.Close()
	if startErr != nil {
		_ = stdinW.Close()
		_ = stdoutR.Close()
		_ = stderrR.Close()
		if cleanup != nil {
			cleanup()
		}
		return nil, fmt.Errorf("start %s: %w", binary, startErr)
	}

	stderrTail := &tailBuffer{capBytes: stderrTailCap}
	var stderrDst io.Writer = stderrTail
	if onStderr != nil {
		stderrDst = io.MultiWriter(stderrTail, stderrCallbackWriter(onStderr))
	}
	stderrDone := make(chan struct{})
	go func() {
		defer close(stderrDone)
		_, _ = io.Copy(stderrDst, stderrR)
	}()

	guard := attachProcessGuard(cmd)
	p := &managedProcess{
		cmd:        cmd,
		guard:      guard,
		stdin:      stdinW,
		stdout:     stdoutR,
		stderrR:    stderrR,
		stderrTail: stderrTail,
		rootExited: make(chan struct{}),
		stderrDone: stderrDone,
		doneProc:   make(chan struct{}),
		cleanup:    cleanup,
	}

	go func() {
		p.waitErr = cmd.Wait()
		close(p.rootExited)
	}()
	go p.watchLifecycle(ctx)

	return p, nil
}

func (p *managedProcess) snapshotTree() {
	if p == nil {
		return
	}
	p.guard.SnapshotTree(p.cmd)
}

func (p *managedProcess) killNow() {
	if p == nil {
		return
	}
	p.guard.KillNow(p.cmd)
}

func (p *managedProcess) waitAndFinish() error {
	var err error
	if p.rootExited != nil {
		<-p.rootExited
		err = p.waitErr
	} else {
		err = p.cmd.Wait()
	}
	p.guard.Close()
	if p.stderrDone != nil && !waitOrTimeout(p.stderrDone, nil, rootExitPipeCloseGrace, nil) {
		p.closeReadPipes()
		<-p.stderrDone
	}
	p.closeReadPipes()
	if p.stdin != nil {
		_ = p.stdin.Close()
	}
	close(p.doneProc)
	if p.cleanup != nil {
		p.cleanup()
	}
	return err
}
