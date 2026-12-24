package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/localserver"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/updater"
)

const defaultListenAddr = localserver.DefaultListenAddr

var stopServerProcessFn = stopServerProcess

func clearPlannedRestartBestEffort(addr string) {
	if strings.TrimSpace(addr) == "" {
		return
	}
	clearCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	_ = localserver.ClearPlannedRestart(clearCtx, addr)
	cancel()
}

type serverState = localserver.State
type healthSnapshot = localserver.HealthSnapshot

func serverStatePath(dataPath string) string { return localserver.StatePath(dataPath) }
func serverLogPath(dataPath string) string   { return localserver.LogPath(dataPath) }
func readServerState(dataPath string) (*serverState, error) {
	return localserver.ReadState(dataPath)
}
func queryServerHealth(addr string) (healthSnapshot, bool) {
	return localserver.QueryHealth(addr)
}
func resolveExecutablePath() (string, error) {
	return localserver.ResolveExecutablePath()
}

func queryWorkingTopics(addr string) ([]string, error) {
	if strings.TrimSpace(addr) == "" {
		return nil, nil
	}
	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Get(normalizeLoopbackURL(addr) + "/api/v1/topics")
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("topics HTTP %d", resp.StatusCode)
	}
	var body struct {
		Topics []struct {
			Title  string `json:"title"`
			Status string `json:"status"`
		} `json:"topics"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&body); err != nil {
		return nil, err
	}
	var working []string
	for _, t := range body.Topics {
		if t.Status == "working" {
			title := strings.TrimSpace(t.Title)
			if title == "" {
				title = "未命名话题"
			}
			working = append(working, title)
		}
	}
	return working, nil
}

func checkWorkingGuard(addr string, force bool) error {
	if force {
		return nil
	}
	working, err := queryWorkingTopics(addr)
	if err != nil || len(working) == 0 {
		return nil
	}
	return fmt.Errorf(
		"当前有 %d 个话题正在干活中（%s），为避免中断 Agent 暂未停止；请等空闲后重试，或加 --force 强制执行",
		len(working),
		strings.Join(working, "、"),
	)
}

func waitForHealthy(addr string, timeout time.Duration) (healthSnapshot, bool) {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if h, ok := queryServerHealth(addr); ok {
			return h, true
		}
		time.Sleep(120 * time.Millisecond)
	}
	return healthSnapshot{}, false
}

// waitForStartedServer waits for the specific child process to publish server.json
// and answer health on that actual address, never probing an old listener.
func waitForStartedServer(dataPath string, pid int, timeout time.Duration) (*serverState, bool) {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if st, err := readServerState(dataPath); err == nil && st.PID == pid && strings.TrimSpace(st.Addr) != "" {
			if _, ok := queryServerHealth(st.Addr); ok {
				return st, true
			}
		}
		if !isProcessAlive(pid) {
			return nil, false
		}
		time.Sleep(120 * time.Millisecond)
	}
	return nil, false
}

func waitForProcessExit(pid int, timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if !isProcessAlive(pid) {
			return true
		}
		time.Sleep(100 * time.Millisecond)
	}
	return !isProcessAlive(pid)
}

func startDetachedServer(exePath, addr, dataPath string, out io.Writer) error {
	return startDetachedServerWithOptions(exePath, addr, dataPath, false, out)
}

func detachedServeArgs(addr, absData string, managedByDesktop bool) []string {
	args := []string{"serve", "--addr", addr, "--data", absData}
	if managedByDesktop {
		args = append(args, "--managed-by-desktop")
	}
	return args
}

func startDetachedServerWithOptions(exePath, addr, dataPath string, managedByDesktop bool, out io.Writer) error {
	absData, err := filepath.Abs(dataPath)
	if err != nil {
		return err
	}
	logPath := serverLogPath(absData)
	if err := os.MkdirAll(filepath.Dir(logPath), 0o755); err != nil {
		return fmt.Errorf("create data dir: %w", err)
	}
	logFile, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return fmt.Errorf("open log file: %w", err)
	}
	defer logFile.Close()

	cmd := exec.Command(exePath, detachedServeArgs(addr, absData, managedByDesktop)...)
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	cmd.Stdin = nil
	configureDetachedServer(cmd)

	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start server process: %w", err)
	}
	pid := cmd.Process.Pid
	_ = cmd.Process.Release()

	st, ok := waitForStartedServer(absData, pid, 8*time.Second)
	if !ok {
		return fmt.Errorf("服务启动超时（pid=%d），请查看日志：%s", pid, logPath)
	}
	fmt.Fprintf(out, "Clowder AI 已在后台启动 (pid=%d, %s)\n", pid, normalizeLoopbackURL(st.Addr))
	fmt.Fprintf(out, "日志：%s\n", logPath)
	return nil
}

func stopRunningServer(dataPath string, force bool, out io.Writer) (prevAddr string, wasRunning bool, err error) {
	return stopRunningServerWithOptions(dataPath, force, "", out)
}

func stopRunningServerWithOptions(dataPath string, force bool, plannedRestartReason string, out io.Writer) (prevAddr string, wasRunning bool, err error) {
	st, readErr := readServerState(dataPath)
	if readErr != nil {
		return "", false, nil
	}
	prevAddr = st.Addr
	if !isProcessAlive(st.PID) {
		_ = procutil.Remove(serverStatePath(dataPath))
		return prevAddr, false, nil
	}
	if err := checkWorkingGuard(st.Addr, force); err != nil {
		return prevAddr, true, err
	}
	plannedPreparedAddr := ""
	if strings.TrimSpace(plannedRestartReason) != "" && strings.TrimSpace(st.Addr) != "" {
		plannedPreparedAddr = st.Addr
		prepCtx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
		if res, prepErr := localserver.RequestPlannedRestart(prepCtx, st.Addr, server.PlannedRestartRequest{
			Reason:       plannedRestartReason,
			CancelActive: true,
		}); prepErr == nil && res.CapturedTurns > 0 && out != nil {
			fmt.Fprintf(out, "已安全保存 %d 个运行中回合，重启后将自动续接\n", res.CapturedTurns)
		}
		cancel()
	}

	if err := stopServerProcessFn(st.PID, force); err != nil {
		clearPlannedRestartBestEffort(plannedPreparedAddr)
		return prevAddr, true, err
	}
	_ = procutil.Remove(serverStatePath(dataPath))
	if out != nil {
		fmt.Fprintf(out, "已停止 Clowder AI (pid=%d)\n", st.PID)
	}
	return prevAddr, true, nil
}

func runStartCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("start", flag.ContinueOnError)
	fs.SetOutput(out)
	addr := fs.String("addr", defaultListenAddr, "HTTP listen address")
	dataPath := fs.String("data", defaultDB, "SQLite database path")
	autostart := fs.Bool("autostart", false, "Install and start OS autostart service (launchd / systemd)")
	if err := fs.Parse(args); err != nil {
		return err
	}

	absData, err := filepath.Abs(*dataPath)
	if err != nil {
		return err
	}

	if *autostart {
		return installOSService(*addr, absData, out)
	}

	// If OS autostart service is already configured for default/matching data dir, start via OS manager.
	if svc, ok := detectInstalledOSService(); ok && sameCleanPath(svc.DataPath, absData) {
		if st, err := readServerState(absData); err == nil && isProcessAlive(st.PID) {
			if _, healthy := queryServerHealth(st.Addr); healthy {
				fmt.Fprintf(out, "Clowder AI 已在运行中 (pid=%d, %s，开机自启托管)\n", st.PID, normalizeLoopbackURL(st.Addr))
				return nil
			}
		}
		return startOSService(svc, out)
	}

	if st, err := readServerState(absData); err == nil && isProcessAlive(st.PID) {
		if _, healthy := queryServerHealth(st.Addr); healthy {
			fmt.Fprintf(out, "Clowder AI 已在运行中 (pid=%d, %s)\n", st.PID, normalizeLoopbackURL(st.Addr))
			return nil
		}
	}

	exe, err := resolveExecutablePath()
	if err != nil {
		return err
	}
	return startDetachedServer(exe, *addr, absData, out)
}

func runStopCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("stop", flag.ContinueOnError)
	fs.SetOutput(out)
	dataPath := fs.String("data", defaultDB, "SQLite database path")
	force := fs.Bool("force", false, "Force stop even if topics are currently working")
	if err := fs.Parse(args); err != nil {
		return err
	}
	absData, err := filepath.Abs(*dataPath)
	if err != nil {
		return err
	}

	if svc, ok := detectInstalledOSService(); ok && sameCleanPath(svc.DataPath, absData) {
		if st, err := readServerState(absData); err == nil && isProcessAlive(st.PID) {
			if err := checkWorkingGuard(st.Addr, *force); err != nil {
				return err
			}
		}
		return stopOSService(svc, out)
	}

	_, wasRunning, err := stopRunningServer(absData, *force, out)
	if err != nil {
		return err
	}
	if !wasRunning {
		fmt.Fprintln(out, "Clowder AI 当前未在运行")
	}
	return nil
}

func runRestartCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("restart", flag.ContinueOnError)
	fs.SetOutput(out)
	addr := fs.String("addr", "", "HTTP listen address (defaults to previous addr or 127.0.0.1:3030)")
	dataPath := fs.String("data", defaultDB, "SQLite database path")
	force := fs.Bool("force", false, "Force cold restart even if topics are currently working")
	cold := fs.Bool("cold", false, "Use cold stop+start instead of zero-downtime hot handover")
	waitIdle := fs.Bool("wait-idle", false, "Wait until all working topics become idle, then restart cleanly")
	verifyBackup := fs.String("verify-backup", "", "Optional backup binary (.prev) for automatic rollback if post-restart health check fails")
	restartDesktopPath := fs.String("restart-desktop", "", "Optional desktop install path to refresh after restart")
	if err := fs.Parse(args); err != nil {
		return err
	}
	explicitData := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "data" {
			explicitData = true
		}
	})
	absData, err := filepath.Abs(*dataPath)
	if err != nil {
		return err
	}

	if *waitIdle {
		waitForIdleBeforeRestart(absData, strings.TrimSpace(*addr), out)
	}

	// Default on Unix: try zero-downtime hot handover first whenever the listen address is unchanged.
	if !*cold && handoff.Supported() {
		if tryRestartHotHandover(absData, strings.TrimSpace(*addr), explicitData, out) {
			return nil
		}
	}

	if svc, ok := detectInstalledOSService(); ok && sameCleanPath(svc.DataPath, absData) {
		if err := restartManagedOSService(svc, absData, strings.TrimSpace(*addr), *force || *waitIdle, out); err != nil {
			return err
		}
		targetAddr := strings.TrimSpace(*addr)
		if targetAddr == "" {
			targetAddr = svc.Addr
		}
		return finalizeRestartPostChecks(targetAddr, absData, strings.TrimSpace(*verifyBackup), strings.TrimSpace(*restartDesktopPath), out)
	}

	// If desktop owns the embedded server and --restart-desktop was requested (Windows idle watcher),
	// relaunching the desktop binary cleanly stops the embedded backend and brings up the new build.
	if dp := strings.TrimSpace(*restartDesktopPath); dp != "" {
		if inst, ok := updater.DetectDesktopInstall(dp); ok && updater.IsDesktopRunningForData(absData) {
			plannedPreparedAddr := ""
			if st, readErr := readServerState(absData); readErr == nil && isProcessAlive(st.PID) && strings.TrimSpace(st.Addr) != "" {
				plannedPreparedAddr = st.Addr
				prepCtx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
				_, _ = localserver.RequestPlannedRestart(prepCtx, st.Addr, server.PlannedRestartRequest{
					Reason:       "clowder idle restart",
					CancelActive: false,
				})
				cancel()
			}
			_ = updater.MarkQuietRestart(filepath.Dir(absData), false)
			if err := updater.RestartDesktopAppWithOptions(inst, updater.RestartDesktopOptions{
				DataPath:    absData,
				KeepBackend: false,
			}); err != nil {
				clearPlannedRestartBestEffort(plannedPreparedAddr)
				return fmt.Errorf("重启桌面版失败: %w", err)
			}
			return nil
		}
	}

	prevManaged := false
	if prevState, readErr := readServerState(absData); readErr == nil && prevState != nil {
		prevManaged = prevState.ManagedByDesktop
	}
	prevAddr, _, err := stopRunningServerWithOptions(absData, *force || *waitIdle, "clowder restart", out)
	if err != nil {
		return err
	}
	targetAddr := strings.TrimSpace(*addr)
	if targetAddr == "" {
		if prevAddr != "" {
			targetAddr = prevAddr
		} else {
			targetAddr = defaultListenAddr
		}
	}
	exe, err := resolveExecutablePath()
	if err != nil {
		return err
	}
	if err := startDetachedServerWithOptions(exe, targetAddr, absData, prevManaged, out); err != nil {
		return err
	}
	return finalizeRestartPostChecks(targetAddr, absData, strings.TrimSpace(*verifyBackup), strings.TrimSpace(*restartDesktopPath), out)
}

func waitForIdleBeforeRestart(absData, explicitAddr string, out io.Writer) {
	addr := explicitAddr
	if addr == "" {
		if st, err := readServerState(absData); err == nil && isProcessAlive(st.PID) && strings.TrimSpace(st.Addr) != "" {
			addr = st.Addr
		} else {
			addr = defaultListenAddr
		}
	}
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	idleCount := 0
	for range ticker.C {
		if st, err := readServerState(absData); err == nil {
			if !isProcessAlive(st.PID) {
				return
			}
			if strings.TrimSpace(st.Addr) != "" {
				addr = st.Addr
			}
		}
		working, err := updater.QueryWorkingTopics(addr)
		if err != nil {
			idleCount++
		} else if len(working) > 0 {
			idleCount = 0
			continue
		} else {
			idleCount++
		}
		if idleCount >= 2 {
			if out != nil {
				fmt.Fprintln(out, "所有话题已空闲，开始执行自动重启…")
			}
			return
		}
	}
}

func finalizeRestartPostChecks(addr, absData, verifyBackup, restartDesktopPath string, out io.Writer) error {
	if verifyBackup != "" {
		exe, _ := resolveExecutablePath()
		if perr := probeUpdatedServerHealth(addr, postUpdateProbeTimeout); perr != nil {
			if out != nil {
				fmt.Fprintf(out, "警告：新版本健康检查未通过（%v），正在自动回滚至上一版本...\n", perr)
			}
			if rerr := rollbackUpdatedBinary(exe, verifyBackup, addr, absData, false, out); rerr != nil {
				return fmt.Errorf("新版本健康检查失败（%v），且自动回滚失败: %w", perr, rerr)
			}
			return fmt.Errorf("新版本健康检查失败，已自动回滚到上一版本: %w", perr)
		}
	}
	if restartDesktopPath != "" {
		if inst, ok := updater.DetectDesktopInstall(restartDesktopPath); ok && updater.IsDesktopRunningForData(absData) {
			if out != nil {
				fmt.Fprintf(out, "正在重启桌面版（%s）...\n", inst.Path)
			}
			if err := updater.RestartDesktopAppWithOptions(inst, updater.RestartDesktopOptions{
				DataPath:    absData,
				KeepBackend: true,
			}); err != nil && out != nil {
				fmt.Fprintf(out, "警告：桌面版自动拉起失败（请手动重新打开）: %v\n", err)
			}
		}
	}
	return nil
}

func tryRestartHotHandover(absData, wantAddr string, explicitData bool, out io.Writer) bool {
	handoverAddr := ""
	if st, readErr := readServerState(absData); readErr == nil && isProcessAlive(st.PID) && strings.TrimSpace(st.Addr) != "" {
		if wantAddr == "" || wantAddr == st.Addr {
			handoverAddr = st.Addr
		}
	} else if !explicitData && wantAddr == "" {
		if envURL := strings.TrimSpace(os.Getenv("CLOWDER_API_URL")); envURL != "" {
			if _, ok := queryServerHealth(envURL); ok {
				handoverAddr = envURL
			}
		}
	}
	if handoverAddr == "" {
		return false
	}
	exe, _ := resolveExecutablePath()
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	res, hoErr := localserver.RequestHandover(ctx, handoverAddr, server.HandoverRequest{ExePath: exe, Reason: "clowder restart"})
	cancel()
	if hoErr == nil {
		printHandoverSummary(out, res)
		return true
	}
	if !errors.Is(hoErr, localserver.ErrHandoverNotSupported) {
		fmt.Fprintf(out, "提示：热交接未成功（%v），回退到常规重启…\n", hoErr)
	}
	return false
}

func restartManagedOSService(svc installedOSService, absData, wantAddr string, force bool, out io.Writer) error {
	targetAddr := svc.Addr
	if targetAddr == "" {
		targetAddr = defaultListenAddr
	}
	plannedPreparedAddr := ""
	if st, err := readServerState(absData); err == nil && isProcessAlive(st.PID) {
		if err := checkWorkingGuard(st.Addr, force); err != nil {
			return err
		}
		targetAddr = st.Addr
		if strings.TrimSpace(st.Addr) != "" {
			plannedPreparedAddr = st.Addr
			prepCtx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			if res, prepErr := localserver.RequestPlannedRestart(prepCtx, st.Addr, server.PlannedRestartRequest{
				Reason: "clowder restart", CancelActive: true,
			}); prepErr == nil && res.CapturedTurns > 0 && out != nil {
				fmt.Fprintf(out, "已安全保存 %d 个运行中回合，重启后将自动续接\n", res.CapturedTurns)
			}
			cancel()
		}
	}
	var err error
	if wantAddr != "" && wantAddr != svc.Addr {
		err = installOSService(wantAddr, absData, out)
	} else {
		err = restartOSService(svc, targetAddr, out)
	}
	if err != nil {
		clearPlannedRestartBestEffort(plannedPreparedAddr)
	}
	return err
}

func runStatusCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("status", flag.ContinueOnError)
	fs.SetOutput(out)
	dataPath := fs.String("data", defaultDB, "SQLite database path")
	if err := fs.Parse(args); err != nil {
		return err
	}
	absData, err := filepath.Abs(*dataPath)
	if err != nil {
		return err
	}

	st, stateErr := readServerState(absData)
	svc, svcInstalled := detectInstalledOSService()
	svcMatches := svcInstalled && sameCleanPath(svc.DataPath, absData)

	running := false
	var h healthSnapshot
	if stateErr == nil && isProcessAlive(st.PID) {
		var ok bool
		h, ok = queryServerHealth(st.Addr)
		running = ok || isProcessAlive(st.PID)
	}

	if running {
		fmt.Fprintf(out, "状态：运行中 (pid=%d)\n", st.PID)
		fmt.Fprintf(out, "地址：%s\n", normalizeLoopbackURL(st.Addr))
		runningVer := h.Version
		if runningVer == "" {
			runningVer = st.Version
		}
		if runningVer == "" {
			runningVer = "unknown"
		}
		if runningVer != version {
			fmt.Fprintf(out, "版本：运行中 %s / 磁盘二进制 %s（可执行 clowder restart 生效）\n", runningVer, version)
		} else {
			fmt.Fprintf(out, "版本：%s\n", runningVer)
		}
		if working, err := queryWorkingTopics(st.Addr); err == nil {
			if len(working) > 0 {
				fmt.Fprintf(out, "干活中：%d 个话题（%s）\n", len(working), strings.Join(working, "、"))
			} else {
				fmt.Fprintln(out, "干活中：0（空闲，可安全重启/更新）")
			}
		}
	} else {
		fmt.Fprintln(out, "状态：未运行")
		fmt.Fprintf(out, "版本：%s\n", version)
	}

	if svcMatches {
		fmt.Fprintf(out, "开机自启：已安装（%s）\n", svc.Manager)
	} else {
		fmt.Fprintln(out, "开机自启：未安装（可用 clowder service install 开启）")
	}
	fmt.Fprintf(out, "数据：%s\n", absData)
	fmt.Fprintf(out, "日志：%s\n", serverLogPath(absData))
	return nil
}

func runLogsCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("logs", flag.ContinueOnError)
	fs.SetOutput(out)
	dataPath := fs.String("data", defaultDB, "SQLite database path")
	lines := fs.Int("n", 80, "Number of recent log lines to show")
	follow := fs.Bool("f", false, "Follow log output (rotation-aware)")
	level := fs.String("level", "", "Minimum log level filter: debug, info, warn, error")
	grep := fs.String("grep", "", "Case-insensitive substring filter")
	if err := fs.Parse(args); err != nil {
		return err
	}
	absData, err := filepath.Abs(*dataPath)
	if err != nil {
		return err
	}
	logPath := serverLogPath(absData)
	filter := logLineFilter{
		minLevel: parseOptionalLogLevel(*level),
		hasLevel: strings.TrimSpace(*level) != "",
		grepLow:  strings.ToLower(strings.TrimSpace(*grep)),
	}
	f, err := os.Open(logPath)
	if err != nil {
		if os.IsNotExist(err) {
			fmt.Fprintf(out, "暂无日志文件：%s\n", logPath)
			return nil
		}
		return err
	}
	defer func() {
		if f != nil {
			_ = f.Close()
		}
	}()

	if err := printLastLinesFiltered(f, *lines, filter, out); err != nil {
		return err
	}
	if !*follow {
		return nil
	}

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	defer signal.Stop(sigCh)

	curInfo, _ := f.Stat()
	offset, _ := f.Seek(0, io.SeekCurrent)
	var pending string
	buf := make([]byte, 8192)
	for {
		n, readErr := f.Read(buf)
		if n > 0 {
			offset += int64(n)
			pending = flushFilteredChunk(pending+string(buf[:n]), filter, out)
		}
		if readErr != nil && !errors.Is(readErr, io.EOF) {
			return readErr
		}
		if n == 0 {
			if diskInfo, statErr := os.Stat(logPath); statErr == nil {
				rotated := (curInfo != nil && !os.SameFile(curInfo, diskInfo)) || diskInfo.Size() < offset
				if rotated {
					if nextF, openErr := os.Open(logPath); openErr == nil {
						_ = f.Close()
						f = nextF
						curInfo, _ = f.Stat()
						offset = 0
						pending = ""
						continue
					}
				}
			}
		}
		select {
		case <-sigCh:
			return nil
		case <-time.After(250 * time.Millisecond):
		}
	}
}

type logLineFilter struct {
	hasLevel bool
	minLevel applog.Level
	grepLow  string
}

func parseOptionalLogLevel(raw string) applog.Level {
	if strings.TrimSpace(raw) == "" {
		return applog.LevelDebug
	}
	return applog.ParseLevel(raw)
}

func (lf logLineFilter) matches(line string) bool {
	if lf.hasLevel {
		lv, ok := extractLineLevel(line)
		if !ok || lv < lf.minLevel {
			return false
		}
	}
	if lf.grepLow != "" && !strings.Contains(strings.ToLower(line), lf.grepLow) {
		return false
	}
	return true
}

func extractLineLevel(line string) (applog.Level, bool) {
	// Structured applog format: "2006-01-02 15:04:05.000 INF [comp] ..."
	if len(line) >= 28 && line[23] == ' ' && line[27] == ' ' {
		switch line[24:27] {
		case "DBG":
			return applog.LevelDebug, true
		case "INF":
			return applog.LevelInfo, true
		case "WRN":
			return applog.LevelWarn, true
		case "ERR":
			return applog.LevelError, true
		}
	}
	// Legacy lines fallback
	lower := strings.ToLower(line)
	switch {
	case strings.Contains(lower, "client error") || strings.Contains(lower, " err "):
		return applog.LevelError, true
	case strings.Contains(lower, "warn:"):
		return applog.LevelWarn, true
	default:
		return applog.LevelInfo, true
	}
}

func flushFilteredChunk(chunk string, filter logLineFilter, out io.Writer) string {
	for {
		idx := strings.IndexByte(chunk, '\n')
		if idx < 0 {
			return chunk
		}
		line := strings.TrimRight(chunk[:idx], "\r")
		chunk = chunk[idx+1:]
		if filter.matches(line) {
			_, _ = fmt.Fprintln(out, line)
		}
	}
}

func printLastLinesFiltered(r io.Reader, limit int, filter logLineFilter, out io.Writer) error {
	if limit <= 0 {
		limit = 80
	}
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	ring := make([]string, 0, limit)
	for scanner.Scan() {
		line := scanner.Text()
		if !filter.matches(line) {
			continue
		}
		if len(ring) < limit {
			ring = append(ring, line)
		} else {
			copy(ring, ring[1:])
			ring[len(ring)-1] = line
		}
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	for _, line := range ring {
		if _, err := fmt.Fprintln(out, line); err != nil {
			return err
		}
	}
	return nil
}

func sameCleanPath(a, b string) bool {
	if strings.TrimSpace(a) == "" || strings.TrimSpace(b) == "" {
		return false
	}
	aa, err1 := filepath.Abs(a)
	bb, err2 := filepath.Abs(b)
	if err1 != nil {
		aa = filepath.Clean(a)
	}
	if err2 != nil {
		bb = filepath.Clean(b)
	}
	if runtime.GOOS == "windows" {
		return strings.EqualFold(aa, bb)
	}
	return aa == bb
}
