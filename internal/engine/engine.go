package engine

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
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

type PostInput struct {
	TopicID     string              `json:"topicId"`
	SenderName  string              `json:"senderName,omitempty"`
	Content     string              `json:"content"`
	Attachments []store.Attachment  `json:"attachments,omitempty"`
	Quote       *store.MessageQuote `json:"quote,omitempty"`
	Delivery    DeliveryMode        `json:"delivery,omitempty"` // auto (default) | queue | steer | interrupt
	// SystemGenerated marks a submission whose content was produced by the host itself
	// (e.g. the migration wizard prompt) rather than typed by the local user. It only
	// feeds the memory ingestion gate; dispatch and queueing treat it as a normal post.
	SystemGenerated bool `json:"-"`
	// ExternalEvent marks a local bridge submission from an untrusted external sender
	// (e.g. a non-owner participant in an external group chat). It persists as SenderEvent
	// so prompts wrap it in <external_event>, private memory ingestion is skipped, and
	// the human read watermark is not advanced.
	ExternalEvent *store.EventMeta `json:"-"`
}

type PostResult struct {
	Message     store.Message       `json:"message"`
	Routing     RoutingDecision     `json:"routing"`
	Queued      bool                `json:"queued,omitempty"`
	QueuedEntry *store.QueueEntry   `json:"queuedEntry,omitempty"`
	Queue       *TopicQueueSnapshot `json:"queue,omitempty"`
}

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
	ErrorText    string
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
	mu           sync.RWMutex
	prompts      promptHooks
	turns        turnHooks
	topicUpdated []func(store.Topic)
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
	upstreams      []*upstreamBridge
	nextUpstreamID int
	seenDelegates  map[string]struct{}
	draining       bool
	shuttingDown   bool
	resetPending   bool
	shutdownCh     chan struct{}
	onSlotDrained  func(topicID, agentID, msgID string)
	onDelegate     func(topicID, speakerID, replyMsgID string)
}

// enginePlannedRestartState groups planned-restart state guarded by Engine.mu.
// ioMu serializes SQLite manifest persistence/deletion and is always acquired before Engine.mu.
type enginePlannedRestartState struct {
	ioMu            sync.Mutex
	turns           []PlannedRestartTurn // guarded by ioMu
	active          bool
	reason          string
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

// engineSlotCoord groups per-topic stop-epoch, parallel-finalization counters, and
// per-account launch stagger state guarded by Engine.mu.
type engineSlotCoord struct {
	pendingParallelFinals   map[string]int
	topicStopEpoch          map[string]uint64
	accountLaunchStagger    time.Duration
	accountLaunchStaggerSet bool
	accountLaunchNext       map[accountLaunchKey]accountLaunchState
}

type Engine struct {
	ingressMu     sync.Mutex
	ingressTopics sync.Map       // topics with unresolved wake receipts
	delegates     map[string]int // in-flight bridge delegates by topic, guarded by ingressMu
	fastNotices   sync.Map       // [agent ID, CLI session ID]
	store         *store.Store
	runners       *runtime.Registry
	broker        *Broker

	cliEnv         engineCLIEnv
	approvals      engineApprovalRegistry
	approvalPolicy ApprovalCreatePolicy
	hooks          engineHooks
	streams        engineStreamStore
	topicDrain     engineTopicDrainLocks

	mu                      sync.Mutex
	slots                   map[slotKey]*agentSlot
	remoteSlots             map[slotKey][]*remoteSlot
	handover                engineHandoverState
	plannedRestart          enginePlannedRestartState
	endless                 engineEndlessState
	slotCoord               engineSlotCoord
	tasks                   engineTaskState
	transientRetryDelays    []time.Duration
	rateLimitRetryDelays    []time.Duration
	rateLimitRetryDelaysSet bool
	retryCountdownTick      time.Duration
	stallCfg                turnStallConfig

	autoArchiveMu sync.Mutex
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
	e.hooks.mu.RLock()
	fn := e.hooks.turns.agentReadiness
	e.hooks.mu.RUnlock()
	if fn != nil {
		return fn(ctx, agents), nil
	}
	return agents, nil
}

func (e *Engine) getResolvedAgent(ctx context.Context, id string) (store.Agent, error) {
	ag, err := e.store.GetResolvedAgent(ctx, id)
	if err != nil {
		return store.Agent{}, err
	}
	e.hooks.mu.RLock()
	fn := e.hooks.turns.agentReadiness
	e.hooks.mu.RUnlock()
	if fn != nil {
		if evaluated := fn(ctx, []store.Agent{ag}); len(evaluated) == 1 {
			return evaluated[0], nil
		}
	}
	return ag, nil
}

func (e *Engine) resolveTurnEffort(ctx context.Context, tp store.Topic, agent store.Agent, cliSessID, lastEffort, turnOverride string) (runEffort, recordedLastEffort, effectiveEffort, effortSource string) {
	if ov := strings.TrimSpace(turnOverride); ov != "" {
		return ov, ov, ov, "turn"
	}
	if ov := strings.TrimSpace(tp.AgentEfforts[agent.ID]); ov != "" {
		return ov, ov, ov, "topic"
	}
	if global := strings.TrimSpace(agent.ReasoningEffort); global != "" {
		return global, global, global, "agent"
	}
	e.hooks.mu.RLock()
	lookup := e.hooks.turns.defaultEffort
	e.hooks.mu.RUnlock()
	var def string
	if lookup != nil {
		def = strings.TrimSpace(lookup(ctx, agent.Adapter, agent.Model))
	}
	if cliSessID != "" && strings.TrimSpace(lastEffort) != "" && strings.EqualFold(strings.TrimSpace(agent.Adapter), "codex") && def != "" {
		return def, "", def, "default"
	}
	if def != "" {
		return "", "", def, "default"
	}
	return "", "", "", ""
}

func New(st *store.Store, runners *runtime.Registry) *Engine {
	return &Engine{
		store:       st,
		runners:     runners,
		broker:      NewBroker(),
		slots:       map[slotKey]*agentSlot{},
		remoteSlots: map[slotKey][]*remoteSlot{},
		handover: engineHandoverState{
			seenDelegates: map[string]struct{}{},
			shutdownCh:    make(chan struct{}),
		},
		plannedRestart: enginePlannedRestartState{
			ttl:     PlannedRestartTTL,
			stagger: defaultPlannedRestartStagger,
		},
		transientRetryDelays: append([]time.Duration(nil), defaultTransientRetryDelays...),
		rateLimitRetryDelays: append([]time.Duration(nil), defaultRateLimitRetryDelays...),
		retryCountdownTick:   defaultRetryCountdownTick,
		stallCfg:             defaultTurnStallConfig(),
		endless: engineEndlessState{
			tuning:          defaultEndlessTuning(),
			timers:          map[string]endlessTimerEntry{},
			cancelEpoch:     map[string]uint64{},
			noToolStreak:    map[string]int{},
			goalRefreshOpen: map[string]bool{},
		},
		slotCoord: engineSlotCoord{
			pendingParallelFinals: map[string]int{},
			topicStopEpoch:        map[string]uint64{},
			accountLaunchStagger:  defaultAccountLaunchStagger,
			accountLaunchNext:     map[accountLaunchKey]accountLaunchState{},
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
	e.mu.Lock()
	e.transientRetryDelays = append([]time.Duration(nil), delays...)
	if !e.rateLimitRetryDelaysSet {
		e.rateLimitRetryDelays = append([]time.Duration(nil), delays...)
	}
	e.mu.Unlock()
}

func (e *Engine) getTransientRetryDelays() []time.Duration {
	e.mu.Lock()
	out := append([]time.Duration(nil), e.transientRetryDelays...)
	e.mu.Unlock()
	return out
}

// SetRateLimitRetryDelays overrides the bounded backoff schedule used specifically
// for upstream QPM/RPM/429 rate-limit errors.
func (e *Engine) SetRateLimitRetryDelays(delays []time.Duration) {
	e.mu.Lock()
	e.rateLimitRetryDelays = append([]time.Duration(nil), delays...)
	e.rateLimitRetryDelaysSet = true
	e.mu.Unlock()
}

func (e *Engine) getRateLimitRetryDelays() []time.Duration {
	e.mu.Lock()
	out := append([]time.Duration(nil), e.rateLimitRetryDelays...)
	e.mu.Unlock()
	return out
}

// SetAccountLaunchStagger overrides the minimum launch interval between turns
// sharing the same (adapter, account). Passing <= 0 disables staggering.
func (e *Engine) SetAccountLaunchStagger(d time.Duration) {
	e.mu.Lock()
	if d < 0 {
		d = 0
	}
	e.slotCoord.accountLaunchStagger = d
	e.slotCoord.accountLaunchStaggerSet = true
	clear(e.slotCoord.accountLaunchNext)
	e.mu.Unlock()
}

// SetRetryCountdownTickForTest overrides the live countdown update interval emitted
// during retry backoff (defaults to 1s).
func (e *Engine) SetRetryCountdownTickForTest(d time.Duration) {
	e.mu.Lock()
	if d < 0 {
		d = 0
	}
	e.retryCountdownTick = d
	e.mu.Unlock()
}

func (e *Engine) getRetryCountdownTick() time.Duration {
	e.mu.Lock()
	d := e.retryCountdownTick
	e.mu.Unlock()
	return d
}

// SetTurnStallConfigForTest overrides the silent-turn watchdog thresholds and clock for deterministic tests.
func (e *Engine) SetTurnStallConfigForTest(modelTimeout, toolTimeout, wakeGrace, wakeJump, checkInterval time.Duration, nowFn func() time.Time) {
	e.mu.Lock()
	e.stallCfg = turnStallConfig{
		modelTimeout:  modelTimeout,
		toolTimeout:   toolTimeout,
		wakeGrace:     wakeGrace,
		wakeJump:      wakeJump,
		checkInterval: checkInterval,
		now:           nowFn,
	}
	e.mu.Unlock()
}

func (e *Engine) getTurnStallConfig() turnStallConfig {
	e.mu.Lock()
	cfg := e.stallCfg
	e.mu.Unlock()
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
	e.mu.Lock()
	defer e.mu.Unlock()
	if !e.slotCoord.accountLaunchStaggerSet && key.adapter == "mock" {
		return 0
	}
	interval := e.slotCoord.accountLaunchStagger
	if interval <= 0 {
		return 0
	}
	now := time.Now()
	for k, st := range e.slotCoord.accountLaunchNext {
		if !st.next.After(now) {
			delete(e.slotCoord.accountLaunchNext, k)
		}
	}
	scheduled := now
	if prev, ok := e.slotCoord.accountLaunchNext[key]; ok && prev.next.After(now) && prev.lastOwner != owner {
		scheduled = prev.next
	}
	e.slotCoord.accountLaunchNext[key] = accountLaunchState{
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

func (e *Engine) cancelAllWithReason(planned bool, _ string) {
	now := time.Now().UTC()
	var msgReason string
	e.mu.Lock()
	expired := e.expirePlannedRestartLocked(now)
	isPlanned := planned || e.plannedRestart.active
	e.mu.Unlock()
	if expired {
		e.deleteExpiredPlannedRestartSetting()
	}
	if isPlanned {
		msgReason = plannedRestartCancelMessage(e.resolvedLocale(context.Background()))
	}

	e.mu.Lock()
	if !e.handover.shuttingDown {
		e.handover.shuttingDown = true
		e.plannedRestart.setShuttingDown = planned
		if e.handover.shutdownCh != nil {
			close(e.handover.shutdownCh)
		}
	} else if !planned {
		e.plannedRestart.setShuttingDown = false
	}
	if planned {
		e.plannedRestart.active = true
		if e.plannedRestart.expiresAt.IsZero() {
			e.plannedRestart.expiresAt = now.Add(e.plannedRestartTTLLocked())
		}
	}
	for _, s := range e.slots {
		e.interruptQueueLocked(s)
		if isPlanned && s.cancelReason == "" {
			s.cancelReason = msgReason
		}
		if s.active != nil {
			s.active()
		}
	}
	for topicID, entry := range e.endless.timers {
		e.endless.cancelEpoch[topicID]++
		if entry.cancel != nil {
			entry.cancel()
		}
		delete(e.endless.timers, topicID)
	}
	if !planned {
		for _, up := range e.handover.upstreams {
			if up != nil && up.cancel != nil {
				up.cancel()
			}
		}
	}
	e.mu.Unlock()
}

func (e *Engine) ActiveAgents(topicID string) []string { return e.activeAgents(topicID, false) }

func (e *Engine) ActivePublicAgents(topicID string) []string { return e.activeAgents(topicID, true) }

func (e *Engine) activeAgents(topicID string, publicOnly bool) []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	seen := map[string]struct{}{}
	for k, s := range e.slots {
		if k.topicID == topicID && s.busy && (!publicOnly || s.effectiveChannel() == store.ChannelPublic) {
			seen[k.agentID] = struct{}{}
		}
	}
	for k, list := range e.remoteSlots {
		if k.topicID == topicID && len(list) > 0 && (!publicOnly || remoteSlotsPublic(list)) {
			seen[k.agentID] = struct{}{}
		}
	}
	out := make([]string, 0, len(seen))
	for id := range seen {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

func remoteSlotsPublic(list []*remoteSlot) bool {
	for _, rs := range list {
		if rs != nil && normalizeChannel(rs.channel) == store.ChannelPublic {
			return true
		}
	}
	return false
}

// ActiveAgentsByTopic returns a snapshot of currently busy agent IDs grouped by topic ID.
func (e *Engine) ActiveAgentsByTopic() map[string][]string { return e.activeAgentsByTopic(false) }

func (e *Engine) ActivePublicAgentsByTopic() map[string][]string { return e.activeAgentsByTopic(true) }

func (e *Engine) activeAgentsByTopic(publicOnly bool) map[string][]string {
	e.mu.Lock()
	defer e.mu.Unlock()
	byTopic := map[string]map[string]struct{}{}
	add := func(topicID, agentID string) {
		set, ok := byTopic[topicID]
		if !ok {
			set = map[string]struct{}{}
			byTopic[topicID] = set
		}
		set[agentID] = struct{}{}
	}
	for k, s := range e.slots {
		if s.busy && (!publicOnly || s.effectiveChannel() == store.ChannelPublic) {
			add(k.topicID, k.agentID)
		}
	}
	for k, list := range e.remoteSlots {
		if len(list) > 0 && (!publicOnly || remoteSlotsPublic(list)) {
			add(k.topicID, k.agentID)
		}
	}
	out := make(map[string][]string, len(byTopic))
	for topicID, set := range byTopic {
		ids := make([]string, 0, len(set))
		for id := range set {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		out[topicID] = ids
	}
	return out
}

// ActiveAgentState exposes pure in-memory runtime telemetry for one active agent slot.
// Reading this snapshot never mutates LastEventAt.
type ActiveAgentState struct {
	AgentID     string     `json:"agentId"`
	MessageID   string     `json:"messageId,omitempty"`
	Activity    string     `json:"activity,omitempty"`
	StartedAt   time.Time  `json:"startedAt"`
	LastEventAt *time.Time `json:"lastEventAt,omitempty"`
}

// ActiveAgentStates returns a read-only snapshot of active in-memory agent slots for topicID.
func (e *Engine) ActiveAgentStates(topicID string) map[string]ActiveAgentState {
	e.mu.Lock()
	defer e.mu.Unlock()
	out := map[string]ActiveAgentState{}
	for k, s := range e.slots {
		if k.topicID != topicID || !s.busy {
			continue
		}
		st := ActiveAgentState{
			AgentID:   k.agentID,
			MessageID: s.activeMsgID,
			Activity:  s.lastActivity,
			StartedAt: s.startedAt,
		}
		if !s.lastEventAt.IsZero() {
			ts := s.lastEventAt
			st.LastEventAt = &ts
		}
		out[k.agentID] = st
	}
	return out
}

func (e *Engine) ArchiveTopic(ctx context.Context, topicID string) (store.Topic, error) {
	updated, canceledApprovals, err := e.store.ArchiveTopicTx(ctx, topicID, time.Now().UTC(), store.ApprovalArchivedTopicCancelReason)
	if err != nil {
		return store.Topic{}, err
	}
	e.cancelSlots(topicID, "")
	e.CancelEndlessTimer(topicID)
	e.publishQueueUpdated(topicID)
	for _, apr := range canceledApprovals {
		e.publishApprovalUpdated(apr)
	}
	e.CleanupTopicScratch(ctx, updated)
	e.PublishArchiveChange(ctx, updated)
	return updated, nil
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

func (e *Engine) AddTopicUpdatedHook(fn func(store.Topic)) {
	if fn == nil {
		return
	}
	e.hooks.mu.Lock()
	e.hooks.topicUpdated = append(e.hooks.topicUpdated, fn)
	e.hooks.mu.Unlock()
}

func (e *Engine) publishTopicUpdated(tp store.Topic) {
	tp.ActiveAgentIDs = e.ActivePublicAgents(tp.ID)
	ev := SSEEvent{Type: "topic_updated", Data: tp}
	e.broker.Publish(tp.ID, ev)
	e.broker.Publish(GlobalTopicKey, ev)

	e.hooks.mu.RLock()
	hooks := make([]func(store.Topic), len(e.hooks.topicUpdated))
	copy(hooks, e.hooks.topicUpdated)
	e.hooks.mu.RUnlock()
	for _, fn := range hooks {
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
