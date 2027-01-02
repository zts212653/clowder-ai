package engine

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	MaxQueueDepth = 5
)

var (
	ErrQueueFull       = errors.New("agent queue is full")
	errNotInActiveTurn = errors.New("当前成员不在运行回合中，无法登记交接")
)

type PeerDMInput struct {
	TopicID     string `json:"topicId"`
	FromTopicID string `json:"fromTopicId,omitempty"`
	FromAgentID string `json:"fromAgentId"`
	ToAgentID   string `json:"toAgentId"`
	Content     string `json:"content"`
}

type PeerDMResult struct {
	Message    store.Message  `json:"message"`
	OutMessage *store.Message `json:"outMessage,omitempty"`
	Delivered  string         `json:"delivered"` // steered | queued | woken
	ToAgentID  string         `json:"toAgentId"`
	CrossTopic bool           `json:"crossTopic,omitempty"`
}

type PingHumanInput struct {
	TopicID     string `json:"topicId"`
	FromAgentID string `json:"fromAgentId,omitempty"`
	Reason      string `json:"reason"`
}

type PingHumanResult struct {
	Topic  store.Topic `json:"topic"`
	Reason string      `json:"reason"`
}

type QueueHandoffInput struct {
	TopicID     string   `json:"topicId"`
	FromAgentID string   `json:"fromAgentId"`
	Targets     []string `json:"targets"`
	Goal        string   `json:"goal"`
	Effort      string   `json:"effort,omitempty"`
	ThenNotify  string   `json:"thenNotify,omitempty"`
	Title       string   `json:"title,omitempty"`
	Parallel    bool     `json:"parallel,omitempty"`
}

type QueueHandoffResult struct {
	FromAgentID    string             `json:"fromAgentId"`
	Action         store.ActionIntent `json:"action"`
	AddedTargets   []string           `json:"addedTargets,omitempty"`
	UpdatedTargets []string           `json:"updatedTargets,omitempty"`
}

// TurnBindingRequest carries routing context for initial turn route selection and
// reactive mid-turn quota failover.
type TurnBindingRequest struct {
	TopicID      string
	Agent        store.Agent
	StickyRoute  *store.AgentRoute
	CurrentRoute *store.AgentRoute
	CurrentIndex int
	TriedIndices []int
	ErrorKind    RuntimeErrorKind
	ErrorSummary string
	ErrorText    string

	FailedAccountID string
	MidTurn         bool
}

type TurnAccountBinding struct {
	Route        *store.AgentRoute
	RouteIndex   int
	AccountID    string
	AccountLabel string
	ExtraEnv     map[string]string
	StripEnv     []string
	ResetSession bool
	Cleanup      func()

	SwitchedWithoutReplay bool
}

type engineCLIEnv struct {
	mu       sync.RWMutex
	apiURL   string
	binPath  string
	dataPath string
}

type engineApprovalRegistry struct {
	mu       sync.RWMutex
	handlers map[string]ApprovalActionHandler
}

type engineHooks struct {
	mu               sync.RWMutex
	prompts          promptHooks
	turns            turnHooks
	topicUpdated     []func(store.Topic)
	eventCheckRunner EventCheckRunner
}

type engineStreamStore struct {
	mu   sync.RWMutex
	bufs map[string]*streamBuffer
}

type engineTopicDrainLocks struct {
	mu    sync.Mutex
	locks map[string]*sync.Mutex
}

// engineHandoverState groups drain, shutdown, and predecessor-bridge state guarded by Engine.mu.
type engineHandoverState struct {
	upstreams             []*upstreamBridge
	nextUpstreamID        int
	seenDelegates         map[string]struct{}
	pendingDelegates      map[string]int
	drainedDuringHandover []handoff.ActiveSlot
	draining              bool
	shuttingDown          bool
	resetPending          bool
	shutdownCh            chan struct{}
	onSlotDrained         func(topicID, agentID, msgID string)
	onDelegate            func(topicID, speakerID, replyMsgID, returnToAgentID string)
}

// enginePlannedRestartState groups planned-restart state guarded by Engine.mu.
// ioMu serializes SQLite manifest persistence/deletion and is always acquired before Engine.mu.
type enginePlannedRestartState struct {
	ioMu            sync.Mutex
	turns           []PlannedRestartTurn // guarded by ioMu
	pending         map[slotKey]PlannedRestartTurn
	active          chan struct{} // closed on rollback or expiry
	expiresAt       time.Time
	setShuttingDown bool
	ttl             time.Duration
	stagger         time.Duration
}

// engineEndlessState groups endless-mode tuning and cooldown timers guarded by Engine.mu
// (shares atomic invariants with Engine.slots and Engine.handover.shuttingDown).
type engineEndlessState struct {
	tuning          endlessTuning
	timers          map[string]endlessTimerEntry
	cancelEpoch     map[string]uint64
	timerSeq        uint64
	noToolStreak    map[string]int
	goalRefreshOpen map[string]bool
}

type accountLaunchKey struct {
	adapter   string
	accountID string
}

type accountLaunchState struct {
	next      time.Time
	lastOwner slotKey
}

// engineSlotCoord groups per-topic stop-epoch and parallel-finalization counters
// guarded by Engine.mu.
type engineSlotCoord struct {
	pendingParallelFinals map[string]int
	topicStopEpoch        map[string]uint64
}

// engineRuntimeConfig groups retry backoff, stall watchdog, and per-account launch stagger
// settings under its own mutex (no shared invariants with Engine.slots or handover).
type engineRuntimeConfig struct {
	mu                      sync.Mutex
	transientRetryDelays    []time.Duration
	rateLimitRetryDelays    []time.Duration
	rateLimitRetryDelaysSet bool
	retryCountdownTick      time.Duration
	stallCfg                turnStallConfig
	accountLaunchStagger    time.Duration
	accountLaunchStaggerSet bool
	accountLaunchNext       map[accountLaunchKey]accountLaunchState
}

type Engine struct {
	ingressMu     sync.Mutex
	ingressTopics sync.Map // topics with unresolved wake receipts
	fastNotices   sync.Map // [agent ID, CLI session ID]
	store         *store.Store
	runners       *runtime.Registry
	broker        *Broker

	cliEnv         engineCLIEnv
	approvals      engineApprovalRegistry
	approvalPolicy ApprovalCreatePolicy
	hooks          engineHooks
	streams        engineStreamStore
	topicDrain     engineTopicDrainLocks
	runtimeCfg     engineRuntimeConfig

	mu             sync.Mutex
	slots          map[slotKey]*agentSlot
	remoteSlots    map[slotKey][]*remoteSlot
	handover       engineHandoverState
	plannedRestart enginePlannedRestartState
	endless        engineEndlessState
	topicWake      engineTopicWakeState
	slotCoord      engineSlotCoord
	tasks          engineTaskState

	autoArchiveMu sync.Mutex
	topicWakeMu   sync.Mutex
}

func normalizeChannel(ch store.MessageChannel) store.MessageChannel {
	if ch == store.ChannelDM {
		return store.ChannelDM
	}
	return store.ChannelPublic
}

func formatDrainTimeout(d time.Duration) string {
	if d <= 0 {
		return "0s"
	}
	if d%time.Hour == 0 {
		return fmt.Sprintf("%dh", int(d/time.Hour))
	}
	if d%time.Minute == 0 {
		return fmt.Sprintf("%dm", int(d/time.Minute))
	}
	return d.String()
}

func (e *Engine) resolvedLocale(ctx context.Context) i18n.Locale {
	if e.store == nil {
		return i18n.LocaleZhCN
	}
	if ctx == nil {
		ctx = context.Background()
	}
	return e.store.GetResolvedLocale(ctx)
}

// BuildCLISubprocessEnv constructs the standard CLOWDER_* environment variables for
// invoking local CLI subcommands on behalf of (topicID, agentID).
func (e *Engine) BuildCLISubprocessEnv(topicID, agentID string) map[string]string {
	apiURL, binPath, dataPath := e.getCLIEnv()
	return buildCLISubprocessEnvWith(apiURL, binPath, dataPath, topicID, agentID, "", e.resolvedLocale(context.Background()))
}

func buildCLISubprocessEnvWith(apiURL, binPath, dataPath, topicID, agentID, messageID string, loc i18n.Locale) map[string]string {
	if apiURL == "" {
		return nil
	}
	if binPath == "" {
		binPath = "clowder"
	}
	env := map[string]string{
		"CLOWDER_API_URL":   apiURL,
		"CLOWDER_TOPIC_ID":  topicID,
		"CLOWDER_AGENT_ID":  agentID,
		"CLOWDER_BIN":       binPath,
		"CLOWDER_DATA_PATH": dataPath,
		"CLOWDER_LOCALE":    string(loc),
	}
	if messageID != "" {
		env["CLOWDER_MESSAGE_ID"] = messageID
	}
	return env
}

func (e *Engine) listResolvedAgents(ctx context.Context) ([]store.Agent, error) {
	agents, err := e.store.ListResolvedAgents(ctx)
	if err != nil {
		return nil, err
	}
	return e.EvaluateAgentsReadiness(ctx, agents), nil
}

func (e *Engine) getResolvedAgent(ctx context.Context, id string) (store.Agent, error) {
	ag, err := e.store.GetResolvedAgent(ctx, id)
	if err != nil {
		return store.Agent{}, err
	}
	if evaluated := e.EvaluateAgentsReadiness(ctx, []store.Agent{ag}); len(evaluated) == 1 {
		return evaluated[0], nil
	}
	return ag, nil
}

func New(st *store.Store, runners *runtime.Registry) *Engine {
	return &Engine{
		store:       st,
		runners:     runners,
		broker:      NewBroker(),
		slots:       map[slotKey]*agentSlot{},
		remoteSlots: map[slotKey][]*remoteSlot{},
		handover: engineHandoverState{
			seenDelegates:    map[string]struct{}{},
			pendingDelegates: map[string]int{},
			shutdownCh:       make(chan struct{}),
		},
		plannedRestart: enginePlannedRestartState{
			ttl:     PlannedRestartTTL,
			stagger: defaultPlannedRestartStagger,
		},
		runtimeCfg: engineRuntimeConfig{
			transientRetryDelays: append([]time.Duration(nil), defaultTransientRetryDelays...),
			rateLimitRetryDelays: append([]time.Duration(nil), defaultRateLimitRetryDelays...),
			retryCountdownTick:   defaultRetryCountdownTick,
			stallCfg:             defaultTurnStallConfig(),
			accountLaunchStagger: defaultAccountLaunchStagger,
			accountLaunchNext:    map[accountLaunchKey]accountLaunchState{},
		},
		endless: engineEndlessState{
			tuning:          defaultEndlessTuning(),
			timers:          map[string]endlessTimerEntry{},
			cancelEpoch:     map[string]uint64{},
			noToolStreak:    map[string]int{},
			goalRefreshOpen: map[string]bool{},
		},
		topicWake: engineTopicWakeState{
			timers: map[string]topicWakeTimerEntry{},
		},
		slotCoord: engineSlotCoord{
			pendingParallelFinals: map[string]int{},
			topicStopEpoch:        map[string]uint64{},
		},
		streams: engineStreamStore{
			bufs: map[string]*streamBuffer{},
		},
		topicDrain: engineTopicDrainLocks{
			locks: map[string]*sync.Mutex{},
		},
	}
}

// SetTransientRetryDelays overrides the bounded backoff schedule for retryable
// upstream/transport errors (primarily for deterministic tests). Passing nil or
// an empty slice disables automatic transient retries. When rate-limit retries
// have not been overridden separately via SetRateLimitRetryDelays, they follow
// this schedule so existing tests stay fast and deterministic.
func (e *Engine) SetTransientRetryDelays(delays []time.Duration) {
	e.runtimeCfg.mu.Lock()
	e.runtimeCfg.transientRetryDelays = append([]time.Duration(nil), delays...)
	if !e.runtimeCfg.rateLimitRetryDelaysSet {
		e.runtimeCfg.rateLimitRetryDelays = append([]time.Duration(nil), delays...)
	}
	e.runtimeCfg.mu.Unlock()
}

func (e *Engine) getTransientRetryDelays() []time.Duration {
	e.runtimeCfg.mu.Lock()
	out := append([]time.Duration(nil), e.runtimeCfg.transientRetryDelays...)
	e.runtimeCfg.mu.Unlock()
	return out
}

// SetRateLimitRetryDelays overrides the bounded backoff schedule used specifically
// for upstream QPM/RPM/429 rate-limit errors.
func (e *Engine) SetRateLimitRetryDelays(delays []time.Duration) {
	e.runtimeCfg.mu.Lock()
	e.runtimeCfg.rateLimitRetryDelays = append([]time.Duration(nil), delays...)
	e.runtimeCfg.rateLimitRetryDelaysSet = true
	e.runtimeCfg.mu.Unlock()
}

func (e *Engine) getRateLimitRetryDelays() []time.Duration {
	e.runtimeCfg.mu.Lock()
	out := append([]time.Duration(nil), e.runtimeCfg.rateLimitRetryDelays...)
	e.runtimeCfg.mu.Unlock()
	return out
}

// SetAccountLaunchStagger overrides the minimum launch interval between turns
// sharing the same (adapter, account). Passing <= 0 disables staggering.
func (e *Engine) SetAccountLaunchStagger(d time.Duration) {
	e.runtimeCfg.mu.Lock()
	if d < 0 {
		d = 0
	}
	e.runtimeCfg.accountLaunchStagger = d
	e.runtimeCfg.accountLaunchStaggerSet = true
	clear(e.runtimeCfg.accountLaunchNext)
	e.runtimeCfg.mu.Unlock()
}

// SetRetryCountdownTickForTest overrides the live countdown update interval emitted
// during retry backoff (defaults to 1s).
func (e *Engine) SetRetryCountdownTickForTest(d time.Duration) {
	e.runtimeCfg.mu.Lock()
	if d < 0 {
		d = 0
	}
	e.runtimeCfg.retryCountdownTick = d
	e.runtimeCfg.mu.Unlock()
}

func (e *Engine) getRetryCountdownTick() time.Duration {
	e.runtimeCfg.mu.Lock()
	d := e.runtimeCfg.retryCountdownTick
	e.runtimeCfg.mu.Unlock()
	return d
}

// SetTurnStallConfigForTest overrides the silent-turn watchdog thresholds and clock for deterministic tests.
func (e *Engine) SetTurnStallConfigForTest(modelTimeout, toolTimeout, wakeGrace, wakeJump, checkInterval time.Duration, nowFn func() time.Time) {
	e.runtimeCfg.mu.Lock()
	e.runtimeCfg.stallCfg = turnStallConfig{
		modelTimeout:  modelTimeout,
		toolTimeout:   toolTimeout,
		wakeGrace:     wakeGrace,
		wakeJump:      wakeJump,
		checkInterval: checkInterval,
		now:           nowFn,
	}
	e.runtimeCfg.mu.Unlock()
}

func (e *Engine) getTurnStallConfig() turnStallConfig {
	e.runtimeCfg.mu.Lock()
	cfg := e.runtimeCfg.stallCfg
	e.runtimeCfg.mu.Unlock()
	return cfg
}

// reserveAccountLaunchSlot reserves the next staggered start time for (adapter, accountID)
// and returns how long the caller should wait before launching the CLI turn.
// Consecutive turns by the same (topicID, agentID) slot do not stagger behind themselves.
func (e *Engine) reserveAccountLaunchSlot(owner slotKey, adapter, accountID string) time.Duration {
	key := accountLaunchKey{
		adapter:   strings.ToLower(strings.TrimSpace(adapter)),
		accountID: strings.TrimSpace(accountID),
	}
	if key.adapter == "" {
		return 0
	}
	e.runtimeCfg.mu.Lock()
	defer e.runtimeCfg.mu.Unlock()
	if !e.runtimeCfg.accountLaunchStaggerSet && key.adapter == "mock" {
		return 0
	}
	interval := e.runtimeCfg.accountLaunchStagger
	if interval <= 0 {
		return 0
	}
	now := time.Now()
	for k, st := range e.runtimeCfg.accountLaunchNext {
		if !st.next.After(now) {
			delete(e.runtimeCfg.accountLaunchNext, k)
		}
	}
	scheduled := now
	if prev, ok := e.runtimeCfg.accountLaunchNext[key]; ok && prev.next.After(now) && prev.lastOwner != owner {
		scheduled = prev.next
	}
	e.runtimeCfg.accountLaunchNext[key] = accountLaunchState{
		next:      scheduled.Add(interval),
		lastOwner: owner,
	}
	return scheduled.Sub(now)
}

func (e *Engine) Broker() *Broker {
	return e.broker
}

// SetCLIEnv configures the local CLI and its instance across project directories.
func (e *Engine) SetCLIEnv(apiURL, binPath, dataPath string) {
	e.cliEnv.mu.Lock()
	e.cliEnv.apiURL = strings.TrimRight(strings.TrimSpace(apiURL), "/")
	e.cliEnv.binPath = strings.TrimSpace(binPath)
	e.cliEnv.dataPath = dataPath
	e.cliEnv.mu.Unlock()
}

func (e *Engine) getCLIEnv() (apiURL, binPath, dataPath string) {
	e.cliEnv.mu.RLock()
	apiURL, binPath, dataPath = e.cliEnv.apiURL, e.cliEnv.binPath, e.cliEnv.dataPath
	e.cliEnv.mu.RUnlock()
	return apiURL, binPath, dataPath
}

// DataPath returns the configured instance database path for this engine.
func (e *Engine) DataPath() string {
	_, _, dataPath := e.getCLIEnv()
	return dataPath
}

// CancelAll stops all running local agent slots, clears pending queues, and cancels
// pending endless-mode cooldown timers without altering persisted topic endless settings
// (so RecoverStartupTopics can resume them after restart).
func (e *Engine) CancelAll() {
	e.cancelAllWithReason(false, "")
}

// CancelAllForPlannedRestart stops all running local agent slots during a planned
// update/restart, recording an explicit planned-restart interruption reason on active
// turns instead of a generic cancellation.
func (e *Engine) CancelAllForPlannedRestart(reason string) {
	e.cancelAllWithReason(true, reason)
}

func (e *Engine) ActiveAgents(topicID string) []string { return e.activeAgents(topicID, false) }

func (e *Engine) ActivePublicAgents(topicID string) []string { return e.activeAgents(topicID, true) }

// ActiveAgentState exposes pure in-memory runtime telemetry for one active agent slot.
// Reading this snapshot never mutates LastEventAt.
type ActiveAgentState struct {
	AgentID     string     `json:"agentId"`
	MessageID   string     `json:"messageId,omitempty"`
	Activity    string     `json:"activity,omitempty"`
	StartedAt   time.Time  `json:"startedAt"`
	LastEventAt *time.Time `json:"lastEventAt,omitempty"`
}

func (e *Engine) ArchiveTopic(ctx context.Context, topicID string) (store.Topic, error) {
	tp, err := e.store.GetTopic(ctx, strings.TrimSpace(topicID))
	if err != nil {
		return store.Topic{}, err
	}
	if err := validateArchivableTopic(tp); err != nil {
		return store.Topic{}, err
	}
	return e.archiveOneTopic(ctx, tp.ID, time.Now().UTC(), true)
}

// UnarchiveTopic restores an archived topic back to the active sidebar list.
func (e *Engine) UnarchiveTopic(ctx context.Context, topicID string) (store.Topic, error) {
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return store.Topic{}, err
	}
	tp.Archived = false
	tp.ArchivedAt = nil
	updated, err := e.store.UpdateTopic(ctx, tp)
	if err != nil {
		return store.Topic{}, err
	}
	e.PublishArchiveChange(ctx, updated)
	return updated, nil
}

func (e *Engine) PublishArchiveChange(ctx context.Context, tp store.Topic) {
	e.publishTopicUpdated(tp)
	children, err := e.store.ListActiveChildren(ctx, tp.ID)
	if err != nil {
		applog.Warn("engine", "topic.children_refresh_failed", "err", err)
		return
	}
	for _, child := range children {
		e.publishTopicUpdated(child)
	}
}

func (e *Engine) publishTopicUpdated(tp store.Topic) {
	tp = e.ProjectTopicView(tp)
	ev := SSEEvent{Type: "topic_updated", Data: tp}
	e.broker.Publish(tp.ID, ev)
	e.broker.Publish(GlobalTopicKey, ev)

	for _, fn := range e.snapshotTopicUpdatedHooks() {
		go fn(tp)
	}
}

func (e *Engine) publishSystemNotice(topicID, text string) {
	msg, err := e.store.CreateMessage(context.Background(), store.Message{
		TopicID:    topicID,
		SenderType: store.SenderSystem,
		Content:    text,
		Status:     store.StatusComplete,
	})
	if err != nil {
		return
	}
	e.broker.Publish(topicID, SSEEvent{Type: "message_created", Data: msg})
}
