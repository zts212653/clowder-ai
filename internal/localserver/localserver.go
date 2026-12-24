package localserver

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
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
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const DefaultListenAddr = "127.0.0.1:3030"

// State records the currently running local Clowder server on disk (server.json).
type State struct {
	PID       int    `json:"pid"`
	Addr      string `json:"addr"`
	DataPath  string `json:"dataPath"`
	Version   string `json:"version"`
	StartedAt string `json:"startedAt"`
	LogPath   string `json:"logPath"`
}

// HealthSnapshot represents the response from GET /api/v1/health.
type HealthSnapshot struct {
	Status  string `json:"status"`
	Version string `json:"version"`
}

// Options configures a local embedded Clowder HTTP server instance.
type Options struct {
	Addr           string
	DataPath       string
	Version        string
	BuildDate      string
	CLIBinPath     string
	SeedCwdProject bool
	Handover       *HandoverHooks
	// SkipHandoverTake disables checking handover.json on startup (used in unit tests).
	SkipHandoverTake bool
}

// Instance is a running local Clowder HTTP server with clean shutdown and optional hot handover.
type Instance struct {
	addr     string
	url      string
	dataPath string
	version  string
	pid      int

	ln             net.Listener
	st             *store.Store
	eng            *engine.Engine
	srv            *server.Server
	httpSrv        *http.Server
	serveCh        chan error
	drainedCh      chan struct{}
	drainOnce      sync.Once
	predecessorPID int
	tookOver       bool

	bridgeCancel context.CancelFunc
	logCloser    func() error

	handoverHooks  *HandoverHooks
	handoverMu     sync.Mutex
	handoverActive bool
	handedOff      atomic.Bool

	idleRestartMu     sync.Mutex
	idleRestartCancel context.CancelFunc
	idlePollInterval  time.Duration
	idleStableTicks   int
	idleRestartExecFn func(server.DeferRestartRequest) error

	closeOnce sync.Once
	closeErr  error
}

// DefaultDBPath returns CLOWDER_DATA_PATH when set in the environment,
// otherwise ~/.clowder-l/clowder.db (preferring CLOWDER_HOST_HOME when HOME is isolated).
func DefaultDBPath() string {
	if v := strings.TrimSpace(os.Getenv("CLOWDER_DATA_PATH")); v != "" {
		return v
	}
	return filepath.Join(procutil.HostHomeDir(), ".clowder-l", "clowder.db")
}

// NormalizeLoopbackURL normalizes a listen address such as ":3030" or "0.0.0.0:3030"
// into a reachable loopback HTTP base URL.
func NormalizeLoopbackURL(addr string) string {
	addr = strings.TrimSpace(addr)
	if strings.HasPrefix(addr, ":") {
		return "http://127.0.0.1" + addr
	}
	if strings.HasPrefix(addr, "0.0.0.0:") {
		return "http://127.0.0.1:" + strings.TrimPrefix(addr, "0.0.0.0:")
	}
	if strings.HasPrefix(addr, "[::]:") {
		return "http://127.0.0.1:" + strings.TrimPrefix(addr, "[::]:")
	}
	if !strings.HasPrefix(addr, "http://") && !strings.HasPrefix(addr, "https://") {
		return "http://" + addr
	}
	return addr
}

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
func StatePath(dataPath string) string {
	abs, err := filepath.Abs(dataPath)
	if err != nil {
		abs = dataPath
	}
	return filepath.Join(filepath.Dir(abs), "server.json")
}

// LogPath returns the path to server.log next to dataPath.
func LogPath(dataPath string) string {
	abs, err := filepath.Abs(dataPath)
	if err != nil {
		abs = dataPath
	}
	return filepath.Join(filepath.Dir(abs), "server.log")
}

// ReadState reads server.json next to dataPath.
func ReadState(dataPath string) (*State, error) {
	b, err := os.ReadFile(StatePath(dataPath))
	if err != nil {
		return nil, err
	}
	var st State
	if err := json.Unmarshal(b, &st); err != nil {
		return nil, err
	}
	return &st, nil
}

// WriteState atomically writes server.json next to dataPath.
func WriteState(dataPath string, st State) error {
	p := StatePath(dataPath)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	b, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, b, 0o644); err != nil {
		return err
	}
	if err := procutil.RenameWithRetry(tmp, p); err != nil {
		_ = procutil.Remove(tmp)
		return err
	}
	return nil
}

// RemoveStateIfOwner deletes server.json if it still belongs to pid.
func RemoveStateIfOwner(dataPath string, pid int) {
	st, err := ReadState(dataPath)
	if err != nil {
		return
	}
	if st.PID == pid {
		_ = procutil.Remove(StatePath(dataPath))
	}
}

// QueryHealth probes /api/v1/health on addr with a short timeout.
func QueryHealth(addr string) (HealthSnapshot, bool) {
	if strings.TrimSpace(addr) == "" {
		return HealthSnapshot{}, false
	}
	req, err := http.NewRequest(http.MethodGet, NormalizeLoopbackURL(addr)+"/api/v1/health", nil)
	if err != nil {
		return HealthSnapshot{}, false
	}
	// Avoid reusing stale pooled keep-alive connections across hot handover boundaries.
	req.Close = true
	client := &http.Client{Timeout: 1500 * time.Millisecond}
	resp, err := client.Do(req)
	if err != nil {
		return HealthSnapshot{}, false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return HealthSnapshot{}, false
	}
	var h HealthSnapshot
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64*1024)).Decode(&h); err != nil {
		return HealthSnapshot{}, false
	}
	return h, h.Status == "ok"
}

// ResolveExecutablePath resolves symlinks on os.Executable when possible.
func ResolveExecutablePath() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	if resolved, err := procutil.EvalPath(exe); err == nil && resolved != "" {
		return resolved, nil
	}
	return exe, nil
}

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

	taken := tryTakeHandover(opts, absData, ver)
	cleanupTaken := func() {
		if taken != nil {
			taken.Close()
			_ = taken.Listener.Close()
		}
	}

	st, err := store.Open(absData)
	if err != nil {
		cleanupTaken()
		closeLogOnErr()
		return nil, fmt.Errorf("open store: %w", err)
	}

	allTakenSlots, plannedManifest := recoverStoreOnStart(ctx, st, taken)

	reg, pluginMgr, err := bootstrapRuntimeAndAgents(ctx, st, absData, opts.SeedCwdProject)
	if err != nil {
		cleanupTaken()
		_ = st.Close()
		closeLogOnErr()
		return nil, err
	}

	ln, actualAddr, err := resolveStartListener(addr, taken)
	if err != nil {
		_ = st.Close()
		closeLogOnErr()
		return nil, fmt.Errorf("listen %s: %w", addr, err)
	}
	baseURL := NormalizeLoopbackURL(actualAddr)
	cliBin := resolveStartCLIBin(opts.CLIBinPath)

	eng, bridgeCancel := initStartEngine(ctx, st, reg, baseURL, cliBin, absData, taken, plannedManifest)
	mainPort := listenPortFrom(ln, actualAddr)
	srv, startedAt := wireStartServer(ctx, st, eng, reg, pluginMgr, absData, baseURL, cliBin, ver, mainPort)
	srv.SetBuildDate(opts.BuildDate)
	srv.SetDesktopEmbedded(opts.Handover != nil && opts.Handover.DesktopEmbedded)

	pid := os.Getpid()
	if err := WriteState(absData, State{
		PID:       pid,
		Addr:      actualAddr,
		DataPath:  absData,
		Version:   ver,
		StartedAt: startedAt.Format(time.RFC3339),
		LogPath:   LogPath(absData),
	}); err != nil {
		log.Printf("warn: write server state: %v", err)
	}

	httpSrv := &http.Server{
		Addr:              actualAddr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	inst := newStartInstance(actualAddr, baseURL, absData, ver, pid, ln, st, eng, srv, httpSrv, bridgeCancel, logCloser, opts.Handover, taken)
	launchStartInstance(inst, taken, allTakenSlots, plannedManifest)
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

func tryTakeHandover(opts Options, absData, ver string) *handoff.Taken {
	if opts.SkipHandoverTake || !handoff.Supported() {
		return nil
	}
	taken, takeErr := handoff.Take(filepath.Dir(absData), absData, handoff.Hello{
		PID:     os.Getpid(),
		Version: ver,
	}, 20*time.Second)
	if takeErr != nil {
		log.Printf("warn: hot handover take failed (falling back to normal listen): %v", takeErr)
	}
	return taken
}

func recoverStoreOnStart(ctx context.Context, st *store.Store, taken *handoff.Taken) ([]handoff.ActiveSlot, *engine.PlannedRestartManifest) {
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
	if n, err := st.MarkInterruptedStreamingMessagesExcept(ctx, keepTopicIDs, keepMsgIDs); err != nil {
		log.Printf("warn: mark interrupted messages: %v", err)
	} else if n > 0 {
		log.Printf("recovered %d interrupted streaming message(s) from previous run", n)
	}

	// Atomically read and clear any one-shot planned-restart handover manifest.
	// Expired manifests are discarded; crashes/kills/manual stops never write one.
	if taken == nil {
		if m, ok, mErr := engine.ConsumePlannedRestartManifest(ctx, st); mErr != nil {
			log.Printf("warn: consume planned restart manifest: %v", mErr)
		} else if ok {
			return allTakenSlots, &m
		}
	}
	return allTakenSlots, nil
}

func bootstrapRuntimeAndAgents(ctx context.Context, st *store.Store, absData string, seedCwd bool) (*runtime.Registry, *plugins.Manager, error) {
	runtime.HydrateProcessPATH(false)
	reg := runtime.NewDefaultRegistry()
	pluginMgr := plugins.NewManager(plugins.DefaultPluginsDir(absData), reg)
	server.AttachPluginRegistries(pluginMgr)
	if loadedPlugins := pluginMgr.Reload(); len(loadedPlugins) > 0 {
		log.Printf("loaded %d external plugin(s) from %s", len(loadedPlugins), pluginMgr.Dir())
	}

	autoCtx, autoCancel := context.WithTimeout(ctx, 4*time.Second)
	readyAdapters, _, skippedUnauth := runtime.DetectReadyAdapters(autoCtx)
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
	ctx context.Context,
	st *store.Store,
	reg *runtime.Registry,
	baseURL, cliBin, absData string,
	taken *handoff.Taken,
	plannedManifest *engine.PlannedRestartManifest,
) (*engine.Engine, context.CancelFunc) {
	eng := engine.New(st, reg)
	eng.SetCLIEnv(baseURL, cliBin, absData)

	bridgeCtx, bridgeCancel := context.WithCancel(context.Background())
	if taken != nil {
		if bridges := taken.Meta.AllBridges(); len(bridges) > 0 {
			eng.AttachUpstreams(bridgeCtx, bridges)
		}
		eng.ResumePersistedQueues(ctx)
	} else if plannedManifest != nil {
		eng.ResumePersistedQueues(ctx)
	} else if pausedIDs := eng.PausePendingQueuesOnStartup(ctx); len(pausedIDs) > 0 {
		log.Printf("paused leftover pending queue(s) on %d topic(s) after restart", len(pausedIDs))
	}
	return eng, bridgeCancel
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
	pluginMgr.WarmDiscoverCache(ctx)
	return srv, startedAt
}

func newStartInstance(
	actualAddr, baseURL, absData, ver string,
	pid int,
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
		addr:          actualAddr,
		url:           baseURL,
		dataPath:      absData,
		version:       ver,
		pid:           pid,
		ln:            ln,
		st:            st,
		eng:           eng,
		srv:           srv,
		httpSrv:       httpSrv,
		serveCh:       make(chan error, 1),
		drainedCh:     make(chan struct{}),
		bridgeCancel:  bridgeCancel,
		logCloser:     logCloser,
		handoverHooks: hooks,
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
	return inst
}

func launchStartInstance(inst *Instance, taken *handoff.Taken, allTakenSlots []handoff.ActiveSlot, plannedManifest *engine.PlannedRestartManifest) {
	go func() {
		log.Printf("Clowder AI %s listening on %s (db: %s)", inst.version, inst.url, inst.dataPath)
		if err := inst.httpSrv.Serve(inst.ln); err != nil && err != http.ErrServerClosed && !inst.handedOff.Load() {
			inst.serveCh <- err
		}
		close(inst.serveCh)
	}()

	if taken != nil {
		if ackErr := taken.Ack(); ackErr != nil {
			log.Printf("warn: handover ack failed: %v", ackErr)
		} else {
			log.Printf("hot handover complete: took over %s from pid %d (%d draining slot(s))",
				inst.addr, taken.Meta.PID, len(allTakenSlots))
		}
	}

	inst.srv.StartScheduler()

	endlessTopicIDs := inst.eng.RecoverStartupTopics(context.Background(), plannedManifest)
	if len(endlessTopicIDs) > 0 {
		log.Printf("resumed %d endless topic(s) from previous run", len(endlessTopicIDs))
	}
	if plannedManifest != nil && len(plannedManifest.Turns) > 0 {
		log.Printf("planned restart handover detected (%s): scheduling %d interrupted turn(s) for auto-resume",
			plannedManifest.Reason, len(plannedManifest.Turns))
	}
}

// Addr returns the listening address (host:port).
func (inst *Instance) Addr() string { return inst.addr }

// URL returns the loopback HTTP base URL.
func (inst *Instance) URL() string { return inst.url }

// Err returns a channel that yields any fatal Serve error and closes on exit.
func (inst *Instance) Err() <-chan error { return inst.serveCh }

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

// Engine returns the underlying Engine (used in tests and host coordination).
func (inst *Instance) Engine() *engine.Engine { return inst.eng }

// PreparePlannedRestart flushes active streams and persists a one-shot short-TTL
// handover manifest so the next startup automatically resumes interrupted public turns.
// When cancelActive is true, active local turns are canceled immediately and awaited
// briefly so FinalizeMessage persists the planned-restart reason before exit/kill.
func (inst *Instance) PreparePlannedRestart(ctx context.Context, reason string, cancelActive bool) (engine.PlannedRestartManifest, error) {
	if inst == nil || inst.eng == nil {
		return engine.PlannedRestartManifest{}, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	manifest, err := inst.eng.PreparePlannedRestart(ctx, reason)
	if err != nil {
		return engine.PlannedRestartManifest{}, err
	}
	if cancelActive {
		inst.eng.CancelAllForPlannedRestart(reason)
		waitCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		_ = inst.eng.WaitContext(waitCtx)
		cancel()
	}
	return manifest, nil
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
	_, _ = inst.PreparePlannedRestart(ctx, reason, false)
	return inst.Close(ctx)
}

func (inst *Instance) handlePlannedRestart(ctx context.Context, req server.PlannedRestartRequest) (server.PlannedRestartResult, error) {
	manifest, err := inst.PreparePlannedRestart(ctx, req.Reason, req.CancelActive)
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
		RemoveStateIfOwner(inst.dataPath, inst.pid)
		if inst.logCloser != nil {
			_ = inst.logCloser()
		}
	})
	return inst.closeErr
}
