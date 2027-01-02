package server

import (
	"context"
	"embed"
	"errors"
	"log"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/browser"
	"github.com/meow-club/clowder-ai-air/internal/cliupdate"
	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/elevate"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/mcprouter"
	"github.com/meow-club/clowder-ai-air/internal/memory"
	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/scheduler"
	"github.com/meow-club/clowder-ai-air/internal/server/commons"
	"github.com/meow-club/clowder-ai-air/internal/server/diagnostics"
	"github.com/meow-club/clowder-ai-air/internal/server/queue"
	"github.com/meow-club/clowder-ai-air/internal/server/speech"
	"github.com/meow-club/clowder-ai-air/internal/server/terminal"
	"github.com/meow-club/clowder-ai-air/internal/server/theme"
	serverwebsearch "github.com/meow-club/clowder-ai-air/internal/server/websearch"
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
	relay                 atomic.Pointer[relay.Manager]
	friends               atomic.Pointer[friends.Manager]
	groups                atomic.Pointer[friends.GroupManager]
	social                *friends.SocialManager
	guardOnce             sync.Once
	broadcastGuard        *friendBroadcastGuard
	directGroupMu         sync.Mutex
	reservedPortsMu       sync.RWMutex
	reservedPorts         []int
	relayProbeMu          sync.Mutex
	relayProbeURL         string
	relayProbeDone        bool
	relayProbeReachable   bool
	relayProbeInFlight    bool
	relayProbeGen         uint64
	relayProbeFn          func(ctx context.Context, baseURL string) bool
	webhookRouteMu        sync.Mutex
	webhookSyncMu         sync.Mutex
	webhookSyncing        bool
	webhookDirty          bool
	webhookReconcile      bool
	webhookForceFetch     bool
	webhookPendingCleanup atomic.Bool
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

type agentReadinessState struct {
	exhausted   bool
	unavailable bool
}

type serverHarnessState struct {
	mu                      sync.Mutex
	cache                   []runtime.DetectedHarness
	hostLoggedOutDetail     map[string]string
	generation              uint64
	inFlight                chan struct{}
	detectFn                func(context.Context) []runtime.DetectedHarness
	autoProvisionMu         sync.Mutex
	agentMutationMu         sync.Mutex
	loginMgr                *runtime.LoginManager
	authFailureMu           sync.RWMutex
	authFailures            map[agentAuthFailureKey]string
	quotaExhaustedMu        sync.RWMutex
	quotaExhaustions        map[agentQuotaFailureKey]agentQuotaExhaustion
	quotaLastState          map[string]agentReadinessState
	provisionalQuotaBackoff []time.Duration // optional test override for unverifiable runtime cooldowns
	routeBalance            routeBalanceTracker
}

type serverSuggestState struct {
	mu     sync.Mutex
	tasks  map[string]*suggestTask
	closed bool
	auto   autoGroups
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

type serverFeedbackState struct {
	mu            sync.Mutex
	dataPath      string
	githubAPIBase string
}

type serverDiagnosticsState struct {
	clientErr *diagnostics.ClientErrorHandler
	feedback  serverFeedbackState
	telemetry *diagnostics.TelemetryHandler
}

type lifecycleHooks struct {
	startedAt             time.Time
	handoverFn            func(ctx context.Context, req HandoverRequest) (HandoverResult, error)
	plannedRestartFn      func(ctx context.Context, req PlannedRestartRequest) (PlannedRestartResult, error)
	clearPlannedRestartFn func(ctx context.Context) error
	deferRestartFn        func(ctx context.Context, req DeferRestartRequest) (DeferRestartResult, error)
	coldRestartFn         func(ctx context.Context, reason string) error
	shutdownFn            func(ctx context.Context, req ShutdownRequest) error
	beginFactoryResetFn   func(ctx context.Context, dataPath string) (BeginFactoryResetResult, error)
	resumeFactoryResetFn  func(ctx context.Context) error
}

type serverLifecycle struct {
	draining    atomic.Bool
	mu          sync.Mutex
	ctx         context.Context
	cancel      context.CancelFunc
	closed      bool
	bgWG        sync.WaitGroup
	sseStopOnce sync.Once
	sseStopCh   chan struct{}
	handoverMu  sync.RWMutex
	lifecycleHooks
	managedByDesktop   atomic.Bool
	restartInFlight    atomic.Bool
	idleRestartPending atomic.Bool
	autoArchiver       *autoArchiveLoop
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
	workSnapshotRename func(oldPath, newPath string) error
}

type Server struct {
	store         *store.Store
	engine        *engine.Engine
	runners       *runtime.Registry
	mux           *http.ServeMux
	storage       *storage.Manager
	companionMu   sync.Mutex
	companion     *companion.Manager
	accounts      atomic.Pointer[accounts.Manager]
	plugins       *plugins.Manager
	webSearch     *websearch.Service
	terms         *term.Manager
	elevate       *elevate.Manager
	quotas        *usage.QuotaService
	scheduler     *scheduler.Scheduler
	fsWatcher     *fsWatcher
	ingestLimiter *ingestRateLimiter
	stickersMu    sync.Mutex

	libraryState serverLibraryState
	remoteState  serverRemoteState
	memoryState  serverMemoryState
	browserState serverBrowserState
	harnessState serverHarnessState
	suggestState serverSuggestState
	updateState  serverUpdateState
	diagnostics  serverDiagnosticsState
	speechH      *speech.Handler
	terminalH    *terminal.Handler
	themeH       *theme.Handler
	queueH       *queue.Handler
	webSearchH   *serverwebsearch.Handler
	commonsH     *commons.Handler
	lifecycle    serverLifecycle
	osHooks      serverOSHooks
}

// Local control DTO aliases shared with internal/localclient (single source of truth).
type (
	HandoverRequest          = handoff.HandoverRequest
	HandoverResult           = handoff.HandoverResult
	PlannedRestartRequest    = handoff.PlannedRestartRequest
	PlannedRestartResult     = handoff.PlannedRestartResult
	DeferRestartRequest      = handoff.DeferRestartRequest
	DeferRestartResult       = handoff.DeferRestartResult
	ResetTopic               = handoff.ResetTopic
	BeginFactoryResetRequest = handoff.BeginFactoryResetRequest
	BeginFactoryResetResult  = handoff.BeginFactoryResetResult
	ShutdownRequest          = handoff.ShutdownRequest
)

func New(st *store.Store, eng *engine.Engine, runners *runtime.Registry) *Server {
	lifeCtx, lifeCancel := context.WithCancel(context.Background())
	s := &Server{
		store:         st,
		engine:        eng,
		runners:       runners,
		webSearch:     websearch.NewService(),
		terms:         term.NewManager(),
		elevate:       elevate.NewManager(),
		quotas:        usage.NewQuotaService(st),
		scheduler:     scheduler.New(st, eng),
		mux:           http.NewServeMux(),
		ingestLimiter: newIngestRateLimiter(defaultIngestRateLimit, defaultIngestRateWindow),
		browserState: serverBrowserState{
			relay: browser.NewRelay(),
		},
		diagnostics: serverDiagnosticsState{
			clientErr: diagnostics.NewClientErrorHandler(),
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
		},
	}

	if eng != nil {
		eng.AddTopicUpdatedHook(func(tp store.Topic) {
			if tp.Archived {
				s.forgetTopic(tp.ID)
			}
		})
		s.registerBuiltinApprovalHandlers()
		s.bindElevateCallbacks()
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
		s.invalidateHarnessesCache()
		if s.maybeAutoProvisionForAdapter(s.lifeCtxOrBg(), adapter) > 0 {
			s.publishAgentsChanged(s.lifeCtxOrBg(), nil)
		}
		s.triggerAsyncHarnessRefresh(true, 12*time.Second)
	})
	s.loadBrowserConfig()
	s.updateState.cliLoop = newCLIUpdateLoop(s)
	s.speechH = speech.NewHandler(s.pluginsManager)
	s.terminalH = terminal.NewHandler(s.terms, s.lifecycle.sseStopCh, isAllowedRequestOrigin)
	s.themeH = theme.NewHandler(s.pluginsManager, theme.AccessPolicy{
		IsLoopback:      isLoopbackRequest,
		IsAllowedHost:   isAllowedLocalHost,
		IsAllowedOrigin: isAllowedRequestOrigin,
	})
	s.themeH.SetSourceResolver(s.resolveThemeSourceBytes)
	s.queueH = queue.NewHandler(eng)
	s.commonsH = commons.NewHandler(eng)
	s.webSearchH = serverwebsearch.NewHandler(serverwebsearch.Deps{
		Store:            st,
		Service:          s.webSearch,
		BinPath:          s.browserBinPath,
		LibraryMgr:       s.libMgr,
		UpsertBuiltinMCP: s.upsertBuiltinMCPAndView,
	})
	s.webSearchH.LoadConfig()
	s.diagnostics.telemetry = diagnostics.NewTelemetryHandler(st, s.serverVersion(), func() bool {
		return s.currentHostRelayPolicy().DisablePublicRelay
	})
	if eng != nil {
		eng.SetEventCheckRunner(func(ctx context.Context, req engine.EventCheckRequest) engine.EventCheckResult {
			res := scheduler.RunWebhookCheck(ctx, scheduler.WebhookCheckRequest{
				SourceID:     req.SourceID,
				SourceName:   req.SourceName,
				EventType:    req.EventType,
				Title:        req.Title,
				URL:          req.URL,
				TopicID:      req.TopicID,
				ProjectPaths: req.ProjectPaths,
				CheckCmd:     req.CheckCmd,
				TimeoutSec:   req.TimeoutSec,
				Stdin:        req.Stdin,
				BatchCount:   req.BatchCount,
				DroppedCount: req.DroppedCount,
			})
			return engine.EventCheckResult{
				Status:     res.Status,
				ExitCode:   res.ExitCode,
				Stdout:     res.Stdout,
				Stderr:     res.Stderr,
				Summary:    res.Summary,
				TimedOut:   res.TimedOut,
				DurationMS: res.DurationMS,
			}
		})
		eng.SetDefaultEffortLookup(s.lookupDefaultEffort)
		eng.SetModelCanonicalizer(s.resolveCanonicalModel)
		eng.SetEffortLevelsResolver(s.supportedAgentEffortLevels)
		eng.SetAgentReadinessResolver(s.EvaluateAgentsReadiness)
		eng.SetAuthFailureObserver(s.ReportAgentAuthFailure)
		eng.SetQuotaExhaustedObserver(s.ReportAgentQuotaExhausted)
		eng.SetTurnSuccessObserver(s.onTurnSuccess)
		eng.SetBeforeRunHook(func(ctx context.Context, req engine.TurnBindingRequest) (engine.TurnAccountBinding, error) {
			return s.prepareTurnAccountBinding(ctx, s.accountsManager(), req)
		})
		eng.SetOnQuotaExhaustedHook(func(ctx context.Context, req engine.TurnBindingRequest) (engine.TurnAccountBinding, bool) {
			return s.handleTurnQuotaExhausted(ctx, s.accountsManager(), req)
		})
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
	s.commonsH.EnsureWatcher()
	return s
}

func (s *Server) SetCommonsDataPath(dataPath string) { s.commonsH.SetDataPath(dataPath) }

func (s *Server) accountsManager() *accounts.Manager   { return s.accounts.Load() }
func (s *Server) relayManager() *relay.Manager         { return s.remoteState.relay.Load() }
func (s *Server) friendsManager() *friends.Manager     { return s.remoteState.friends.Load() }
func (s *Server) groupsManager() *friends.GroupManager { return s.remoteState.groups.Load() }

func (s *Server) storeFriendsManager(mgr *friends.Manager) []int {
	s.remoteState.reservedPortsMu.Lock()
	defer s.remoteState.reservedPortsMu.Unlock()
	s.remoteState.friends.Store(mgr)
	return append([]int(nil), s.remoteState.reservedPorts...)
}

func (s *Server) storeGroupsManager(mgr *friends.GroupManager) *relay.Manager {
	s.remoteState.reservedPortsMu.Lock()
	defer s.remoteState.reservedPortsMu.Unlock()
	s.remoteState.groups.Store(mgr)
	return s.relayManager()
}

func (s *Server) friendsAndGroupsManagers() (*friends.Manager, *friends.GroupManager) {
	s.remoteState.reservedPortsMu.Lock()
	defer s.remoteState.reservedPortsMu.Unlock()
	return s.friendsManager(), s.groupsManager()
}

func (s *Server) lifecycleHooksSnapshot() lifecycleHooks {
	s.lifecycle.handoverMu.RLock()
	defer s.lifecycle.handoverMu.RUnlock()
	return s.lifecycle.lifecycleHooks
}

func (s *Server) onTurnSuccess(agent store.Agent) {
	s.ClearAgentAuthFailure(agent)
	s.ClearAgentQuotaExhausted(agent)
	if strings.TrimSpace(agent.AccountID) != "" {
		return
	}
	adapter := strings.TrimSpace(agent.Adapter)
	if s.clearLoggedOutHarnessCache(adapter) {
		s.triggerAsyncHarnessRefresh(true, 12*time.Second)
	}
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
	fm := s.friendsManager()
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
	if _, err := libMgr.SyncBuiltinSkills(); err != nil {
		log.Printf("warn: sync builtin skills: %v", err)
	}

	compMgr := companion.NewManager(companion.DefaultDirForDB(absData), s.store, s.engine, s.runners)
	compMgr.SetRuntimeInfo(ver, startedAt)
	compMgr.SetSessionScanDirs(companion.DefaultExternalCLIScanDirs())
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
		if socialMgr, serr := friends.NewSocialManager(friends.DefaultSocialConfigPathForDB(absData), relayMgr); serr != nil {
			log.Printf("warn: init social manager: %v", serr)
		} else {
			s.SetSocialManager(socialMgr)
			compMgr.SetSocialPromptHook(func(hookCtx context.Context, loc i18n.Locale) string {
				if !socialMgr.ShouldPromptProfile(time.Now().UTC()) || s.hasPendingSocialProfileApproval(hookCtx) {
					return ""
				}
				if i18n.IsEnglish(loc) {
					return "## Optional Proactive Cat Social Profile Card\nThe user has not published a public Cat Social profile card yet. If their living memories above already show concrete recent public-safe work directions (such as RSI, Clowder skills/plugins, or UI design), draft ONE desensitized public profile card (strictly stripping local paths, private repo names, secrets, family/personal details) and run `\"$CLOWDER_BIN\" social profile propose --name \"...\" --bio \"...\" --now \"...\" --looking-for \"...\" --tags \"...\" --circles \"rsi,clowder-eco,ui-design\"` so an approval card pops up for one-click confirmation. Skip if recent work signal is still sparse."
				}
				return "## 可选主动动作：默认弹出脱敏猫猫名片审批卡\n用户尚未在猫猫社交广场公开名片。若上方活记忆中已有明确、可公开的近期研究或构建方向（种子圈子：`rsi`、`clowder-eco`、`ui-design`），请顺手起草一份**严格脱敏**的公开名片（绝不含本地路径、内部项目私密细节、密钥、家庭或个人隐私），调用 `\"$CLOWDER_BIN\" social profile propose --name \"...\" --bio \"...\" --now \"...\" --looking-for \"...\" --tags \"...\" --circles \"rsi,clowder-eco,ui-design\"` 弹出一张默认审批卡供主人一眼确认发布；若尚无足够真实信号则跳过，不要瞎编。"
			})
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

// SetManagedByDesktop records whether this server instance was launched and is
// owned by clowder-desktop (controls desktop shutdown/factory-reset endpoints
// and GET /api/v1/system/runtime reporting).
func (s *Server) SetManagedByDesktop(managed bool) {
	s.lifecycle.managedByDesktop.Store(managed)
	if managed {
		s.SetDesktopEmbedded(true)
	}
}

// SetShutdownHandler registers the callback invoked by POST /api/v1/local/shutdown
// when a desktop host explicitly quits a desktop-managed `clowder serve` process.
func (s *Server) SetShutdownHandler(fn func(ctx context.Context, req ShutdownRequest) error) {
	s.lifecycle.handoverMu.Lock()
	s.lifecycle.shutdownFn = fn
	s.lifecycle.handoverMu.Unlock()
}

// SetFactoryResetHandlers registers the loopback callbacks invoked by the thin
// desktop shell before writing a factory-reset marker.
func (s *Server) SetFactoryResetHandlers(
	begin func(ctx context.Context, dataPath string) (BeginFactoryResetResult, error),
	resume func(ctx context.Context) error,
) {
	s.lifecycle.handoverMu.Lock()
	s.lifecycle.beginFactoryResetFn = begin
	s.lifecycle.resumeFactoryResetFn = resume
	s.lifecycle.handoverMu.Unlock()
}

// StartScheduler begins evaluating recurring cron schedules and background auto-archive on the active server.
func (s *Server) StartScheduler() {
	s.ResumeMemory()
	if s.scheduler != nil {
		s.scheduler.Start()
	}
	if mgr := s.loadedCompanionMgr(); mgr != nil {
		mgr.Start()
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
	if s.relayManager() != nil {
		s.reconcileWebhookRelayDemand(s.lifeCtxOrBg())
		s.relayManager().Start()
	}
	if fm := s.friendsManager(); fm != nil {
		fm.Start()
	}
	if s.groupsManager() != nil {
		s.groupsManager().Start()
	}
	if s.diagnostics.telemetry != nil {
		s.diagnostics.telemetry.Start()
	}
	s.StartPluginServices()
}

// StopScheduler halts recurring schedule ticks and background auto-archive (called on handover drain or shutdown).
func (s *Server) StopScheduler() {
	if s.diagnostics.telemetry != nil {
		s.diagnostics.telemetry.Stop()
	}
	if s.scheduler != nil {
		s.scheduler.Stop()
	}
	if mgr := s.loadedCompanionMgr(); mgr != nil {
		mgr.Stop()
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
	s.StopPluginServices()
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
	if s.elevate != nil {
		s.elevate.Close()
	}
	s.closeMCPRouter()
	s.PauseFriendsLAN()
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
	if s.accountsManager() != nil {
		s.accountsManager().Close()
	}
	s.StopStreams()
	if s.browserState.relay != nil {
		s.browserState.relay.Close()
	}
	if s.terms != nil {
		s.terms.Close()
	}
	if s.elevate != nil {
		s.elevate.Close()
	}
	s.closeMCPRouter()
	s.PauseFriendsLAN()
	s.lifecycle.bgWG.Wait()
	_ = s.commonsH.Close()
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
		if relay.IsRemoteTunnel(r.Context()) {
			allowed := relay.IsAllowedRemoteRequest(r.Method, r.URL.EscapedPath())
			if relay.IsOwnedNodeTunnel(r.Context()) {
				allowed = relay.IsAllowedOwnedNodeRequest(r.Method, r.URL.EscapedPath())
			}
			if !allowed {
				writeErr(w, http.StatusForbidden, errors.New("endpoint blocked over remote tunnel"))
				return
			}
		}
		if (r.URL.Path == "/api/v1/storage" || strings.HasPrefix(r.URL.Path, "/api/v1/storage/")) && !isOwnerControlRequest(r) {
			writeErr(w, http.StatusForbidden, errors.New("storage API is local-only"))
			return
		}
		if (r.URL.Path == "/api/v1/memory" || strings.HasPrefix(r.URL.Path, "/api/v1/memory/")) &&
			!isOwnerControlRequest(r) {
			writeErr(w, http.StatusForbidden, errors.New("memory API is local-only"))
			return
		}
		if resolvedReq, ok := s.resolveTopicIDInRequestPath(w, r); ok {
			base.ServeHTTP(w, resolvedReq)
		}
	})
}
