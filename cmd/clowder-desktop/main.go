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
	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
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

//go:embed assets/icon-dark.png
var appIconDark []byte

//go:embed assets/dock-light.png
var dockLightIcon []byte

//go:embed assets/dock-dark.png
var dockDarkIcon []byte

//go:embed assets/tray.png
var trayIcon []byte

//go:embed assets/tray-dark.png
var trayIconDark []byte

var (
	hidePredecessorFromDockFn    = hidePredecessorFromDock
	checkPlatformTrayAvailableFn = platformTrayAvailable
	resolveCLIBinaryFn           = resolveCLIBinary
	spawnServeFn                 = handoff.SpawnServe
)

type backendTarget struct {
	URL      string
	Attached bool
	PID      int
}

type desktopShell struct {
	quitting          atomic.Bool
	keepBackendOnQuit atomic.Bool
	uiReady           atomic.Bool
	navCompleted      atomic.Bool
	dataPath          string
	startHidden       bool

	uiMu          sync.Mutex
	app           *application.App
	mainWin       *application.WebviewWindow
	revealWindow  func()
	trayHidden    func() bool
	tray          *application.SystemTray
	bridge        *desktopBridge
	badgeCtrl     *wailsBadgeController
	sysCtrl       *desktopSystemController
	hasThemeDark  bool
	lastThemeDark bool

	startExe         string
	startDesktopInst *updater.DesktopInstall
	backendCtrl      *desktopBackendController
	watchdogStop     chan struct{}
	stopWatchdogOnce sync.Once
}

func main() {
	initPlatformOverlayScrollbars()
	netproxy.InstallDefaultTransport()

	addr, dataPath := parseDesktopFlags(os.Args[1:])
	procutil.SanitizeProcessEnvForDaemon()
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
	if closeLog, logErr := applog.InitFile(handoff.LogPath(dataPath)); logErr == nil {
		defer closeLog()
	}

	quietRestart, quietHidden := updater.TakeQuietRestart(filepath.Dir(dataPath))
	shell := newDesktopShell()
	shell.dataPath = dataPath
	shell.startHidden = quietRestart && quietHidden
	takingOver := handoff.HasHandoverOffer(dataPath)
	applog.Info("desktop", "start", "version", version, "pid", os.Getpid(), "takingOver", takingOver, "quietHidden", shell.startHidden)
	if !useWailsSingleInstance() && !takingOver {
		if !acquireDesktopInstanceWithWait(dataPath, 1500*time.Millisecond) {
			log.Println("another Clowder AI desktop instance is already running; exiting duplicate launch")
			return
		}
	}

	backend, err := resolveOrStartBackend(addr, dataPath, version)
	if err != nil {
		applog.Error("desktop", "startup.failed", "err", err)
		log.Fatalf("clowder desktop startup failed: %v", err)
	}
	applog.Info("desktop", "backend.ready", "url", backend.URL, "attached", backend.Attached, "pid", backend.PID)
	syncInitialDesktopLocale(backend.URL)

	shell.backendCtrl = newDesktopBackendController(backend, addr, dataPath, version, &shell.quitting)
	safeNotifier := shell.initBridge(backend.URL)
	if !useWailsSingleInstance() {
		if takingOver {
			_ = acquireDesktopInstanceWithWait(dataPath, 5*time.Second)
		}
		shell.writeDesktopState()
	}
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
	addr := fs.String("addr", handoff.DefaultListenAddr, "HTTP listen address")
	dataPath := fs.String("data", handoff.DefaultDBPath(), "SQLite database path")
	// Ignore OS-injected launcher args (e.g. macOS -psn_0_...) without failing startup.
	_ = fs.Parse(filterDesktopArgs(args))
	return *addr, filepath.Clean(*dataPath)
}

func newDesktopShell() *desktopShell {
	// Capture executable & bundle path before any in-place update retires the bundle aside.
	startExe, _ := handoff.ResolveExecutablePath()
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

func (s *desktopShell) writeDesktopState() {
	s.uiMu.Lock()
	br := s.bridge
	s.uiMu.Unlock()
	controlPort, quitToken := 0, ""
	if br != nil {
		controlPort, quitToken = br.port, br.quitToken
	}
	_ = updater.WriteDesktopStateWithControl(s.dataPath, os.Getpid(), version, controlPort, quitToken)
}

func (s *desktopShell) currentBackendURL() string {
	curURL, _ := s.backendCtrl.Current()
	return curURL
}

func (s *desktopShell) cleanup() {
	s.quitting.Store(true)
	s.stopWatchdog()
	updater.RemoveDesktopStateIfOwner(s.dataPath, os.Getpid())
	releaseDesktopInstance()
	s.uiMu.Lock()
	curBridge, curBadge, curSys := s.bridge, s.badgeCtrl, s.sysCtrl
	s.uiMu.Unlock()
	if curSys != nil {
		curSys.StopIdleWatcher()
	}
	if curBadge != nil {
		curBadge.Close()
	}
	cleanupPlatformAppIcon()
	if curBridge != nil {
		_ = curBridge.Close()
	}
	keepBackend := s.keepBackendOnQuit.Load()
	if !keepBackend && strings.TrimSpace(s.dataPath) != "" {
		keepBackend = updater.TakeKeepBackendOnQuit(filepath.Dir(s.dataPath))
	}
	if !keepBackend && s.backendCtrl != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if err := s.backendCtrl.ShutdownManaged(ctx, "desktop quit"); err != nil {
			applog.Warn("desktop", "backend.shutdown_failed", "err", err)
		}
	}
}

func resolveOrStartBackend(addr, dataPath, _ string) (*backendTarget, error) {
	// 0. If a predecessor (including legacy v2.1.0 embedded desktop) is actively
	//    offering a hot handover socket, spawn the companion CLI immediately so it
	//    takes over the listening FD instead of re-attaching to the exiting predecessor.
	if handoff.HasHandoverOffer(dataPath) {
		return spawnCompanionBackend(addr, dataPath)
	}

	// 1. Reuse an already-running Clowder server recorded in server.json if healthy.
	//    When the previous desktop shell crashed, its detached `--managed-by-desktop`
	//    server stays alive and is re-attached here with Attached=false so active
	//    agents keep running and explicit quit still cleans it up.
	if st, err := handoff.ReadState(dataPath); err == nil && st != nil {
		if strings.TrimSpace(st.Addr) != "" {
			if _, ok := handoff.QueryHealth(st.Addr); ok {
				managed := st.ManagedByDesktop
				pid := st.PID
				rtCtx, rtCancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
				if rt, rtErr := handoff.QueryRuntime(rtCtx, st.Addr); rtErr == nil {
					managed = rt.ManagedByDesktop && runtimeMatchesDataDir(rt, dataPath)
					if rt.PID > 0 {
						pid = rt.PID
					}
				}
				rtCancel()
				return &backendTarget{
					URL:      handoff.NormalizeLoopbackURL(st.Addr),
					Attached: !managed,
					PID:      pid,
				}, nil
			}
		}
		// Never launch a second engine against the same database while the recorded
		// server process is still alive (e.g. transiently stalled under heavy load).
		if st.PID > 0 && handoff.IsProcessAlive(st.PID) {
			return nil, fmt.Errorf("existing clowder server (pid=%d) is still running for %s but did not answer /api/v1/health", st.PID, dataPath)
		}
	}
	// 2. Non-Windows may reuse an independent server listening on the requested address.
	//    Windows only trusts the server.json identity record above.
	//    Never claim desktop-managed ownership over a server whose DataDir belongs to
	//    a different data directory.
	if runtime.GOOS != "windows" {
		if _, ok := handoff.QueryHealth(addr); ok {
			managed := false
			pid := 0
			rtCtx, rtCancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
			if rt, rtErr := handoff.QueryRuntime(rtCtx, addr); rtErr == nil {
				managed = rt.ManagedByDesktop && runtimeMatchesDataDir(rt, dataPath)
				pid = rt.PID
			}
			rtCancel()
			return &backendTarget{
				URL:      handoff.NormalizeLoopbackURL(addr),
				Attached: !managed,
				PID:      pid,
			}, nil
		}
	}

	return spawnCompanionBackend(addr, dataPath)
}

func spawnCompanionBackend(addr, dataPath string) (*backendTarget, error) {
	cliBin := resolveCLIBinaryFn()
	if cliBin == "" {
		binName := "clowder"
		if runtime.GOOS == "windows" {
			binName = "clowder.exe"
		}
		return nil, fmt.Errorf(
			"companion %s executable not found beside clowder-desktop or in PATH; please reinstall or extract the full Clowder AI package",
			binName,
		)
	}
	spawned, err := spawnServeFn(context.Background(), handoff.SpawnOptions{
		CLIBinPath:       cliBin,
		Addr:             addr,
		DataPath:         dataPath,
		ManagedByDesktop: true,
		ReadyTimeout:     20 * time.Second,
	})
	if err != nil {
		return nil, fmt.Errorf("start companion clowder server: %w", err)
	}
	return &backendTarget{
		URL:      spawned.URL,
		Attached: false,
		PID:      spawned.PID,
	}, nil
}

// resolveCLIBinary locates the companion `clowder` CLI executable used both as
// the local backend engine (`clowder serve`) and by Agents for `clowder ping/peer/work/db`.
func resolveCLIBinary() string {
	binName := "clowder"
	if runtime.GOOS == "windows" {
		binName = "clowder.exe"
	}

	if exe, err := handoff.ResolveExecutablePath(); err == nil && exe != "" {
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
	return ""
}

func isExecutableFile(path string) bool {
	fi, err := os.Stat(path)
	return err == nil && !fi.IsDir()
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
