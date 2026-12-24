package main

import (
	"context"
	_ "embed"
	"flag"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/localserver"
	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/storage"
	"github.com/meow-club/clowder-ai-air/internal/updater"
	"github.com/wailsapp/wails/v3/pkg/application"
)

var (
	version   = "dev"
	commit    = "none"
	buildDate = "unknown"
)

//go:embed assets/icon.png
var appIcon []byte

//go:embed assets/tray.png
var trayIcon []byte

var (
	hidePredecessorFromDockFn    = hidePredecessorFromDock
	checkPlatformTrayAvailableFn = platformTrayAvailable
)

type backendTarget struct {
	URL      string
	Attached bool
	Instance *localserver.Instance
}

type desktopShell struct {
	quitting     atomic.Bool
	handedOver   atomic.Bool
	uiReady      atomic.Bool
	navCompleted atomic.Bool
	dataPath     string
	startHidden  bool

	uiMu         sync.Mutex
	app          *application.App
	mainWin      *application.WebviewWindow
	tray         *application.SystemTray
	bridge       *desktopBridge
	badgeCtrl    *wailsBadgeController
	quickBrowser *quickBrowserController
	sysCtrl      *desktopSystemController

	startExe         string
	startDesktopInst *updater.DesktopInstall
	backendCtrl      *desktopBackendController
	watchdogStop     chan struct{}
	stopWatchdogOnce sync.Once
}

func main() {
	procutil.RestoreHostHomeEnv()
	initPlatformOverlayScrollbars()
	netproxy.InstallDefaultTransport()

	addr, dataPath := parseDesktopFlags(os.Args[1:])
	fresh := false
	if nonce := os.Getenv(resetEnv); nonce != "" {
		os.Unsetenv(resetEnv)
		nonce, err := runResetLaunch(dataPath, nonce)
		if err != nil {
			showResetFailure(dataPath, nonce, err)
			return
		}
		fresh = true
	} else if storage.FactoryResetPending(dataPath) {
		log.Print("factory reset in progress")
		return
	}
	if closeLog, logErr := applog.InitFile(localserver.LogPath(dataPath)); logErr == nil {
		defer closeLog()
	}

	quietRestart, quietHidden := updater.TakeQuietRestart(filepath.Dir(dataPath))
	shell := newDesktopShell()
	shell.dataPath = dataPath
	shell.startHidden = quietRestart && quietHidden
	takingOver := localserver.HasHandoverOffer(dataPath)
	applog.Info("desktop", "start", "version", version, "pid", os.Getpid(), "takingOver", takingOver, "quietHidden", shell.startHidden)
	if !useWailsSingleInstance() && !takingOver {
		if !acquireDesktopInstanceWithWait(dataPath, 1500*time.Millisecond) {
			log.Println("another Clowder AI desktop instance is already running; exiting duplicate launch")
			return
		}
	}

	handoverHooks := shell.buildHandoverHooks()
	backend, err := resolveOrStartBackend(addr, dataPath, version, handoverHooks)
	if err != nil {
		applog.Error("desktop", "startup.failed", "err", err)
		log.Fatalf("clowder desktop startup failed: %v", err)
	}
	applog.Info("desktop", "backend.ready", "url", backend.URL, "attached", backend.Attached)
	syncInitialDesktopLocale(backend.URL)

	shell.backendCtrl = newDesktopBackendController(backend, addr, dataPath, version, handoverHooks, &shell.quitting)
	if !useWailsSingleInstance() && takingOver {
		_ = acquireDesktopInstanceWithWait(dataPath, 5*time.Second)
	}
	shell.scheduleRetiredMacAppCleanup(backend)

	safeNotifier := shell.initBridge(backend.URL)
	if fresh && shell.bridge != nil {
		shell.bridge.freshReset.Store(true)
	}
	cleanupDesktop := sync.OnceFunc(shell.cleanup)
	if fallbackIfWebView2Missing(backend.URL, cleanupDesktop) {
		return
	}

	// Probe tray availability before any window exists: Wails v3 does not expose
	// window methods until app.Run starts its event loop, so a hidden launch
	// must decide here whether the window can start hidden at all.
	requestedHidden := shell.startHidden
	effectiveHidden, trayUnavailableReason := resolveEffectiveStartHidden(requestedHidden, checkPlatformTrayAvailableFn)
	shell.startHidden = effectiveHidden
	if trayUnavailableReason != "" {
		applog.Warn("desktop", "tray.unavailable", "reason", trayUnavailableReason)
	}

	app := shell.createApplication(safeNotifier, cleanupDesktop)
	shell.initMainWindow(app, backend.URL)
	shell.initTrayAndWatchers(app, backend)

	if err := app.Run(); err != nil {
		if runtime.GOOS == "windows" && handleDesktopError(err, true, shell.quitting.Load(), shell.uiReady.Load(), shell.currentBackendURL, cleanupDesktop) {
			return
		}
		log.Fatalf("clowder desktop exited with error: %v", err)
	}
}

func parseDesktopFlags(args []string) (string, string) {
	fs := flag.NewFlagSet("clowder-desktop", flag.ContinueOnError)
	addr := fs.String("addr", localserver.DefaultListenAddr, "HTTP listen address")
	dataPath := fs.String("data", localserver.DefaultDBPath(), "SQLite database path")
	// Ignore OS-injected launcher args (e.g. macOS -psn_0_...) without failing startup.
	_ = fs.Parse(filterDesktopArgs(args))
	return *addr, filepath.Clean(*dataPath)
}

func newDesktopShell() *desktopShell {
	// Capture executable & bundle path before any in-place update retires the bundle aside.
	startExe, _ := localserver.ResolveExecutablePath()
	startExe = strings.TrimSuffix(startExe, " (deleted)")
	startDesktopInst, _ := updater.DetectCurrentDesktopInstall()
	if startDesktopInst != nil {
		switch startDesktopInst.Kind {
		case updater.DesktopKindMacApp:
			updater.RemoveRetiredMacApps(startDesktopInst.Path)
		case updater.DesktopKindWinDir:
			updater.RemoveRetiredWindowsBinaries(startDesktopInst)
		}
	}
	return &desktopShell{
		startExe:         startExe,
		startDesktopInst: startDesktopInst,
		watchdogStop:     make(chan struct{}),
	}
}

func syncInitialDesktopLocale(backendURL string) {
	locCtx, locCancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer locCancel()
	if loc, ok := fetchBackendLocale(locCtx, backendURL); ok {
		setDesktopLocale(loc)
	}
}

func (s *desktopShell) stopWatchdog() {
	s.stopWatchdogOnce.Do(func() {
		close(s.watchdogStop)
	})
}

func (s *desktopShell) currentBackendURL() string {
	curURL, _, _ := s.backendCtrl.Current()
	return curURL
}

func (s *desktopShell) scheduleRetiredMacAppCleanup(backend *backendTarget) {
	if backend.Instance == nil || !backend.Instance.TookOver() || backend.Instance.PredecessorPID() <= 0 ||
		s.startDesktopInst == nil || s.startDesktopInst.Kind != updater.DesktopKindMacApp {
		return
	}
	predPID := backend.Instance.PredecessorPID()
	appBundle := s.startDesktopInst.Path
	go func() {
		if waitForPredecessorExit(predPID, 35*time.Minute) {
			updater.RemoveRetiredMacApps(appBundle)
		}
	}()
}

func (s *desktopShell) buildHandoverHooks() *localserver.HandoverHooks {
	return &localserver.HandoverHooks{
		DesktopEmbedded: true,
		LaunchSuccessor: func(_, listenAddr, dbPath string) error {
			return launchDesktopSuccessor(s.startDesktopInst, s.startExe, listenAddr, dbPath)
		},
		BeforeGive: releaseDesktopInstance,
		OnRollback: retakeDesktopInstance,
		OnHandedOver: func(res server.HandoverResult) {
			s.handleHandedOver(res)
		},
		OnDrained: func() {
			s.quitting.Store(true)
			releaseDesktopInstance()
			s.uiMu.Lock()
			a := s.app
			s.uiMu.Unlock()
			if a != nil {
				application.InvokeAsync(func() {
					a.Quit()
				})
			}
		},
	}
}

func (s *desktopShell) handleHandedOver(res server.HandoverResult) {
	s.handedOver.Store(true)
	log.Printf("desktop hot handover: successor pid=%d (%s) is serving %s; hiding predecessor UI while draining %d topic(s)",
		res.NewPID, res.NewVersion, res.Addr, len(res.DrainingTopics))
	s.uiMu.Lock()
	a, w, t, br, bc, qb := s.app, s.mainWin, s.tray, s.bridge, s.badgeCtrl, s.quickBrowser
	s.uiMu.Unlock()
	if qb != nil {
		qb.Close()
	}
	if bc != nil {
		bc.Close()
	}
	if br != nil {
		_ = br.Close()
	}
	var invoke func(func())
	if a != nil {
		invoke = application.InvokeAsync
	}
	var hideWin func()
	if w != nil {
		hideWin = func() { w.Hide() }
	}
	var destroyTray func()
	if t != nil {
		destroyTray = t.Destroy
	}
	hideHandedOverDesktopUI(invoke, hideWin, destroyTray)
}

func (s *desktopShell) cleanup() {
	s.quitting.Store(true)
	s.stopWatchdog()
	releaseDesktopInstance()
	s.uiMu.Lock()
	curBridge, curBadge, curQB, curSys := s.bridge, s.badgeCtrl, s.quickBrowser, s.sysCtrl
	s.uiMu.Unlock()
	if curSys != nil {
		curSys.StopIdleWatcher()
	}
	if curQB != nil {
		curQB.Close()
	}
	if curBadge != nil {
		curBadge.Close()
	}
	if curBridge != nil {
		_ = curBridge.Close()
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = s.backendCtrl.CloseEmbedded(ctx)
}

func resolveOrStartBackend(addr, dataPath, ver string, handover *localserver.HandoverHooks) (*backendTarget, error) {
	// 0. If a predecessor is actively offering a hot handover socket for this dataPath,
	// take over immediately instead of attaching to the draining predecessor.
	if !localserver.HasHandoverOffer(dataPath) {
		// 1. Reuse an already-running Clowder server recorded in server.json if healthy.
		if st, err := localserver.ReadState(dataPath); err == nil && strings.TrimSpace(st.Addr) != "" {
			if _, ok := localserver.QueryHealth(st.Addr); ok {
				return &backendTarget{
					URL:      localserver.NormalizeLoopbackURL(st.Addr),
					Attached: true,
				}, nil
			}
		}
		// 2. Non-Windows may reuse a server listening on the requested address.
		// Windows only trusts the server.json identity record above.
		if runtime.GOOS != "windows" {
			if _, ok := localserver.QueryHealth(addr); ok {
				return &backendTarget{URL: localserver.NormalizeLoopbackURL(addr), Attached: true}, nil
			}
		}
	}

	cliBin := resolveCLIBinary()
	opts := localserver.Options{
		Addr:           addr,
		DataPath:       dataPath,
		Version:        ver,
		BuildDate:      buildDate,
		CLIBinPath:     cliBin,
		SeedCwdProject: false,
		Handover:       handover,
	}
	inst, err := localserver.Start(context.Background(), opts)
	if err != nil && addr != "127.0.0.1:0" {
		// Port may be occupied by an unrelated local app; fall back to an ephemeral loopback port.
		log.Printf("warn: listen %s failed (%v); falling back to ephemeral port", addr, err)
		opts.Addr = "127.0.0.1:0"
		inst, err = localserver.Start(context.Background(), opts)
	}
	if err != nil {
		return nil, fmt.Errorf("start embedded server: %w", err)
	}
	return &backendTarget{
		URL:      inst.URL(),
		Attached: false,
		Instance: inst,
	}, nil
}

func launchDesktopSuccessor(inst *updater.DesktopInstall, fallbackExe, addr, dataPath string) error {
	var extraArgs []string
	if addr != "" && addr != localserver.DefaultListenAddr {
		extraArgs = append(extraArgs, "--addr", addr)
	}
	if dataPath != "" && dataPath != localserver.DefaultDBPath() {
		extraArgs = append(extraArgs, "--data", dataPath)
	}
	if inst != nil {
		return updater.LaunchDesktopBeside(inst, extraArgs...)
	}
	if fallbackExe == "" {
		return fmt.Errorf("desktop executable path is unknown")
	}
	cmd := exec.Command(fallbackExe, extraArgs...)
	cmd.Stdin = nil
	cmd.Stdout = nil
	cmd.Stderr = nil
	if err := cmd.Start(); err != nil {
		return err
	}
	_ = cmd.Process.Release()
	return nil
}

// resolveCLIBinary locates the companion `clowder` CLI executable used by Agents
// for `clowder ping/peer/work/db` and MCP stdio bridges.
func resolveCLIBinary() string {
	binName := "clowder"
	if runtime.GOOS == "windows" {
		binName = "clowder.exe"
	}

	if exe, err := localserver.ResolveExecutablePath(); err == nil && exe != "" {
		exeDir := filepath.Dir(exe)
		candidates := []string{
			// Bundled next to the desktop binary (Windows / Linux)
			filepath.Join(exeDir, binName),
			filepath.Join(exeDir, "bin", binName),
			// Bundled inside macOS .app/Contents/Resources/bin/clowder
			filepath.Join(exeDir, "..", "Resources", "bin", binName),
		}
		for _, c := range candidates {
			if isExecutableFile(c) {
				if abs, err := filepath.Abs(c); err == nil {
					return abs
				}
				return c
			}
		}
	}

	if p, err := exec.LookPath(binName); err == nil && p != "" {
		return p
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		localBin := filepath.Join(home, ".local", "bin", binName)
		if isExecutableFile(localBin) {
			return localBin
		}
	}
	exe, _ := localserver.ResolveExecutablePath()
	return exe
}

func isExecutableFile(path string) bool {
	fi, err := os.Stat(path)
	return err == nil && !fi.IsDir()
}

func hideHandedOverDesktopUI(invoke func(func()), hideWindow func(), destroyTray func()) {
	hide := func() {
		if hideWindow != nil {
			hideWindow()
		}
		if destroyTray != nil {
			destroyTray()
		}
		if hidePredecessorFromDockFn != nil {
			hidePredecessorFromDockFn()
		}
	}
	if invoke != nil {
		invoke(hide)
		return
	}
	hide()
}

func filterDesktopArgs(args []string) []string {
	out := make([]string, 0, len(args))
	for _, a := range args {
		if strings.HasPrefix(a, "-psn_") {
			continue
		}
		out = append(out, a)
	}
	return out
}
