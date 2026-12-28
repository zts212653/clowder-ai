package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/localserver"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/updater"
)

func runReloadCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("reload", flag.ContinueOnError)
	fs.SetOutput(out)
	addrFlag := fs.String("addr", "", "Target server URL/address (auto-detected from CLOWDER_API_URL or server.json)")
	dataPath := fs.String("data", defaultDB, "SQLite database path")
	build := fs.Bool("build", false, "Build and replace binary from local source before hot reload")
	sourceDir := fs.String("source-dir", "", "Path to local clowder-ai source repository (implies --build)")
	noDesktop := fs.Bool("no-desktop", false, "Skip rebuilding/relaunching attached desktop shell")
	desktopPath := fs.String("desktop-path", "", "Optional desktop app install path (auto-detected if empty)")
	timeout := fs.Duration("timeout", 45*time.Second, "Timeout waiting for successor handover")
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

	var desktopInst *updater.DesktopInstall
	var desktopWasRunning bool
	if !*noDesktop {
		if inst, ok := updater.DetectDesktopInstall(strings.TrimSpace(*desktopPath)); ok {
			desktopInst = inst
			desktopWasRunning = updater.IsDesktopRunningForData(absData)
		}
	}

	targetBin, backupBin, desktopUpdated, err := maybeBuildForReload(*build, strings.TrimSpace(*sourceDir), absData, *noDesktop, strings.TrimSpace(*desktopPath), desktopInst, out)
	if err != nil {
		return err
	}

	addr := resolveReloadTargetAddr(strings.TrimSpace(*addrFlag), absData, explicitData)
	if addr == "" {
		return errors.New("未检测到运行中的 Clowder AI 服务（可执行 `clowder start` 启动）")
	}
	if targetBin == "" {
		if exe, exeErr := resolveExecutablePath(); exeErr == nil {
			targetBin = exe
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), *timeout)
	defer cancel()
	res, err := localserver.RequestHandover(ctx, addr, server.HandoverRequest{ExePath: targetBin, Reason: "clowder reload"})
	if err != nil {
		if errors.Is(err, localserver.ErrHandoverNotSupported) {
			fmt.Fprintln(out, "提示：当前运行中的旧实例暂不支持无中断热交接，尝试按常规方式重启…")
			return runRestartCLI([]string{"--data", absData, "--cold"}, defaultDB, out)
		}
		return fmt.Errorf("热重启失败: %w", err)
	}

	printHandoverSummary(out, res)
	if err := verifyReloadHealthOrRollback(addr, targetBin, backupBin, absData, out); err != nil {
		return err
	}
	// If the server is external (not embedded inside desktop) and desktop was updated while running,
	// relaunching the thin desktop UI shell interrupts zero agents.
	if !res.DesktopEmbedded && desktopUpdated && desktopWasRunning && desktopInst != nil {
		fmt.Fprintf(out, "正在刷新桌面端窗口（%s）...\n", desktopInst.Path)
		if err := updater.RestartDesktopAppWithOptions(desktopInst, updater.RestartDesktopOptions{
			DataPath:    absData,
			KeepBackend: true,
		}); err != nil {
			fmt.Fprintf(out, "警告：桌面端已更新但自动拉起失败（请手动重新打开）: %v\n", err)
		}
	}
	return nil
}

func maybeBuildForReload(build bool, sourceDir, absData string, noDesktop bool, desktopPath string, desktopInst *updater.DesktopInstall, out io.Writer) (string, string, bool, error) {
	if !build && sourceDir == "" {
		return "", "", false, nil
	}
	exe, exeErr := resolveExecutablePath()
	if exeErr != nil {
		return "", "", false, fmt.Errorf("resolve executable path: %w", exeErr)
	}
	opts := updateOptions{
		FromSource: true, SourceDir: sourceDir, DataPath: absData,
		NoDesktop: noDesktop, DesktopPath: desktopPath, GOOS: runtime.GOOS, GOARCH: runtime.GOARCH,
	}
	_, updatedBin, bkpBin, deskUp, err := updateFromSource(opts, exe, desktopInst, out)
	if err != nil {
		return "", "", false, err
	}
	return updatedBin, bkpBin, deskUp, nil
}

func verifyReloadHealthOrRollback(addr, targetBin, backupBin, absData string, out io.Writer) error {
	if backupBin == "" {
		return nil
	}
	perr := probeUpdatedServerHealth(addr, postUpdateProbeTimeout)
	if perr == nil {
		return nil
	}
	fmt.Fprintf(out, "警告：新版本健康检查未通过（%v），正在自动回滚至上一版本...\n", perr)
	if rerr := rollbackUpdatedBinary(targetBin, backupBin, addr, absData, true, out); rerr != nil {
		return fmt.Errorf("新版本健康检查失败（%v），且自动回滚失败: %w", perr, rerr)
	}
	return fmt.Errorf("新版本健康检查失败，已自动回滚到上一版本: %w", perr)
}

func resolveReloadTargetAddr(explicitAddr, absData string, explicitData bool) string {
	if explicitAddr != "" {
		return explicitAddr
	}
	if !explicitData {
		if envURL := strings.TrimSpace(os.Getenv("CLOWDER_API_URL")); envURL != "" {
			if _, ok := queryServerHealth(envURL); ok {
				return envURL
			}
		}
	}
	if st, err := readServerState(absData); err == nil && isProcessAlive(st.PID) && strings.TrimSpace(st.Addr) != "" {
		return st.Addr
	}
	if _, ok := queryServerHealth(defaultListenAddr); ok {
		return defaultListenAddr
	}
	return ""
}

func printHandoverSummary(out io.Writer, res server.HandoverResult) {
	url := normalizeLoopbackURL(res.Addr)
	oldVer := strings.TrimSpace(res.OldVersion)
	newVer := strings.TrimSpace(res.NewVersion)
	if oldVer == "" {
		oldVer = "unknown"
	}
	if newVer == "" {
		newVer = "unknown"
	}
	mode := "服务"
	if res.DesktopEmbedded {
		mode = "桌面端（内置服务）"
	}
	fmt.Fprintf(out, "热重启完成：新%s已无缝接管 %s (pid %d → %d, 版本 %s → %s)\n",
		mode, url, res.OldPID, res.NewPID, oldVer, newVer)
	if len(res.DrainingTopics) > 0 {
		fmt.Fprintf(out, "旧实例正在后台静默排空 %d 个活跃话题，当前会话未中断，可直接验收新版本。\n", len(res.DrainingTopics))
	} else {
		fmt.Fprintln(out, "当前无活跃话题需排空，旧实例已自动退出。")
	}
}

// spawnSuccessorServer launches a detached `clowder serve` process beside the current
// instance so it can inherit the listening TCP socket via hot handover.
func spawnSuccessorServer(startExe, exeOverride, addr, dataPath string, managedByDesktop bool) error {
	exe := strings.TrimSpace(exeOverride)
	if exe == "" {
		exe = strings.TrimSpace(startExe)
	}
	if exe == "" {
		resolved, err := resolveExecutablePath()
		if err != nil {
			return err
		}
		exe = resolved
	}
	// On Linux, os.Executable() appends " (deleted)" if the binary on disk was replaced.
	exe = strings.TrimSuffix(exe, " (deleted)")

	absData, err := filepath.Abs(dataPath)
	if err != nil {
		absData = dataPath
	}
	logPath := serverLogPath(absData)
	if err := os.MkdirAll(filepath.Dir(logPath), 0o755); err != nil {
		return err
	}
	logFile, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	defer logFile.Close()

	args := []string{"serve", "--addr", addr, "--data", absData}
	if managedByDesktop {
		args = append(args, "--managed-by-desktop")
	}
	cmd := exec.Command(exe, args...)
	cmd.Env = procutil.CleanDaemonEnv(os.Environ())
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	cmd.Stdin = nil
	configureDetachedServer(cmd)
	if err := cmd.Start(); err != nil {
		return err
	}
	_ = cmd.Process.Release()
	return nil
}
