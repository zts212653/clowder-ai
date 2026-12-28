package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/localserver"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"github.com/meow-club/clowder-ai-air/internal/updater"
)

type githubRelease = updater.Release
type githubAsset = updater.Asset

type updateOptions struct {
	Check        bool
	Version      string
	Channel      string
	FromSource   bool
	SourceDir    string
	Repo         string
	APIBase      string
	DataPath     string
	ExplicitData bool
	Force        bool
	NoRestart    bool
	NoDesktop    bool
	DesktopPath  string
	TargetBin    string                     // optional override for tests
	GOOS         string                     // optional override for tests
	GOARCH       string                     // optional override for tests
	SmokeTest    func(binPath string) error // optional override for tests
}

func runUpdateCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("update", flag.ContinueOnError)
	fs.SetOutput(out)
	checkOnly := fs.Bool("check", false, "Only check whether a newer release is available")
	targetVer := fs.String("version", "", "Install a specific release tag (e.g. v2.0.1)")
	channel := fs.String("channel", "", "Release channel: stable or beta (defaults to saved setting)")
	fromSource := fs.Bool("from-source", false, "Build and update from local source repository")
	sourceDir := fs.String("source-dir", "", "Path to local clowder-ai source repository (implies --from-source)")
	repo := fs.String("repo", releaseRepo, "GitHub release repository (owner/name)")
	dataPath := fs.String("data", defaultDB, "SQLite database path")
	force := fs.Bool("force", false, "Force reinstall even if already up to date, and force restart working topics")
	noRestart := fs.Bool("no-restart", false, "Replace binary without restarting running server")
	noDesktop := fs.Bool("no-desktop", false, "Skip updating installed desktop app")
	desktopPath := fs.String("desktop-path", "", "Optional desktop app install path (auto-detected if empty)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if err := guardAgentForce("update", *force && !*noRestart && !*checkOnly); err != nil {
		return err
	}
	explicitData := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "data" {
			explicitData = true
		}
	})

	opts := updateOptions{
		Check:        *checkOnly,
		Version:      strings.TrimSpace(*targetVer),
		Channel:      strings.TrimSpace(*channel),
		FromSource:   *fromSource || strings.TrimSpace(*sourceDir) != "",
		SourceDir:    strings.TrimSpace(*sourceDir),
		Repo:         strings.TrimSpace(*repo),
		APIBase:      strings.TrimSpace(os.Getenv("CLOWDER_UPDATE_API_BASE")),
		DataPath:     *dataPath,
		ExplicitData: explicitData,
		Force:        *force,
		NoRestart:    *noRestart,
		NoDesktop:    *noDesktop,
		DesktopPath:  strings.TrimSpace(*desktopPath),
		GOOS:         runtime.GOOS,
		GOARCH:       runtime.GOARCH,
	}
	if opts.Repo == "" {
		opts.Repo = releaseRepo
	}
	if opts.APIBase == "" {
		opts.APIBase = updater.DefaultAPIBase
	}
	return executeUpdate(opts, out)
}

func executeUpdate(opts updateOptions, out io.Writer) error {
	targetBin := opts.TargetBin
	if targetBin == "" {
		exe, err := resolveExecutablePath()
		if err != nil {
			return fmt.Errorf("resolve executable path: %w", err)
		}
		targetBin = exe
	}

	var desktopInst *updater.DesktopInstall
	desktopWasRunning := false
	if !opts.NoDesktop {
		if inst, ok := updater.DetectDesktopInstall(opts.DesktopPath); ok {
			desktopInst = inst
			desktopWasRunning = updater.IsDesktopRunningForData(opts.DataPath)
		}
	}

	var newVer string
	var backupBin string
	var desktopUpdated bool
	var err error
	if opts.FromSource {
		newVer, targetBin, backupBin, desktopUpdated, err = updateFromSource(opts, targetBin, desktopInst, out)
	} else {
		newVer, desktopUpdated, err = updateFromGitHubRelease(opts, targetBin, desktopInst, out)
	}
	if err != nil {
		return err
	}
	if newVer == "" {
		// --check or already up to date
		return nil
	}

	if opts.NoRestart {
		fmt.Fprintf(out, "已更新到 %s（已跳过自动重启；可稍后执行 clowder restart 生效）\n", newVer)
		return nil
	}
	return maybeRestartAfterUpdate(targetBin, opts.DataPath, opts.ExplicitData, newVer, opts.Force, desktopInst, desktopUpdated && desktopWasRunning, backupBin, out)
}

func resolveCLIUpdateChannel(explicit, dataPath string) (updater.ReleaseChannel, error) {
	if trimmed := strings.TrimSpace(explicit); trimmed != "" {
		ch, ok := updater.NormalizeReleaseChannel(trimmed)
		if !ok {
			return updater.ChannelStable, fmt.Errorf("无效的更新频道 %q（仅支持 stable 或 beta）", explicit)
		}
		return ch, nil
	}
	if strings.TrimSpace(dataPath) != "" {
		if ro, err := store.OpenReadOnly(dataPath); err == nil {
			defer ro.Close()
			if raw, err := ro.GetSetting(context.Background(), "update_channel"); err == nil && strings.TrimSpace(raw) != "" {
				if ch, ok := updater.NormalizeReleaseChannel(raw); ok {
					return ch, nil
				}
			}
		}
	}
	return updater.ChannelStable, nil
}

func updateFromGitHubRelease(opts updateOptions, targetBin string, desktopInst *updater.DesktopInstall, out io.Writer) (string, bool, error) {
	ch, err := resolveCLIUpdateChannel(opts.Channel, opts.DataPath)
	if err != nil {
		return "", false, err
	}

	rel, dlFn, sourceNote, err := checkCLIPluginUpdate(opts, ch)
	if err != nil {
		return "", false, err
	}
	if rel == nil {
		rel, err = updater.FetchReleaseForChannel(opts.APIBase, opts.Repo, opts.Version, version, ch)
		if err != nil {
			return "", false, err
		}
	}
	tag := strings.TrimSpace(rel.TagName)
	if tag == "" {
		return "", false, errors.New("release tag_name is empty")
	}

	channelLabel := ""
	if opts.Version == "" && ch == updater.ChannelBeta {
		channelLabel = "，频道：Beta"
	}
	sameTag := updater.NormalizeVersionTag(version) == updater.NormalizeVersionTag(tag)
	if !opts.Force && (sameTag || (opts.Version == "" && !updater.IsNewerVersion(version, tag))) {
		fmt.Fprintf(out, "没有更新的发布版本（当前：%s，发布版：%s%s%s）\n", version, tag, channelLabel, sourceNote)
		return "", false, nil
	}
	if opts.Check {
		fmt.Fprintf(out, "发现新版本：%s（当前：%s%s%s）\n发布页：%s\n执行 `clowder update` 即可升级。\n", tag, version, channelLabel, sourceNote, rel.HTMLURL)
		return "", false, nil
	}

	progressFn, finishProgress := newCLIProgressReporter(out)
	defer finishProgress()
	return updater.UpdateCLIFromGitHubRelease(updater.CLIReleaseOptions{
		TargetBin:      targetBin,
		CurrentVersion: version,
		TargetVersion:  tag,
		Channel:        ch,
		Release:        rel,
		DownloadAsset:  dlFn,
		Repo:           opts.Repo,
		APIBase:        opts.APIBase,
		GOOS:           opts.GOOS,
		GOARCH:         opts.GOARCH,
		Force:          true,
		DesktopInstall: desktopInst,
		OnProgress:     progressFn,
		Out:            out,
		SmokeTest:      opts.SmokeTest,
	})
}

func updateFromSource(opts updateOptions, targetBin string, desktopInst *updater.DesktopInstall, out io.Writer) (string, string, string, bool, error) {
	repoRoot, err := findSourceRepoRoot(opts.SourceDir)
	if err != nil {
		return "", targetBin, "", false, err
	}
	if opts.Check {
		gitVer := detectGitVersion(repoRoot)
		fmt.Fprintf(out, "源码仓库：%s\n源码版本：%s（当前二进制：%s）\n", repoRoot, gitVer, version)
		return "", targetBin, "", false, nil
	}

	// If invoked via `go run` (temporary build dir), install to <repo>/bin/clowder(.exe) instead.
	if strings.Contains(targetBin, string(filepath.Separator)+"go-build") {
		targetBin = filepath.Join(repoRoot, "bin", binaryFilename(opts.GOOS))
		if err := os.MkdirAll(filepath.Dir(targetBin), 0o755); err != nil {
			return "", targetBin, "", false, err
		}
	}

	fmt.Fprintf(out, "正在从源码构建（%s）...\n", repoRoot)
	webDir := filepath.Join(repoRoot, "web")
	if err := runBuildStep(webDir, out, "pnpm", "install", "--frozen-lockfile"); err != nil {
		if err2 := runBuildStep(webDir, out, "pnpm", "install"); err2 != nil {
			return "", targetBin, "", false, fmt.Errorf("前端依赖安装失败: %w", err2)
		}
	}
	if err := runBuildStep(webDir, out, "pnpm", "build"); err != nil {
		return "", targetBin, "", false, fmt.Errorf("前端构建失败: %w", err)
	}

	webDistDst := filepath.Join(repoRoot, "internal", "server", "webdist")
	if err := syncEmbeddedWebDist(filepath.Join(webDir, "dist"), webDistDst); err != nil {
		return "", targetBin, "", false, fmt.Errorf("同步内嵌前端产物失败: %w", err)
	}

	tmpDir, err := os.MkdirTemp("", "clowder-src-build-*")
	if err != nil {
		return "", targetBin, "", false, err
	}
	defer procutil.RemoveAll(tmpDir)

	newVer := detectGitVersion(repoRoot)
	gitCommit := detectGitCommit(repoRoot)
	nowUTC := time.Now().UTC().Format("2006-01-02T15:04:05Z")
	ldflags := fmt.Sprintf("-s -w -X main.version=%s -X main.commit=%s -X main.buildDate=%s", newVer, gitCommit, nowUTC)

	newBinPath := filepath.Join(tmpDir, binaryFilename(opts.GOOS))
	if err := runBuildStep(repoRoot, out, "go", "build", "-trimpath", "-ldflags", ldflags, "-o", newBinPath, "./cmd/clowder"); err != nil {
		return "", targetBin, "", false, fmt.Errorf("Go 二进制编译失败（运行中服务未受影响）: %w", err)
	}
	if err := smokeTestBinary(newBinPath); err != nil {
		return "", targetBin, "", false, fmt.Errorf("新二进制自检失败: %w", err)
	}
	if err := updater.MaybeSignStandaloneMacCLI(newBinPath, out); err != nil {
		return "", targetBin, "", false, err
	}
	backupBin, berr := backupBinaryForRollback(targetBin)
	if berr != nil {
		fmt.Fprintf(out, "警告：备份旧版二进制失败（将继续更新）: %v\n", berr)
		backupBin = ""
	}
	if err := updater.ReplaceFileAtomic(targetBin, newBinPath); err != nil {
		return "", targetBin, "", false, fmt.Errorf("替换可执行文件 %s 失败: %w", targetBin, err)
	}
	fmt.Fprintf(out, "已从源码更新二进制至 %s（%s）\n", newVer, targetBin)

	desktopUpdated := false
	if desktopInst != nil {
		if err := updater.BuildAndInstallDesktopFromSource(updater.DesktopSourceOptions{
			Install:    desktopInst,
			RepoRoot:   repoRoot,
			CLIBinPath: targetBin,
			Version:    newVer,
			Commit:     gitCommit,
			BuildDate:  nowUTC,
			Out:        out,
		}); err != nil {
			return "", targetBin, backupBin, false, fmt.Errorf("同步更新桌面版失败（CLI 已更新）: %w", err)
		}
		desktopUpdated = true
	}
	return newVer, targetBin, backupBin, desktopUpdated, nil
}

var postUpdateProbeTimeout = 6 * time.Second

func backupBinaryForRollback(targetBin string) (string, error) {
	if !fileExists(targetBin) {
		return "", nil
	}
	backupPath := targetBin + ".prev"
	if err := updater.ReplaceFileAtomic(backupPath, targetBin); err != nil {
		return "", err
	}
	return backupPath, nil
}

func probeUpdatedServerHealth(addr string, timeout time.Duration) error {
	base := normalizeLoopbackURL(addr)
	if base == "" {
		return errors.New("server address is empty")
	}
	if timeout <= 0 {
		timeout = 6 * time.Second
	}
	deadline := time.Now().Add(timeout)

	// 1. Poll /api/v1/health until the restarted server responds 200.
	var healthErr error
	for {
		rem := time.Until(deadline)
		if rem <= 0 {
			if healthErr != nil {
				return fmt.Errorf("/api/v1/health 超时未就绪: %w", healthErr)
			}
			return errors.New("/api/v1/health 超时未就绪")
		}
		reqTimeout := 2 * time.Second
		if rem < reqTimeout {
			reqTimeout = rem
		}
		healthErr = checkEndpoint200(base+"/api/v1/health", reqTimeout)
		if healthErr == nil {
			break
		}
		sleep := 100 * time.Millisecond
		if rem := time.Until(deadline); rem < sleep {
			sleep = rem
		}
		if sleep > 0 {
			time.Sleep(sleep)
		}
	}

	// 2. Verify critical core routes do not deadlock or 5xx under the new binary.
	for _, ep := range []string{"/api/v1/agents", "/api/v1/accounts"} {
		rem := time.Until(deadline)
		if rem <= 0 {
			return fmt.Errorf("%s 健康探活超时", ep)
		}
		reqTimeout := 3 * time.Second
		if rem < reqTimeout {
			reqTimeout = rem
		}
		if err := checkEndpoint200(base+ep, reqTimeout); err != nil {
			return fmt.Errorf("%s 探活失败: %w", ep, err)
		}
	}
	return nil
}

func checkEndpoint200(url string, timeout time.Duration) error {
	client := &http.Client{Timeout: timeout}
	resp, err := client.Get(url)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	return nil
}

func rollbackUpdatedBinary(targetBin, backupBin, addr, absData string, useHandover bool, out io.Writer) error {
	if backupBin == "" || !fileExists(backupBin) {
		return errors.New("未找到可回滚的备份二进制 (.prev)")
	}
	if err := updater.ReplaceFileAtomic(targetBin, backupBin); err != nil {
		return fmt.Errorf("恢复备份二进制 %s 失败: %w", backupBin, err)
	}
	if useHandover && handoff.Supported() {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		_, hoErr := localserver.RequestHandover(ctx, addr, server.HandoverRequest{
			ExePath: targetBin,
			Reason:  "clowder update rollback",
		})
		cancel()
		if hoErr == nil {
			fmt.Fprintf(out, "已回滚到上一版本（%s）并完成热恢复。\n", backupBin)
			return nil
		}
	}
	if absData != "" {
		cmd := exec.Command(targetBin, "restart", "--data", absData, "--force")
		procutil.HideWindow(cmd)
		cmd.Stdout = out
		cmd.Stderr = out
		if err := cmd.Run(); err != nil {
			return fmt.Errorf("二进制已回滚至 %s，但重启服务失败: %w", backupBin, err)
		}
		fmt.Fprintf(out, "已回滚到上一版本（%s）并重启服务。\n", backupBin)
	}
	return nil
}

func maybeRestartAfterUpdate(newBinPath, dataPath string, explicitData bool, newVer string, force bool, desktopInst *updater.DesktopInstall, restartDesktop bool, backupBin string, out io.Writer) error {
	absData, err := filepath.Abs(dataPath)
	if err != nil {
		return err
	}
	running, svcMatches, addr := detectUpdateTargetServer(absData, explicitData)

	// Prefer zero-downtime hot handover on Unix so updating while topics are working
	// (including a cat updating clowder-ai itself!) never interrupts active sessions.
	if running && handoff.Supported() {
		handled, hoErr := tryHotHandoverAfterUpdate(newBinPath, addr, absData, desktopInst, restartDesktop, backupBin, out)
		if handled {
			return hoErr
		}
	}

	desktopPath := ""
	if restartDesktop && desktopInst != nil {
		desktopPath = desktopInst.Path
	}
	if running && inManagedAgentTurn() {
		if !armDeferredRestartAfterUpdate(newBinPath, absData, addr, newVer, desktopPath, backupBin, out) {
			return errors.New("更新已安装，但无法挂载空闲重启，请等空闲后在外部终端执行 clowder restart")
		}
		return nil
	}
	if running || svcMatches || restartDesktop {
		if err := checkWorkingGuard(addr, force); err != nil {
			if armDeferredRestartAfterUpdate(newBinPath, absData, addr, newVer, desktopPath, backupBin, out) {
				return nil
			}
			fmt.Fprintf(out, "已更新至 %s，但暂未重启服务/桌面版：%v\n", newVer, err)
			fmt.Fprintln(out, "等空闲后执行 `clowder restart`（并重新打开桌面版）即可切到新版本。")
			return nil
		}
	}

	if !running && !svcMatches {
		fmt.Fprintf(out, "后台服务当前未运行，随时可执行 `clowder start` 启动 %s。\n", newVer)
	} else {
		return restartUpdatedServerCold(newBinPath, absData, addr, backupBin, desktopPath, out)
	}

	if restartDesktop && desktopInst != nil {
		fmt.Fprintf(out, "正在重启桌面版（%s）...\n", desktopInst.Path)
		if err := updater.RestartDesktopAppWithOptions(desktopInst, updater.RestartDesktopOptions{
			DataPath:    absData,
			KeepBackend: true,
		}); err != nil {
			fmt.Fprintf(out, "警告：桌面版已更新但自动拉起失败（请手动重新打开）: %v\n", err)
		}
	}
	return nil
}

func armDeferredRestartAfterUpdate(newBinPath, absData, addr, newVer, desktopPath, backupBin string, out io.Writer) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	res, err := localserver.RequestDeferRestart(ctx, addr, server.DeferRestartRequest{
		TargetVersion:  newVer,
		CLIBinPath:     newBinPath,
		BackupBinPath:  backupBin,
		DesktopPath:    desktopPath,
		RestartDesktop: desktopPath != "",
		Reason:         "clowder update " + newVer,
	})
	cancel()
	if err == nil && res.Armed {
		if len(res.WorkingTopics) > 0 {
			fmt.Fprintf(out, "已更新至 %s；当前有 %d 个话题干活中（%s），已挂载空闲自动重启，全部空闲后将自动静默切到新版本。\n",
				newVer, len(res.WorkingTopics), strings.Join(res.WorkingTopics, "、"))
		} else {
			fmt.Fprintf(out, "已更新至 %s；已挂载空闲自动重启，空闲后将自动静默切到新版本。\n", newVer)
		}
		return true
	}
	if !errors.Is(err, localserver.ErrHandoverNotSupported) {
		return false
	}
	// Running server predates /api/v1/local/defer-restart: spawn a detached --wait-idle helper
	// using the newly installed binary so this upgrade still switches cleanly once idle.
	if err := spawnWaitIdleRestartHelper(newBinPath, absData, addr, backupBin, desktopPath); err != nil {
		return false
	}
	fmt.Fprintf(out, "已更新至 %s；当前有话题干活中，已启动后台空闲守望，全部空闲后将自动静默切到新版本。\n", newVer)
	return true
}

func spawnWaitIdleRestartHelper(newBinPath, absData, addr, backupBin, desktopPath string) error {
	args := []string{"restart", "--wait-idle", "--cold", "--data", absData}
	if strings.TrimSpace(addr) != "" {
		args = append(args, "--addr", strings.TrimSpace(addr))
	}
	if strings.TrimSpace(backupBin) != "" {
		args = append(args, "--verify-backup", strings.TrimSpace(backupBin))
	}
	if strings.TrimSpace(desktopPath) != "" {
		args = append(args, "--restart-desktop", strings.TrimSpace(desktopPath))
	}
	logPath := serverLogPath(absData)
	_ = os.MkdirAll(filepath.Dir(logPath), 0o755)
	cmd := exec.Command(newBinPath, args...)
	cmd.Stdin = nil
	if logFile, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644); err == nil {
		cmd.Stdout = logFile
		cmd.Stderr = logFile
		defer logFile.Close()
	}
	configureDetachedServer(cmd)
	if err := cmd.Start(); err != nil {
		return err
	}
	_ = cmd.Process.Release()
	return nil
}

func detectUpdateTargetServer(absData string, explicitData bool) (running, svcMatches bool, addr string) {
	st, stateErr := readServerState(absData)
	svc, svcInstalled := detectInstalledOSService()
	svcMatches = svcInstalled && sameCleanPath(svc.DataPath, absData)
	running = stateErr == nil && isProcessAlive(st.PID)
	addr = defaultListenAddr
	if stateErr == nil && st.Addr != "" {
		addr = st.Addr
	} else if svcMatches && svc.Addr != "" {
		addr = svc.Addr
	}
	if !running && !explicitData {
		if envURL := strings.TrimSpace(os.Getenv("CLOWDER_API_URL")); envURL != "" {
			if _, ok := queryServerHealth(envURL); ok {
				running = true
				addr = envURL
			}
		}
	}
	return running, svcMatches, addr
}

func tryHotHandoverAfterUpdate(newBinPath, addr, absData string, desktopInst *updater.DesktopInstall, restartDesktop bool, backupBin string, out io.Writer) (bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	res, hoErr := localserver.RequestHandover(ctx, addr, server.HandoverRequest{ExePath: newBinPath, Reason: "clowder update"})
	cancel()
	if hoErr != nil {
		if !errors.Is(hoErr, localserver.ErrHandoverNotSupported) {
			fmt.Fprintf(out, "提示：热交接未完成（%v），回退到空闲检查重启…\n", hoErr)
		}
		return false, nil
	}
	printHandoverSummary(out, res)
	if perr := probeUpdatedServerHealth(addr, postUpdateProbeTimeout); perr != nil {
		if backupBin != "" {
			fmt.Fprintf(out, "警告：新版本健康检查未通过（%v），正在自动回滚至上一版本...\n", perr)
			if rerr := rollbackUpdatedBinary(newBinPath, backupBin, addr, absData, true, out); rerr != nil {
				return true, fmt.Errorf("新版本健康检查失败（%v），且自动回滚失败: %w", perr, rerr)
			}
			return true, fmt.Errorf("新版本健康检查失败，已自动回滚到上一版本: %w", perr)
		}
		return true, fmt.Errorf("新版本健康检查失败: %w", perr)
	}
	if !res.DesktopEmbedded && restartDesktop && desktopInst != nil {
		fmt.Fprintf(out, "正在重启桌面版（%s）...\n", desktopInst.Path)
		if err := updater.RestartDesktopAppWithOptions(desktopInst, updater.RestartDesktopOptions{
			DataPath:    absData,
			KeepBackend: true,
		}); err != nil {
			fmt.Fprintf(out, "警告：桌面版已更新但自动拉起失败（请手动重新打开）: %v\n", err)
		}
	}
	return true, nil
}

// Only the host's direct helper can outlive cancellation of the requesting agent.
func delegateBusyRestart(st *serverState, addr, backup, desktop string, force bool, out io.Writer) (bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	snap, err := handoff.QueryRuntime(ctx, st.Addr)
	if err != nil {
		return false, fmt.Errorf("无法确认活跃回合，已取消冷重启: %w", err)
	}
	if snap.PID != st.PID {
		return false, errors.New("服务进程已变化，请重新确认后重试")
	}
	if len(snap.WorkingTopics) == 0 {
		return false, nil
	}
	if !force {
		return false, fmt.Errorf("仍有 %d 个话题正在干活，请等空闲后重启", len(snap.WorkingTopics))
	}
	if os.Getppid() == st.PID {
		// Give the host time to flush the acceptance response before shutdown.
		time.Sleep(150 * time.Millisecond)
		return false, nil
	}
	exe, err := resolveExecutablePath()
	if err != nil {
		return false, err
	}
	res, err := localserver.RequestDeferRestart(ctx, st.Addr, server.DeferRestartRequest{
		Immediate: true, Addr: strings.TrimSpace(addr), Reason: "clowder restart",
		CLIBinPath: exe, BackupBinPath: backup,
		DesktopPath: desktop, RestartDesktop: desktop != "",
	})
	if err != nil {
		return false, fmt.Errorf("宿主接管重启失败: %w", err)
	}
	if !res.Armed {
		return false, errors.New("宿主未接管重启，请等空闲后重试")
	}
	if res.Mode == "immediate" {
		fmt.Fprintln(out, "宿主已接管冷重启，正在后台执行。")
	} else {
		fmt.Fprintln(out, "旧版宿主已挂载空闲重启。")
	}
	return true, nil
}

func restartUpdatedServerCold(newBinPath, absData, addr, backupBin, desktopPath string, out io.Writer) error {
	// The new CLI may delegate asynchronously. It owns verification and desktop recovery.
	cmd := procutil.Command(newBinPath, "restart", "--data", absData, "--force", "--cold", "--verify-backup", backupBin, "--restart-desktop", desktopPath)
	cmd.Stdout = out
	cmd.Stderr = out
	if err := cmd.Run(); err != nil {
		if _, alive := queryServerHealth(addr); !alive && backupBin != "" && fileExists(backupBin) {
			if rerr := rollbackUpdatedBinary(newBinPath, backupBin, addr, absData, false, out); rerr != nil {
				return fmt.Errorf("重启失败（%v），且回滚失败: %w", err, rerr)
			}
			return fmt.Errorf("重启失败，已自动回滚: %w", err)
		}
		return fmt.Errorf("二进制已更新，但重启服务失败: %w", err)
	}
	return nil
}

func binaryFilename(goos string) string {
	return updater.BinaryFilename(goos)
}

func releaseAssetName(tag, goos, goarch string) string {
	return updater.ReleaseAssetName(tag, goos, goarch)
}

func extractBinaryFromArchive(archivePath, destPath, wantName string) error {
	return updater.ExtractBinaryFromArchive(archivePath, destPath, wantName)
}

func smokeTestBinary(binPath string) error {
	return updater.SmokeTestBinary(binPath)
}

func findSourceRepoRoot(explicit string) (string, error) {
	start := strings.TrimSpace(explicit)
	if start == "" {
		wd, err := os.Getwd()
		if err != nil {
			return "", err
		}
		start = wd
	}
	cur, err := filepath.Abs(start)
	if err != nil {
		return "", err
	}
	for {
		if fileExists(filepath.Join(cur, "cmd", "clowder", "main.go")) &&
			fileExists(filepath.Join(cur, "web", "package.json")) {
			return cur, nil
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return "", fmt.Errorf("未找到 clowder-ai 源码仓库（起点：%s），请用 --source-dir 指定仓库路径", start)
		}
		cur = parent
	}
}

func fileExists(p string) bool {
	info, err := os.Stat(p)
	return err == nil && !info.IsDir()
}

func runBuildStep(dir string, out io.Writer, name string, args ...string) error {
	cmd := exec.Command(name, args...)
	procutil.HideWindow(cmd)
	cmd.Dir = dir
	cmd.Stdout = out
	cmd.Stderr = out
	return cmd.Run()
}

func detectGitVersion(repoRoot string) string {
	cmd := exec.Command("git", "-C", repoRoot, "describe", "--tags", "--always", "--dirty")
	procutil.HideWindow(cmd)
	out, err := cmd.Output()
	if err == nil {
		if s := strings.TrimSpace(string(out)); s != "" {
			return s
		}
	}
	return "dev"
}

func detectGitCommit(repoRoot string) string {
	cmd := exec.Command("git", "-C", repoRoot, "rev-parse", "--short", "HEAD")
	procutil.HideWindow(cmd)
	out, err := cmd.Output()
	if err == nil {
		if s := strings.TrimSpace(string(out)); s != "" {
			return s
		}
	}
	return "none"
}

func syncEmbeddedWebDist(srcDir, dstDir string) error {
	if err := os.MkdirAll(dstDir, 0o755); err != nil {
		return err
	}
	existing, err := os.ReadDir(dstDir)
	if err != nil {
		return err
	}
	for _, entry := range existing {
		if entry.Name() == ".gitkeep" {
			continue
		}
		if err := procutil.RemoveAll(filepath.Join(dstDir, entry.Name())); err != nil {
			return err
		}
	}
	return copyDirRecursive(srcDir, dstDir)
}

func shouldPrecompressWebAsset(relSlash string, size int) bool {
	if size < 1024 || relSlash == "index.html" {
		return false
	}
	switch strings.ToLower(path.Ext(relSlash)) {
	case ".js", ".mjs", ".css", ".svg", ".json", ".webmanifest":
		return true
	default:
		return false
	}
}

func copyDirRecursive(src, dst string) error {
	return filepath.WalkDir(src, func(srcPath string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, srcPath)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		target := filepath.Join(dst, rel)
		if d.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		raw, err := os.ReadFile(srcPath)
		if err != nil {
			return err
		}
		if shouldPrecompressWebAsset(filepath.ToSlash(rel), len(raw)) {
			var gzBuf bytes.Buffer
			if zw, zerr := gzip.NewWriterLevel(&gzBuf, gzip.BestCompression); zerr == nil {
				_, werr := zw.Write(raw)
				cerr := zw.Close()
				if werr == nil && cerr == nil && gzBuf.Len() < len(raw) {
					return os.WriteFile(target+".gz", gzBuf.Bytes(), 0o644)
				}
			}
		}
		return os.WriteFile(target, raw, 0o644)
	})
}
