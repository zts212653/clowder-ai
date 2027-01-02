package localserver

import (
	"context"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const DefaultListenAddr = handoff.DefaultListenAddr

// State records the currently running local Clowder server on disk (server.json).
type State = handoff.State

// HealthSnapshot represents the response from GET /api/v1/health.
type HealthSnapshot = handoff.HealthSnapshot

// Options configures a local embedded Clowder HTTP server instance.
type Options struct {
	Addr             string
	DataPath         string
	Version          string
	BuildDate        string
	CLIBinPath       string
	SeedCwdProject   bool
	ManagedByDesktop bool
	Handover         *HandoverHooks
	// SkipHandoverTake disables checking handover.json on startup (used in unit tests).
	SkipHandoverTake bool
}

// Instance is a running local Clowder HTTP server with clean shutdown and optional hot handover.
type Instance struct {
	addr             string
	url              string
	dataPath         string
	version          string
	pid              int
	managedByDesktop bool
	startedAt        time.Time

	dirLockMu sync.Mutex
	dirLock   *handoff.ServerLock

	ln             net.Listener
	st             *store.Store
	eng            *engine.Engine
	srv            *server.Server
	httpSrv        *http.Server
	serveCh        chan error
	drainedCh      chan struct{}
	drainOnce      sync.Once
	shutdownCh     chan struct{}
	shutdownOnce   sync.Once
	predecessorPID int
	tookOver       bool

	bridgeCancel context.CancelFunc
	logCloser    func() error

	handoverHooks   *HandoverHooks
	handoverMu      sync.Mutex
	handoverActive  bool
	handedOff       atomic.Bool
	resetResumeFn   func()
	resetLeaseGen   uint64
	resetLeaseTimer *time.Timer

	idleRestartMu     sync.Mutex
	restartRunning    bool
	idleRestartCancel context.CancelFunc
	idlePollInterval  time.Duration
	idleStableTicks   int
	idleRestartExecFn func(server.DeferRestartRequest) error

	closeOnce sync.Once
	closeErr  error
}

// DefaultDBPath returns CLOWDER_DATA_PATH when set in the environment,
// otherwise ~/.clowder-l/clowder.db.
func DefaultDBPath() string { return handoff.DefaultDBPath() }

// NormalizeLoopbackURL normalizes a listen address such as ":3030" or "0.0.0.0:3030"
// into a reachable loopback HTTP base URL.
func NormalizeLoopbackURL(addr string) string { return handoff.NormalizeLoopbackURL(addr) }

const maxLoopbackPortFallbacks = 20

// listenLocal binds addr. On Windows, an occupied loopback port is retried on a
// bounded sequence of next ports and the successfully bound listener is kept.
// Port 0, non-loopback addresses and non-conflict errors are returned unchanged.
func listenLocal(addr string) (net.Listener, string, error) {
	ln, err := net.Listen("tcp", addr)
	if err == nil {
		if strings.HasSuffix(addr, ":0") {
			return ln, ln.Addr().String(), nil
		}
		return ln, addr, nil
	}
	if goruntime.GOOS != "windows" || !isAddrInUse(err) {
		return nil, "", err
	}
	host, portText, splitErr := net.SplitHostPort(addr)
	if splitErr != nil {
		return nil, "", err
	}
	port, convErr := strconv.Atoi(portText)
	if convErr != nil || port <= 0 || port > 65535 || !isLoopbackHost(host) {
		return nil, "", err
	}
	for offset := 1; offset <= maxLoopbackPortFallbacks && port+offset <= 65535; offset++ {
		next, nextErr := net.Listen("tcp", net.JoinHostPort(host, strconv.Itoa(port+offset)))
		if nextErr == nil {
			actual := next.Addr().String()
			log.Printf("listen %s unavailable (%v); using %s", addr, err, actual)
			return next, actual, nil
		}
		if !isAddrInUse(nextErr) {
			return nil, "", nextErr
		}
	}
	return nil, "", err
}

func isLoopbackHost(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// StatePath returns the path to server.json next to dataPath.
func StatePath(dataPath string) string { return handoff.StatePath(dataPath) }

// LogPath returns the path to server.log next to dataPath.
func LogPath(dataPath string) string { return handoff.LogPath(dataPath) }

// ReadState reads server.json next to dataPath.
func ReadState(dataPath string) (*State, error) { return handoff.ReadState(dataPath) }

// WriteState atomically writes server.json next to dataPath.
func WriteState(dataPath string, st State) error { return handoff.WriteState(dataPath, st) }

// RemoveStateIfOwner deletes server.json if it still belongs to pid.
func RemoveStateIfOwner(dataPath string, pid int) { handoff.RemoveStateIfOwner(dataPath, pid) }

// QueryHealth probes /api/v1/health on addr with a short timeout.
func QueryHealth(addr string) (HealthSnapshot, bool) { return handoff.QueryHealth(addr) }

// ResolveExecutablePath resolves symlinks on os.Executable when possible.
func ResolveExecutablePath() (string, error) { return handoff.ResolveExecutablePath() }

// Start opens the SQLite store, wires runtime/engine/server/library, binds TCP,
// and begins serving HTTP in a background goroutine.
func Start(ctx context.Context, opts Options) (*Instance, error) {
	netproxy.InstallDefaultTransport()
	addr, absData, ver, logCloser, err := resolveStartConfig(opts)
	if err != nil {
		return nil, err
	}
	closeLogOnErr := func() {
		if logCloser != nil {
			_ = logCloser()
		}
	}

	taken, err := tryTakeHandover(opts, absData, ver)
	if err != nil {
		closeLogOnErr()
		return nil, fmt.Errorf("hot handover take failed: %w", err)
	}
	cleanupTaken := func() {
		if taken != nil {
			taken.Close()
			_ = taken.Listener.Close()
		}
	}

	var dirLock *handoff.ServerLock
	if taken != nil {
		dirLock, err = handoff.AcquireServerLockWithWait(absData, 5*time.Second)
	} else {
		dirLock, err = handoff.AcquireServerLock(absData)
	}
	if err != nil {
		cleanupTaken()
		closeLogOnErr()
		return nil, fmt.Errorf("acquire data directory lock: %w", err)
	}
	releaseLockOnErr := func() {
		dirLock.Release()
	}

	if handoff.HasFreshFactoryResetTicket(absData) {
		releaseLockOnErr()
		cleanupTaken()
		closeLogOnErr()
		return nil, fmt.Errorf("factory reset in progress for %s", absData)
	}

	st, err := store.Open(absData)
	if err != nil {
		releaseLockOnErr()
		cleanupTaken()
		closeLogOnErr()
		return nil, fmt.Errorf("open store: %w", err)
	}

	reg, pluginMgr, err := bootstrapRuntimeAndAgents(ctx, st, absData, opts.SeedCwdProject, taken != nil)
	if err != nil {
		releaseLockOnErr()
		cleanupTaken()
		_ = st.Close()
		closeLogOnErr()
		return nil, err
	}

	ln, actualAddr, err := resolveStartListener(addr, taken)
	if err != nil && opts.ManagedByDesktop && taken == nil && addr != "127.0.0.1:0" {
		log.Printf("warn: listen %s failed (%v); falling back to ephemeral port", addr, err)
		ln, actualAddr, err = resolveStartListener("127.0.0.1:0", nil)
	}
	if err != nil {
		releaseLockOnErr()
		_ = st.Close()
		closeLogOnErr()
		return nil, fmt.Errorf("listen %s: %w", addr, err)
	}
	baseURL := NormalizeLoopbackURL(actualAddr)
	cliBin := resolveStartCLIBin(opts.CLIBinPath)

	eng := initStartEngine(st, reg, baseURL, cliBin, absData)
	mainPort := listenPortFrom(ln, actualAddr)
	srv, startedAt := wireStartServer(ctx, st, eng, reg, pluginMgr, absData, baseURL, cliBin, ver, mainPort)
	srv.SetBuildDate(opts.BuildDate)
	srv.SetDesktopEmbedded(opts.ManagedByDesktop || (opts.Handover != nil && opts.Handover.DesktopEmbedded))
	srv.SetManagedByDesktop(opts.ManagedByDesktop)

	pid := os.Getpid()
	httpSrv := &http.Server{
		Addr:              actualAddr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	inst := newStartInstance(actualAddr, baseURL, absData, ver, pid, opts.ManagedByDesktop, dirLock, ln, st, eng, srv, httpSrv, nil, logCloser, opts.Handover, taken)
	inst.startedAt = startedAt
	if err := launchStartInstance(ctx, inst, taken); err != nil {
		return nil, err
	}
	return inst, nil
}

func resolveStartConfig(opts Options) (addr, absData, ver string, logCloser func() error, err error) {
	addr = strings.TrimSpace(opts.Addr)
	if addr == "" {
		addr = DefaultListenAddr
	}
	dataPath := strings.TrimSpace(opts.DataPath)
	if dataPath == "" {
		dataPath = DefaultDBPath()
	}
	absData, err = filepath.Abs(dataPath)
	if err != nil {
		return "", "", "", nil, err
	}
	if lc, logErr := applog.InitFile(LogPath(absData)); logErr == nil {
		logCloser = lc
	}
	ver = strings.TrimSpace(opts.Version)
	if ver == "" {
		ver = "dev"
	}
	return addr, absData, ver, logCloser, nil
}

func tryTakeHandover(opts Options, absData, ver string) (*handoff.Taken, error) {
	if opts.SkipHandoverTake || !handoff.Supported() {
		return nil, nil
	}
	taken, takeErr := handoff.Take(filepath.Dir(absData), absData, handoff.Hello{
		PID:     os.Getpid(),
		Version: ver,
	}, 20*time.Second)
	if takeErr != nil {
		log.Printf("error: hot handover take failed (aborting startup to protect running predecessor): %v", takeErr)
		return nil, takeErr
	}
	return taken, nil
}

func recoverStoreOnStart(ctx context.Context, st *store.Store, taken *handoff.Taken) ([]handoff.ActiveSlot, []string) {
	var keepTopicIDs, keepMsgIDs []string
	var allTakenSlots []handoff.ActiveSlot
	if taken != nil {
		allTakenSlots = taken.Meta.AllActiveSlots()
		topicSeen := map[string]struct{}{}
		for _, sl := range allTakenSlots {
			if sl.TopicID != "" {
				if _, ok := topicSeen[sl.TopicID]; !ok {
					topicSeen[sl.TopicID] = struct{}{}
					keepTopicIDs = append(keepTopicIDs, sl.TopicID)
				}
			}
			if sl.MessageID != "" {
				keepMsgIDs = append(keepMsgIDs, sl.MessageID)
			}
		}
	}
	n, interrupted, err := st.MarkInterruptedStreamingMessagesExcept(ctx, keepTopicIDs, keepMsgIDs)
	if err != nil {
		log.Printf("warn: mark interrupted messages: %v", err)
	} else if n > 0 {
		log.Printf("recovered %d interrupted streaming message(s) from previous run", n)
	}

	return allTakenSlots, interrupted
}

var detectReadyAdaptersFn = runtime.DetectReadyAdapters

func bootstrapRuntimeAndAgents(ctx context.Context, st *store.Store, absData string, seedCwd, isHandover bool) (*runtime.Registry, *plugins.Manager, error) {
	runtime.HydrateProcessPATH(false)
	reg := runtime.NewDefaultRegistry()
	pluginMgr := plugins.NewManager(plugins.DefaultPluginsDir(absData), reg)
	server.AttachPluginRegistries(pluginMgr)
	if loadedPlugins := pluginMgr.Reload(); len(loadedPlugins) > 0 {
		log.Printf("loaded %d external plugin(s) from %s", len(loadedPlugins), pluginMgr.Dir())
	}

	if !isHandover {
		needProvision, err := st.NeedsAutoProvisionAgents(ctx)
		if err != nil {
			return nil, nil, fmt.Errorf("check auto-provision agents: %w", err)
		}
		if needProvision {
			autoCtx, autoCancel := context.WithTimeout(ctx, 4*time.Second)
			readyAdapters, _, skippedUnauth := detectReadyAdaptersFn(autoCtx)
			autoCancel()
			if seeded, err := st.AutoProvisionAgents(ctx, readyAdapters); err != nil {
				return nil, nil, fmt.Errorf("auto-provision agents: %w", err)
			} else if len(seeded) > 0 {
				names := make([]string, 0, len(seeded))
				for _, a := range seeded {
					names = append(names, a.DisplayName)
				}
				if len(skippedUnauth) > 0 {
					log.Printf("auto-provisioned %d agent(s) from ready local CLIs: %s (skipped unauthenticated: %s)", len(seeded), strings.Join(names, ", "), strings.Join(skippedUnauth, ", "))
				} else {
					log.Printf("auto-provisioned %d agent(s) from ready local CLIs: %s", len(seeded), strings.Join(names, ", "))
				}
			} else if len(skippedUnauth) > 0 {
				log.Printf("skipped auto-provisioning %d unauthenticated local CLI(s): %s", len(skippedUnauth), strings.Join(skippedUnauth, ", "))
			}
		}
	}

	if seedCwd {
		if projs, err := st.ListProjects(ctx); err == nil && len(projs) == 0 {
			if wd, err := os.Getwd(); err == nil && wd != "" && filepath.Dir(wd) != wd {
				_, _ = st.EnsureProject(ctx, "", wd)
			}
		}
	}
	return reg, pluginMgr, nil
}

func resolveStartListener(addr string, taken *handoff.Taken) (net.Listener, string, error) {
	if taken == nil {
		return listenLocal(addr)
	}
	actualAddr := strings.TrimSpace(taken.Meta.Addr)
	if actualAddr == "" {
		actualAddr = taken.Listener.Addr().String()
	}
	return taken.Listener, actualAddr, nil
}

func resolveStartCLIBin(override string) string {
	cliBin := strings.TrimSpace(override)
	if cliBin == "" {
		cliBin, _ = ResolveExecutablePath()
	}
	return cliBin
}

func initStartEngine(
	st *store.Store,
	reg *runtime.Registry,
	baseURL, cliBin, absData string,
) *engine.Engine {
	eng := engine.New(st, reg)
	eng.SetCLIEnv(baseURL, cliBin, absData)
	return eng
}

func listenPortFrom(ln net.Listener, actualAddr string) int {
	if ln != nil {
		if tcpAddr, ok := ln.Addr().(*net.TCPAddr); ok && tcpAddr.Port > 0 {
			return tcpAddr.Port
		}
	}
	if _, portStr, err := net.SplitHostPort(strings.TrimSpace(actualAddr)); err == nil {
		if p, err := strconv.Atoi(portStr); err == nil && p > 0 && p <= 65535 {
			return p
		}
	}
	return 0
}

func wireStartServer(
	ctx context.Context,
	st *store.Store,
	eng *engine.Engine,
	reg *runtime.Registry,
	pluginMgr *plugins.Manager,
	absData, baseURL, cliBin, ver string,
	mainPort int,
) (*server.Server, time.Time) {
	srv := server.New(st, eng, reg)
	srv.SetPluginsManager(pluginMgr)
	if mainPort > 0 {
		srv.SetReservedPorts(mainPort)
	}
	startedAt := time.Now().UTC().Truncate(time.Second)
	srv.AttachDefaultServices(ctx, absData, ver, startedAt)
	srv.SetBrowserEnv(baseURL, cliBin)
	srv.SetVersion(ver)
	srv.WarmHarnesses(ctx)
	srv.WarmPluginDiscovery()
	return srv, startedAt
}

func newStartInstance(
	actualAddr, baseURL, absData, ver string,
	pid int,
	managedByDesktop bool,
	dirLock *handoff.ServerLock,
	ln net.Listener,
	st *store.Store,
	eng *engine.Engine,
	srv *server.Server,
	httpSrv *http.Server,
	bridgeCancel context.CancelFunc,
	logCloser func() error,
	hooks *HandoverHooks,
	taken *handoff.Taken,
) *Instance {
	inst := &Instance{
		addr:             actualAddr,
		url:              baseURL,
		dataPath:         absData,
		version:          ver,
		pid:              pid,
		managedByDesktop: managedByDesktop,
		dirLock:          dirLock,
		ln:               ln,
		st:               st,
		eng:              eng,
		srv:              srv,
		httpSrv:          httpSrv,
		serveCh:          make(chan error, 1),
		drainedCh:        make(chan struct{}),
		shutdownCh:       make(chan struct{}),
		bridgeCancel:     bridgeCancel,
		logCloser:        logCloser,
		handoverHooks:    hooks,
	}
	if taken != nil {
		inst.tookOver = true
		inst.predecessorPID = taken.Meta.PID
	}
	if hooks != nil {
		srv.SetHandoverHandler(inst.Handover)
	}
	srv.SetPlannedRestartHandler(inst.handlePlannedRestart)
	srv.SetClearPlannedRestartHandler(inst.ClearPlannedRestart)
	srv.SetDeferRestartHandler(inst.handleDeferRestart)
	srv.SetColdRestartHandler(inst.handleColdRestart)
	srv.SetShutdownHandler(inst.handleLocalShutdown)
	srv.SetFactoryResetHandlers(inst.handleLocalBeginFactoryReset, inst.handleLocalResumeFactoryReset)
	return inst
}

func launchStartInstance(ctx context.Context, inst *Instance, taken *handoff.Taken) error {
	var plannedManifest *engine.PlannedRestartManifest
	var interrupted []string
	serveHTTP := func() {
		go func() {
			log.Printf("Clowder AI %s listening on %s (db: %s)", inst.version, inst.url, inst.dataPath)
			if err := inst.httpSrv.Serve(inst.ln); err != nil && err != http.ErrServerClosed && !inst.handedOff.Load() {
				inst.serveCh <- err
			}
			close(inst.serveCh)
		}()
	}

	if taken != nil {
		// Publish server.json before Ack so callers reading state immediately after
		// POST /api/v1/local/handover returns 200 already see the successor PID.
		// If Ack fails, inst.Close() removes our server.json and the predecessor's
		// retakeServerLock() restores its own.
		inst.publishState()
		if ackErr := taken.Ack(); ackErr != nil {
			// Predecessor timed out or aborted the handover before accepting our Ack.
			// Abort before store recovery, attaching bridges, serving HTTP, or starting
			// queues/schedulers so only one engine lives.
			log.Printf("error: hot handover ack failed (%v); aborting successor startup to prevent split-brain", ackErr)
			_ = inst.ln.Close()
			closeCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			_ = inst.Close(closeCtx)
			cancel()
			return fmt.Errorf("hot handover ack failed: %w", ackErr)
		}
		allTakenSlots, _ := recoverStoreOnStart(ctx, inst.st, taken)
		bridgeCtx, bridgeCancel := context.WithCancel(context.Background())
		inst.bridgeCancel = bridgeCancel
		if bridges := taken.Meta.AllBridges(); len(bridges) > 0 {
			inst.eng.AttachUpstreams(bridgeCtx, bridges)
		}
		serveHTTP()
		inst.eng.ResumePersistedQueues(ctx)
		log.Printf("hot handover complete: took over %s from pid %d (%d draining slot(s))",
			inst.addr, taken.Meta.PID, len(allTakenSlots))
	} else {
		_, interrupted = recoverStoreOnStart(ctx, inst.st, nil)
		if m, ok, err := engine.ConsumePlannedRestartManifest(ctx, inst.st); err != nil {
			log.Printf("warn: consume planned restart manifest: %v", err)
		} else if ok {
			plannedManifest = &m
			inst.eng.RegisterRestartTurns(m.Turns)
		}
		if plannedManifest == nil {
			if pausedIDs := inst.eng.PausePendingQueuesOnStartup(ctx); len(pausedIDs) > 0 {
				log.Printf("paused leftover pending queue(s) on %d topic(s) after restart", len(pausedIDs))
			}
		}
		inst.publishState()
		serveHTTP()
		if plannedManifest != nil {
			inst.eng.ResumePersistedQueues(ctx)
		}
	}
	inst.srv.StartScheduler()
	if resumedWakes := inst.eng.ResumeTopicWakes(context.Background()); resumedWakes > 0 {
		log.Printf("resumed %d pending topic wake(s) from previous run", resumedWakes)
	}
	endlessTopicIDs := inst.eng.RecoverStartupTopics(context.Background(), plannedManifest, interrupted...)
	if len(endlessTopicIDs) > 0 {
		log.Printf("resumed %d endless topic(s) from previous run", len(endlessTopicIDs))
	}
	if plannedManifest != nil && len(plannedManifest.Turns) > 0 {
		log.Printf("planned restart handover detected (%s): scheduling %d interrupted turn(s) for auto-resume",
			plannedManifest.Reason, len(plannedManifest.Turns))
	}
	return nil
}

// Addr returns the listening address (host:port).
func (inst *Instance) Addr() string { return inst.addr }

// URL returns the loopback HTTP base URL.
func (inst *Instance) URL() string { return inst.url }

// Err returns a channel that yields any fatal Serve error and closes on exit.
func (inst *Instance) Err() <-chan error { return inst.serveCh }

// ShutdownRequested is closed when POST /api/v1/local/shutdown asks this server to exit gracefully.
func (inst *Instance) ShutdownRequested() <-chan struct{} { return inst.shutdownCh }

func (inst *Instance) handleLocalShutdown(_ context.Context, req server.ShutdownRequest) error {
	if !inst.managedByDesktop {
		return handoff.ErrDesktopManagedRequired
	}
	inst.handoverMu.Lock()
	if inst.handedOff.Load() {
		inst.handoverMu.Unlock()
		return nil
	}
	inst.handoverMu.Unlock()
	log.Printf("local shutdown requested (%s); shutting down server cleanly", strings.TrimSpace(req.Reason))
	// Defer closing shutdownCh briefly so the HTTP 200 response flushes before Close() runs.
	time.AfterFunc(40*time.Millisecond, func() {
		inst.shutdownOnce.Do(func() {
			close(inst.shutdownCh)
		})
	})
	return nil
}

func (inst *Instance) releaseServerLock() {
	inst.dirLockMu.Lock()
	lock := inst.dirLock
	inst.dirLock = nil
	inst.dirLockMu.Unlock()
	lock.Release()
}

func (inst *Instance) publishState() {
	if err := WriteState(inst.dataPath, State{
		PID:              inst.pid,
		Addr:             inst.addr,
		DataPath:         inst.dataPath,
		Version:          inst.version,
		StartedAt:        inst.startedAt.Format(time.RFC3339),
		LogPath:          LogPath(inst.dataPath),
		ManagedByDesktop: inst.managedByDesktop,
	}); err != nil {
		log.Printf("warn: write server state: %v", err)
	}
}

func (inst *Instance) retakeServerLock() bool {
	inst.dirLockMu.Lock()
	if inst.dirLock != nil {
		inst.dirLockMu.Unlock()
		return true
	}
	inst.dirLockMu.Unlock()
	lock, err := handoff.AcquireServerLockWithWait(inst.dataPath, 5*time.Second)
	if err != nil {
		log.Printf("error: re-acquire data directory lock after handover rollback failed: %v", err)
		return false
	}
	inst.dirLockMu.Lock()
	if inst.dirLock == nil {
		inst.dirLock = lock
	} else {
		lock.Release()
	}
	inst.dirLockMu.Unlock()
	// An aborted successor may have replaced and removed server.json before returning the lock.
	inst.publishState()
	return true
}

// Drained returns a channel that closes once this instance has handed off to a
// successor and finished draining all in-flight turns.
func (inst *Instance) Drained() <-chan struct{} { return inst.drainedCh }

// TookOver reports whether this instance started by inheriting a live socket via hot handover.
func (inst *Instance) TookOver() bool { return inst != nil && inst.tookOver }

// PredecessorPID returns the PID of the instance this one took over from (0 if normal startup).
func (inst *Instance) PredecessorPID() int {
	if inst == nil {
		return 0
	}
	return inst.predecessorPID
}

// HandedOff reports whether this instance has handed off its listening socket to a successor.
func (inst *Instance) HandedOff() bool { return inst != nil && inst.handedOff.Load() }

func (inst *Instance) markHandedOff() { inst.handedOff.Store(true) }

// Engine returns the underlying Engine (used in tests and host coordination).
func (inst *Instance) Engine() *engine.Engine { return inst.eng }

// PreparePlannedRestart flushes active streams and persists a one-shot short-TTL
// handover manifest so the next startup automatically resumes interrupted public turns.
func (inst *Instance) PreparePlannedRestart(ctx context.Context, reason string) (engine.PlannedRestartManifest, error) {
	if inst == nil || inst.eng == nil {
		return engine.PlannedRestartManifest{}, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	return inst.eng.PreparePlannedRestart(ctx, reason)
}

// ClearPlannedRestart removes a pending planned-restart manifest (e.g. if relaunch scheduling fails).
func (inst *Instance) ClearPlannedRestart(ctx context.Context) error {
	if inst == nil || inst.eng == nil {
		return nil
	}
	return inst.eng.ClearPlannedRestart(ctx)
}

// CloseForPlannedRestart prepares the planned-restart handover manifest and then closes the instance.
func (inst *Instance) CloseForPlannedRestart(ctx context.Context, reason string) error {
	if inst == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if _, err := inst.PreparePlannedRestart(ctx, reason); err != nil {
		return err
	}
	return inst.Close(ctx)
}

func (inst *Instance) handlePlannedRestart(ctx context.Context, req server.PlannedRestartRequest) (server.PlannedRestartResult, error) {
	manifest, err := inst.PreparePlannedRestart(ctx, req.Reason)
	if err != nil {
		return server.PlannedRestartResult{}, err
	}
	topicSeen := make(map[string]struct{}, len(manifest.Turns))
	topicIDs := make([]string, 0, len(manifest.Turns))
	for _, t := range manifest.Turns {
		if _, ok := topicSeen[t.TopicID]; !ok {
			topicSeen[t.TopicID] = struct{}{}
			topicIDs = append(topicIDs, t.TopicID)
		}
	}
	return server.PlannedRestartResult{
		Status:        "prepared",
		Reason:        manifest.Reason,
		CapturedTurns: len(manifest.Turns),
		TopicIDs:      topicIDs,
	}, nil
}

// Close gracefully stops HTTP serving, cancels active engine work and background
// loops within ctx's deadline, closes the server and store, and removes server.json
// if owned by this process.
func (inst *Instance) Close(ctx context.Context) error {
	if inst == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	inst.closeOnce.Do(func() {
		inst.stopResetLeaseTimer()
		inst.stopIdleRestartWatcher()
		if inst.bridgeCancel != nil {
			inst.bridgeCancel()
		}
		inst.srv.StopStreams()
		inst.srv.StopScheduler()
		inst.eng.CancelAll()
		if err := inst.httpSrv.Shutdown(ctx); err != nil {
			inst.closeErr = err
			_ = inst.httpSrv.Close()
		}
		_ = inst.eng.WaitContext(ctx)
		inst.srv.Close()
		_ = inst.st.Close()
		if inst.logCloser != nil {
			_ = inst.logCloser()
		}
		inst.releaseServerLock()
		RemoveStateIfOwner(inst.dataPath, inst.pid)
	})
	return inst.closeErr
}
