package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/updater"
	"github.com/wailsapp/wails/v3/pkg/application"
)

var errInvalidSystemRequest = errors.New("invalid system request")

const manualRestartDispatchDelay = 120 * time.Millisecond

type desktopSystemController struct {
	shell         *desktopShell
	app           *application.App
	mainWin       *application.WebviewWindow
	bridge        *desktopBridge
	updater       *desktopUpdater
	autostartItem *application.MenuItem
	restartItem   *application.MenuItem

	mu                 sync.Mutex
	pendingIdleRestart bool
	idleCancel         context.CancelFunc
	restartInFlight    atomic.Bool

	// Test seams (nil in production -> use real implementations).
	autostartIsEnabledFn func() (bool, error)
	autostartSetFn       func(enabled bool) error
	openFileFn           func(path string) error
	reloadWindowFn       func()
	beginResetFn         func(context.Context, string) ([]handoff.ResetTopic, func(), error)
	queryWorkingFn       func() []string
	scheduleRelaunchFn   func(delay time.Duration) error
	quitAppFn            func()
}

func newDesktopSystemController(
	shell *desktopShell,
	app *application.App,
	mainWin *application.WebviewWindow,
	bridge *desktopBridge,
	deskUpdater *desktopUpdater,
	autostartItem *application.MenuItem,
	restartItem *application.MenuItem,
) *desktopSystemController {
	return &desktopSystemController{
		shell:         shell,
		app:           app,
		mainWin:       mainWin,
		bridge:        bridge,
		updater:       deskUpdater,
		autostartItem: autostartItem,
		restartItem:   restartItem,
	}
}

func (c *desktopSystemController) currentBackend() (string, bool) {
	if c.shell != nil && c.shell.backendCtrl != nil {
		return c.shell.backendCtrl.Current()
	}
	return "", false
}

func (c *desktopSystemController) dataAndLogPaths() (string, string) {
	if c.shell == nil || strings.TrimSpace(c.shell.dataPath) == "" {
		return "", ""
	}
	return filepath.Dir(c.shell.dataPath), handoff.LogPath(c.shell.dataPath)
}

func (c *desktopSystemController) queryAutostart() (supported bool, enabled bool) {
	if c.autostartIsEnabledFn != nil {
		en, err := c.autostartIsEnabledFn()
		return err == nil, en
	}
	if c.app == nil {
		return false, false
	}
	en, err := c.app.Autostart.IsEnabled()
	if err != nil {
		return false, false
	}
	return true, en
}

func (c *desktopSystemController) queryWorkingTopicsWithErr() ([]string, error) {
	if c.queryWorkingFn != nil {
		return c.queryWorkingFn(), nil
	}
	curURL, _ := c.currentBackend()
	if strings.TrimSpace(curURL) == "" {
		return nil, errors.New("backend URL is unavailable")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	rt, err := handoff.QueryRuntime(ctx, curURL)
	if err == nil {
		if c.shell != nil && c.shell.backendCtrl != nil {
			liveManaged := rt.ManagedByDesktop && runtimeMatchesDataDir(rt, c.shell.dataPath)
			c.shell.backendCtrl.updateTargetIdentity(curURL, !liveManaged, rt.PID)
		}
		return rt.WorkingTopics, nil
	}
	if errors.Is(err, handoff.ErrHandoverNotSupported) {
		return updater.QueryWorkingTopics(curURL)
	}
	return nil, err
}

func (c *desktopSystemController) queryWorkingTopics() []string {
	topics, _ := c.queryWorkingTopicsWithErr()
	return topics
}

func (c *desktopSystemController) State() desktopSystemState {
	curURL, attached := c.currentBackend()
	dataDir, logPath := c.dataAndLogPaths()
	autoSupported, autoEnabled := c.queryAutostart()
	c.mu.Lock()
	pendingIdle := c.pendingIdleRestart
	c.mu.Unlock()
	reason := ""
	if attached {
		reason = "attached"
	} else if strings.TrimSpace(curURL) == "" || !filepath.IsAbs(dataDir) {
		reason = "unavailable"
	}
	mode := "embedded"
	if attached {
		mode = "attached"
	}
	return desktopSystemState{
		Mode:                mode,
		CanFactoryReset:     reason == "",
		ResetDisabledReason: reason,
		BackendURL:          curURL,
		DataDir:             dataDir,
		LogPath:             logPath,
		AutostartSupported:  autoSupported,
		AutostartEnabled:    autoEnabled,
		SupportsHotHandover: handoff.Supported(),
		CanRestart:          true,
		PendingIdleRestart:  pendingIdle,
		WorkingTopics:       c.queryWorkingTopics(),
	}
}

func (c *desktopSystemController) emitState() {
	if c.bridge != nil {
		c.bridge.EmitSystemState(c.State())
	}
}

func (c *desktopSystemController) SetAutostart(enabled bool) (desktopSystemState, error) {
	var err error
	if c.autostartSetFn != nil {
		err = c.autostartSetFn(enabled)
	} else if c.app != nil {
		if enabled {
			err = c.app.Autostart.Enable()
		} else {
			err = c.app.Autostart.Disable()
		}
	} else {
		err = errors.New("autostart is unavailable")
	}
	if err != nil {
		return c.State(), err
	}
	if c.autostartItem != nil && c.app != nil {
		item := c.autostartItem
		application.InvokeAsync(func() { item.SetChecked(enabled) })
	}
	st := c.State()
	if c.bridge != nil {
		c.bridge.EmitSystemState(st)
	}
	return st, nil
}

func (c *desktopSystemController) SyncAutostartFromTray(enabled bool) {
	if _, err := c.SetAutostart(enabled); err != nil {
		log.Printf("warn: toggle autostart=%v: %v", enabled, err)
		if c.autostartItem != nil && c.app != nil {
			item := c.autostartItem
			application.InvokeAsync(func() { item.SetChecked(!enabled) })
		}
	}
}

func (c *desktopSystemController) ReloadUI() error {
	if c.reloadWindowFn != nil {
		c.reloadWindowFn()
		return nil
	}
	if c.shell != nil {
		return c.shell.reloadMainWindow()
	}
	if c.mainWin == nil {
		return errors.New("main window is unavailable")
	}
	win := c.mainWin
	application.InvokeAsync(func() {
		win.Reload()
	})
	return nil
}

func (c *desktopSystemController) OpenPath(target string) (desktopSystemOpenResult, error) {
	clean := strings.ToLower(strings.TrimSpace(target))
	if clean != "log" && clean != "data_dir" {
		return desktopSystemOpenResult{}, fmt.Errorf("%w: unknown target %q", errInvalidSystemRequest, target)
	}
	dataDir, logPath := c.dataAndLogPaths()
	if dataDir == "" {
		return desktopSystemOpenResult{}, errors.New("data directory is unavailable")
	}
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		return desktopSystemOpenResult{}, err
	}
	openPath := dataDir
	fallback := false
	if clean == "log" {
		if fi, err := os.Stat(logPath); err == nil && !fi.IsDir() {
			openPath = logPath
		} else {
			fallback = true
		}
	}
	openFn := c.openFileFn
	if openFn == nil {
		openFn = opener.OpenFile
	}
	if err := openFn(openPath); err != nil {
		return desktopSystemOpenResult{}, err
	}
	return desktopSystemOpenResult{
		Opened:   true,
		Target:   clean,
		Path:     openPath,
		Fallback: fallback,
	}, nil
}

func (c *desktopSystemController) StopIdleWatcher() {
	c.mu.Lock()
	cancel := c.idleCancel
	c.idleCancel = nil
	c.pendingIdleRestart = false
	c.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (c *desktopSystemController) Restart(req desktopSystemRestartRequest) (desktopSystemRestartResult, error) {
	mode := strings.ToLower(strings.TrimSpace(req.Mode))
	if mode == "" {
		mode = "auto"
	}
	if mode != "auto" && mode != "now" && mode != "when_idle" {
		return desktopSystemRestartResult{}, fmt.Errorf("%w: invalid mode %q", errInvalidSystemRequest, req.Mode)
	}
	reason := strings.TrimSpace(req.Reason)
	if reason == "" {
		reason = "desktop manual restart"
	}

	curURL, attached := c.currentBackend()

	// Attached external server: coordinate backend restart and desktop relaunch.
	if attached {
		return c.restartAttached(curURL, mode, reason)
	}

	// Desktop-managed server on Unix: seamless hot handover unless caller explicitly asked to wait for idle.
	if handoff.Supported() && mode != "when_idle" {
		working := c.queryWorkingTopics()
		if !c.restartInFlight.CompareAndSwap(false, true) {
			return desktopSystemRestartResult{Status: "restarting", Strategy: "hot_handover", WorkingTopics: working}, nil
		}
		go func() {
			time.Sleep(manualRestartDispatchDelay)
			if curURL != "" {
				ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				_, err := handoff.RequestHandover(ctx, curURL, handoff.HandoverRequest{Reason: reason})
				cancel()
				if err != nil {
					log.Printf("warn: desktop manual hot handover failed: %v", err)
				}
			}
			if c.shell != nil {
				c.shell.keepBackendOnQuit.Store(true)
			}
			if err := c.scheduleSelfRelaunch(1 * time.Second); err != nil {
				if c.shell != nil {
					c.shell.keepBackendOnQuit.Store(false)
				}
				c.restartInFlight.Store(false)
				log.Printf("warn: desktop relaunch after hot handover failed: %v", err)
				return
			}
			c.quitForRestart()
		}()
		return desktopSystemRestartResult{
			Status:        "restarting",
			Strategy:      "hot_handover",
			WorkingTopics: working,
		}, nil
	}

	// Desktop-managed server without hot handover (Windows) or explicit when_idle.
	working, workErr := c.queryWorkingTopicsWithErr()
	if mode == "auto" && (workErr != nil || len(working) > 0) {
		return desktopSystemRestartResult{
			Status:        "confirm_required",
			WorkingTopics: working,
		}, nil
	}
	if mode == "when_idle" {
		c.armManualIdleRestart(reason)
		return desktopSystemRestartResult{
			Status:        "waiting_idle",
			Strategy:      "deferred_idle",
			WorkingTopics: working,
		}, nil
	}

	// Immediate guarded cold restart.
	if !c.restartInFlight.CompareAndSwap(false, true) {
		return desktopSystemRestartResult{Status: "restarting", Strategy: "planned_restart", WorkingTopics: working}, nil
	}
	go func() {
		time.Sleep(manualRestartDispatchDelay)
		if err := c.executeManagedColdRestart(curURL, reason); err != nil {
			c.restartInFlight.Store(false)
			log.Printf("warn: desktop cold restart failed: %v", err)
		}
	}()
	return desktopSystemRestartResult{
		Status:        "restarting",
		Strategy:      "planned_restart",
		WorkingTopics: working,
	}, nil
}

func (c *desktopSystemController) restartAttached(curURL, mode, reason string) (desktopSystemRestartResult, error) {
	if handoff.Supported() && mode != "when_idle" {
		working := c.queryWorkingTopics()
		if !c.restartInFlight.CompareAndSwap(false, true) {
			return desktopSystemRestartResult{Status: "restarting", Strategy: "hot_handover", WorkingTopics: working}, nil
		}
		go func() {
			time.Sleep(manualRestartDispatchDelay)
			if curURL != "" {
				ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				_, _ = handoff.RequestHandover(ctx, curURL, handoff.HandoverRequest{Reason: reason})
				cancel()
			}
			if c.shell != nil {
				c.shell.keepBackendOnQuit.Store(true)
			}
			if err := c.scheduleSelfRelaunch(1 * time.Second); err != nil {
				if c.shell != nil {
					c.shell.keepBackendOnQuit.Store(false)
				}
				c.restartInFlight.Store(false)
				log.Printf("warn: attached desktop relaunch failed: %v", err)
				return
			}
			c.quitForRestart()
		}()
		return desktopSystemRestartResult{Status: "restarting", Strategy: "hot_handover", WorkingTopics: working}, nil
	}

	if curURL == "" {
		return desktopSystemRestartResult{}, errors.New("backend URL is unavailable")
	}
	payload, _ := json.Marshal(handoff.SystemRestartRequest{Mode: mode, Reason: reason})
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(curURL, "/")+"/api/v1/system/restart", bytes.NewReader(payload))
	if err != nil {
		return desktopSystemRestartResult{}, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(httpReq)
	if err != nil {
		return desktopSystemRestartResult{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		return desktopSystemRestartResult{}, fmt.Errorf("backend restart returned HTTP %d", resp.StatusCode)
	}
	var res desktopSystemRestartResult
	if err := json.NewDecoder(resp.Body).Decode(&res); err != nil {
		return desktopSystemRestartResult{}, err
	}
	if res.Status == "waiting_idle" {
		c.mu.Lock()
		c.pendingIdleRestart = true
		c.mu.Unlock()
		c.updateRestartTrayLabel()
		c.emitState()
	}
	return res, nil
}

func (c *desktopSystemController) armManualIdleRestart(reason string) {
	c.mu.Lock()
	if c.idleCancel != nil {
		c.idleCancel()
	}
	watchCtx, cancel := context.WithCancel(context.Background())
	c.idleCancel = cancel
	c.pendingIdleRestart = true
	c.mu.Unlock()

	c.updateRestartTrayLabel()
	c.emitState()

	go func() {
		defer cancel()
		ticker := time.NewTicker(defaultIdlePollInterval)
		defer ticker.Stop()
		idleCount := 0
		for {
			select {
			case <-watchCtx.Done():
				return
			case <-ticker.C:
				if c.shell != nil && c.shell.quitting.Load() {
					return
				}
				working, workErr := c.queryWorkingTopicsWithErr()
				if workErr != nil || len(working) > 0 {
					idleCount = 0
					continue
				}
				idleCount++
				if idleCount < defaultIdleStableTicks {
					continue
				}
				curURL, _ := c.currentBackend()
				if !c.restartInFlight.CompareAndSwap(false, true) {
					return
				}
				if c.updater != nil {
					c.updater.markQuietRestartForIdle()
				}
				if err := c.executeManagedColdRestart(curURL, reason); err != nil {
					c.restartInFlight.Store(false)
					log.Printf("warn: manual idle restart failed: %v", err)
				}
				return
			}
		}
	}()
}

func (c *desktopSystemController) executeManagedColdRestart(backendURL, reason string) error {
	c.StopIdleWatcher()
	if strings.TrimSpace(backendURL) != "" {
		if err := prepareDesktopRestart(backendURL, reason); err != nil {
			log.Printf("warn: prepare planned restart before manual restart: %v", err)
		}
	}
	if err := c.scheduleSelfRelaunch(1 * time.Second); err != nil {
		if strings.TrimSpace(backendURL) != "" {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			_ = handoff.ClearPlannedRestart(ctx, backendURL)
			cancel()
		}
		return err
	}
	c.quitForRestart()
	return nil
}

func (c *desktopSystemController) scheduleSelfRelaunch(delay time.Duration) error {
	if c.scheduleRelaunchFn != nil {
		return c.scheduleRelaunchFn(delay)
	}
	var inst *updater.DesktopInstall
	if c.shell != nil && c.shell.startDesktopInst != nil {
		inst = c.shell.startDesktopInst
	} else if detected, ok := updater.DetectCurrentDesktopInstall(); ok {
		inst = detected
	}
	if inst != nil {
		return updater.ScheduleDesktopRelaunch(inst, delay)
	}
	return c.scheduleUnpackagedRelaunch(delay)
}

func (c *desktopSystemController) scheduleUnpackagedRelaunch(delay time.Duration) error {
	exe := ""
	if c.shell != nil {
		exe = strings.TrimSpace(c.shell.startExe)
	}
	if exe == "" {
		resolved, err := handoff.ResolveExecutablePath()
		if err != nil {
			return err
		}
		exe = strings.TrimSuffix(resolved, " (deleted)")
	}
	sec := int(delay / time.Second)
	if sec < 1 {
		sec = 1
	}
	if runtime.GOOS == "windows" {
		script := updater.WindowsRelaunchScriptWithArgs(os.Getpid(), sec, exe, "", os.Args[1:])
		cmd := procutil.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script)
		if err := cmd.Start(); err != nil {
			return err
		}
		_ = cmd.Process.Release()
		return nil
	}
	cmd := procutil.Command("/bin/sh", append([]string{"-c", fmt.Sprintf("sleep %d; \"$@\" >/dev/null 2>&1 &", sec), "relaunch", exe}, os.Args[1:]...)...)
	if err := cmd.Start(); err != nil {
		return err
	}
	_ = cmd.Process.Release()
	return nil
}

func (c *desktopSystemController) BeginShellRefreshQuit() error {
	if c.shell == nil || strings.TrimSpace(c.shell.dataPath) == "" || !updater.IsKeepBackendOnQuitActive(filepath.Dir(c.shell.dataPath)) {
		return errors.New("shell refresh quit requires active keep-backend marker")
	}
	c.shell.keepBackendOnQuit.Store(true)
	return nil
}

func (c *desktopSystemController) QuitForRestart() {
	c.quitForRestart()
}

func (c *desktopSystemController) quitForRestart() {
	if c.quitAppFn != nil {
		c.quitAppFn()
		return
	}
	if c.updater != nil {
		c.updater.quitForRelaunch()
		return
	}
	if c.shell != nil {
		c.shell.quitting.Store(true)
	}
	if c.app != nil {
		app := c.app
		application.InvokeAsync(func() { app.Quit() })
	}
}

func (c *desktopSystemController) updateRestartTrayLabel() {
	if c.restartItem == nil || c.app == nil {
		return
	}
	c.mu.Lock()
	pending := c.pendingIdleRestart
	c.mu.Unlock()
	label := dt("重启 Clowder AI", "Restart Clowder AI")
	if pending {
		label = dt("重启 Clowder AI（待空闲自动重启）", "Restart Clowder AI (Pending Idle)")
	}
	item := c.restartItem
	application.InvokeAsync(func() { item.SetLabel(label) })
}

func (c *desktopSystemController) RefreshLocale() {
	c.updateRestartTrayLabel()
}

func (c *desktopSystemController) OnTrayRestartClick() {
	go func() {
		res, err := c.Restart(desktopSystemRestartRequest{Mode: "auto", Reason: "tray restart"})
		if err != nil {
			c.showError(dt("重启失败", "Restart Failed"), err.Error())
			return
		}
		if res.Status == "confirm_required" {
			c.showRestartConfirmDialog(res.WorkingTopics)
		}
	}()
}

func (c *desktopSystemController) RequestQuit() {
	if c.shell != nil && c.shell.backendCtrl != nil {
		syncCtx, syncCancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
		_, _, _ = c.shell.backendCtrl.syncTargetIdentity(syncCtx)
		syncCancel()
	}
	_, attached := c.currentBackend()
	if attached {
		c.quitNow()
		return
	}
	working, err := c.queryWorkingTopicsWithErr()
	if err == nil && len(working) == 0 {
		c.quitNow()
		return
	}
	c.showQuitConfirmDialog(working, err)
}

func prepareDesktopRestart(url, reason string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_, err := handoff.RequestPlannedRestart(ctx, url, handoff.PlannedRestartRequest{Reason: reason})
	return err
}

func (c *desktopSystemController) quitWithPlannedRestart() {
	url, attached := c.currentBackend()
	if !attached {
		if err := prepareDesktopRestart(url, "desktop quit"); err != nil {
			c.showError(dt("保存续跑失败", "Could Not Save Tasks"), err.Error())
			return
		}
	}
	c.quitNow()
}

func (c *desktopSystemController) quitNow() {
	c.StopIdleWatcher()
	if c.quitAppFn != nil {
		c.quitAppFn()
		return
	}
	if c.shell != nil {
		c.shell.quitting.Store(true)
	}
	if c.app != nil {
		app := c.app
		application.InvokeAsync(func() { app.Quit() })
	}
}

func formatTopicSample(topics []string) string {
	const limit = 3
	if len(topics) == 0 {
		return ""
	}
	if len(topics) <= limit {
		return strings.Join(topics, "、")
	}
	return strings.Join(topics[:limit], "、") + fmt.Sprintf(" 等 %d 个", len(topics))
}

func (c *desktopSystemController) showRestartConfirmDialog(working []string) {
	if c.app == nil {
		return
	}
	sample := formatTopicSample(working)
	var msg string
	if len(working) == 0 {
		msg = dt(
			"暂时无法确认后台任务运行状态。你可以等待空闲后自动重启，或立即重启（运行中的任务将自动续跑）。",
			"Unable to confirm whether background tasks are running. You can restart once idle is confirmed, or restart now and auto-resume.",
		)
	} else {
		msg = dt(
			fmt.Sprintf("当前有 %d 个话题正在运行（%s）。你可以等待它们完成后自动重启，或立即重启（运行中的任务将自动续跑）。", len(working), sample),
			fmt.Sprintf("%d topic(s) are currently running (%s). You can restart automatically once idle, or restart now and auto-resume.", len(working), sample),
		)
	}
	application.InvokeAsync(func() {
		dlg := c.app.Dialog.Question().
			SetTitle(dt("有任务正在运行", "Active Tasks Running")).
			SetMessage(msg)
		if c.mainWin != nil && c.mainWin.IsVisible() {
			dlg.AttachToWindow(c.mainWin)
		}
		idleBtn := dlg.AddButton(dt("空闲后自动重启", "Restart When Idle")).SetAsDefault()
		idleBtn.OnClick(func() {
			go func() {
				_, _ = c.Restart(desktopSystemRestartRequest{Mode: "when_idle", Reason: "tray restart when idle"})
			}()
		})
		nowBtn := dlg.AddButton(dt("立即重启（自动续跑）", "Restart Now (Auto-Resume)"))
		nowBtn.OnClick(func() {
			go func() { _, _ = c.Restart(desktopSystemRestartRequest{Mode: "now", Reason: "tray restart now"}) }()
		})
		cancelBtn := dlg.AddButton(dt("取消", "Cancel")).SetAsCancel()
		dlg.SetDefaultButton(idleBtn)
		dlg.SetCancelButton(cancelBtn)
		dlg.Show()
	})
}

func (c *desktopSystemController) showQuitConfirmDialog(working []string, queryErr error) {
	if c.app == nil {
		if queryErr == nil && len(working) == 0 {
			c.quitNow()
		}
		return
	}
	var msg string
	if queryErr != nil {
		msg = dt(
			"暂时无法确认后台是否仍有任务在运行，现在退出可能会中断正在进行的任务，确定要退出吗？",
			"Unable to confirm whether background tasks are still running. Quitting now may interrupt active tasks. Quit anyway?",
		)
	} else {
		sample := formatTopicSample(working)
		msg = dt(
			fmt.Sprintf("当前有 %d 个话题正在后台运行（%s）。保存后，5 分钟内重新打开可自动续跑。直接退出会中断任务。", len(working), sample),
			fmt.Sprintf("%d topic(s) are currently running in the background (%s). Save and reopen within 5 minutes to resume automatically. Quitting without saving interrupts these tasks.", len(working), sample),
		)
	}
	application.InvokeAsync(func() {
		dlg := c.app.Dialog.Question().
			SetTitle(dt("仍有任务正在运行", "Tasks Still Running")).
			SetMessage(msg)
		if c.mainWin != nil && c.mainWin.IsVisible() {
			dlg.AttachToWindow(c.mainWin)
		}
		cancelBtn := dlg.AddButton(dt("取消", "Cancel")).SetAsDefault().SetAsCancel()
		quitLabel := dt("仍要退出", "Quit Anyway")
		if queryErr == nil {
			dlg.AddButton(dt("保存续跑并退出", "Save and Quit")).OnClick(func() { go c.quitWithPlannedRestart() })
			quitLabel = dt("直接退出", "Quit Without Saving")
		}
		dlg.AddButton(quitLabel).OnClick(c.quitNow)
		dlg.SetDefaultButton(cancelBtn)
		dlg.SetCancelButton(cancelBtn)
		dlg.Show()
	})
}

func (c *desktopSystemController) showError(title, msg string) {
	if c.app == nil {
		log.Printf("error: %s: %s", title, msg)
		return
	}
	application.InvokeAsync(func() {
		dlg := c.app.Dialog.Error().SetTitle(title).SetMessage(msg)
		if c.mainWin != nil && c.mainWin.IsVisible() {
			dlg.AttachToWindow(c.mainWin)
		}
		dlg.Show()
	})
}
