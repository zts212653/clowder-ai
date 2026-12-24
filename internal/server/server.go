package server

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/browser"
	"github.com/meow-club/clowder-ai-air/internal/cliupdate"
	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/mcprouter"
	"github.com/meow-club/clowder-ai-air/internal/memory"
	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/scheduler"
	"github.com/meow-club/clowder-ai-air/internal/storage"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"github.com/meow-club/clowder-ai-air/internal/term"
	"github.com/meow-club/clowder-ai-air/internal/usage"
	"github.com/meow-club/clowder-ai-air/internal/websearch"
)

//go:embed all:webdist
var embeddedWeb embed.FS

type serverLibraryState struct {
	mgr         *library.Manager
	mcpRouterMu sync.Mutex
	mcpRouter   *mcprouter.Service
}

type serverRemoteState struct {
	relay           *relay.Manager
	friends         *friends.Manager
	groups          *friends.GroupManager
	directGroupMu   sync.Mutex
	reservedPortsMu sync.RWMutex
	reservedPorts   []int
}

type serverMemoryState struct {
	mu             sync.RWMutex
	paused         bool
	svc            *memory.Service
	dir            string
	extractTimeout time.Duration
	dreamTimeout   time.Duration
}

type serverBrowserState struct {
	relay         *browser.Relay
	desktopToken  string
	url           string
	bin           string
	mcpMu         sync.Mutex
	detectedMu    sync.Mutex
	detectedCache []browser.BrowserInfo
	detectedAt    time.Time
}

type serverHarnessState struct {
	mu                      sync.Mutex
	cache                   []runtime.DetectedHarness
	inFlight                chan struct{}
	detectFn                func(context.Context) []runtime.DetectedHarness
	autoProvisionMu         sync.Mutex
	agentMutationMu         sync.Mutex
	loginMgr                *runtime.LoginManager
	authFailureMu           sync.RWMutex
	authFailures            map[agentAuthFailureKey]string
	quotaExhaustedMu        sync.RWMutex
	quotaExhaustions        map[agentQuotaFailureKey]agentQuotaExhaustion
	quotaLastState          map[string]bool
	provisionalQuotaBackoff []time.Duration // optional test override for unverifiable runtime cooldowns
}

type serverSuggestState struct {
	mu     sync.Mutex
	tasks  map[string]*suggestTask
	closed bool
	auto   autoGroups
}

type serverCommonsState struct {
	mu           sync.Mutex
	pathOverride string
	debounce     time.Duration
	watcher      *commonsWatcher
}

type serverUpdateState struct {
	version                  string
	buildDate                string
	appMu                    sync.Mutex
	appMgr                   *serverUpdateManager
	cliMu                    sync.Mutex
	cliMgr                   *cliupdate.Manager
	cliLoop                  *cliUpdateLoop
	cliDismissedMu           sync.Mutex
	cliWorkingTopicsOverride func(context.Context) map[string][]cliupdate.WorkingTopicRef
}

type serverClientErrState struct {
	mu          sync.Mutex
	windowStart time.Time
	count       int
	logFn       func(string)
}

type serverFeedbackState struct {
	mu       sync.Mutex
	dataPath string
}

type serverDiagnosticsState struct {
	clientErr serverClientErrState
	feedback  serverFeedbackState
	telemetry *relay.TelemetryReporter
}

type serverLifecycle struct {
	draining              atomic.Bool
	mu                    sync.Mutex
	ctx                   context.Context
	cancel                context.CancelFunc
	closed                bool
	bgWG                  sync.WaitGroup
	sseStopOnce           sync.Once
	sseStopCh             chan struct{}
	handoverMu            sync.RWMutex
	handoverFn            func(ctx context.Context, req HandoverRequest) (HandoverResult, error)
	plannedRestartFn      func(ctx context.Context, req PlannedRestartRequest) (PlannedRestartResult, error)
	clearPlannedRestartFn func(ctx context.Context) error
	deferRestartFn        func(ctx context.Context, req DeferRestartRequest) (DeferRestartResult, error)
	coldRestartFn         func(ctx context.Context, reason string) error
	restartInFlight       atomic.Bool
	idleRestartPending    atomic.Bool
	startedAt             time.Time
	autoArchiver          *autoArchiveLoop
}

type serverOSHooks struct {
	pickDir            func(ctx context.Context) (string, error)
	pickFiles          func(ctx context.Context) ([]string, error)
	readClipboardPaths func(ctx context.Context) ([]string, error)
	openExtensions     func(opts browser.OpenOptions) (browser.OpenResult, error)
	detectBrowsers     func() []browser.BrowserInfo
	revealDir          func(dir string) error
	removeBrowserDir   func(dir string) error
	removeAttachment   func(path string) error
	revealFile         func(path string) error
	openFile           func(path string) error
	openURL            func(rawURL string) error
	workDownloads      func() (string, error)
	workSnapshotRename func(oldPath, newPath string) error
}

type Server struct {
	store         *store.Store
	engine        *engine.Engine
	runners       *runtime.Registry
	mux           *http.ServeMux
	storage       *storage.Manager
	companion     *companion.Manager
	accounts      *accounts.Manager
	plugins       *plugins.Manager
	webSearch     *websearch.Service
	terms         *term.Manager
	quotas        *usage.QuotaService
	scheduler     *scheduler.Scheduler
	fsWatcher     *fsWatcher
	ingestLimiter *ingestRateLimiter

	libraryState serverLibraryState
	remoteState  serverRemoteState
	memoryState  serverMemoryState
	browserState serverBrowserState
	harnessState serverHarnessState
	suggestState serverSuggestState
	commonsState serverCommonsState
	updateState  serverUpdateState
	diagnostics  serverDiagnosticsState
	lifecycle    serverLifecycle
	osHooks      serverOSHooks
}

// HandoverRequest configures an in-place hot handover triggered via POST /api/v1/local/handover.
type HandoverRequest struct {
	ExePath string `json:"exePath,omitempty"`
	Reason  string `json:"reason,omitempty"`
}

// HandoverResult reports the outcome of a completed hot handover handshake.
type HandoverResult struct {
	Status          string   `json:"status"`
	OldPID          int      `json:"oldPid"`
	OldVersion      string   `json:"oldVersion"`
	NewPID          int      `json:"newPid"`
	NewVersion      string   `json:"newVersion"`
	Addr            string   `json:"addr"`
	DrainingTopics  []string `json:"drainingTopics,omitempty"`
	DesktopEmbedded bool     `json:"desktopEmbedded,omitempty"`
}

// PlannedRestartRequest configures a planned cold restart handover triggered via
// POST /api/v1/local/planned-restart right before stopping the running server.
type PlannedRestartRequest struct {
	Reason       string `json:"reason,omitempty"`
	CancelActive bool   `json:"cancelActive,omitempty"`
}

// PlannedRestartResult reports how many active public turns were captured for auto-resume.
type PlannedRestartResult struct {
	Status        string   `json:"status"`
	Reason        string   `json:"reason,omitempty"`
	CapturedTurns int      `json:"capturedTurns"`
	TopicIDs      []string `json:"topicIds,omitempty"`
}

// DeferRestartRequest arms an automatic idle-triggered restart (used on platforms without
// live TCP socket handover, such as Windows) via POST /api/v1/local/defer-restart.
type DeferRestartRequest struct {
	TargetVersion  string `json:"targetVersion,omitempty"`
	CLIBinPath     string `json:"cliBinPath,omitempty"`
	BackupBinPath  string `json:"backupBinPath,omitempty"`
	DesktopPath    string `json:"desktopPath,omitempty"`
	RestartDesktop bool   `json:"restartDesktop,omitempty"`
	Reason         string `json:"reason,omitempty"`
}

// DeferRestartResult reports whether the running server or desktop host armed an automatic
// idle-triggered restart watcher.
type DeferRestartResult struct {
	Armed         bool     `json:"armed"`
	Mode          string   `json:"mode,omitempty"` // "desktop" | "server"
	TargetVersion string   `json:"targetVersion,omitempty"`
	WorkingTopics []string `json:"workingTopics,omitempty"`
}

func New(st *store.Store, eng *engine.Engine, runners *runtime.Registry) *Server {
	lifeCtx, lifeCancel := context.WithCancel(context.Background())
	s := &Server{
		store:         st,
		engine:        eng,
		runners:       runners,
		webSearch:     websearch.NewService(),
		terms:         term.NewManager(),
		quotas:        usage.NewQuotaService(st),
		scheduler:     scheduler.New(st, eng),
		mux:           http.NewServeMux(),
		ingestLimiter: newIngestRateLimiter(defaultIngestRateLimit, defaultIngestRateWindow),
		browserState: serverBrowserState{
			relay: browser.NewRelay(),
		},
		lifecycle: serverLifecycle{
			ctx:          lifeCtx,
			cancel:       lifeCancel,
			sseStopCh:    make(chan struct{}),
			autoArchiver: newAutoArchiveLoop(eng),
		},
		osHooks: serverOSHooks{
			pickDir:            pickLocalFolderOS,
			pickFiles:          pickLocalFilesOS,
			readClipboardPaths: readClipboardPathsOS,
			openExtensions:     browser.OpenExtensions,
			detectBrowsers:     browser.DetectBrowsers,
			revealDir:          browser.RevealExtensionDir,
			removeBrowserDir:   browser.Remove,
			revealFile:         opener.RevealPath,
			openFile:           opener.OpenFile,
			openURL:            openExternalURLOS,
			workDownloads:      defaultWorkDownloadsDir,
		},
	}

	if eng != nil {
		s.registerBuiltinApprovalHandlers()
		s.quotas.SetOnUpdated(func(resp usage.QuotasResponse) {
			enriched := usage.LocalizeQuotasResponse(resp, st.GetResolvedLocale(context.Background()))
			eng.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
				Type: "usage_quotas_updated",
				Data: enriched,
			})
		})
	}
	s.harnessState.loginMgr = runtime.NewLoginManager(func(adapter string) {
		// Invalidate and asynchronously refresh cached harness auth/model info after login succeeds.
		s.ClearAdapterAuthFailures(adapter)
		s.ClearAdapterQuotaExhaustions(adapter)
		s.harnessState.mu.Lock()
		s.harnessState.cache = nil
		s.harnessState.mu.Unlock()
		if s.maybeAutoProvisionForAdapter(s.lifeCtxOrBg(), adapter) > 0 {
			s.publishAgentsChanged(s.lifeCtxOrBg(), nil)
		}
		s.triggerAsyncHarnessRefresh(true, 12*time.Second)
	})
	s.loadBrowserConfig()
	s.loadWebSearchConfig()
	s.updateState.cliLoop = newCLIUpdateLoop(s)
	s.initTelemetryReporter()
	if eng != nil {
		eng.SetDefaultEffortLookup(s.lookupDefaultEffort)
		eng.SetEffortLevelsResolver(s.supportedAgentEffortLevels)
		eng.SetAgentReadinessResolver(s.EvaluateAgentsReadiness)
		eng.SetAuthFailureObserver(s.ReportAgentAuthFailure)
		eng.SetQuotaExhaustedObserver(s.ReportAgentQuotaExhausted)
		eng.SetTurnSuccessObserver(s.onTurnSuccess)
		s.fsWatcher = newFSWatcher(func(topicID string, ev engine.SSEEvent) {
			eng.Broker().Publish(topicID, ev)
		})
	} else {
		s.fsWatcher = newFSWatcher(nil)
	}
	if eng != nil {
		eng.SetPublicTurnCompletedObserver(s.publicCompleted)
		eng.SetTopicCreatedObserver(s.registerAuto)
	}
	s.registerRoutes()
	s.ensureCommonsWatcher()
	return s
}

func (s *Server) onTurnSuccess(agent store.Agent) {
	s.ClearAgentAuthFailure(agent)
	s.ClearAgentQuotaExhausted(agent)
	if strings.TrimSpace(agent.AccountID) != "" {
		return
	}
	adapter := strings.TrimSpace(agent.Adapter)
	s.harnessState.mu.Lock()
	for i, h := range s.harnessState.cache {
		if h.AuthStatus == runtime.AuthStateLoggedOut && strings.EqualFold(h.ID, adapter) {
			// Readers may still hold the previous snapshot.
			cache := slices.Clone(s.harnessState.cache)
			cache[i].AuthStatus, cache[i].AuthDetail, cache[i].AuthAccount = runtime.AuthStateUnknown, "", ""
			s.harnessState.cache = cache
			s.harnessState.mu.Unlock()
			s.triggerAsyncHarnessRefresh(true, 12*time.Second)
			return
		}
	}
	s.harnessState.mu.Unlock()
}

func (s *Server) SetVersion(v string) {
	trimmed := strings.TrimSpace(v)
	s.updateState.appMu.Lock()
	s.updateState.version = trimmed
	mgr := s.updateState.appMgr
	s.updateState.appMu.Unlock()
	if mgr != nil {
		mgr.setVersion(trimmed)
	}
	if s.diagnostics.telemetry != nil {
		s.diagnostics.telemetry.SetVersion(trimmed)
	}
}

func (s *Server) serverVersion() string {
	s.updateState.appMu.Lock()
	v := s.updateState.version
	s.updateState.appMu.Unlock()
	return v
}

// SetReservedPorts records local TCP ports owned by this server instance
// (e.g., the main HTTP listener port) and propagates them to subsystems such
// as the Cat Friends LAN thin listener so they cannot bind conflicting ports.
func (s *Server) SetReservedPorts(ports ...int) {
	seen := make(map[int]struct{}, len(ports))
	clean := make([]int, 0, len(ports))
	for _, p := range ports {
		if p <= 0 || p > 65535 {
			continue
		}
		if _, dup := seen[p]; dup {
			continue
		}
		seen[p] = struct{}{}
		clean = append(clean, p)
	}
	s.remoteState.reservedPortsMu.Lock()
	s.remoteState.reservedPorts = clean
	fm := s.remoteState.friends
	s.remoteState.reservedPortsMu.Unlock()
	if fm != nil {
		fm.SetReservedPorts(clean...)
	}
}

// AttachDefaultServices wires the standard single-node subsystems (library, companion,
// accounts vault, remote E2EE relay, and cat-friends manager) anchored at absData so
// localserver does not duplicate server-side subsystem composition.
func (s *Server) AttachDefaultServices(ctx context.Context, absData, ver string, startedAt time.Time) {
	s.lifecycle.handoverMu.Lock()
	s.lifecycle.startedAt = startedAt
	s.lifecycle.handoverMu.Unlock()
	if err := s.initDesktopBrowser(absData); err != nil {
		log.Printf("init desktop browser: %v", err)
	}
	s.SetFeedbackDataPath(absData)
	libMgr := library.NewManager(library.DefaultDirForDB(absData))
	s.SetLibraryManager(libMgr)

	compMgr := companion.NewManager(companion.DefaultDirForDB(absData), s.store, s.engine, s.runners)
	compMgr.SetRuntimeInfo(ver, startedAt)
	s.SetCompanionManager(compMgr)
	_, _ = compMgr.EnsureReady(ctx)

	s.SetAccountsManager(accounts.NewManager(accounts.DefaultVaultPathForDB(absData)))
	if relayMgr, rerr := relay.NewManager(relay.DefaultConfigPathForDB(absData), s.Handler(), ver); rerr != nil {
		log.Printf("warn: init relay manager: %v", rerr)
	} else {
		s.SetRelayManager(relayMgr)
		if friendsMgr, ferr := friends.NewManager(friends.DefaultConfigPathForDB(absData), relayMgr, s.store.ListAgents); ferr != nil {
			log.Printf("warn: init friends manager: %v", ferr)
		} else {
			s.SetFriendsManager(friendsMgr)
		}
		groupsMgr := friends.NewGroupManager(s.store, relayMgr, absData+".attachments")
		groupsMgr.SetDataDir(filepath.Dir(absData))
		s.SetGroupsManager(groupsMgr)
	}
}

// SetHandoverHandler registers the callback invoked by POST /api/v1/local/handover.
func (s *Server) SetHandoverHandler(fn func(ctx context.Context, req HandoverRequest) (HandoverResult, error)) {
	s.lifecycle.handoverMu.Lock()
	s.lifecycle.handoverFn = fn
	s.lifecycle.handoverMu.Unlock()
}

// SetPlannedRestartHandler registers the callback invoked by POST /api/v1/local/planned-restart.
func (s *Server) SetPlannedRestartHandler(fn func(ctx context.Context, req PlannedRestartRequest) (PlannedRestartResult, error)) {
	s.lifecycle.handoverMu.Lock()
	s.lifecycle.plannedRestartFn = fn
	s.lifecycle.handoverMu.Unlock()
}

// SetClearPlannedRestartHandler registers the callback invoked by DELETE /api/v1/local/planned-restart
// and failed manual cold-restart rollbacks.
func (s *Server) SetClearPlannedRestartHandler(fn func(ctx context.Context) error) {
	s.lifecycle.handoverMu.Lock()
	s.lifecycle.clearPlannedRestartFn = fn
	s.lifecycle.handoverMu.Unlock()
}

func (s *Server) clearPlannedRestart(ctx context.Context) (bool, error) {
	s.lifecycle.handoverMu.RLock()
	fn := s.lifecycle.clearPlannedRestartFn
	s.lifecycle.handoverMu.RUnlock()
	if fn != nil {
		return true, fn(ctx)
	}
	if s.engine == nil {
		return false, nil
	}
	return true, s.engine.ClearPlannedRestart(ctx)
}

// SetDeferRestartHandler registers the callback invoked by POST /api/v1/local/defer-restart.
func (s *Server) SetDeferRestartHandler(fn func(ctx context.Context, req DeferRestartRequest) (DeferRestartResult, error)) {
	s.lifecycle.handoverMu.Lock()
	s.lifecycle.deferRestartFn = fn
	s.lifecycle.handoverMu.Unlock()
}

// SetColdRestartHandler registers the callback invoked by POST /api/v1/system/restart
// on platforms or modes without live TCP socket handover.
func (s *Server) SetColdRestartHandler(fn func(ctx context.Context, reason string) error) {
	s.lifecycle.handoverMu.Lock()
	s.lifecycle.coldRestartFn = fn
	s.lifecycle.handoverMu.Unlock()
}

// StartScheduler begins evaluating recurring cron schedules and background auto-archive on the active server.
func (s *Server) StartScheduler() {
	s.ResumeMemory()
	if s.scheduler != nil {
		s.scheduler.Start()
	}
	if s.companion != nil {
		s.companion.Start()
	}
	if s.lifecycle.autoArchiver != nil {
		s.lifecycle.autoArchiver.Start()
	}
	if s.updateState.cliLoop != nil {
		s.updateState.cliLoop.Start()
	}
	if s.quotas != nil {
		s.quotas.StartBackgroundRefresh()
	}
	if s.remoteState.relay != nil {
		s.remoteState.relay.Start()
	}
	if s.remoteState.friends != nil {
		s.remoteState.friends.Start()
	}
	if s.remoteState.groups != nil {
		s.remoteState.groups.Start()
	}
	if s.diagnostics.telemetry != nil {
		s.diagnostics.telemetry.Start()
	}
}

// StopScheduler halts recurring schedule ticks and background auto-archive (called on handover drain or shutdown).
func (s *Server) StopScheduler() {
	if s.diagnostics.telemetry != nil {
		s.diagnostics.telemetry.Stop()
	}
	if s.scheduler != nil {
		s.scheduler.Stop()
	}
	if s.companion != nil {
		s.companion.Stop()
	}
	if s.lifecycle.autoArchiver != nil {
		s.lifecycle.autoArchiver.Stop()
	}
	if s.updateState.cliLoop != nil {
		s.updateState.cliLoop.Stop()
	}
	if s.quotas != nil {
		s.quotas.StopBackgroundRefresh()
	}
}

// SetDraining marks this HTTP server as handing off so responses emit Connection: close
// and long-lived SSE / WebSocket streams disconnect cleanly to reconnect to the successor.
func (s *Server) SetDraining() {
	s.lifecycle.draining.Store(true)
	s.stopSuggestions()
	s.closeMemory()
	s.StopScheduler()
	s.StopStreams()
	if s.browserState.relay != nil {
		s.browserState.relay.Close()
	}
	if s.terms != nil {
		s.terms.Close()
	}
	s.closeMCPRouter()
	if s.remoteState.friends != nil {
		s.remoteState.friends.Close()
	}
	if s.remoteState.relay != nil {
		s.remoteState.relay.Close()
	}
}

// StopStreams terminates active SSE streams so clients immediately reconnect to the successor.
func (s *Server) StopStreams() {
	s.lifecycle.sseStopOnce.Do(func() {
		if s.lifecycle.sseStopCh != nil {
			close(s.lifecycle.sseStopCh)
		}
	})
}

func (s *Server) Close() error {
	s.stopSuggestions()
	if s.storage != nil {
		s.storage.Close()
	}
	s.lifecycle.mu.Lock()
	s.lifecycle.closed = true
	cancel := s.lifecycle.cancel
	s.lifecycle.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	s.StopScheduler()
	s.closeMemory()
	if s.quotas != nil {
		s.quotas.Close()
	}
	if s.accounts != nil {
		s.accounts.Close()
	}
	s.StopStreams()
	if s.browserState.relay != nil {
		s.browserState.relay.Close()
	}
	if s.terms != nil {
		s.terms.Close()
	}
	s.closeMCPRouter()
	if s.remoteState.friends != nil {
		s.remoteState.friends.Close()
	}
	if s.remoteState.relay != nil {
		s.remoteState.relay.Close()
	}
	s.lifecycle.bgWG.Wait()
	s.commonsState.mu.Lock()
	cw := s.commonsState.watcher
	s.commonsState.watcher = nil
	s.commonsState.mu.Unlock()
	if cw != nil {
		_ = cw.Close()
	}
	if s.fsWatcher != nil {
		return s.fsWatcher.Close()
	}
	return nil
}

func (s *Server) Handler() http.Handler {
	base := httpLogMiddleware(corsMiddleware(s.mux))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.lifecycle.draining.Load() {
			w.Header().Set("Connection", "close")
		}
		if relay.IsRemoteTunnel(r.Context()) && !relay.IsAllowedRemoteRequest(r.Method, r.URL.EscapedPath()) {
			writeErr(w, http.StatusForbidden, errors.New("endpoint blocked over remote tunnel"))
			return
		}
		if (r.URL.Path == "/api/v1/storage" || strings.HasPrefix(r.URL.Path, "/api/v1/storage/")) && !localStorageRequest(r) {
			writeErr(w, http.StatusForbidden, errors.New("storage API is local-only"))
			return
		}
		if (r.URL.Path == "/api/v1/memory" || strings.HasPrefix(r.URL.Path, "/api/v1/memory/")) &&
			(relay.IsRemoteTunnel(r.Context()) || !isLoopbackRequest(r)) {
			writeErr(w, http.StatusForbidden, errors.New("memory API is local-only"))
			return
		}
		base.ServeHTTP(w, r)
	})
}

func pickLocalFolderOS(ctx context.Context) (string, error) {
	switch goruntime.GOOS {
	case "darwin":
		cmd := exec.CommandContext(
			ctx,
			"osascript",
			"-e",
			`POSIX path of (choose folder with prompt "选择本地文件夹")`,
		)
		out, err := cmd.CombinedOutput()
		if err != nil {
			msg := strings.TrimSpace(string(out))
			if strings.Contains(msg, "-128") || strings.Contains(strings.ToLower(msg), "user canceled") {
				return "", errFolderPickerCanceled
			}
			return "", fmt.Errorf("open Finder folder picker: %s", msg)
		}
		picked := strings.TrimSpace(string(out))
		if picked == "" {
			return "", errFolderPickerCanceled
		}
		return filepath.Clean(picked), nil

	case "windows":
		return pickLocalFolderWindows(ctx)

	case "linux":
		if path, err := exec.LookPath("zenity"); err == nil {
			out, err := exec.CommandContext(ctx, path, "--file-selection", "--directory", "--title=选择本地文件夹").Output()
			if err != nil {
				var exitErr *exec.ExitError
				if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
					return "", errFolderPickerCanceled
				}
				return "", fmt.Errorf("open zenity folder picker: %w", err)
			}
			picked := strings.TrimSpace(string(out))
			if picked == "" {
				return "", errFolderPickerCanceled
			}
			return filepath.Clean(picked), nil
		}
		if path, err := exec.LookPath("kdialog"); err == nil {
			out, err := exec.CommandContext(ctx, path, "--getexistingdirectory").Output()
			if err != nil {
				var exitErr *exec.ExitError
				if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
					return "", errFolderPickerCanceled
				}
				return "", fmt.Errorf("open kdialog folder picker: %w", err)
			}
			picked := strings.TrimSpace(string(out))
			if picked == "" {
				return "", errFolderPickerCanceled
			}
			return filepath.Clean(picked), nil
		}
		return "", errFolderPickerUnsupported

	default:
		return "", errFolderPickerUnsupported
	}
}
