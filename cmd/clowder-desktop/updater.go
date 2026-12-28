package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/updater"
	"github.com/wailsapp/wails/v3/pkg/application"
)

const (
	autoCheckInitialDelay      = 15 * time.Second
	autoCheckInterval          = 1 * time.Hour
	defaultQuitWatchdogTimeout = 8 * time.Second
	defaultIdlePollInterval    = 2 * time.Second
	defaultIdleStableTicks     = 2
)

type desktopUpdater struct {
	app                     *application.App
	mainWin                 *application.WebviewWindow
	revealWindow            func()
	trayHidden              func() bool
	backendURL              string
	attached                bool
	dataPath                string
	quitting                *atomic.Bool
	keepBackendOnQuit       *atomic.Bool
	menuItem                *application.MenuItem
	repo                    string
	apiBase                 string
	currentVersion          string
	onStateChange           func(updater.UpdateStatus)
	onProgress              func(updater.UpdateProgressEvent)
	onOpenModal             func()
	preparePlannedRestartFn func(ctx context.Context, reason string) error
	clearPlannedRestartFn   func(ctx context.Context) error
	scheduleRelaunchFn      func(*updater.DesktopInstall, time.Duration) error
	queryWorkingFn          func(string) ([]string, error)
	supportsHotHandoverFn   func() bool
	quitAppFn               func()
	forceExitFn             func(int)
	appUpdateProviderFn     func() (plugins.ActiveAppUpdateProvider, bool)
	captureAuthFn           func(context.Context, plugins.ActiveAppUpdateProvider) (*plugins.AppUpdateAuthSession, error)
	quitWatchdogTimeout     time.Duration
	idlePollInterval        time.Duration
	idleStableTicks         int

	mu             sync.Mutex
	busy           bool
	notifiedTag    string
	pendingRestart bool
	pendingTag     string
	pendingInstall *updater.DesktopInstall
	pendingRelease *updater.Release
	idleCancel     context.CancelFunc
	status         updater.UpdateStatus
}

func newDesktopUpdater(
	app *application.App,
	mainWin *application.WebviewWindow,
	backendURL string,
	attached bool,
	quitting *atomic.Bool,
	keepBackendOnQuit *atomic.Bool,
	menuItem *application.MenuItem,
	currentVersion string,
) *desktopUpdater {
	repo, apiBase := updater.ResolveRepoAndAPIBase("", "")
	u := &desktopUpdater{
		app:                 app,
		mainWin:             mainWin,
		backendURL:          backendURL,
		attached:            attached,
		quitting:            quitting,
		keepBackendOnQuit:   keepBackendOnQuit,
		menuItem:            menuItem,
		repo:                repo,
		apiBase:             apiBase,
		currentVersion:      currentVersion,
		scheduleRelaunchFn:  updater.ScheduleDesktopRelaunch,
		quitWatchdogTimeout: defaultQuitWatchdogTimeout,
		status: updater.UpdateStatus{
			Managed:             true,
			RuntimeKind:         "desktop",
			SupportsHotHandover: handoff.Supported(),
			CurrentVersion:      currentVersion,
			State:               updater.UpdateStateIdle,
		},
	}
	if app != nil {
		u.forceExitFn = os.Exit
	}
	return u
}

func (u *desktopUpdater) SetCallbacks(onStateChange func(updater.UpdateStatus), onOpenModal func()) {
	u.mu.Lock()
	u.onStateChange = onStateChange
	u.onOpenModal = onOpenModal
	u.mu.Unlock()
}

func (u *desktopUpdater) SetBuildDate(d string) {
	u.mu.Lock()
	u.status.BuildDate = updater.NormalizeBuildDate(d)
	u.mu.Unlock()
}

func (u *desktopUpdater) SetProgressCallback(onProgress func(updater.UpdateProgressEvent)) {
	u.mu.Lock()
	u.onProgress = onProgress
	u.mu.Unlock()
}

func (u *desktopUpdater) SetBackend(backendURL string, attached bool) {
	u.mu.Lock()
	u.backendURL = backendURL
	u.attached = attached
	u.mu.Unlock()
}

func (u *desktopUpdater) getBackend() (string, bool) {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.backendURL, u.attached
}

func (u *desktopUpdater) Status() updater.UpdateStatus {
	u.syncPluginSourceMetadata()
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.copyStatusLocked()
}

func (u *desktopUpdater) copyStatusLocked() updater.UpdateStatus {
	st := u.status
	if len(st.Releases) > 0 {
		rels := make([]updater.UpdateReleaseNote, len(st.Releases))
		for i, rel := range st.Releases {
			if len(rel.Items) > 0 {
				items := make([]updater.ChangelogItem, len(rel.Items))
				copy(items, rel.Items)
				rel.Items = items
			}
			rels[i] = rel
		}
		st.Releases = rels
	}
	if len(st.WorkingTopics) > 0 {
		wt := make([]string, len(st.WorkingTopics))
		copy(wt, st.WorkingTopics)
		st.WorkingTopics = wt
	}
	st.Progress = updater.CloneProgress(st.Progress)
	return st
}

func (u *desktopUpdater) updateStatus(fn func(st *updater.UpdateStatus)) updater.UpdateStatus {
	u.mu.Lock()
	fn(&u.status)
	snap := u.copyStatusLocked()
	cb := u.onStateChange
	u.mu.Unlock()
	if cb != nil {
		cb(snap)
	}
	return snap
}

func (u *desktopUpdater) setMenuLabel(label string, enabled bool) {
	if u.menuItem == nil {
		return
	}
	u.menuItem.SetLabel(label)
	u.menuItem.SetEnabled(enabled)
}

func (u *desktopUpdater) RefreshLocale() {
	u.mu.Lock()
	state := u.status.State
	avail := u.status.Available
	tag := u.status.LatestVersion
	pendingRestart := u.pendingRestart
	pendingTag := u.pendingTag
	u.mu.Unlock()

	switch {
	case pendingRestart && pendingTag != "":
		u.setMenuLabel(dt("已就绪 "+pendingTag+" · 点击重启", "Ready "+pendingTag+" · Click to Restart"), true)
	case state == updater.UpdateStateChecking:
		u.setMenuLabel(dt("正在检查更新…", "Checking for Updates…"), false)
	case state == updater.UpdateStateAuthRequired:
		label := strings.TrimSpace(u.status.AuthLabel)
		if label == "" {
			label = dt("登录检查更新…", "Sign In to Check Updates…")
		}
		u.setMenuLabel(label, true)
	case state == updater.UpdateStateDownloading && tag != "":
		u.setMenuLabel(dt("正在下载更新 "+tag+"…", "Downloading "+tag+"…"), false)
	case state == updater.UpdateStateInstalling && tag != "":
		u.setMenuLabel(dt("正在安装更新 "+tag+"…", "Installing "+tag+"…"), false)
	case state == updater.UpdateStateRestarting && tag != "":
		u.setMenuLabel(dt("正在重启切换 "+tag+"…", "Restarting "+tag+"…"), false)
	case avail && tag != "":
		u.setMenuLabel(dt("发现新版本 "+tag+"…", "Update Available: "+tag+"…"), true)
	default:
		u.setMenuLabel(dt("检查更新…", "Check for Updates…"), true)
	}
}

func (u *desktopUpdater) StartBackgroundLoop() {
	if strings.TrimSpace(os.Getenv("CLOWDER_DISABLE_AUTO_UPDATE")) == "1" {
		return
	}
	forceCheck := strings.TrimSpace(os.Getenv("CLOWDER_FORCE_UPDATE_CHECK")) == "1"
	// Only run silent periodic checks on tagged release builds; local dev/commit builds
	// can still trigger manual checks from the UI or tray menu at any time.
	if !forceCheck && !updater.IsReleaseSemver(u.currentVersion) {
		return
	}
	go func() {
		timer := time.NewTimer(autoCheckInitialDelay)
		defer timer.Stop()
		<-timer.C
		if u.quitting != nil && u.quitting.Load() {
			return
		}
		u.checkInBackground()

		ticker := time.NewTicker(autoCheckInterval)
		defer ticker.Stop()
		for range ticker.C {
			if u.quitting != nil && u.quitting.Load() {
				return
			}
			u.checkInBackground()
		}
	}()
}

// OnMenuClick handles clicking the tray's "检查更新…" / "发现新版本…" / "点击重启" menu item.
func (u *desktopUpdater) OnMenuClick() {
	u.mu.Lock()
	pendingRestart := u.pendingRestart
	install := u.pendingInstall
	tag := u.pendingTag
	hasAvailable := u.status.Available
	onOpenModal := u.onOpenModal
	u.mu.Unlock()

	if pendingRestart && install != nil {
		go u.tryRestartNow(install, tag, false)
		return
	}
	if hasAvailable && onOpenModal != nil {
		u.showWindow()
		onOpenModal()
		return
	}

	go func() {
		st := u.CheckSync(true)
		if st.Available && onOpenModal != nil {
			u.showWindow()
			onOpenModal()
		}
	}()
}

func (u *desktopUpdater) showWindow() {
	if u.revealWindow != nil {
		u.revealWindow()
		return
	}
	if u.mainWin != nil {
		application.InvokeAsync(func() {
			if u.quitting != nil && u.quitting.Load() {
				return
			}
			if u.mainWin.IsMinimised() {
				u.mainWin.UnMinimise()
			}
			u.mainWin.Show()
			u.mainWin.Focus()
		})
	}
}

// CheckAuto honors the shared auto-check preference before contacting GitHub,
// returning the cached status untouched when automatic checks are disabled or
// the backend preference cannot be read.
func (u *desktopUpdater) CheckAuto() updater.UpdateStatus {
	backendURL, _ := u.getBackend()
	client := http.Client{Timeout: 3 * time.Second}
	resp, err := client.Get(strings.TrimRight(backendURL, "/") + "/api/v1/update/auto-check")
	if err != nil {
		return u.Status()
	}
	defer resp.Body.Close()
	var cfg struct {
		Enabled bool `json:"enabled"`
	}
	if resp.StatusCode == http.StatusOK && json.NewDecoder(resp.Body).Decode(&cfg) == nil && cfg.Enabled {
		return u.CheckSync(false)
	}
	return u.Status()
}

// Read the shared preference on every tick, including when the backend runs
// in a separate process. Skip this tick if the preference cannot be read.
func (u *desktopUpdater) checkInBackground() {
	_ = u.CheckAuto()
}

func (u *desktopUpdater) fetchUpdateChannel() updater.ReleaseChannel {
	backendURL, _ := u.getBackend()
	if strings.TrimSpace(backendURL) == "" {
		return updater.ChannelStable
	}
	client := http.Client{Timeout: 3 * time.Second}
	resp, err := client.Get(strings.TrimRight(backendURL, "/") + "/api/v1/update/channel")
	if err != nil {
		return updater.ChannelStable
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return updater.ChannelStable
	}
	var cfg struct {
		Channel string `json:"channel"`
	}
	if json.NewDecoder(resp.Body).Decode(&cfg) != nil {
		return updater.ChannelStable
	}
	ch, ok := updater.NormalizeReleaseChannel(cfg.Channel)
	if !ok {
		return updater.ChannelStable
	}
	return ch
}

// CheckSync checks GitHub Releases synchronously and returns the latest UpdateStatus.
func (u *desktopUpdater) CheckSync(interactive bool) updater.UpdateStatus {
	u.mu.Lock()
	if u.busy || u.pendingRestart {
		snap := u.copyStatusLocked()
		u.mu.Unlock()
		return snap
	}
	u.busy = true
	u.mu.Unlock()

	defer func() {
		u.mu.Lock()
		u.busy = false
		u.mu.Unlock()
	}()

	channel := u.fetchUpdateChannel()
	u.setMenuLabel(dt("正在检查更新…", "Checking for Updates…"), false)
	u.updateStatus(func(st *updater.UpdateStatus) {
		st.Channel = channel
		st.State = updater.UpdateStateChecking
		st.Progress = nil
		st.Error = ""
	})

	if prov, ok := u.resolveAppUpdateProvider(); ok {
		return u.checkWithPluginProvider(prov, channel, interactive)
	}

	rel, asset, hasUpdate, err := updater.CheckDesktopRelease(updater.DesktopReleaseOptions{
		CurrentVersion: u.currentVersion,
		Channel:        channel,
		Repo:           u.repo,
		APIBase:        u.apiBase,
		GOOS:           runtime.GOOS,
		GOARCH:         runtime.GOARCH,
	})

	u.setMenuLabel(dt("检查更新…", "Check for Updates…"), true)
	nowStr := time.Now().UTC().Format(time.RFC3339)

	if err != nil {
		return u.handleCheckSyncError(channel, nowStr, interactive, err)
	}
	isPre := rel.Prerelease || updater.IsPrereleaseVersion(rel.TagName)
	if !hasUpdate {
		return u.handleCheckSyncUpToDate(channel, nowStr, rel, isPre, interactive)
	}
	return u.handleCheckSyncAvailable(channel, nowStr, rel, asset, isPre)
}

func (u *desktopUpdater) handleCheckSyncError(channel updater.ReleaseChannel, nowStr string, interactive bool, err error) updater.UpdateStatus {
	snap := u.updateStatus(func(st *updater.UpdateStatus) {
		st.CheckedAt = nowStr
		st.Channel = channel
		if st.Available {
			st.State = updater.UpdateStateAvailable
		} else {
			st.State = updater.UpdateStateError
		}
		st.Error = err.Error()
	})
	if interactive && (u.mainWin == nil || !u.mainWin.IsVisible()) {
		u.showErrorDialog(dt("检查更新失败", "Update Check Failed"), err.Error())
	} else if !interactive {
		log.Printf("auto-update check skipped: %v", err)
	}
	return snap
}

func (u *desktopUpdater) handleCheckSyncUpToDate(channel updater.ReleaseChannel, nowStr string, rel *updater.Release, isPre, interactive bool) updater.UpdateStatus {
	releaseBody, releaseNotes := updater.ResolveUIReleaseNotesForChannel(u.apiBase, u.repo, u.currentVersion, rel, channel, false)
	return u.recordCheckUpToDate(nil, channel, nowStr, rel, releaseBody, releaseNotes, isPre, interactive)
}

func (u *desktopUpdater) handleCheckSyncAvailable(channel updater.ReleaseChannel, nowStr string, rel *updater.Release, asset *updater.Asset, isPre bool) updater.UpdateStatus {
	releaseBody, releaseNotes := updater.ResolveUIReleaseNotesForChannel(u.apiBase, u.repo, u.currentVersion, rel, channel, true)
	return u.recordCheckAvailable(nil, channel, nowStr, rel, asset, releaseBody, releaseNotes, isPre)
}

// Apply triggers downloading, verifying, installing, and restarting to the latest release.
func (u *desktopUpdater) Apply() (updater.UpdateStatus, error) {
	u.mu.Lock()
	if u.pendingRestart && u.pendingInstall != nil {
		install := u.pendingInstall
		tag := u.pendingTag
		snap := u.copyStatusLocked()
		u.mu.Unlock()
		go u.tryRestartNow(install, tag, true)
		return snap, nil
	}
	if u.busy {
		snap := u.copyStatusLocked()
		u.mu.Unlock()
		return snap, nil
	}
	if !u.status.Available || u.pendingRelease == nil {
		snap := u.copyStatusLocked()
		u.mu.Unlock()
		return snap, errors.New(dt("当前没有待安装的新版本", "No pending update to install"))
	}
	if !u.status.CanSelfUpdate || u.pendingInstall == nil {
		reason := u.status.UnsupportedReason
		if reason == "" {
			reason = dt("当前运行方式不支持应用内自动更新", "In-app auto-update is not supported for this runtime")
		}
		snap := u.copyStatusLocked()
		u.mu.Unlock()
		return snap, errors.New(reason)
	}
	rel := u.pendingRelease
	install := u.pendingInstall
	u.busy = true
	u.mu.Unlock()

	snap := u.updateStatus(func(st *updater.UpdateStatus) {
		st.State = updater.UpdateStateDownloading
		st.AuthRequired = false
		st.AuthHint = ""
		st.Progress = nil
		st.Error = ""
	})
	go u.performUpdate(rel, install)
	return snap, nil
}

// Restart triggers restarting into an already-installed pending update.
func (u *desktopUpdater) Restart() (updater.UpdateStatus, error) {
	u.mu.Lock()
	if !u.pendingRestart || u.pendingInstall == nil {
		snap := u.copyStatusLocked()
		u.mu.Unlock()
		return snap, errors.New(dt("当前没有待重启的新版本", "No pending update awaiting restart"))
	}
	install := u.pendingInstall
	tag := u.pendingTag
	u.mu.Unlock()

	snap := u.updateStatus(func(st *updater.UpdateStatus) {
		st.State = updater.UpdateStateRestarting
		st.Error = ""
	})
	go u.tryRestartNow(install, tag, true)
	return snap, nil
}

// OpenReleasePage opens the latest release HTML URL in the user's browser.
func (u *desktopUpdater) OpenReleasePage() error {
	u.mu.Lock()
	urlStr := strings.TrimSpace(u.status.ReleaseURL)
	u.mu.Unlock()
	if urlStr == "" {
		if prov, ok := u.resolveAppUpdateProvider(); ok && strings.TrimSpace(prov.Spec.ReleaseURL) != "" {
			urlStr = strings.TrimSpace(prov.Spec.ReleaseURL)
		}
	}
	if urlStr == "" {
		urlStr = fmt.Sprintf("https://github.com/%s/releases", u.repo)
	}
	if u.app == nil {
		return errors.New("desktop application is not initialized")
	}
	return openAppURL(u.app, urlStr)
}

func (u *desktopUpdater) performUpdate(rel *updater.Release, install *updater.DesktopInstall) {
	defer func() {
		u.mu.Lock()
		u.busy = false
		u.mu.Unlock()
	}()

	u.setMenuLabel(dt("正在下载更新 "+rel.TagName+"…", "Downloading "+rel.TagName+"…"), false)
	startedAt := time.Now()
	onProgress := u.makeProgressHandler(rel.TagName)

	dlOpts := updater.DesktopReleaseOptions{
		Install:        install,
		CurrentVersion: u.currentVersion,
		TargetVersion:  rel.TagName,
		Release:        rel,
		Repo:           u.repo,
		APIBase:        u.apiBase,
		GOOS:           runtime.GOOS,
		GOARCH:         runtime.GOARCH,
		Force:          true,
		StartedAt:      startedAt,
		OnProgress:     onProgress,
	}
	var (
		prov    plugins.ActiveAppUpdateProvider
		hasProv bool
	)
	if p, ok := u.resolveAppUpdateProvider(); ok {
		prov, hasProv = p, true
		dlOpts.Release = rel
		dlOpts.DownloadAsset = u.makePluginAssetDownloader(prov)
	}
	tag, err := updater.UpdateDesktopFromGitHubRelease(dlOpts)
	if err != nil {
		var authErr *plugins.ErrAppUpdateAuthRequired
		if hasProv && errors.As(err, &authErr) {
			u.handleDownloadAuthRequired(prov, authErr.Error())
			return
		}
		u.setMenuLabel(dt("发现新版本 "+rel.TagName+"…", "Update Available: "+rel.TagName+"…"), true)
		u.updateStatus(func(st *updater.UpdateStatus) {
			var failedPhase updater.UpdateProgressPhase
			if st.Progress != nil {
				failedPhase = st.Progress.Phase
			}
			st.State = updater.UpdateStateError
			st.Progress = nil
			st.Error = formatDesktopUpdateError(failedPhase, err)
		})
		return
	}

	u.mu.Lock()
	u.pendingRestart = true
	u.pendingTag = tag
	u.pendingInstall = install
	u.mu.Unlock()

	u.setMenuLabel(dt("已就绪 "+tag+" · 点击重启", "Ready "+tag+" · Click to Restart"), true)
	u.updateStatus(func(st *updater.UpdateStatus) {
		st.State = updater.UpdateStateRestarting
		st.LatestVersion = tag
		st.Progress = nil
		st.Error = ""
	})

	u.tryRestartNow(install, tag, false)
}

func (u *desktopUpdater) tryRestartNow(install *updater.DesktopInstall, tag string, forceRestart bool) {
	backendURL, attached := u.getBackend()

	// 1. Unix hot handover: transfer the live socket inside `clowder serve` to the
	//    updated CLI binary without interrupting any active topics, then relaunch
	//    this thin desktop shell while keeping the new backend alive across quit.
	hotHandover := handoff.Supported()
	if u.supportsHotHandoverFn != nil {
		hotHandover = u.supportsHotHandoverFn()
	}
	if hotHandover && backendURL != "" {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		_, err := handoff.RequestHandover(ctx, backendURL, handoff.HandoverRequest{
			ExePath: install.CLIBinPath,
			Reason:  "desktop update " + tag,
		})
		cancel()
		if err == nil {
			if u.keepBackendOnQuit != nil {
				u.keepBackendOnQuit.Store(true)
			}
			if err := u.scheduleRelaunch(install, 1*time.Second); err != nil {
				if u.keepBackendOnQuit != nil {
					u.keepBackendOnQuit.Store(false)
				}
				u.updateStatus(func(st *updater.UpdateStatus) {
					st.State = updater.UpdateStateError
					st.Error = dt(
						fmt.Sprintf("已成功更新至 %s，但自动重启失败（%v），请退出后重新打开 Clowder AI。", tag, err),
						fmt.Sprintf("Updated to %s, but auto-relaunch failed (%v). Please quit and reopen Clowder AI.", tag, err),
					)
				})
				return
			}
			u.quitForRelaunch()
			return
		}
		log.Printf("warn: backend hot handover during desktop update failed (%v); falling back to idle-guarded relaunch", err)
	}

	// 2. Non-handover platforms (Windows) with external attached server: only relaunch
	//    this thin desktop shell without interrupting the user's external server.
	if attached {
		if u.keepBackendOnQuit != nil {
			u.keepBackendOnQuit.Store(true)
		}
		if err := u.scheduleRelaunch(install, 1*time.Second); err != nil {
			if u.keepBackendOnQuit != nil {
				u.keepBackendOnQuit.Store(false)
			}
			u.updateStatus(func(st *updater.UpdateStatus) {
				st.State = updater.UpdateStateError
				st.Error = dt(
					fmt.Sprintf("已成功更新至 %s，但自动重启失败（%v），请退出后重新打开 Clowder AI。", tag, err),
					fmt.Sprintf("Updated to %s, but auto-relaunch failed (%v). Please quit and reopen Clowder AI.", tag, err),
				)
			})
			return
		}
		u.quitForRelaunch()
		return
	}

	// 3. Desktop-managed backend on Windows: guard against interrupting active topics unless forced.
	//    Treat runtime query errors (e.g. transient HTTP 503) as fail-safe busy rather than idle.
	if !forceRestart {
		if working, err := u.queryWorking(backendURL); err != nil || len(working) > 0 {
			u.setMenuLabel(dt("已就绪 "+tag+" · 空闲后自动重启", "Ready "+tag+" · Auto-Restart When Idle"), true)
			u.updateStatus(func(st *updater.UpdateStatus) {
				st.State = updater.UpdateStateWaitingIdle
				st.WorkingTopics = working
				st.Error = ""
			})
			u.armIdleRestartWatcher(install, tag)
			return
		}
	}
	u.StopIdleWatcher()

	// Flush active streams and persist a one-shot short-TTL handover manifest BEFORE
	// shutting down the managed clowder serve and relaunching the new desktop shell.
	restartReason := "desktop update " + tag
	prepCtx, prepCancel := context.WithTimeout(context.Background(), 3*time.Second)
	if err := u.preparePlannedRestart(prepCtx, backendURL, restartReason); err != nil {
		log.Printf("warn: prepare planned restart before desktop relaunch: %v", err)
	}
	prepCancel()

	if err := u.scheduleRelaunch(install, 1*time.Second); err != nil {
		clearCtx, clearCancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = u.clearPlannedRestart(clearCtx, backendURL)
		clearCancel()
		u.updateStatus(func(st *updater.UpdateStatus) {
			st.State = updater.UpdateStateError
			st.Error = dt(
				fmt.Sprintf("已成功更新至 %s，但自动重启失败（%v），请退出后重新打开 Clowder AI。", tag, err),
				fmt.Sprintf("Updated to %s, but auto-relaunch failed (%v). Please quit and reopen Clowder AI.", tag, err),
			)
		})
		return
	}
	// Let cleanup() gracefully shut down the old managed `clowder serve` so the relaunched
	// desktop shell immediately spawns the updated `clowder.exe serve` and auto-resumes turns.
	u.quitForRelaunch()
}

func (u *desktopUpdater) preparePlannedRestart(ctx context.Context, backendURL, reason string) error {
	if u.preparePlannedRestartFn != nil {
		return u.preparePlannedRestartFn(ctx, reason)
	}
	if strings.TrimSpace(backendURL) != "" {
		_, err := handoff.RequestPlannedRestart(ctx, backendURL, handoff.PlannedRestartRequest{Reason: reason})
		return err
	}
	return nil
}

func (u *desktopUpdater) clearPlannedRestart(ctx context.Context, backendURL string) error {
	if u.clearPlannedRestartFn != nil {
		return u.clearPlannedRestartFn(ctx)
	}
	if strings.TrimSpace(backendURL) != "" {
		return handoff.ClearPlannedRestart(ctx, backendURL)
	}
	return nil
}

func (u *desktopUpdater) scheduleRelaunch(install *updater.DesktopInstall, delay time.Duration) error {
	if u.scheduleRelaunchFn != nil {
		return u.scheduleRelaunchFn(install, delay)
	}
	return updater.ScheduleDesktopRelaunch(install, delay)
}

// quitForRelaunch terminates the outgoing desktop process cleanly after a
// relauncher has been scheduled, armed with a bounded watchdog so a stalled
// UI/WebView2/background teardown can never leave the relauncher blocked on
// the OS single-instance lock.
func (u *desktopUpdater) quitForRelaunch() {
	u.StopIdleWatcher()
	if u.quitting != nil {
		u.quitting.Store(true)
	}
	if u.forceExitFn != nil {
		timeout := u.quitWatchdogTimeout
		if timeout <= 0 {
			timeout = defaultQuitWatchdogTimeout
		}
		exitFn := u.forceExitFn
		backendURL, attached := u.getBackend()
		keepBackend := u.keepBackendOnQuit != nil && u.keepBackendOnQuit.Load()
		go func() {
			timer := time.NewTimer(timeout)
			defer timer.Stop()
			<-timer.C
			log.Printf("warn: desktop quit exceeded %s during update relaunch; forcing exit so updated app can start", timeout)
			releaseDesktopInstance()
			if !keepBackend && !attached && strings.TrimSpace(backendURL) != "" {
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				_ = handoff.RequestShutdown(ctx, backendURL, "desktop update relaunch timeout")
				cancel()
			}
			exitFn(0)
		}()
	}
	if u.quitAppFn != nil {
		u.quitAppFn()
		return
	}
	if u.app != nil {
		win := u.mainWin
		app := u.app
		application.InvokeAsync(func() {
			if win != nil {
				win.Hide()
			}
			app.Quit()
		})
	}
}
