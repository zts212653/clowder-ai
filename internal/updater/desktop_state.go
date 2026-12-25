package updater

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	desktopStateFileName      = "desktop.json"
	keepBackendOnQuitFileName = "keep-backend-on-quit.json"
	keepBackendOnQuitMaxAge   = 90 * time.Second
)

// DesktopState records the active foreground clowder-desktop instance for a data directory
// so external updaters and CLI commands can target only that shell process without
// disturbing draining legacy predecessors or unrelated data directories.
type DesktopState struct {
	PID         int    `json:"pid"`
	DataPath    string `json:"dataPath"`
	Version     string `json:"version,omitempty"`
	StartedAt   string `json:"startedAt,omitempty"`
	ControlPort int    `json:"controlPort,omitempty"`
	QuitToken   string `json:"quitToken,omitempty"`
}

type keepBackendMarker struct {
	At time.Time `json:"at"`
}

// RestartDesktopOptions configures how RestartDesktopAppWithOptions stops and
// relaunches the desktop UI shell.
type RestartDesktopOptions struct {
	// DataPath scopes desktop liveness/stop/restart targeting to a single data directory.
	// When empty, falls back to legacy process-name-based behavior.
	DataPath string
	// KeepBackend marks the outgoing thin desktop shell's exit as a shell-only refresh
	// so it does not shut down the companion `clowder serve` backend (e.g. right after
	// hot handover or an already-completed backend restart).
	KeepBackend bool
	// RestartBackend runs after the outgoing shell exits (and keep-backend marker is
	// cleared) and before launching the replacement shell, preventing the old shell's
	// watchdog from racing for server.lock during slow backend restarts.
	RestartBackend func() error
}

var (
	desktopPIDAliveFn = handoff.IsProcessAlive
	desktopTermPIDFn  = termDesktopPIDOS
	desktopKillPIDFn  = killDesktopPIDOS
	desktopLockHeldFn = isDesktopLockHeldOS
)

// DesktopStatePath returns the path to desktop.json next to dataPath.
func DesktopStatePath(dataPath string) string {
	trimmed := strings.TrimSpace(dataPath)
	if trimmed == "" {
		return ""
	}
	abs, err := filepath.Abs(trimmed)
	if err == nil {
		trimmed = abs
	}
	return filepath.Join(filepath.Dir(trimmed), desktopStateFileName)
}

// WriteDesktopState atomically persists the active desktop shell's PID next to dataPath.
func WriteDesktopState(dataPath string, pid int, version string) error {
	return WriteDesktopStateWithControl(dataPath, pid, version, 0, "")
}

// WriteDesktopStateWithControl persists the active desktop shell's PID and scoped
// loopback quit endpoint (127.0.0.1:<controlPort>) next to dataPath (0600).
func WriteDesktopStateWithControl(dataPath string, pid int, version string, controlPort int, quitToken string) error {
	p := DesktopStatePath(dataPath)
	if p == "" || pid <= 0 {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	absData, err := filepath.Abs(strings.TrimSpace(dataPath))
	if err != nil {
		absData = strings.TrimSpace(dataPath)
	}
	raw, err := json.MarshalIndent(DesktopState{
		PID:         pid,
		DataPath:    absData,
		Version:     strings.TrimSpace(version),
		StartedAt:   time.Now().UTC().Format(time.RFC3339),
		ControlPort: controlPort,
		QuitToken:   strings.TrimSpace(quitToken),
	}, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	return procutil.WriteFileAtomic(p, raw, 0o600)
}

// ReadDesktopState reads desktop.json next to dataPath.
func ReadDesktopState(dataPath string) (*DesktopState, error) {
	p := DesktopStatePath(dataPath)
	if p == "" {
		return nil, os.ErrNotExist
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return nil, err
	}
	var st DesktopState
	if err := json.Unmarshal(raw, &st); err != nil {
		return nil, err
	}
	return &st, nil
}

// RemoveDesktopStateIfOwner removes desktop.json only when it is still owned by pid.
func RemoveDesktopStateIfOwner(dataPath string, pid int) {
	if pid <= 0 {
		return
	}
	st, err := ReadDesktopState(dataPath)
	if err != nil || st == nil || st.PID != pid {
		return
	}
	_ = procutil.Remove(DesktopStatePath(dataPath))
}

func keepBackendMarkerPath(dataDir string) string {
	dir := strings.TrimSpace(dataDir)
	if dir == "" {
		return ""
	}
	return filepath.Join(dir, keepBackendOnQuitFileName)
}

func isFreshKeepBackendMarker(raw []byte) bool {
	var m keepBackendMarker
	if err := json.Unmarshal(raw, &m); err != nil {
		return false
	}
	if m.At.IsZero() {
		return false
	}
	age := time.Since(m.At)
	return age <= keepBackendOnQuitMaxAge && age >= -time.Minute
}

// MarkKeepBackendOnQuit records a short-lived marker telling the outgoing thin desktop
// shell (and the companion server's /api/v1/local/shutdown guard) that the upcoming
// desktop exit is a shell-only refresh and must not shut down the running backend.
func MarkKeepBackendOnQuit(dataDir string) error {
	p := keepBackendMarkerPath(dataDir)
	if p == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	raw, err := json.Marshal(keepBackendMarker{At: time.Now().UTC()})
	if err != nil {
		return err
	}
	return procutil.WriteFileAtomic(p, raw, 0o600)
}

// IsKeepBackendOnQuitActive reports whether a fresh keep-backend-on-quit marker exists
// in dataDir without removing it.
func IsKeepBackendOnQuitActive(dataDir string) bool {
	p := keepBackendMarkerPath(dataDir)
	if p == "" {
		return false
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return false
	}
	return isFreshKeepBackendMarker(raw)
}

// TakeKeepBackendOnQuit atomically consumes any fresh keep-backend-on-quit marker in dataDir.
func TakeKeepBackendOnQuit(dataDir string) bool {
	p := keepBackendMarkerPath(dataDir)
	if p == "" {
		return false
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return false
	}
	_ = procutil.Remove(p)
	return isFreshKeepBackendMarker(raw)
}

// ClearKeepBackendOnQuit removes any keep-backend-on-quit marker in dataDir.
func ClearKeepBackendOnQuit(dataDir string) {
	if p := keepBackendMarkerPath(dataDir); p != "" {
		_ = procutil.Remove(p)
	}
}

func waitUntilCondition(cond func() bool, timeout time.Duration) bool {
	if cond() {
		return true
	}
	interval := desktopPollInterval
	if interval <= 0 {
		interval = 10 * time.Millisecond
	}
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		time.Sleep(interval)
		if cond() {
			return true
		}
	}
	return cond()
}

func readOwnedDesktopState(dataPath string) *DesktopState {
	st, err := ReadDesktopState(dataPath)
	if err != nil || st == nil || st.PID <= 0 {
		return nil
	}
	if strings.TrimSpace(st.DataPath) != "" && !procutil.SamePath(st.DataPath, dataPath) {
		return nil
	}
	return st
}

// IsDesktopRunningForData reports whether the active foreground desktop shell for
// dataPath is currently running, ignoring draining legacy predecessors or other data dirs.
func IsDesktopRunningForData(dataPath string) bool {
	trimmed := strings.TrimSpace(dataPath)
	if trimmed == "" {
		return IsDesktopRunning()
	}
	if st := readOwnedDesktopState(trimmed); st != nil {
		return desktopPIDAliveFn(st.PID)
	}
	if held, known := desktopLockHeldFn(trimmed); known {
		return held
	}
	return false
}

func requestDesktopGracefulQuit(st *DesktopState) bool {
	if st == nil || st.ControlPort <= 0 || st.ControlPort > 65535 {
		return false
	}
	token := strings.TrimSpace(st.QuitToken)
	if token == "" {
		return false
	}
	req, err := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d/system/quit", st.ControlPort), nil)
	if err != nil {
		return false
	}
	req.Header.Set("X-Clowder-Desktop-Token", token)
	client := &http.Client{
		Timeout:   2 * time.Second,
		Transport: &http.Transport{DisableKeepAlives: true},
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		return false
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1024))
	_ = resp.Body.Close()
	return resp.StatusCode >= 200 && resp.StatusCode < 300
}

func stopDesktopState(st *DesktopState) {
	if st == nil || st.PID <= 0 || !desktopPIDAliveFn(st.PID) {
		return
	}
	pid := st.PID
	if requestDesktopGracefulQuit(st) {
		if waitUntilCondition(func() bool { return !desktopPIDAliveFn(pid) }, desktopGracefulWait) {
			return
		}
	}
	if runtime.GOOS == "darwin" {
		desktopGracefulQuitFn()
		if waitUntilCondition(func() bool { return !desktopPIDAliveFn(pid) }, desktopGracefulWait) {
			return
		}
	}
	desktopTermPIDFn(pid)
	if waitUntilCondition(func() bool { return !desktopPIDAliveFn(pid) }, desktopTermWait) {
		return
	}
	desktopKillPIDFn(pid)
	_ = waitUntilCondition(func() bool { return !desktopPIDAliveFn(pid) }, desktopKillWait)
}

// StopRunningDesktopForData stops only the active foreground desktop shell associated
// with dataPath, never blindly killing draining legacy predecessors or other data dirs.
func StopRunningDesktopForData(dataPath string) {
	trimmed := strings.TrimSpace(dataPath)
	if trimmed == "" {
		StopRunningDesktop()
		return
	}
	if st := readOwnedDesktopState(trimmed); st != nil {
		stopDesktopState(st)
		return
	}
	if held, known := desktopLockHeldFn(trimmed); known && held {
		desktopGracefulQuitFn()
		_ = waitUntilCondition(func() bool {
			stillHeld, ok := desktopLockHeldFn(trimmed)
			return ok && !stillHeld
		}, desktopGracefulWait)
	}
}

func isReplacementDesktopRunning(dataPath string, oldPID int) bool {
	trimmed := strings.TrimSpace(dataPath)
	if trimmed == "" {
		return desktopRunningFn()
	}
	if st := readOwnedDesktopState(trimmed); st != nil && st.PID != oldPID && desktopPIDAliveFn(st.PID) {
		return true
	}
	if held, known := desktopLockHeldFn(trimmed); known {
		return held
	}
	if oldPID == 0 {
		return desktopRunningFn()
	}
	return false
}

// RestartDesktopAppWithOptions stops the targeted desktop shell (optionally preserving
// its managed backend via keep-backend-on-quit), optionally restarts the backend while
// the old shell is down, launches the installed desktop app, and verifies replacement.
func RestartDesktopAppWithOptions(install *DesktopInstall, opts RestartDesktopOptions) error {
	if install == nil {
		return errors.New("desktop install target is nil")
	}
	dataPath := strings.TrimSpace(opts.DataPath)
	dataDir := ""
	if dataPath != "" {
		if abs, err := filepath.Abs(dataPath); err == nil {
			dataPath = abs
		}
		dataDir = filepath.Dir(dataPath)
	}

	var prevState *DesktopState
	oldPID := 0
	if dataPath != "" {
		prevState = readOwnedDesktopState(dataPath)
		if prevState != nil {
			oldPID = prevState.PID
		}
	}

	if opts.KeepBackend && dataDir != "" {
		if err := MarkKeepBackendOnQuit(dataDir); err != nil {
			return err
		}
		defer ClearKeepBackendOnQuit(dataDir)
	}

	if prevState != nil {
		stopDesktopState(prevState)
	} else {
		StopRunningDesktopForData(dataPath)
	}

	// Clear the marker immediately after the outgoing shell has exited so backend
	// restart and future user Quit actions are not blocked by keep-backend-on-quit.
	if opts.KeepBackend && dataDir != "" {
		ClearKeepBackendOnQuit(dataDir)
	}
	if oldPID > 0 && desktopPIDAliveFn(oldPID) {
		return fmt.Errorf("旧桌面端进程未能退出 (pid=%d)", oldPID)
	}

	var backendErr error
	if opts.RestartBackend != nil {
		backendErr = opts.RestartBackend()
	}

	var launchArgs []string
	if dataPath != "" {
		launchArgs = []string{"--data", dataPath}
	}
	var lastErr error
	for attempt := 0; attempt < 2; attempt++ {
		if err := desktopLaunchFn(install, launchArgs...); err != nil {
			lastErr = err
			continue
		}
		if waitUntilCondition(func() bool { return isReplacementDesktopRunning(dataPath, oldPID) }, desktopStartWait) {
			return backendErr
		}
		lastErr = errors.New("桌面端进程未能保持运行")
	}
	return errors.Join(backendErr, lastErr)
}
