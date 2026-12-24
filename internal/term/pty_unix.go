//go:build !windows

package term

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/creack/pty"
)

type unixPTY struct {
	cmd       *exec.Cmd
	ptmx      *os.File
	closeOnce sync.Once
	waitOnce  sync.Once
	waitCode  int
	waitErr   error
}

func resolveShellUnix() (string, []string) {
	candidates := []string{strings.TrimSpace(os.Getenv("SHELL")), "/bin/zsh", "/bin/bash", "/bin/sh"}
	for _, sh := range candidates {
		if sh == "" {
			continue
		}
		if st, err := os.Stat(sh); err == nil && !st.IsDir() {
			base := filepath.Base(sh)
			if base == "zsh" || base == "bash" {
				return sh, []string{"-l"}
			}
			return sh, nil
		}
	}
	return "/bin/sh", nil
}

func buildUnixEnv() []string {
	raw := os.Environ()
	out := make([]string, 0, len(raw)+3)
	hasLang := false
	for _, kv := range raw {
		if strings.HasPrefix(kv, "TERM=") || strings.HasPrefix(kv, "COLORTERM=") {
			continue
		}
		if strings.HasPrefix(kv, "LANG=") {
			hasLang = true
		}
		out = append(out, kv)
	}
	out = append(out, "TERM=xterm-256color", "COLORTERM=truecolor")
	if !hasLang {
		out = append(out, "LANG=en_US.UTF-8")
	}
	return out
}

func startPTY(cwd string, cols, rows int) (ptyProcess, string, error) {
	shell, args := resolveShellUnix()
	cmd := exec.Command(shell, args...)
	cmd.Dir = cwd
	cmd.Env = buildUnixEnv()

	ptmx, err := pty.StartWithSize(cmd, &pty.Winsize{
		Cols: uint16(cols),
		Rows: uint16(rows),
	})
	if err != nil {
		return nil, "", err
	}
	return &unixPTY{cmd: cmd, ptmx: ptmx}, filepath.Base(shell), nil
}

func (u *unixPTY) Read(p []byte) (int, error) {
	return u.ptmx.Read(p)
}

func (u *unixPTY) Write(p []byte) (int, error) {
	return u.ptmx.Write(p)
}

func (u *unixPTY) Resize(cols, rows int) error {
	return pty.Setsize(u.ptmx, &pty.Winsize{
		Cols: uint16(cols),
		Rows: uint16(rows),
	})
}

func (u *unixPTY) Wait() (int, error) {
	u.waitOnce.Do(func() {
		err := u.cmd.Wait()
		if err == nil {
			u.waitCode = 0
			return
		}
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			u.waitCode = exitErr.ExitCode()
			return
		}
		u.waitCode = -1
		u.waitErr = err
	})
	return u.waitCode, u.waitErr
}

func (u *unixPTY) Close() error {
	var closeErr error
	u.closeOnce.Do(func() {
		if u.cmd.Process != nil {
			pid := u.cmd.Process.Pid
			_ = syscall.Kill(-pid, syscall.SIGHUP)
			_ = syscall.Kill(-pid, syscall.SIGTERM)
			done := make(chan struct{})
			go func() {
				_, _ = u.Wait()
				close(done)
			}()
			select {
			case <-done:
			case <-time.After(1500 * time.Millisecond):
				_ = syscall.Kill(-pid, syscall.SIGKILL)
				<-done
			}
		}
		closeErr = u.ptmx.Close()
	})
	return closeErr
}
