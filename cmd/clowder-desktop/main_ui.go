package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"runtime"
	"strings"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

const firstShowTimeout = 3 * time.Second

func waitForFirstShow(ctx context.Context, delay time.Duration, show func()) {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
	case <-timer.C:
		if ctx.Err() == nil {
			show()
		}
	}
}

const defaultStartupUIReadyTimeout = 15 * time.Second

func webViewNavCompletedEvent(goos string) (events.WindowEventType, bool) {
	switch goos {
	case "darwin":
		return events.Mac.WebViewDidFinishNavigation, true
	case "windows":
		return events.Windows.WebViewNavigationCompleted, true
	case "linux":
		return events.Linux.WindowLoadFinished, true
	default:
		return 0, false
	}
}

func (s *desktopShell) resolvedBackendURL(fallback string) string {
	if s.backendCtrl != nil {
		if curURL, _ := s.backendCtrl.Current(); curURL != "" {
			return curURL
		}
	}
	return fallback
}

func (s *desktopShell) reloadMainWindowURL() string {
	s.uiMu.Lock()
	br := s.bridge
	s.uiMu.Unlock()
	curURL := s.resolvedBackendURL("")
	if br == nil || strings.TrimSpace(curURL) == "" {
		return ""
	}
	return br.ReloadWindowURL(curURL, s.reloadSeq.Add(1))
}

func (s *desktopShell) reloadMainWindow() error {
	s.uiMu.Lock()
	win := s.mainWin
	s.uiMu.Unlock()
	if win == nil {
		return errors.New("main window is unavailable")
	}
	targetURL := s.reloadMainWindowURL()
	application.InvokeAsync(func() {
		if targetURL != "" {
			win.SetURL(targetURL)
			return
		}
		win.Reload()
	})
	return nil
}

func (s *desktopShell) markUIReady(fallbackURL string, startedAt time.Time) {
	if s.uiReady.CompareAndSwap(false, true) {
		applog.Info("desktop", "ui.ready", "url", s.resolvedBackendURL(fallbackURL), "elapsedMs", time.Since(startedAt).Milliseconds())
	}
	s.uiMu.Lock()
	badgeCtrl := s.badgeCtrl
	s.uiMu.Unlock()
	if badgeCtrl != nil {
		badgeCtrl.Reapply()
	}
}

func watchStartupUIReady(
	startHidden bool,
	timeout time.Duration,
	stopCh <-chan struct{},
	quitting, uiReady, navCompleted *atomic.Bool,
	onTimeout func(navDone bool),
) {
	if startHidden || timeout <= 0 || onTimeout == nil {
		return
	}
	go func() {
		timer := time.NewTimer(timeout)
		defer timer.Stop()
		select {
		case <-stopCh:
			return
		case <-timer.C:
		}
		if (quitting != nil && quitting.Load()) || (uiReady != nil && uiReady.Load()) {
			return
		}
		navDone := navCompleted != nil && navCompleted.Load()
		onTimeout(navDone)
	}()
}

func (s *desktopShell) showMainWindow() {
	if s.quitting.Load() {
		return
	}
	s.uiMu.Lock()
	reveal := s.revealWindow
	s.uiMu.Unlock()
	if reveal != nil {
		reveal()
	}
}

func (s *desktopShell) initBridge(backendURL string) *safeNotificationService {
	safeNotifier := newSafeNotificationService()
	br, err := startDesktopBridge(backendURL, safeNotifier, s.showMainWindow)
	if err != nil {
		log.Printf("warn: desktop notification bridge unavailable: %v", err)
	} else {
		safeNotifier.SetClickHandler(br.EmitNotificationClick)
	}
	s.uiMu.Lock()
	s.bridge = br
	s.uiMu.Unlock()
	return safeNotifier
}

func (s *desktopShell) createApplication(safeNotifier *safeNotificationService, cleanupDesktop func()) *application.App {
	var singleInst *application.SingleInstanceOptions
	if useWailsSingleInstance() {
		singleInst = &application.SingleInstanceOptions{
			UniqueID: "com.clowder-ai.desktop",
			OnSecondInstanceLaunch: func(_ application.SecondInstanceData) {
				s.showMainWindow()
			},
		}
	}

	var onError func(error)
	if runtime.GOOS == "windows" {
		onError = func(err error) {
			errCtx := desktopErrorContext{quitting: s.quitting.Load(), uiReady: s.uiReady.Load()}
			handleDesktopError(err, errCtx, s.currentBackendURL, cleanupDesktop)
		}
	}
	newApp := application.New(application.Options{
		Windows: application.WindowsOptions{
			WndProcInterceptor:    desktopWindowProc,
			AdditionalBrowserArgs: desktopProxyBrowserArgs(),
		},
		Name:        "Clowder AI",
		Description: dt("本地多 Agent 协作工作台", "Local Multi-Agent Collaboration Workbench"),
		Icon:        appIcon,
		Services: []application.Service{
			application.NewService(safeNotifier),
		},
		Mac: application.MacOptions{
			ApplicationShouldTerminateAfterLastWindowClosed: false,
		},
		SingleInstance: singleInst,
		ShouldQuit:     s.shouldQuit,
		OnShutdown:     cleanupDesktop,
		ErrorHandler:   onError,
	})
	s.uiMu.Lock()
	s.app = newApp
	br := s.bridge
	s.uiMu.Unlock()
	if br != nil {
		br.SetOpenURLHandler(func(rawURL string) error { return openAppURL(newApp, rawURL) })
	}
	// Standard app menu ensures Cmd+C/V/X/A/Z/Q work properly inside macOS WKWebView.
	newApp.Menu.Set(application.DefaultApplicationMenu())
	return newApp
}

func (s *desktopShell) shouldQuit() bool {
	s.uiMu.Lock()
	ctrl := s.sysCtrl
	s.uiMu.Unlock()
	if !s.quitting.Load() && ctrl != nil {
		go ctrl.RequestQuit()
		return false
	}
	s.quitting.Store(true)
	return true
}

func (s *desktopShell) initMainWindow(app *application.App, backendURL string) {
	s.uiMu.Lock()
	br := s.bridge
	s.uiMu.Unlock()

	windowURL := backendURL
	if br != nil {
		windowURL = br.WindowURL(backendURL)
	}

	winOpts := buildMainWindowOptions(windowURL, func() {
		_ = s.reloadMainWindow()
	})
	winOpts.Hidden = true // Apply geometry before mapping the native window.
	startedAt := time.Now()
	if br != nil {
		br.SetUIReadyHandler(func() { s.markUIReady(backendURL, startedAt) })
	}
	newWin := app.Window.NewWithOptions(winOpts)
	reveal, hide, trayHidden := bindPlacement(app, newWin, s.dataPath+".window.json", winOpts, s.startHidden, &s.quitting)
	fallback, stopFallback := context.WithCancel(context.Background())
	app.OnShutdown(stopFallback)
	autoShow := func() { stopFallback(); reveal(false) }
	if navEv, ok := webViewNavCompletedEvent(runtime.GOOS); ok {
		newWin.OnWindowEvent(navEv, func(*application.WindowEvent) {
			if s.navCompleted.CompareAndSwap(false, true) {
				autoShow()
				applog.Info("desktop", "webview.nav_completed", "url", s.resolvedBackendURL(backendURL), "elapsedMs", time.Since(startedAt).Milliseconds())
			}
		})
	}
	watchStartupUIReady(s.startHidden, defaultStartupUIReadyTimeout, s.watchdogStop, &s.quitting, &s.uiReady, &s.navCompleted, func(navDone bool) {
		applog.Warn("desktop", "ui.ready_timeout", "url", s.resolvedBackendURL(backendURL), "navCompleted", navDone, "timeout", defaultStartupUIReadyTimeout.String())
	})
	s.uiMu.Lock()
	s.mainWin = newWin
	s.trayHidden = trayHidden
	s.revealWindow = func() { stopFallback(); reveal(true) }
	s.uiMu.Unlock()
	var onActivated func()
	if br != nil {
		br.browserShell = s
		installBrowser(br, newWin)
		winCtrl := newWailsWindowController(newWin, br.EmitWindowState)
		winCtrl.onThemeChange = s.applyThemeIcons
		br.SetWindowController(winCtrl)
		br.SetDownloadHandler(newWailsDownloadController(app, newWin, s.currentBackendURL))
		onActivated = func() { go winCtrl.emitIfChanged() }
	}
	registerDeferredActivationFocus(newWin, winOpts.Frameless, onActivated, embeddedBrowserOwnsActivation)

	// Closing the window hides it to the system tray so background Agents and MCP stay alive.
	// When the tray is unavailable (e.g. UIPI blocks Shell_NotifyIcon), fall back to quitting
	// instead of hiding the window into an unreachable background process.
	newWin.RegisterHook(events.Common.WindowClosing, func(e *application.WindowEvent) {
		handleMainWindowClosing(
			s.quitting.Load(),
			s.canHideToTray(),
			hide,
			e.Cancel,
			s.requestWindowCloseQuit,
		)
	})
	app.Event.OnApplicationEvent(events.Common.ApplicationStarted, func(_ *application.ApplicationEvent) {
		s.writeDesktopState()
		// A failed navigation must not strand the window.
		if !s.startHidden {
			go waitForFirstShow(fallback, firstShowTimeout, autoShow)
		}
	})
	app.Event.OnApplicationEvent(events.Mac.ApplicationShouldHandleReopen, func(_ *application.ApplicationEvent) {
		s.showMainWindow()
	})
}

func formatDesktopModeLabel(urlStr string, attached bool) string {
	if attached {
		return dt(
			fmt.Sprintf("版本 %s · 后台服务 (%s)", version, urlStr),
			fmt.Sprintf("Version %s · External Server (%s)", version, urlStr),
		)
	}
	return dt(
		fmt.Sprintf("版本 %s · 内置服务 (%s)", version, urlStr),
		fmt.Sprintf("Version %s · Embedded Server (%s)", version, urlStr),
	)
}

type trayClickTarget interface {
	OnClick(func()) *application.SystemTray
	OnDoubleClick(func()) *application.SystemTray
}

// trayClickShowsMainWindow reports whether primary clicks on the system tray
// icon should restore the main window directly. On macOS, leaving clickHandler
// nil preserves the native menu bar behavior of opening the tray menu on left
// click (while Dock clicks reopen the window).
func trayClickShowsMainWindow(goos string) bool {
	return goos != "darwin"
}

func bindTrayClickHandlers(tray trayClickTarget, goos string, onShow func()) {
	if tray == nil || onShow == nil || !trayClickShowsMainWindow(goos) {
		return
	}
	tray.OnClick(onShow)
	tray.OnDoubleClick(onShow)
}

func handleMainWindowClosing(quitting bool, canHide bool, hide func(), cancel func(), requestQuit func()) {
	if quitting {
		return
	}
	if cancel != nil {
		cancel()
	}
	if canHide {
		if hide != nil {
			hide()
		}
		return
	}
	if requestQuit != nil {
		requestQuit()
	}
}

func (s *desktopShell) canHideToTray() bool {
	if runtime.GOOS == "darwin" {
		return true
	}
	s.uiMu.Lock()
	hasTray := s.tray != nil
	s.uiMu.Unlock()
	if !hasTray {
		return false
	}
	ok, _ := checkPlatformTrayAvailableFn()
	return ok
}

func (s *desktopShell) requestWindowCloseQuit() {
	s.uiMu.Lock()
	sysCtrl, a := s.sysCtrl, s.app
	s.uiMu.Unlock()
	if sysCtrl != nil {
		go sysCtrl.RequestQuit()
		return
	}
	s.quitting.Store(true)
	if a != nil {
		application.InvokeAsync(func() { a.Quit() })
	}
}

func (s *desktopShell) applyThemeIcons(dark bool) {
	s.uiMu.Lock()
	s.hasThemeDark = true
	s.lastThemeDark = dark
	mainWin := s.mainWin
	tray := s.tray
	badgeCtrl := s.badgeCtrl
	s.uiMu.Unlock()

	applyPlatformAppIcon(mainWin, dark)
	if badgeCtrl != nil {
		badgeCtrl.SetDarkMode(dark)
		return
	}
	if tray != nil {
		iconBytes := trayIconForTheme(dark)
		application.InvokeAsync(func() {
			tray.SetIcon(iconBytes)
		})
	}
}

func (s *desktopShell) initTrayAndWatchers(app *application.App, backend *backendTarget) {
	s.uiMu.Lock()
	mainWin, br := s.mainWin, s.bridge
	initialDark := s.hasThemeDark && s.lastThemeDark
	s.uiMu.Unlock()

	newTray := app.SystemTray.New()
	newTray.SetIcon(trayIconForTheme(initialDark))
	newTray.SetTooltip("Clowder AI")
	newBadgeCtrl := newWailsBadgeController(mainWin, newTray, initialDark)
	bindTrayClickHandlers(newTray, runtime.GOOS, func() {
		newBadgeCtrl.HidePopover()
		s.showMainWindow()
	})
	s.uiMu.Lock()
	s.tray = newTray
	s.badgeCtrl = newBadgeCtrl
	s.uiMu.Unlock()
	if br != nil {
		br.SetBadgeController(newBadgeCtrl)
		newBadgeCtrl.AttachPopover(
			newTray,
			func(topicID string) {
				br.EmitNotificationClick(notificationClickEvent{Kind: "social", TopicID: topicID})
			},
			br.EmitTrayPrivacyChanged,
		)
	}
	mainWin.OnWindowEvent(events.Common.WindowShow, func(*application.WindowEvent) { newBadgeCtrl.Reapply() })
	mainWin.OnWindowEvent(events.Common.WindowRestore, func(*application.WindowEvent) { newBadgeCtrl.Reapply() })

	infoItem, deskUpdater, refreshLocale := s.buildTrayMenu(app, newTray, mainWin, br, newBadgeCtrl, backend)
	localeWatcher := newDesktopLocaleWatcher(refreshLocale)
	localeWatcher.Start(backend.URL, s.watchdogStop)

	s.wireBackendChangeWatcher(infoItem, deskUpdater, localeWatcher)
	s.backendCtrl.StartAttachedWatchdog(s.watchdogStop)
}

func (s *desktopShell) buildTrayMenu(
	app *application.App,
	tray *application.SystemTray,
	mainWin *application.WebviewWindow,
	br *desktopBridge,
	badgeCtrl *wailsBadgeController,
	backend *backendTarget,
) (*application.MenuItem, *desktopUpdater, func(i18n.Locale)) {
	trayMenu := app.NewMenu()
	openWinItem := trayMenu.Add(dt("打开 Clowder AI", "Open Clowder AI"))
	openWinItem.OnClick(func(_ *application.Context) { s.showMainWindow() })

	openBrowserItem := trayMenu.Add(dt("在浏览器中打开", "Open in Browser"))
	openBrowserItem.OnClick(func(_ *application.Context) {
		curURL, _ := s.backendCtrl.Current()
		if curURL != "" {
			if err := openAppURL(app, curURL); err != nil {
				log.Printf("desktop: open browser: %v", err)
			}
		}
	})

	var sysCtrl *desktopSystemController
	reloadUIItem := trayMenu.Add(dt("重新加载界面", "Reload Interface"))
	reloadUIItem.OnClick(func(_ *application.Context) {
		if sysCtrl != nil {
			_ = sysCtrl.ReloadUI()
		}
	})
	trayMenu.AddSeparator()

	autostartItem := addAutostartMenuItem(app, trayMenu, func(enabled bool) {
		if sysCtrl != nil {
			sysCtrl.SyncAutostartFromTray(enabled)
		}
	})
	infoItem := trayMenu.Add(formatDesktopModeLabel(backend.URL, backend.Attached))
	infoItem.SetEnabled(false)

	var deskUpdater *desktopUpdater
	updateItem := trayMenu.Add(dt("检查更新…", "Check for Updates…"))
	updateItem.OnClick(func(_ *application.Context) {
		if deskUpdater != nil {
			deskUpdater.OnMenuClick()
		}
	})
	deskUpdater = newDesktopUpdater(app, mainWin, backend.URL, backend.Attached, &s.quitting, &s.keepBackendOnQuit, updateItem, version)
	deskUpdater.revealWindow = s.showMainWindow
	deskUpdater.trayHidden = s.trayHidden
	deskUpdater.SetBuildDate(buildDate)
	deskUpdater.SetDataPath(s.dataPath)
	if br != nil {
		br.SetUpdateHandler(deskUpdater)
		br.SetBackendRecoverHandler(s.backendCtrl.RecoverNow)
		deskUpdater.SetCallbacks(br.EmitUpdateStatus, br.EmitOpenUpdateModal)
		deskUpdater.SetProgressCallback(br.EmitUpdateProgress)
	}
	deskUpdater.StartBackgroundLoop()

	openLogItem := trayMenu.Add(dt("打开运行日志", "Open Log File"))
	openLogItem.OnClick(func(_ *application.Context) {
		if sysCtrl != nil {
			if _, err := sysCtrl.OpenPath("log"); err != nil {
				log.Printf("desktop: open log: %v", err)
			}
		}
	})
	openDataDirItem := trayMenu.Add(dt("打开数据目录", "Open Data Folder"))
	openDataDirItem.OnClick(func(_ *application.Context) {
		if sysCtrl != nil {
			if _, err := sysCtrl.OpenPath("data_dir"); err != nil {
				log.Printf("desktop: open data dir: %v", err)
			}
		}
	})
	restartItem := trayMenu.Add(dt("重启 Clowder AI", "Restart Clowder AI"))
	restartItem.OnClick(func(_ *application.Context) {
		if sysCtrl != nil {
			sysCtrl.OnTrayRestartClick()
		}
	})

	sysCtrl = newDesktopSystemController(s, app, mainWin, br, deskUpdater, autostartItem, restartItem)
	s.uiMu.Lock()
	s.sysCtrl = sysCtrl
	s.uiMu.Unlock()
	if br != nil {
		br.SetSystemHandler(sysCtrl)
		br.SetPluginAuthHandler(newDesktopPluginAuthController(s.dataPath))
	}

	trayMenu.AddSeparator()
	quitItem := trayMenu.Add(dt("退出 Clowder AI", "Quit Clowder AI"))
	quitItem.OnClick(func(_ *application.Context) {
		if sysCtrl != nil {
			go sysCtrl.RequestQuit()
			return
		}
		s.quitting.Store(true)
		app.Quit()
	})
	tray.SetMenu(trayMenu)

	refreshLocale := func(_ i18n.Locale) {
		curURL, attached := s.backendCtrl.Current()
		application.InvokeAsync(func() {
			openWinItem.SetLabel(dt("打开 Clowder AI", "Open Clowder AI"))
			openBrowserItem.SetLabel(dt("在浏览器中打开", "Open in Browser"))
			reloadUIItem.SetLabel(dt("重新加载界面", "Reload Interface"))
			if autostartItem != nil {
				autostartItem.SetLabel(dt("开机自启", "Launch at Login"))
			}
			infoItem.SetLabel(formatDesktopModeLabel(curURL, attached))
			if deskUpdater != nil {
				deskUpdater.RefreshLocale()
			}
			openLogItem.SetLabel(dt("打开运行日志", "Open Log File"))
			openDataDirItem.SetLabel(dt("打开数据目录", "Open Data Folder"))
			if sysCtrl != nil {
				sysCtrl.RefreshLocale()
			}
			quitItem.SetLabel(dt("退出 Clowder AI", "Quit Clowder AI"))
			if badgeCtrl != nil {
				badgeCtrl.RefreshLocale()
			}
		})
	}
	return infoItem, deskUpdater, refreshLocale
}

func addAutostartMenuItem(app *application.App, trayMenu *application.Menu, onToggle func(bool)) *application.MenuItem {
	autostartEnabled, err := app.Autostart.IsEnabled()
	if err != nil {
		return nil
	}
	item := trayMenu.AddCheckbox(dt("开机自启", "Launch at Login"), autostartEnabled)
	item.OnClick(func(_ *application.Context) {
		if onToggle != nil {
			onToggle(item.Checked())
			return
		}
		if item.Checked() {
			if err := app.Autostart.Enable(); err != nil {
				log.Printf("warn: enable autostart: %v", err)
				item.SetChecked(false)
			}
			return
		}
		if err := app.Autostart.Disable(); err != nil {
			log.Printf("warn: disable autostart: %v", err)
			item.SetChecked(true)
		}
	})
	return item
}

func (s *desktopShell) wireBackendChangeWatcher(
	infoItem *application.MenuItem,
	deskUpdater *desktopUpdater,
	localeWatcher *desktopLocaleWatcher,
) {
	s.backendCtrl.SetOnBackendChanged(func(prevURL string, next *backendTarget) {
		if next == nil {
			return
		}
		s.uiMu.Lock()
		w, br, curSys := s.mainWin, s.bridge, s.sysCtrl
		s.uiMu.Unlock()
		if br != nil {
			_ = br.SetAllowedOrigin(next.URL)
		}
		if curSys != nil {
			curSys.emitState()
		}
		if deskUpdater != nil {
			deskUpdater.SetBackend(next.URL, next.Attached)
		}
		localeWatcher.SetBackendURL(next.URL)
		nextWindowURL := next.URL
		if br != nil {
			nextWindowURL = br.WindowURL(next.URL)
		}
		urlChanged := normalizeOriginOrURL(prevURL) != normalizeOriginOrURL(next.URL)
		application.InvokeAsync(func() {
			infoItem.SetLabel(formatDesktopModeLabel(next.URL, next.Attached))
			if urlChanged && w != nil {
				w.SetURL(nextWindowURL)
			}
		})
	})
}
