package updater

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

var (
	desktopRunningFn      = isDesktopRunningOS
	desktopGracefulQuitFn = gracefulQuitDesktopOS
	desktopTermFn         = termDesktopOS
	desktopKillFn         = killDesktopOS
	desktopLaunchFn       = launchDesktopAppOS
	desktopPollInterval   = 150 * time.Millisecond
	desktopGracefulWait   = 3 * time.Second
	desktopTermWait       = 3 * time.Second
	desktopKillWait       = 1500 * time.Millisecond
	desktopStartWait      = 5 * time.Second
)

// IsDesktopRunning reports whether a clowder-desktop process appears to be running.
func IsDesktopRunning() bool {
	return desktopRunningFn()
}

func isDesktopRunningOS() bool {
	switch runtime.GOOS {
	case "darwin", "linux":
		return exec.Command("pgrep", "-x", "clowder-desktop").Run() == nil
	case "windows":
		cmd := exec.Command("tasklist", "/FI", "IMAGENAME eq clowder-desktop.exe")
		procutil.HideWindow(cmd)
		out, err := cmd.Output()
		return err == nil && strings.Contains(strings.ToLower(string(out)), "clowder-desktop.exe")
	default:
		return false
	}
}

func gracefulQuitDesktopOS() {
	if runtime.GOOS == "darwin" {
		_ = exec.Command("osascript", "-e", `tell application "Clowder AI" to quit`).Run()
	}
}

func termDesktopOS() {
	switch runtime.GOOS {
	case "darwin", "linux":
		_ = exec.Command("pkill", "-TERM", "-x", "clowder-desktop").Run()
	case "windows":
		cmd := exec.Command("taskkill", "/IM", "clowder-desktop.exe")
		procutil.HideWindow(cmd)
		_ = cmd.Run()
	}
}

func killDesktopOS() {
	switch runtime.GOOS {
	case "darwin", "linux":
		_ = exec.Command("pkill", "-KILL", "-x", "clowder-desktop").Run()
	case "windows":
		cmd := exec.Command("taskkill", "/F", "/IM", "clowder-desktop.exe")
		procutil.HideWindow(cmd)
		_ = cmd.Run()
	}
}

// StopRunningDesktop stops any running clowder-desktop process and waits until it
// has fully exited (escalating from graceful quit -> SIGTERM -> SIGKILL) so a
// subsequent relaunch never races with the outgoing process's single-instance lock
// or macOS LaunchServices registration.
func StopRunningDesktop() {
	if !desktopRunningFn() {
		return
	}
	stopped := func() bool { return !desktopRunningFn() }
	desktopGracefulQuitFn()
	if waitUntilCondition(stopped, desktopGracefulWait) {
		return
	}
	desktopTermFn()
	if waitUntilCondition(stopped, desktopTermWait) {
		return
	}
	desktopKillFn()
	_ = waitUntilCondition(stopped, desktopKillWait)
}

// RestartDesktopApp stops any running thin desktop shell cleanly, launches the
// installed desktop app, and verifies that it actually came up (retrying once if
// the OS launcher swallowed the first open during process teardown).
func RestartDesktopApp(install *DesktopInstall) error {
	return RestartDesktopAppWithOptions(install, RestartDesktopOptions{})
}

// ScheduleDesktopRelaunch starts a detached helper that waits for the current
// desktop instance to exit and release its single-instance lock, then launches
// the updated desktop app.
func ScheduleDesktopRelaunch(install *DesktopInstall, delay time.Duration) error {
	if install == nil {
		return errors.New("desktop install target is nil")
	}
	sec := int(delay / time.Second)
	if sec < 1 {
		sec = 1
	}
	selfPID := os.Getpid()
	var cmd *exec.Cmd
	switch install.Kind {
	case DesktopKindMacApp:
		script := fmt.Sprintf("sleep %d; i=0; while kill -0 %d >/dev/null 2>&1 && [ $i -lt 40 ]; do sleep 0.25; i=$((i+1)); done; app=$1; shift; open -n -a \"$app\" --args \"$@\"", sec, selfPID)
		cmd = exec.Command("/bin/sh", append([]string{"-c", script, "relaunch", install.Path}, os.Args[1:]...)...)
	case DesktopKindWinDir:
		_ = EnsureWindowsInstallIntegrity(install.Path, install.CLIBinPath)
		backupPath := LatestRetiredWindowsBinary(install.Path)
		script := WindowsRelaunchScriptWithArgs(selfPID, sec, install.Path, backupPath, os.Args[1:])
		cmd = exec.Command(resolveWindowsPowerShell(), "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script)
		procutil.HideWindow(cmd)
	default:
		script := fmt.Sprintf("sleep %d; i=0; while kill -0 %d >/dev/null 2>&1 && [ $i -lt 40 ]; do sleep 0.25; i=$((i+1)); done; \"$@\" >/dev/null 2>&1 &", sec, selfPID)
		cmd = exec.Command("/bin/sh", append([]string{"-c", script, "relaunch", install.Path}, os.Args[1:]...)...)
	}
	cmd.Env = procutil.CleanDaemonEnv(os.Environ())
	if err := cmd.Start(); err != nil {
		return err
	}
	_ = cmd.Process.Release()
	return nil
}

func resolveWindowsPowerShell() string {
	if sysRoot := strings.TrimSpace(os.Getenv("SystemRoot")); sysRoot != "" {
		candidate := filepath.Join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
		if fi, err := os.Stat(candidate); err == nil && !fi.IsDir() {
			return candidate
		}
	}
	if p, err := exec.LookPath("powershell.exe"); err == nil && p != "" {
		return p
	}
	return "powershell"
}

// WindowsRelaunchScriptWithArgs builds a PowerShell script that waits for the
// outgoing desktop PID to exit before launching the updated binary, with optional
// backup rollback and extra launch arguments.
func WindowsRelaunchScriptWithArgs(pid, delaySec int, exePath, backupPath string, args []string) string {
	escapedExe := strings.ReplaceAll(exePath, "'", "''")
	workDir := ""
	if idx := strings.LastIndexAny(exePath, `/\`); idx >= 0 {
		workDir = exePath[:idx]
	}
	launchCmd := fmt.Sprintf("Start-Process -FilePath '%s'", escapedExe)
	if workDir != "" {
		escapedDir := strings.ReplaceAll(workDir, "'", "''")
		launchCmd = fmt.Sprintf("Start-Process -FilePath '%s' -WorkingDirectory '%s'", escapedExe, escapedDir)
	}
	if len(args) > 0 {
		launchCmd += " -ArgumentList '" + strings.ReplaceAll(windowsArgs(args), "'", "''") + "'"
	}
	base := fmt.Sprintf(
		"Start-Sleep -Seconds %d; for ($i=0; $i -lt 120; $i++) { if (-not (Get-Process -Id %d -ErrorAction SilentlyContinue)) { break }; Start-Sleep -Milliseconds 250 }; Start-Sleep -Milliseconds 300; ",
		delaySec, pid,
	)
	if strings.TrimSpace(backupPath) == "" {
		return base + launchCmd
	}
	escapedBackup := strings.ReplaceAll(backupPath, "'", "''")
	return base + fmt.Sprintf(
		"$p = $null; try { $p = %s -PassThru } catch { $p = $null }; Start-Sleep -Seconds 3; if ((-not $p -or $p.HasExited) -and (Test-Path -LiteralPath '%s')) { try { Move-Item -LiteralPath '%s' -Destination '%s' -Force; %s } catch {} }",
		launchCmd, escapedBackup, escapedBackup, escapedExe, launchCmd,
	)
}

// LaunchDesktopApp immediately launches the installed desktop application.
func LaunchDesktopApp(install *DesktopInstall) error {
	if install == nil {
		return errors.New("desktop install target is nil")
	}
	return desktopLaunchFn(install)
}

func launchDesktopAppOS(install *DesktopInstall, args ...string) error {
	switch install.Kind {
	case DesktopKindMacApp:
		// Use -n so macOS always launches the freshly updated app bundle instead of
		// routing the open request to a hidden draining legacy instance sharing the bundle ID.
		cmdArgs := []string{"-n", "-a", install.Path}
		if len(args) > 0 {
			cmdArgs = append(cmdArgs, "--args")
			cmdArgs = append(cmdArgs, args...)
		}
		cmd := exec.Command("open", cmdArgs...)
		cmd.Env = procutil.CleanDaemonEnv(os.Environ())
		out, err := cmd.CombinedOutput()
		if err != nil {
			msg := strings.TrimSpace(string(out))
			if msg != "" {
				return fmt.Errorf("open -n -a %q: %w (%s)", install.Path, err, msg)
			}
			return fmt.Errorf("open -n -a %q: %w", install.Path, err)
		}
		return nil
	case DesktopKindWinDir:
		_ = EnsureWindowsInstallIntegrity(install.Path, install.CLIBinPath)
		cmd := exec.Command(install.Path, args...)
		cmd.Dir = filepath.Dir(install.Path)
		cmd.Env = procutil.CleanDaemonEnv(os.Environ())
		if err := cmd.Start(); err != nil {
			return err
		}
		_ = cmd.Process.Release()
		return nil
	default:
		cmd := exec.Command(install.Path, args...)
		cmd.Env = procutil.CleanDaemonEnv(os.Environ())
		return cmd.Start()
	}
}
