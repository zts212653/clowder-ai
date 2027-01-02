package engine

import (
	"context"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const defaultGroupWorkingHeartbeat = 45 * time.Second

// promptHooks groups optional cross-module L0 prompt context resolvers registered by
// the composition root (library fallback instructions, companion memory, cat friends).
type promptHooks struct {
	fallbackInstructions func(adapter string) string
	companionPrompt      func(agentID, topicID string) (string, bool)
	friendsPrompt        func(loc i18n.Locale) string
	devicesPrompt        func(loc i18n.Locale) string
	groupPrompt          func(topicID string, loc i18n.Locale) string
	friendDirectPrompt   func(topicID string, loc i18n.Locale) string
	friendShareNote      func(deviceID string) string
	friendMuted          func(deviceID string) bool
	feedbackTarget       *FeedbackTarget
}

// turnHooks groups optional runtime, account-binding, and turn-lifecycle observers
// registered by the composition root.
type turnHooks struct {
	beforeRun             func(ctx context.Context, req TurnBindingRequest) (TurnAccountBinding, error)
	onQuotaExhausted      func(ctx context.Context, req TurnBindingRequest) (TurnAccountBinding, bool)
	defaultEffort         func(ctx context.Context, adapter, model string) string
	modelCanonicalizer    func(adapter, model string) string
	effortLevels          func(agent store.Agent) []string
	agentReadiness        func(ctx context.Context, agents []store.Agent) []store.Agent
	onAuthFailure         func(agent store.Agent, reason string)
	onQuotaFailure        func(agent store.Agent, reason string)
	onTurnSuccess         func(agent store.Agent)
	topicCreated          func(context.Context, store.Topic)
	publicCompleted       func(string)
	turnRecorder          func(TurnRecord)
	groupTurnState        func(ctx context.Context, topicID string, agent store.Agent, working bool)
	groupWorkingHeartbeat time.Duration
	groupReply            func(ctx context.Context, topicID string, agent store.Agent, replyTo string, msg store.Message)
	friendDirectReply     func(ctx context.Context, topicID string, agent store.Agent, replyTo string, msg store.Message)
	groupTopicRebound     func(ctx context.Context, groupID, topicID string)
}

// SetBeforeRunHook registers an optional callback invoked right before launching an agent turn
// (used by the multi-account manager for per-member isolated accounts, route selection,
// opt-in auto-switch, and account provenance tracking).
func (e *Engine) SetBeforeRunHook(fn func(ctx context.Context, req TurnBindingRequest) (TurnAccountBinding, error)) {
	e.hooks.mu.Lock()
	e.hooks.turns.beforeRun = fn
	e.hooks.mu.Unlock()
}

// SetOnQuotaExhaustedHook registers an optional reactive failover callback invoked when
// a turn hits ErrorKindQuotaExhausted, allowing route chains or auto-switch to rotate to a healthy backup.
func (e *Engine) SetOnQuotaExhaustedHook(fn func(ctx context.Context, req TurnBindingRequest) (TurnAccountBinding, bool)) {
	e.hooks.mu.Lock()
	e.hooks.turns.onQuotaExhausted = fn
	e.hooks.mu.Unlock()
}

// SetDefaultEffortLookup registers an optional callback that resolves the CLI's
// default reasoning effort for (adapter, model) when clearing a sticky topic override.
func (e *Engine) SetDefaultEffortLookup(fn func(ctx context.Context, adapter, model string) string) {
	e.hooks.mu.Lock()
	e.hooks.turns.defaultEffort = fn
	e.hooks.mu.Unlock()
}

// SetModelCanonicalizer registers an optional callback that resolves a harness model
// alias or profile ID to its underlying canonical model ID for usage recording and logs.
func (e *Engine) SetModelCanonicalizer(fn func(adapter, model string) string) {
	e.hooks.mu.Lock()
	e.hooks.turns.modelCanonicalizer = fn
	e.hooks.mu.Unlock()
}

func (e *Engine) canonicalizeModel(adapter, model string) string {
	model = strings.TrimSpace(model)
	if e == nil || model == "" {
		return model
	}
	e.hooks.mu.RLock()
	fn := e.hooks.turns.modelCanonicalizer
	e.hooks.mu.RUnlock()
	if fn == nil {
		return model
	}
	if resolved := strings.TrimSpace(fn(adapter, model)); resolved != "" {
		return resolved
	}
	return model
}

// SetEffortLevelsResolver registers an optional callback that resolves the
// supported reasoning effort levels for an agent (matching server/topic_validation.go).
func (e *Engine) SetEffortLevelsResolver(fn func(agent store.Agent) []string) {
	e.hooks.mu.Lock()
	e.hooks.turns.effortLevels = fn
	e.hooks.mu.Unlock()
}

// SetAgentReadinessResolver registers an optional hook that annotates resolved agents
// with runtime readiness (`RuntimeUnavailable` / `RuntimeUnavailableReason`).
func (e *Engine) SetAgentReadinessResolver(fn func(ctx context.Context, agents []store.Agent) []store.Agent) {
	e.hooks.mu.Lock()
	e.hooks.turns.agentReadiness = fn
	e.hooks.mu.Unlock()
}

// SetFallbackInstructionsResolver registers an optional callback that returns active
// library instructions for an adapter when the library has not synced into that CLI's
// native global instructions file.
func (e *Engine) SetFallbackInstructionsResolver(fn func(adapter string) string) {
	e.hooks.mu.Lock()
	e.hooks.prompts.fallbackInstructions = fn
	e.hooks.mu.Unlock()
}

// SetCompanionPromptResolver registers an optional callback that returns living user
// memories visible to agentID (plus open loops/CLI hints in the main-cat daily topic)
// and whether incremental resume-turn <environment_update> diffs should stay enabled.
func (e *Engine) SetCompanionPromptResolver(fn func(agentID, topicID string) (string, bool)) {
	e.hooks.mu.Lock()
	e.hooks.prompts.companionPrompt = fn
	e.hooks.mu.Unlock()
}

// SetFriendsPromptResolver registers an optional callback that returns a compact cat-friends CLI
// hint block for the L0 system prompt (empty string when no friends are configured).
func (e *Engine) SetFriendsPromptResolver(fn func(loc i18n.Locale) string) {
	e.hooks.mu.Lock()
	e.hooks.prompts.friendsPrompt = fn
	e.hooks.mu.Unlock()
}

// SetDevicesPromptResolver registers an optional callback that returns a compact owned-devices CLI
// hint block for the L0 system prompt (empty string when no owned peer devices are paired).
func (e *Engine) SetDevicesPromptResolver(fn func(loc i18n.Locale) string) {
	e.hooks.mu.Lock()
	e.hooks.prompts.devicesPrompt = fn
	e.hooks.mu.Unlock()
}

// SetGroupPromptResolver registers an optional callback returning L0 context for cat-group topics.
func (e *Engine) SetGroupPromptResolver(fn func(topicID string, loc i18n.Locale) string) {
	e.hooks.mu.Lock()
	e.hooks.prompts.groupPrompt = fn
	e.hooks.mu.Unlock()
}

// SetGroupTurnHooks registers lifecycle callbacks for cat-group turns (transient working status & final text sync).
func (e *Engine) SetGroupTurnHooks(
	onState func(ctx context.Context, topicID string, agent store.Agent, working bool),
	onReply func(ctx context.Context, topicID string, agent store.Agent, replyTo string, msg store.Message),
) {
	e.hooks.mu.Lock()
	e.hooks.turns.groupTurnState = onState
	e.hooks.turns.groupReply = onReply
	e.hooks.mu.Unlock()
}

// startGroupTurnWorking broadcasts working=true immediately, periodically refreshes it while the
// turn runs (so peers do not expire long turns), and sends working=false strictly in-order once
// the returned stop function is called.
func (e *Engine) startGroupTurnWorking(topicID string, agent store.Agent) func() {
	e.hooks.mu.RLock()
	fn := e.hooks.turns.groupTurnState
	interval := e.hooks.turns.groupWorkingHeartbeat
	e.hooks.mu.RUnlock()
	if fn == nil {
		return func() {}
	}
	if interval <= 0 {
		interval = defaultGroupWorkingHeartbeat
	}

	hbCtx, hbCancel := context.WithCancel(context.Background())
	stopped := make(chan struct{})
	var stopOnce sync.Once

	go func() {
		defer hbCancel()
		fn(hbCtx, topicID, agent, true)

		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-stopped:
				stopCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				fn(stopCtx, topicID, agent, false)
				cancel()
				return
			case <-ticker.C:
				fn(hbCtx, topicID, agent, true)
			}
		}
	}()

	return func() {
		stopOnce.Do(func() {
			hbCancel()
			close(stopped)
		})
	}
}

func (e *Engine) notifyGroupReply(ctx context.Context, topicID string, agent store.Agent, replyTo string, msg store.Message) {
	e.hooks.mu.RLock()
	fn := e.hooks.turns.groupReply
	e.hooks.mu.RUnlock()
	if fn != nil {
		go fn(ctx, topicID, agent, replyTo, msg)
	}
}

// SetFriendDirectHooks registers L0 prompt and final-reply sync callbacks for P2P 1v1 friend topics.
func (e *Engine) SetFriendDirectHooks(
	onPrompt func(topicID string, loc i18n.Locale) string,
	onReply func(ctx context.Context, topicID string, agent store.Agent, replyTo string, msg store.Message),
) {
	e.hooks.mu.Lock()
	e.hooks.prompts.friendDirectPrompt = onPrompt
	e.hooks.turns.friendDirectReply = onReply
	e.hooks.mu.Unlock()
}

func (e *Engine) notifyFriendDirectReply(ctx context.Context, topicID string, agent store.Agent, replyTo string, msg store.Message) {
	e.hooks.mu.RLock()
	fn := e.hooks.turns.friendDirectReply
	e.hooks.mu.RUnlock()
	if fn != nil {
		go fn(ctx, topicID, agent, replyTo, msg)
	}
}

// SetGroupTopicReboundHook registers a callback invoked when EnsureGroupTopic self-heals
// a stale cat_groups.topic_id binding so observers can broadcast groups_updated.
func (e *Engine) SetGroupTopicReboundHook(fn func(ctx context.Context, groupID, topicID string)) {
	e.hooks.mu.Lock()
	e.hooks.turns.groupTopicRebound = fn
	e.hooks.mu.Unlock()
}

func (e *Engine) notifyGroupTopicRebound(ctx context.Context, groupID, topicID string) {
	e.hooks.mu.RLock()
	fn := e.hooks.turns.groupTopicRebound
	e.hooks.mu.RUnlock()
	if fn != nil {
		fn(ctx, groupID, topicID)
	}
}

// SetFriendMutedResolver registers an optional lookup for whether a friend's 1:1
// conversations should default to muted when their local topic is lazily created.
func (e *Engine) SetFriendMutedResolver(fn func(deviceID string) bool) {
	e.hooks.mu.Lock()
	e.hooks.prompts.friendMuted = fn
	e.hooks.mu.Unlock()
}

func (e *Engine) isFriendMuted(deviceID string) bool {
	dev := strings.TrimSpace(deviceID)
	if dev == "" {
		return false
	}
	e.hooks.mu.RLock()
	fn := e.hooks.prompts.friendMuted
	e.hooks.mu.RUnlock()
	return fn != nil && fn(dev)
}

// SetTopicMuted persists a topic's muted state and broadcasts topic_updated over SSE.
func (e *Engine) SetTopicMuted(ctx context.Context, topicID string, muted bool) (store.Topic, error) {
	updated, err := e.store.SetTopicMuted(ctx, topicID, muted)
	if err != nil {
		return store.Topic{}, err
	}
	updated = e.ProjectTopicView(updated)
	ev := SSEEvent{Type: "topic_updated", Data: updated}
	e.broker.Publish(updated.ID, ev)
	e.broker.Publish(GlobalTopicKey, ev)
	return updated, nil
}

// SetFriendShareNoteResolver registers an optional callback returning the owner's
// sharing-scope note for a friend device ID (injected outside <friend_message>).
func (e *Engine) SetFriendShareNoteResolver(fn func(deviceID string) string) {
	e.hooks.mu.Lock()
	e.hooks.prompts.friendShareNote = fn
	e.hooks.mu.Unlock()
}

func (e *Engine) friendShareNoteFor(deviceID string) string {
	e.hooks.mu.RLock()
	fn := e.hooks.prompts.friendShareNote
	e.hooks.mu.RUnlock()
	if fn == nil {
		return ""
	}
	return strings.TrimSpace(fn(strings.TrimSpace(deviceID)))
}

// SetAuthFailureObserver registers an optional callback notified when a turn fails with ErrorKindAuth.
func (e *Engine) SetAuthFailureObserver(fn func(agent store.Agent, reason string)) {
	e.hooks.mu.Lock()
	e.hooks.turns.onAuthFailure = fn
	e.hooks.mu.Unlock()
}

// SetQuotaExhaustedObserver registers an optional callback notified when a turn ends with
// ErrorKindQuotaExhausted after any eligible auto-switch failover has been exhausted.
func (e *Engine) SetQuotaExhaustedObserver(fn func(agent store.Agent, reason string)) {
	e.hooks.mu.Lock()
	e.hooks.turns.onQuotaFailure = fn
	e.hooks.mu.Unlock()
}

// SetTurnSuccessObserver registers an optional callback notified when a turn completes cleanly.
func (e *Engine) SetTurnSuccessObserver(fn func(agent store.Agent)) {
	e.hooks.mu.Lock()
	e.hooks.turns.onTurnSuccess = fn
	e.hooks.mu.Unlock()
}

// SetTopicCreatedObserver registers a synchronous hook before a spawned topic's first turn.
func (e *Engine) SetTopicCreatedObserver(fn func(context.Context, store.Topic)) {
	e.hooks.mu.Lock()
	e.hooks.turns.topicCreated = fn
	e.hooks.mu.Unlock()
}

func (e *Engine) notifyTopicCreated(ctx context.Context, t store.Topic) {
	e.hooks.mu.RLock()
	fn := e.hooks.turns.topicCreated
	e.hooks.mu.RUnlock()
	if fn != nil {
		fn(ctx, t)
	}
}

// SetPublicTurnCompletedObserver registers a lightweight, independent public success hook.
func (e *Engine) SetPublicTurnCompletedObserver(fn func(string)) {
	e.hooks.mu.Lock()
	e.hooks.turns.publicCompleted = fn
	e.hooks.mu.Unlock()
}

func (e *Engine) notifyPublicCompleted(id string) {
	e.hooks.mu.RLock()
	fn := e.hooks.turns.publicCompleted
	e.hooks.mu.RUnlock()
	if fn != nil {
		fn(id)
	}
}

// SetTurnRecorder registers a non-blocking callback invoked after each completed public turn.
func (e *Engine) SetTurnRecorder(fn func(TurnRecord)) {
	e.hooks.mu.Lock()
	e.hooks.turns.turnRecorder = fn
	e.hooks.mu.Unlock()
}

// SetFeedbackTargetOverride installs or clears (when nil) the active host-plugin feedback target
// for this Engine instance's L0 system prompts.
func (e *Engine) SetFeedbackTargetOverride(target *FeedbackTarget) {
	if e == nil {
		return
	}
	var cp *FeedbackTarget
	if target != nil && (strings.TrimSpace(target.RepoURL) != "" || strings.TrimSpace(target.IssuesURL) != "") {
		v := *target
		cp = &v
	}
	e.hooks.mu.Lock()
	e.hooks.prompts.feedbackTarget = cp
	e.hooks.mu.Unlock()
}

// FeedbackTargetOverride returns a copy of this Engine's active host-plugin feedback target, if any.
func (e *Engine) FeedbackTargetOverride() *FeedbackTarget {
	if e == nil {
		return nil
	}
	e.hooks.mu.RLock()
	ft := e.hooks.prompts.feedbackTarget
	e.hooks.mu.RUnlock()
	if ft == nil {
		return nil
	}
	cp := *ft
	return &cp
}

func (e *Engine) snapshotPromptHooks() promptHooks {
	e.hooks.mu.RLock()
	p := e.hooks.prompts
	e.hooks.mu.RUnlock()
	return p
}

// ResolveTurnAccountBinding invokes the registered beforeRun hook if present so background
// organizer turns honor the same per-member account isolation and routing as normal turns.
func (e *Engine) ResolveTurnAccountBinding(ctx context.Context, agent store.Agent) (*TurnAccountBinding, error) {
	e.hooks.mu.RLock()
	hook := e.hooks.turns.beforeRun
	e.hooks.mu.RUnlock()
	if hook == nil {
		return nil, nil
	}
	b, err := hook(ctx, TurnBindingRequest{Agent: agent})
	if err != nil {
		return nil, err
	}
	return &b, nil
}

// EvaluateAgentsReadiness annotates agents using the registered readiness resolver hook.
func (e *Engine) EvaluateAgentsReadiness(ctx context.Context, agents []store.Agent) []store.Agent {
	if e == nil || len(agents) == 0 {
		return agents
	}
	e.hooks.mu.RLock()
	fn := e.hooks.turns.agentReadiness
	e.hooks.mu.RUnlock()
	if fn == nil {
		return agents
	}
	return fn(ctx, agents)
}

// ReportAuthFailure notifies the registered auth-failure observer so background subsystems
// (such as companion auto-organize) mark an agent unavailable immediately on confirmed auth errors.
func (e *Engine) ReportAuthFailure(agent store.Agent, reason string) {
	if e == nil {
		return
	}
	e.notifyAuthFailure(agent, reason)
}

// ReportTurnSuccess notifies the registered turn-success observer to clear stale auth failure state.
func (e *Engine) ReportTurnSuccess(agent store.Agent) {
	if e == nil {
		return
	}
	e.notifyTurnSuccess(agent)
}

func (e *Engine) notifyAuthFailure(agent store.Agent, reason string) {
	e.hooks.mu.RLock()
	fn := e.hooks.turns.onAuthFailure
	e.hooks.mu.RUnlock()
	if fn != nil {
		fn(agent, reason)
	}
}

func (e *Engine) notifyQuotaExhausted(agent store.Agent, reason string) {
	e.hooks.mu.RLock()
	fn := e.hooks.turns.onQuotaFailure
	e.hooks.mu.RUnlock()
	if fn != nil {
		fn(agent, reason)
	}
}

func (e *Engine) notifyTurnSuccess(agent store.Agent) {
	e.hooks.mu.RLock()
	fn := e.hooks.turns.onTurnSuccess
	e.hooks.mu.RUnlock()
	if fn != nil {
		fn(agent)
	}
}

func (e *Engine) notifyTurnRecord(rec TurnRecord) {
	e.hooks.mu.RLock()
	fn := e.hooks.turns.turnRecorder
	e.hooks.mu.RUnlock()
	if fn != nil {
		fn(rec)
	}
}

func (e *Engine) beforeRunHook() func(ctx context.Context, req TurnBindingRequest) (TurnAccountBinding, error) {
	e.hooks.mu.RLock()
	fn := e.hooks.turns.beforeRun
	e.hooks.mu.RUnlock()
	return fn
}

func (e *Engine) onQuotaExhaustedHook() func(ctx context.Context, req TurnBindingRequest) (TurnAccountBinding, bool) {
	e.hooks.mu.RLock()
	fn := e.hooks.turns.onQuotaExhausted
	e.hooks.mu.RUnlock()
	return fn
}

func (e *Engine) defaultEffortLookup() func(ctx context.Context, adapter, model string) string {
	e.hooks.mu.RLock()
	fn := e.hooks.turns.defaultEffort
	e.hooks.mu.RUnlock()
	return fn
}

func (e *Engine) effortLevelsResolver() func(agent store.Agent) []string {
	e.hooks.mu.RLock()
	fn := e.hooks.turns.effortLevels
	e.hooks.mu.RUnlock()
	return fn
}

// SetEventCheckRunner injects the cross-platform check script executor (backed by internal/scheduler).
func (e *Engine) SetEventCheckRunner(fn EventCheckRunner) {
	e.hooks.mu.Lock()
	e.hooks.eventCheckRunner = fn
	e.hooks.mu.Unlock()
}

func (e *Engine) getEventCheckRunner() EventCheckRunner {
	e.hooks.mu.RLock()
	fn := e.hooks.eventCheckRunner
	e.hooks.mu.RUnlock()
	return fn
}

func (e *Engine) AddTopicUpdatedHook(fn func(store.Topic)) {
	if fn == nil {
		return
	}
	e.hooks.mu.Lock()
	e.hooks.topicUpdated = append(e.hooks.topicUpdated, fn)
	e.hooks.mu.Unlock()
}

func (e *Engine) snapshotTopicUpdatedHooks() []func(store.Topic) {
	e.hooks.mu.RLock()
	hooks := make([]func(store.Topic), len(e.hooks.topicUpdated))
	copy(hooks, e.hooks.topicUpdated)
	e.hooks.mu.RUnlock()
	return hooks
}
